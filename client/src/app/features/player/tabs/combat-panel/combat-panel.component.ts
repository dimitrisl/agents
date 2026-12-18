import { Subscription } from 'rxjs';
import {
  ChangeDetectionStrategy,
  Component,
  EventEmitter,
  Input,
  OnChanges,
  OnInit,
  Output,
  SimpleChanges,
  inject,
  ChangeDetectorRef,
  OnDestroy,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  CharacterSchema,
  ClassResource,
  Companion,
  CompanionAttack,
  EquipmentItem,
  FeatureTrait,
  OfficialSidekickDoc,
  Weapon,
  WeaponEffect,
} from '../../../../core/models/character.model';
import { getMasteryDefinition, calculateToppleDc } from '../../../../core/rules/weapon-masteries';
import { DamagePart, DiceService, RollMode } from '../../../../core/services/dice.service';
import { HapticsService } from '../../../../core/services/haptics.service';
import { RollToastService } from '../../../../core/services/roll-toast.service';
import {
  ClassCombatAction,
  ClassCombatService,
  CombatProfile,
} from '../../../../core/services/class-combat.service';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeIconComponent,
  ForgeInputDirective,
  ForgeModalComponent,
  ForgeSelectDirective,
} from '../../../../shared/ui';
import { CombatDicePanelComponent } from './combat-dice-panel/combat-dice-panel.component';
import {
  CompanionPanelComponent,
  CompanionRollRequest,
} from '../companion-panel/companion-panel.component';
import {
  PartyLootPanelComponent,
  PlayerDepositEvent,
  PlayerWithdrawEvent,
} from '../party-loot-panel/party-loot-panel.component';
import type {
  LootContainer,
  LootStashItem,
  PartyTreasury,
} from '../../../../core/models/campaign-loot.model';
import {
  calculateWeaponBreakdown,
  extractMagicBonus,
  getBracersOfArcheryBonus,
  resolveWeaponStat,
  WeaponBreakdown,
} from '../../../../core/rules/weapon-calc';
import {
  abilityModifier,
  BeastPreset,
  catalogDefaultSaveBonus,
  classifyUtilityConsumable,
  classifyWeaponAmmo,
  computeEncumbranceSummary,
  describeDmModifiers,
  effectiveItemUnitWeightLb,
  effectiveWeaponUnitWeightLb,
  EncumbranceSummary,
  exhaustionD20Penalty,
  hasConditionAdvantage,
  hasConditionDisadvantage,
  hasExhaustionDisadvantage,
  maxAttunementSlots,
  recoverExpendedAmmo,
  removeClassResourceAt,
  resolveRollMode,
  resourceEditedMax,
  resourceRulesMax,
  setClassResourceCurrent,
  upsertClassResourceList,
  UtilityConsumableAction,
  WeaponAmmoClassification,
} from '../../../../core/rules';

type EquipmentFilter = 'all' | 'equipped' | 'attuned' | 'inventory';
export type MobileCombatSubTab = 'attacks' | 'actions' | 'inventory' | 'features';
export type MobileFeatureFilter = 'all' | 'class' | 'subclass' | 'species' | 'feat';

const KNOWN_MASTERIES = ['Cleave', 'Graze', 'Nick', 'Push', 'Sap', 'Slow', 'Topple', 'Vex'];

const EMPTY_PROFILE: CombatProfile = {
  actions: [],
  extraCritDice: 0,
  critThreshold: 20,
  cantripTier: 1,
};

@Component({
  selector: 'app-combat-panel',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ForgeBadgeComponent,
    ForgeButtonDirective,
  ForgeIconComponent,
    ForgeInputDirective,
    ForgeModalComponent,
    ForgeSelectDirective,
    CombatDicePanelComponent,
    CompanionPanelComponent,
    PartyLootPanelComponent,
  ],
  templateUrl: './combat-panel.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'block',
  },
})
export class CombatPanelComponent implements OnInit, OnChanges, OnDestroy {
  @Input({ required: true }) char!: CharacterSchema;
  @Input() editMode = false;
  @Input() compactMobile = false;
  @Input() rollMode: RollMode = 'normal';
  @Input() encounterState: any = null;
  @Input() beastsLoading = false;
  @Input() bestiaryLoading = false;
  @Input() companionCatalogLoading = false;
  @Input() exportingPdfKey: string | null = null;
  @Input() wildShapeBeasts: BeastPreset[] = [];
  @Input() bestiaryCreatures: BeastPreset[] = [];
  @Input() sidekickCatalog: OfficialSidekickDoc[] = [];
  @Input() dbCompanionTemplates: Companion[] = [];
  @Input() partyTreasury: PartyTreasury | null = null;
  @Input() lootContainers: LootContainer[] = [];
  @Input() partyLootLoading = false;
  @Input() partyLootBusyKey: string | null = null;
  @Input() partyLootSaveSuccessSeq = 0;

  @Output() depositToTreasury = new EventEmitter<PlayerDepositEvent>();
  @Output() withdrawFromTreasury = new EventEmitter<PlayerWithdrawEvent>();
  @Output() claimTreasuryItem = new EventEmitter<LootStashItem>();
  @Output() claimContainerItem = new EventEmitter<{
    container: LootContainer;
    item: LootStashItem;
    target: 'character' | 'treasury';
  }>();
  @Output() claimContainerCoins = new EventEmitter<{
    container: LootContainer;
    target: 'character' | 'treasury';
  }>();

  @Output() addWeapon = new EventEmitter<void>();
  @Output() deleteWeapon = new EventEmitter<number>();
  @Output() toggleEquipped = new EventEmitter<EquipmentItem>();
  @Output() addEquipment = new EventEmitter<void>();
  @Output() deleteEquipment = new EventEmitter<number>();
  @Output() save = new EventEmitter<void>();
  @Output() saveImmediate = new EventEmitter<void>();
  @Output() consumePotion = new EventEmitter<{ item: EquipmentItem; dice: string; bonus: number; name: string }>();
  @Output() useConsumable = new EventEmitter<{ item: EquipmentItem; action: UtilityConsumableAction }>();
  @Output() updateHeroStatus = new EventEmitter<{ inspiration?: boolean; exhaustion_level?: number }>();
  @Output() combatAction = new EventEmitter<'Dodge' | 'Dash' | 'Disengage' | 'Help'>();
  @Output() requestWildShapeBeasts = new EventEmitter<void>();
  @Output() requestBestiaryCreatures = new EventEmitter<void>();
  @Output() requestSidekickCatalog = new EventEmitter<void>();
  @Output() charPatch = new EventEmitter<Partial<CharacterSchema>>();
  @Output() charPatchDebounced = new EventEmitter<Partial<CharacterSchema>>();
  @Output() deleteCompanion = new EventEmitter<Companion>();
  @Output() applyHeroDamage = new EventEmitter<number>();
  @Output() exportCompanionPdf = new EventEmitter<Companion>();
  @Output() exportWildShapePdf = new EventEmitter<void>();

  // --- Mobile Companion State ---
  mobileCombatSubTab = signal<MobileCombatSubTab>('attacks');
  inspectedWeaponIndex = signal<number | null>(null);
  inspectedItemIndex = signal<number | null>(null);
  inspectedFeature = signal<FeatureTrait | null>(null);
  mobileFeatureFilter = signal<MobileFeatureFilter>('all');
  showWeaponConfigInSheet = signal<boolean>(false);
  showMobileResourceModal = signal<boolean>(false);
  newResourceName = '';
  newResourceMax = 3;
  newResourceRecharge: 'short' | 'long' = 'long';
  newResourceCurrent = 0;
  newResourceBonus = 0;
  editingResource: ClassResource | null = null;
  private lastHeroKey?: string;

  readonly mobileFeatureFilters: { id: MobileFeatureFilter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'class', label: 'Class' },
    { id: 'subclass', label: 'Subclass' },
    { id: 'species', label: 'Species' },
    { id: 'feat', label: 'Feat' },
  ];

  actionUsed = false;
  bonusActionUsed = false;
  reactionUsed = false;
  private lastActiveCombatantId: string | null = null;

  showCoinModal = false;
  selectedCoin: 'cp' | 'sp' | 'ep' | 'gp' | 'pp' = 'gp';
  readonly coinTypes: ('pp' | 'gp' | 'ep' | 'sp' | 'cp')[] = ['pp', 'gp', 'ep', 'sp', 'cp'];
  coinNumpadValue = '0';

  selectCoin(c: 'pp' | 'gp' | 'ep' | 'sp' | 'cp') {
    this.selectedCoin = c;
  }

  private readonly dice = inject(DiceService);
  private readonly haptics = inject(HapticsService);
  private readonly rollToast = inject(RollToastService);
  private readonly classCombat = inject(ClassCombatService);
  private readonly cdr = inject(ChangeDetectorRef);

  private profileSub?: Subscription;
  profile: CombatProfile = EMPTY_PROFILE;
  riders: ClassCombatAction[] = [];

  /** Riders the player has switched on; they ride along with every damage roll. */
  private readonly activeRiderIds = new Set<string>();
  /** Which notation a multi-option rider is set to, e.g. the Divine Smite slot. */
  private readonly chosenOption: Record<string, string> = {};

  /** What the last combat-profile request was for; see profileKey(). */
  private profileKey?: string;

  ngOnInit(): void {
    this.lastHeroKey ??= this.char ? (this.char.char_id || this.char.char_name) : '';
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['encounterState'] || changes['char']) {
      const nextActiveId: string | null = this.encounterState?.activeCombatantId ?? null;
      if (nextActiveId !== this.lastActiveCombatantId) {
        this.lastActiveCombatantId = nextActiveId;
        const activeCombatant = (this.encounterState?.combatants || []).find(
          (c: any) => c.id === nextActiveId
        );
        if (
          activeCombatant &&
          this.char &&
          ((activeCombatant.char_id && activeCombatant.char_id === this.char.char_id) ||
            (activeCombatant.name || '').toLowerCase() === (this.char.char_name || '').toLowerCase())
        ) {
          this.resetTurnEconomy();
        }
      }
    }
    if (!changes['char']) return;

    if (!this.char) {
      this.lastHeroKey = undefined;
      this.profileSub?.unsubscribe();
      this.profileKey = undefined;
      this.profile = EMPTY_PROFILE;
      this.riders = [];
      this.cdr.markForCheck();
      return;
    }

    const heroKey = this.char.char_id || this.char.char_name;
    if (this.lastHeroKey !== undefined && heroKey !== this.lastHeroKey) {
      this.inspectedWeaponIndex.set(null);
      this.inspectedItemIndex.set(null);
      this.inspectedFeature.set(null);
      this.showWeaponConfigInSheet.set(false);
      this.mobileFeatureFilter.set('all');
      this.closeResourceModal();
      this.closeCoinModal();
      this.resetTurnEconomy();
      this.lastActiveCombatantId = null;
    }
    this.lastHeroKey = heroKey;

    // Every save hands us a new character object. Only refetch when something the
    // profile depends on changed: refetching on each save burned through the API
    // rate limit, and a failed request used to wipe Sneak Attack & co.
    const key = this.computeProfileKey(this.char);
    if (key === this.profileKey) {
      this.applyProfile(this.profile);
      return;
    }
    this.profileKey = key;

    this.profileSub?.unsubscribe();
    this.profileSub = this.classCombat.getProfile(this.char).subscribe({
      next: (profile) => this.applyProfile(profile),
      error: (err) => {
        console.warn('Combat profile unavailable; keeping the last known one.', err);
        // Keep the riders already shown; retry on the next change.
        this.profileKey = undefined;
        if (this.profile === EMPTY_PROFILE) {
          this.applyProfile(this.classCombat.fallbackProfile(this.char));
        }
      },
    });
  }

  private computeProfileKey(char: CharacterSchema): string {
    return JSON.stringify([
      char.char_class,
      char.subclass,
      char.char_level,
      char.dnd_edition,
      char.classes,
      char.stats?.CON,
    ]);
  }

  private applyProfile(profile: CombatProfile): void {
    this.profile = profile;
    // Re-derived on every change: riders such as Hunter's Mark depend on known spells.
    this.riders = this.classCombat.ridersOf(this.profile, this.char);

    const known = new Set(this.riders.map((rider) => rider.id));
    for (const id of Array.from(this.activeRiderIds)) {
      if (!known.has(id)) this.activeRiderIds.delete(id);
    }

    this.cdr.markForCheck();
  }

  isCombatantBloodied(combatant: any): boolean {
    if (!combatant) return false;
    if (combatant.health_status) {
      return combatant.health_status === 'bloodied';
    }
    return (
      typeof combatant.hp === 'number' &&
      typeof combatant.max_hp === 'number' &&
      combatant.max_hp > 0 &&
      combatant.hp > 0 &&
      combatant.hp <= combatant.max_hp / 2
    );
  }

  isCombatantDown(combatant: any): boolean {
    if (!combatant) return false;
    if (combatant.health_status === 'down') return true;
    return typeof combatant.hp === 'number' && combatant.hp <= 0;
  }

  toggleActionEconomy(slot: 'action' | 'bonus' | 'reaction'): void {
    if (slot === 'action') this.actionUsed = !this.actionUsed;
    else if (slot === 'bonus') this.bonusActionUsed = !this.bonusActionUsed;
    else this.reactionUsed = !this.reactionUsed;
  }

  resetTurnEconomy(): void {
    this.actionUsed = false;
    this.bonusActionUsed = false;
    this.reactionUsed = false;
  }

  toggleInspiration(): void {
    if (!this.char) return;
    this.updateHeroStatus.emit({ inspiration: !this.char.inspiration });
  }

  get isExhaustionManagedByDm(): boolean {
    return !!this.char?.active_campaign?.trim();
  }

  get dmModifiersParts(): string[] {
    return describeDmModifiers(this.char?.dm_modifiers);
  }

  adjustExhaustion(delta: number): void {
    if (!this.char || this.isExhaustionManagedByDm) return;
    const current = this.char.exhaustion_level ?? 0;
    const next = Math.max(0, Math.min(6, current + delta));
    if (next !== current) {
      this.updateHeroStatus.emit({ exhaustion_level: next });
    }
  }

  ngOnDestroy(): void {
    if (this.profileSub) {
      this.profileSub.unsubscribe();
    }
  }

  // ------------------------------------------------------------------ riders //

  isRiderActive(rider: ClassCombatAction): boolean {
    return this.activeRiderIds.has(rider.id);
  }

  toggleRider(rider: ClassCombatAction): void {
    if (!this.activeRiderIds.delete(rider.id)) {
      this.activeRiderIds.add(rider.id);
    }
  }

  /** The notation a rider contributes right now, honouring its selected option. */
  riderNotation(rider: ClassCombatAction): string {
    return this.chosenOption[rider.id] ?? rider.notation;
  }

  selectOption(rider: ClassCombatAction, notation: string): void {
    this.chosenOption[rider.id] = notation;
    this.activeRiderIds.add(rider.id);
  }

  isOptionSelected(rider: ClassCombatAction, notation: string): boolean {
    return this.riderNotation(rider) === notation;
  }

  get activeRiders(): ClassCombatAction[] {
    return this.riders.filter((rider) => this.activeRiderIds.has(rider.id));
  }

  // ------------------------------------------------------- weapon effects //

  /**
   * Switched-on situational effects, keyed by weapon + label so the choice
   * survives the character object being replaced by a save response.
   */
  private readonly activeEffectKeys = new Set<string>();

  private effectKey(weapon: Weapon, effect: WeaponEffect): string {
    return `${weapon.name}|${effect.label}`;
  }

  /** Effects that change a roll; note-only effects are just shown on the card. */
  isEffectRollable(effect: WeaponEffect): boolean {
    return !!(effect.dice?.trim() || effect.damage_bonus || effect.attack_bonus);
  }

  isEffectActive(weapon: Weapon, effect: WeaponEffect): boolean {
    return this.activeEffectKeys.has(this.effectKey(weapon, effect));
  }

  toggleEffect(weapon: Weapon, effect: WeaponEffect): void {
    const key = this.effectKey(weapon, effect);
    if (!this.activeEffectKeys.delete(key)) {
      this.activeEffectKeys.add(key);
    }
  }

  /**
   * Whether the target can save for half against `effect`, and the DC to show,
   * read from a note on the effect or on a note-only effect with the same name,
   * e.g. "DC 16 CON half damage".
   */
  saveHalfInfo(weapon: Weapon, effect: WeaponEffect): { dc?: string } | null {
    const name = (effect.label || '').trim().toLowerCase();
    const notes = (weapon.conditional_effects || [])
      .filter((e) => e === effect || (!this.isEffectRollable(e) && (e.label || '').trim().toLowerCase() === name))
      .map((e) => e.note || '')
      .join(' ');
    if (!/\bhalf\b/i.test(notes)) return null;
    const dc = /DC\s*(\d+)(?:\s+([A-Za-z]{3}))?/i.exec(notes);
    return { dc: dc ? `DC ${dc[1]}${dc[2] ? ' ' + dc[2].toUpperCase() : ''}` : undefined };
  }

  activeEffects(weapon: Weapon): WeaponEffect[] {
    return (weapon.conditional_effects || []).filter(
      (effect) => this.isEffectRollable(effect) && this.isEffectActive(weapon, effect)
    );
  }

  /** Damage the effect adds, e.g. `1d6+2`, or `+2` for a flat bonus; '' if none. */
  effectDamageNotation(effect: WeaponEffect): string {
    const dice = (effect.dice || '').trim();
    const bonus = effect.damage_bonus || 0;
    if (!dice) return bonus ? this.dice.signed(bonus) : '';
    return `${dice}${bonus ? this.dice.signed(bonus) : ''}`;
  }

  /** Chip text: `+1d6 radiant`, `+2 dmg · +2 hit`. */
  effectSummary(effect: WeaponEffect): string {
    const parts: string[] = [];
    const damage = this.effectDamageNotation(effect);
    if (damage) {
      const signed = /^[+-]/.test(damage) ? damage : `+${damage}`;
      const type = effect.damage_type?.trim() || (effect.dice?.trim() ? '' : 'dmg');
      parts.push(type ? `${signed} ${type}` : signed);
    }
    if (effect.attack_bonus) parts.push(`${this.dice.signed(effect.attack_bonus)} hit`);
    return parts.join(' · ');
  }

  addEffect(weapon: Weapon): void {
    weapon.conditional_effects = [...(weapon.conditional_effects || []), { label: 'vs ', dice: '' }];
  }

  removeEffect(weapon: Weapon, index: number): void {
    const effect = weapon.conditional_effects?.[index];
    if (effect) this.activeEffectKeys.delete(this.effectKey(weapon, effect));
    weapon.conditional_effects = (weapon.conditional_effects || []).filter((_, i) => i !== index);
    this.save.emit();
  }

  onEffectChange(
    weapon: Weapon,
    effect: WeaponEffect,
    field: 'label' | 'dice' | 'damage_type' | 'note' | 'damage_bonus' | 'attack_bonus',
    value: string
  ): void {
    if (field === 'damage_bonus' || field === 'attack_bonus') {
      effect[field] = parseInt(value, 10) || 0;
    } else if (field === 'label') {
      // A renamed effect is a different key; carry its on/off state over.
      const wasActive = this.isEffectActive(weapon, effect);
      this.activeEffectKeys.delete(this.effectKey(weapon, effect));
      effect.label = value;
      if (wasActive) this.activeEffectKeys.add(this.effectKey(weapon, effect));
    } else {
      effect[field] = value;
    }
    this.save.emit();
  }

  // ----------------------------------------------------------------- weapons //

  expandedWeaponIndex: number | null = null;

  toggleWeaponEditor(index: number): void {
    this.expandedWeaponIndex = this.expandedWeaponIndex === index ? null : index;
  }

  getWeaponBreakdown(weapon: Weapon): WeaponBreakdown {
    return calculateWeaponBreakdown(weapon, this.char);
  }

  /** "DEX (+5) + Prof (+4) = +9" -> "DEX (+5) + Prof (+4)": the total is shown big above it. */
  formulaSources(formulaText: string): string {
    return (formulaText || '').replace(/\s*=.*$/, '').trim();
  }

  getWeaponMagicBonus(weapon: Weapon): number {
    return extractMagicBonus(weapon);
  }

  getWeaponBaseDice(weapon: Weapon): string {
    const raw = weapon.damage_dice || weapon.damage || '1d4';
    const match = /(\d+d\d+)/.exec(raw);
    return match ? match[1] : '1d4';
  }

  formatMod(score?: number): string {
    const mod = Math.floor(((score ?? 10) - 10) / 2);
    return mod >= 0 ? `+${mod}` : `${mod}`;
  }

  /** Includes switched-on situational attack bonuses, so it matches what Attack rolls. */
  displayedAttackBonus(weapon: Weapon): string {
    return this.dice.signed(this.attackBonus(weapon));
  }

  onWeaponAbilityChange(weapon: Weapon, val: string): void {
    weapon.ability_modifier = val || undefined;
    this.syncWeaponCalculations(weapon, false);
  }

  onWeaponMagicChange(weapon: Weapon, val: any): void {
    weapon.magic_bonus = parseInt(val, 10) || 0;
    this.syncWeaponCalculations(weapon, false);
  }

  onWeaponProficiencyChange(weapon: Weapon, event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    weapon.proficient = checked;
    this.syncWeaponCalculations(weapon, false);
  }

  onWeaponMiscAttackChange(weapon: Weapon, val: any): void {
    weapon.misc_attack_bonus = parseInt(val, 10) || 0;
    this.syncWeaponCalculations(weapon, false);
  }

  onWeaponMiscDamageChange(weapon: Weapon, val: any): void {
    weapon.misc_damage_bonus = parseInt(val, 10) || 0;
    this.syncWeaponCalculations(weapon, false);
  }

  onWeaponBaseDiceChange(weapon: Weapon, val: string): void {
    // Half-typed values ("1", "1d") would otherwise be rewritten to the 1d4 fallback
    // mid-keystroke; only commit once the field holds a complete dice expression.
    val = (val || '').trim().toLowerCase();
    if (!/^\d+d\d+$/.test(val)) return;
    if (weapon.is_custom) {
      const dmgType = weapon.damage_type || this.weaponDamageType(weapon);
      weapon.damage_dice = `${val} ${dmgType}`.trim();
      this.syncWeaponCalculations(weapon, false);
      return;
    }
    const bd = this.getWeaponBreakdown(weapon);
    const type = weapon.damage_type || bd.damage.damageType;
    const bonus = bd.damage.totalBonus;
    const bonusStr = bonus !== 0 ? (bonus > 0 ? `+${bonus}` : `${bonus}`) : '';
    weapon.damage_dice = `${val}${bonusStr} ${type}`.trim();
    this.syncWeaponCalculations(weapon, false);
  }

  onWeaponDamageTypeChange(weapon: Weapon, val: string): void {
    weapon.damage_type = val;
    this.syncWeaponCalculations(weapon, false);
  }

  onManualAttackBonusChange(weapon: Weapon): void {
    const parsed = this.dice.parseNotation(weapon.attack_bonus || '');
    if (weapon.is_custom) {
      if (parsed) {
        weapon.attack_bonus = this.dice.signed(parsed.modifier);
      }
      this.stampWeaponTracking(weapon);
      this.save.emit();
      return;
    }
    if (parsed) {
      const target = parsed.modifier;
      const base = calculateWeaponBreakdown({ ...weapon, misc_attack_bonus: 0 }, this.char);
      weapon.misc_attack_bonus = target - base.attack.total;
    }
    this.syncWeaponCalculations(weapon, false);
  }

  onManualDamageDiceChange(weapon: Weapon): void {
    const raw = weapon.damage_dice || '';
    const parsed = this.dice.parseNotation(raw);
    if (weapon.is_custom) {
      if (parsed && parsed.numDice > 0) {
        const dmgType = weapon.damage_type || this.weaponDamageType(weapon);
        weapon.damage_bonus = this.dice.signed(parsed.modifier);
        weapon.damage_dice = `${parsed.numDice}d${parsed.sides} ${dmgType}`.trim();
      }
      this.syncWeaponCalculations(weapon, false);
      return;
    }
    if (parsed) {
      const targetBonus = parsed.modifier;
      const base = calculateWeaponBreakdown({ ...weapon, misc_damage_bonus: 0 }, this.char);
      weapon.misc_damage_bonus = targetBonus - base.damage.totalBonus;
    }
    this.syncWeaponCalculations(weapon, false);
  }

  private stampWeaponTracking(weapon: Weapon): void {
    weapon.exhaustion_attack_penalty_applied = exhaustionD20Penalty(this.char);
    weapon.dm_attack_bonus_applied = this.char?.dm_modifiers?.attack_bonus ?? 0;
    weapon.dm_damage_bonus_applied = this.char?.dm_modifiers?.damage_bonus ?? 0;
    weapon.global_attack_bonus_applied = this.char?.magic_items_suppressed
      ? 0
      : (this.char?.global_attack_bonus ?? 0);
    weapon.global_damage_bonus_applied = this.char?.magic_items_suppressed
      ? 0
      : (this.char?.global_damage_bonus ?? 0);
    weapon.magic_bonus_suppressed_applied = this.char?.magic_items_suppressed
      ? extractMagicBonus(weapon)
      : 0;
  }

  private customAttackBonusWithoutEffects(weapon: Weapon): number {
    const baseAtk = parseInt(String(weapon.attack_bonus ?? '0').replace(/\s+/g, ''), 10) || 0;
    const dmAtk = this.char?.dm_modifiers?.attack_bonus ?? 0;
    const prevDmAtk = weapon.dm_attack_bonus_applied ?? 0;
    const globalAtk = this.char?.magic_items_suppressed ? 0 : (this.char?.global_attack_bonus ?? 0);
    const prevGlobalAtk = weapon.global_attack_bonus_applied ?? 0;
    const exh = exhaustionD20Penalty(this.char);
    const prevExh = weapon.exhaustion_attack_penalty_applied ?? 0;
    const targetSupMagic = this.char?.magic_items_suppressed ? extractMagicBonus(weapon) : 0;
    const prevSupMagic = weapon.magic_bonus_suppressed_applied ?? 0;
    return baseAtk + (dmAtk - prevDmAtk) + (globalAtk - prevGlobalAtk) - (exh - prevExh) - (targetSupMagic - prevSupMagic);
  }

  private customDamageBonus(weapon: Weapon): number {
    const source = weapon.damage_dice || weapon.damage || '1d4';
    const parsed = this.dice.parseNotation(source);
    const dmgBonusParsed = this.dice.parseNotation(weapon.damage_bonus || '');
    // `damage_bonus` is updated authoritatively by backend DM/Athas math; prefer it over stale inline dice bonuses.
    const baseBonus =
      weapon.damage_bonus !== undefined && weapon.damage_bonus !== '' && dmgBonusParsed
        ? dmgBonusParsed.modifier
        : (parsed?.modifier ?? 0);
    const dmDmg = this.char?.dm_modifiers?.damage_bonus ?? 0;
    const prevDmDmg = weapon.dm_damage_bonus_applied ?? 0;
    const globalDmg = this.char?.magic_items_suppressed ? 0 : (this.char?.global_damage_bonus ?? 0);
    const prevGlobalDmg = weapon.global_damage_bonus_applied ?? 0;
    const targetSupMagic = this.char?.magic_items_suppressed ? extractMagicBonus(weapon) : 0;
    const prevSupMagic = weapon.magic_bonus_suppressed_applied ?? 0;
    return baseBonus + (dmDmg - prevDmDmg) + (globalDmg - prevGlobalDmg) - (targetSupMagic - prevSupMagic);
  }

  syncWeaponCalculations(weapon: Weapon, showToast = true): void {
    if (weapon.is_custom) {
      const atkTotal = this.customAttackBonusWithoutEffects(weapon);
      const dmgTotal = this.customDamageBonus(weapon);
      const baseDice = this.getWeaponBaseDice(weapon);
      const dmgType = weapon.damage_type || this.weaponDamageType(weapon);
      weapon.attack_bonus = this.dice.signed(atkTotal);
      weapon.damage_bonus = this.dice.signed(dmgTotal);
      weapon.damage_dice = `${baseDice} ${dmgType}`.trim();
      const dmgBonusFmt =
        dmgTotal !== 0 ? (dmgTotal > 0 ? ` + ${dmgTotal}` : ` - ${Math.abs(dmgTotal)}`) : '';
      weapon.damage = `${baseDice}${dmgBonusFmt} ${dmgType}`.trim();
      this.stampWeaponTracking(weapon);
      this.save.emit();
      if (showToast) {
        this.rollToast.showMessage(
          '⚡ WEAPON SYNCHRONIZED',
          `${weapon.name}: To Hit is ${weapon.attack_bonus}, Damage is ${this.weaponNotation(weapon)}`
        );
      }
      return;
    }

    const bd = this.getWeaponBreakdown(weapon);
    weapon.attack_bonus = this.dice.signed(bd.attack.total);
    weapon.damage_dice = `${bd.damage.notation} ${bd.damage.damageType}`.trim();
    weapon.damage_bonus = this.dice.signed(bd.damage.totalBonus);
    if (!this.char?.magic_items_suppressed) {
      weapon.magic_bonus = bd.attack.magicBonus;
    }
    this.stampWeaponTracking(weapon);
    this.save.emit();
    if (showToast) {
      this.rollToast.showMessage(
        '⚡ WEAPON SYNCHRONIZED',
        `${weapon.name}: To Hit is ${weapon.attack_bonus}, Damage is ${weapon.damage_dice}`
      );
    }
  }

  weaponProperties(weapon: Weapon): string[] {
    const raw = weapon.properties as unknown;
    const list = Array.isArray(raw) ? raw.map((item) => String(item || '')) : String(raw || '').split(',');
    return list.map((property) => property.trim()).filter(Boolean);
  }

  /** `1d8+4` — the weapon's dice normalised, with the bonus folded in exactly once. */
  weaponNotation(weapon: Weapon): string {
    if (weapon.is_custom) {
      const source = weapon.damage_dice || weapon.damage || '1d4';
      const parsed = this.dice.parseNotation(source);
      if (!parsed || parsed.numDice === 0) return source;
      const total = this.customDamageBonus(weapon);
      return `${parsed.numDice}d${parsed.sides}${total !== 0 ? this.dice.signed(total) : ''}`;
    }
    const wName = (weapon.name || '').toLowerCase();
    const isBow = wName.includes('longbow') || wName.includes('shortbow');
    const hasBowItem =
      isBow &&
      (this.equipmentMutated ||
        getBracersOfArcheryBonus(weapon, this.char) > 0 ||
        (this.char?.equipment || []).some(
          (eq) =>
            String(eq?.name || '').toLowerCase().includes('bracers of archery') ||
            (eq?.bow_damage_bonus ?? 0) !== 0
        ));
    if (this.char?.magic_items_suppressed || (this.char?.dm_modifiers?.damage_bonus ?? 0) !== 0 || hasBowItem) {
      return this.getWeaponBreakdown(weapon).damage.notation;
    }

    const source = weapon.damage_dice || weapon.damage || '1d4';
    const parsed = this.dice.parseNotation(source);
    if (!parsed || parsed.numDice === 0) return source;

    // The sheet stores the bonus either baked into `damage_dice` or beside it.
    const bonus =
      parsed.modifier !== 0
        ? parsed.modifier
        : (this.dice.parseNotation(weapon.damage_bonus || '')?.modifier ?? 0);

    return `${parsed.numDice}d${parsed.sides}${bonus !== 0 ? this.dice.signed(bonus) : ''}`;
  }

  /** The trailing `slashing` / `piercing` the backend appends to the dice string. */
  weaponDamageType(weapon: Weapon): string {
    const match = /\d\s*([a-zA-Z][a-zA-Z ]*)$/.exec(weapon.damage_dice || weapon.damage || '');
    return match ? match[1].trim() : '';
  }

  /** What the Damage button will actually throw, riders included. */
  damagePreview(weapon: Weapon): string {
    return [
      this.weaponNotation(weapon),
      ...this.activeEffects(weapon).map((e) => this.effectDamageNotation(e)).filter(Boolean),
      ...this.activeRiders.map((r) => this.riderNotation(r)).filter(Boolean),
    ]
      .filter(Boolean)
      .join(' + ')
      .replace(/\+ \+/g, '+');
  }

  rollAttack(weapon: Weapon): void {
    const ammo = this.ammoInfo(weapon);
    if (!ammo.isRepeatingShot && this.hasAmmoTracking(weapon)) {
      const currentAmmo = weapon.ammo_count ?? 0;
      if (currentAmmo <= 0) {
        if (ammo.usesAmmunition && !ammo.isThrown) {
          this.rollToast.showMessage(
            '⚠️ OUT OF AMMUNITION',
            `0 ammunition left for ${weapon.name}. Reload or adjust the counter before firing.`
          );
          return;
        }
        this.rollToast.showMessage(
          '🏹 NO THROWN STOCK LEFT',
          `0 remaining for ${weapon.name} — rolling melee strike without expending stock.`
        );
      } else {
        const nextAmmo = currentAmmo - 1;
        weapon.ammo_count = nextAmmo;
        this.char.weapons = (this.char.weapons || []).map((w) =>
          w === weapon ? { ...w, ammo_count: nextAmmo } : w
        );
        this.cdr.markForCheck();
        this.save.emit();
      }
    }

    const hasExhDis = hasExhaustionDisadvantage(this.char, 'attack');
    const hasCondDis = hasConditionDisadvantage(this.char, 'attack');
    const hasCondAdv = hasConditionAdvantage(this.char, 'attack');
    const resolved = resolveRollMode(this.rollMode, hasExhDis || hasCondDis, hasCondAdv);
    const roll = this.dice.rollD20(this.attackBonus(weapon), resolved.mode);
    const isCrit = roll.raw >= this.profile.critThreshold;
    const critNote = isCrit && !roll.isNat20 ? ' — CRITICAL' : '';
    const cancelNote = resolved.cancelled
      ? hasCondDis
        ? ' [ADV vs COND DIS → NORMAL]'
        : hasExhDis
          ? ' [ADV vs EXH DIS → NORMAL]'
          : ' [COND ADV vs DIS → NORMAL]'
      : '';

    this.rollToast.showRoll({
      title: `⚔️ ${weapon.name.toUpperCase()} ATTACK${this.dice.modeLabel(roll.mode)}${cancelNote}${critNote}`,
      expression: roll.expression,
      raw: roll.raw,
      rolls: roll.rolls,
      sides: roll.sides,
      modifier: roll.modifier,
      total: roll.total,
      mode: roll.mode,
      rollType: 'attack',
    });
  }

  // --- Ammunition & Weapon Weight (#262) ---
  ammoInfo(weapon: Weapon): WeaponAmmoClassification {
    return classifyWeaponAmmo(weapon, this.char);
  }

  hasAmmoTracking(weapon: Weapon): boolean {
    return weapon.ammo_count !== undefined && weapon.ammo_count !== null;
  }

  enableAmmoTracking(weapon: Weapon, event?: Event): void {
    event?.stopPropagation();
    const suggested = this.ammoInfo(weapon).suggestedMax;
    weapon.ammo_max = weapon.ammo_max ?? suggested;
    weapon.ammo_count = weapon.ammo_count ?? weapon.ammo_max;
    this.char.weapons = [...(this.char.weapons || [])];
    this.cdr.markForCheck();
    this.save.emit();
  }

  adjustAmmo(weapon: Weapon, delta: number, event?: Event): void {
    event?.stopPropagation();
    const cur = weapon.ammo_count ?? 0;
    const next = Math.max(0, cur + delta);
    weapon.ammo_count = next;
    if (weapon.ammo_max === undefined || weapon.ammo_max === null || next > weapon.ammo_max) {
      weapon.ammo_max = Math.max(next, this.ammoInfo(weapon).suggestedMax);
    }
    this.char.weapons = [...(this.char.weapons || [])];
    this.cdr.markForCheck();
    this.save.emit();
  }

  recoverAmmoHalf(weapon: Weapon, event?: Event): void {
    event?.stopPropagation();
    if (!this.hasAmmoTracking(weapon)) return;
    const cur = weapon.ammo_count ?? 0;
    const max = weapon.ammo_max ?? Math.max(cur, this.ammoInfo(weapon).suggestedMax);
    const recovered = recoverExpendedAmmo(cur, max);
    const gained = recovered - cur;
    weapon.ammo_count = recovered;
    this.char.weapons = [...(this.char.weapons || [])];
    this.cdr.markForCheck();
    this.save.emit();
    this.rollToast.showMessage(
      '🏹 AMMO RECOVERED',
      `${weapon.name}: recovered ${gained} (${recovered}/${max}).`
    );
  }

  reloadAmmoFull(weapon: Weapon, event?: Event): void {
    event?.stopPropagation();
    const max = weapon.ammo_max ?? this.ammoInfo(weapon).suggestedMax;
    weapon.ammo_max = max;
    weapon.ammo_count = max;
    this.char.weapons = [...(this.char.weapons || [])];
    this.cdr.markForCheck();
    this.save.emit();
  }

  onWeaponAmmoChange(weapon: Weapon, field: 'ammo_count' | 'ammo_max', raw: unknown): void {
    if (raw === '' || raw === null || raw === undefined) {
      weapon[field] = null;
    } else {
      weapon[field] = Math.max(0, Math.trunc(Number(raw) || 0));
    }
    this.char.weapons = [...(this.char.weapons || [])];
    this.cdr.markForCheck();
    this.save.emit();
  }

  weaponUnitWeightLb(weapon: Weapon): number {
    return effectiveWeaponUnitWeightLb(weapon);
  }

  onWeaponWeightChange(weapon: Weapon, raw: unknown): void {
    weapon.weight =
      raw === '' || raw === null || raw === undefined ? null : Math.max(0, Number(raw) || 0);
    if (weapon.weight === null) {
      delete weapon.resolved_weight_lb;
    }
    this.char.weapons = [...(this.char.weapons || [])];
    this.cdr.markForCheck();
    this.save.emit();
  }

  onWeaponNameChange(weapon: Weapon): void {
    delete weapon.resolved_weight_lb;
    this.char.weapons = [...(this.char.weapons || [])];
    this.cdr.markForCheck();
    this.save.emit();
  }

  toggleWeaponWeightIgnored(weapon: Weapon, event?: Event): void {
    event?.stopPropagation();
    weapon.weight_ignored = !weapon.weight_ignored;
    this.char.weapons = [...(this.char.weapons || [])];
    this.cdr.markForCheck();
    this.save.emit();
  }

  rollWeaponDamage(weapon: Weapon, crit = false): void {
    const damage = this.dice.rollDamage(this.damageParts(weapon, crit), { crit });
    const title = crit ? `💥 ${weapon.name.toUpperCase()} CRIT` : `🩸 ${weapon.name.toUpperCase()} DAMAGE`;

    this.showDamage(title, damage, 'damage');
  }

  // ------------------------------------------------------------ class actions //

  rollClassAction(action: ClassCombatAction): void {
    const notation = this.chosenOption[action.id] ?? action.notation;
    const damage = this.dice.rollDamage([{ label: action.name, notation }]);

    this.showDamage(`${action.icon} ${action.name.toUpperCase()}`, damage, 'class_action');
  }

  onRollCompanionAttack(event: CompanionRollRequest): void {
    const { sourceName, attack, mode } = event;
    const label = `${sourceName} · ${attack.name}`.toUpperCase();
    const dmgText = (attack.damage || '').trim();
    const hasDamage = !!dmgText && dmgText !== '0';

    if (mode === 'attack') {
      const atkRoll = this.dice.rollD20(attack.attack_bonus || 0, this.rollMode);
      this.rollToast.showRoll({
        title: `🐾 ${label} ATTACK${this.dice.modeLabel(atkRoll.mode)}`,
        expression: atkRoll.expression,
        raw: atkRoll.raw,
        rolls: atkRoll.rolls,
        sides: atkRoll.sides,
        modifier: atkRoll.modifier,
        total: atkRoll.total,
        mode: atkRoll.mode,
        rollType: 'attack',
      });
      return;
    }

    if (hasDamage) {
      const damage = this.dice.rollDamage([
        {
          label: attack.damage_type ? `${attack.name} (${attack.damage_type})` : attack.name,
          notation: dmgText,
        },
      ]);
      this.showDamage(
        mode === 'damage' ? `🩸 ${label} DAMAGE` : `🐾 ${label}`,
        damage,
        'damage'
      );
      return;
    }

    this.rollToast.showMessage(
      `🐾 ${label}`,
      attack.notes || `${sourceName} uses ${attack.name}.`
    );
  }

  // ------------------------------------------------------------------ helpers //

  private damageParts(weapon: Weapon, crit: boolean): DamagePart[] {
    const weaponNotation = this.weaponNotation(weapon);
    const parts: DamagePart[] = [{ label: weapon.name, notation: weaponNotation }];

    // Extra dice from an effect are weapon damage dice, so a crit doubles them too.
    for (const effect of this.activeEffects(weapon)) {
      const notation = this.effectDamageNotation(effect);
      if (notation) {
        parts.push({ label: effect.label, notation, saveHalf: this.saveHalfInfo(weapon, effect) ?? undefined });
      }
    }

    for (const rider of this.activeRiders) {
      parts.push({ label: rider.name, notation: this.riderNotation(rider) });
    }

    // Brutal Critical adds weapon dice on top of the doubling, and is not itself doubled.
    if (crit && this.profile.extraCritDice > 0) {
      const sides = this.dice.parseNotation(weaponNotation)?.sides;
      if (sides) {
        parts.push({
          label: 'Brutal Critical',
          notation: `${this.profile.extraCritDice}d${sides}`,
          noCrit: true,
        });
      }
    }

    return parts;
  }

  private showDamage(
    title: string,
    damage: ReturnType<DiceService['rollDamage']>,
    rollType: 'damage' | 'class_action' = 'damage'
  ): void {
    // Most dice decide the fallback shape; diceSides gives each die its own
    // (a 2d6 + 6d8 crit shows d6s and d8s), in the same order as damage.rolls.
    const dominant = damage.parts.reduce(
      (best, part) => (part.numDice > (best?.numDice ?? 0) ? part : best),
      damage.parts[0]
    );

    this.rollToast.showRoll({
      diceSides: damage.parts.flatMap((part) => part.rolls.map(() => part.sides)),
      isCritHit: damage.crit,
      damageParts: damage.parts.map((part) => ({
        label: part.label,
        detail: this.dice.describePartDice(part),
        total: part.total,
        saveHalf: part.saveHalf,
      })),
      title,
      expression: damage.expression,
      raw: damage.rolls.reduce((sum, value) => sum + value, 0),
      rolls: damage.rolls.length > 0 ? damage.rolls : [0],
      sides: dominant?.sides || 6,
      modifier: damage.total - damage.rolls.reduce((sum, value) => sum + value, 0),
      total: damage.total,
      mode: 'normal',
      rollType,
    });
  }

  private attackBonus(weapon: Weapon): number {
    const situational = this.activeEffects(weapon).reduce((sum, e) => sum + (e.attack_bonus || 0), 0);
    if (weapon.is_custom) {
      return this.customAttackBonusWithoutEffects(weapon) + situational;
    }
    return this.getWeaponBreakdown(weapon).attack.total + situational;
  }

  isTopple(mastery: string): boolean {
    return (mastery || '').toLowerCase().trim() === 'topple';
  }

  getToppleDc(w?: any): number {
    const stats = this.char.stats || { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 };
    const strMod = abilityModifier(stats.STR ?? 10);
    const pb = this.char.proficiency_bonus || 2;

    const resolveWeaponMod = (weapon: any): number => {
      if (typeof weapon.ability_modifier === 'number') {
        return weapon.ability_modifier;
      }
      const statName = resolveWeaponStat(weapon, this.char);
      if (statName === 'NONE') return 0;
      const score = stats[statName as keyof typeof stats] ?? 10;
      return abilityModifier(score);
    };

    if (w) {
      return calculateToppleDc(resolveWeaponMod(w), pb);
    }

    const TOPPLE_WEAPON_NAMES = ['battleaxe', 'lance', 'maul', 'quarterstaff', 'trident'];
    const weapons = this.char.weapons || [];
    const toppleWeapons = weapons.filter((wpn: any) => {
      const name = (wpn.name || '').toLowerCase();
      return (
        (wpn.mastery || '').toLowerCase().trim() === 'topple' ||
        this.weaponProperties(wpn).some((p) => p.toLowerCase().includes('topple')) ||
        TOPPLE_WEAPON_NAMES.some((tw) => name.includes(tw))
      );
    });
    if (toppleWeapons.length > 0) {
      return Math.max(...toppleWeapons.map((wpn) => calculateToppleDc(resolveWeaponMod(wpn), pb)));
    }

    return calculateToppleDc(strMod, pb);
  }

  getMasteryTrigger(mastery: string): string | null {
    return getMasteryDefinition(mastery)?.trigger || null;
  }

  masteryTooltip(mastery: string, w?: any): string {
    const def = getMasteryDefinition(mastery);
    if (!def) return mastery;
    let text = `${def.name} [Trigger: ${def.trigger}]: ${def.summary} ${def.ruleText}`;
    if (this.isTopple(mastery)) {
      text += ` [DC ${this.getToppleDc(w)} CON Save]`;
    }
    return text;
  }

  // --- Currency & Wallet ---
  get currency() {
    return this.char.currency || { cp: 0, sp: 0, ep: 0, gp: 0, pp: 0 };
  }

  openCoinModal(coin: 'cp' | 'sp' | 'ep' | 'gp' | 'pp' = 'gp') {
    this.selectedCoin = coin;
    this.coinNumpadValue = '0';
    this.showCoinModal = true;
  }

  closeCoinModal() {
    this.showCoinModal = false;
  }

  appendCoinDigit(digit: string) {
    if (this.coinNumpadValue === '0') {
      this.coinNumpadValue = digit;
    } else if (this.coinNumpadValue.length < 6) {
      this.coinNumpadValue += digit;
    }
  }

  backspaceCoin() {
    if (this.coinNumpadValue.length <= 1) {
      this.coinNumpadValue = '0';
    } else {
      this.coinNumpadValue = this.coinNumpadValue.slice(0, -1);
    }
  }

  clearCoinNumpad() {
    this.coinNumpadValue = '0';
  }

  addCoinPill(amount: number) {
    const cur = parseInt(this.coinNumpadValue, 10) || 0;
    this.coinNumpadValue = String(cur + amount);
  }

  executeAddCoins() {
    const amt = parseInt(this.coinNumpadValue, 10) || 0;
    if (amt > 0) {
      if (!this.char.currency) {
        this.char.currency = { cp: 0, sp: 0, ep: 0, gp: 0, pp: 0 };
      }
      this.char.currency[this.selectedCoin] = (this.char.currency[this.selectedCoin] || 0) + amt;
      this.save.emit();
      this.rollToast.showMessage('💰 LOOT ADDED', `Added ${amt} ${this.selectedCoin.toUpperCase()} (Total: ${this.char.currency[this.selectedCoin]}).`);
    }
    this.closeCoinModal();
  }

  executeSpendCoins() {
    const amt = parseInt(this.coinNumpadValue, 10) || 0;
    if (amt > 0) {
      if (!this.char.currency) {
        this.char.currency = { cp: 0, sp: 0, ep: 0, gp: 0, pp: 0 };
      }
      const currentVal = this.char.currency[this.selectedCoin] || 0;
      if (amt > currentVal) {
        this.rollToast.showMessage('⚠️ INSUFFICIENT COINS', `You only have ${currentVal} ${this.selectedCoin.toUpperCase()}.`);
        return;
      }
      this.char.currency[this.selectedCoin] = currentVal - amt;
      this.save.emit();
      this.rollToast.showMessage('🪙 COINS SPENT', `Spent ${amt} ${this.selectedCoin.toUpperCase()} (Remaining: ${this.char.currency[this.selectedCoin]}).`);
    }
    this.closeCoinModal();
  }

  // --- Attunement & Equipment ---
  // Table rule: any number of items may be attuned, but only maxActiveAttunements attuned items can
  // be equipped at once (3 default, or 4/5/6 for Artificers via Magic Item Adept/Savant/Master).
  private equipmentMutated = false;

  get maxActiveAttunements(): number {
    return maxAttunementSlots(this.char);
  }

  /** Attuned items that are also equipped — the ones the limit applies to. */
  get attunedCount(): number {
    return (this.char.equipment || []).filter(item => !!item.attuned && !!item.equipped).length;
  }

  private showAttunementLimit(): void {
    this.rollToast.showMessage(
      '🔮 ATTUNEMENT LIMIT',
      `Only ${this.maxActiveAttunements} attuned items can be equipped at a time. Unequip one first.`
    );
  }

  private invalidateEquipmentDerivedCache(): void {
    this.equipmentMutated = true;
    if (!this.char) return;
    delete this.char.saving_throw_values;
    delete this.char.skills;
    delete this.char.passive_perception;
    delete this.char.initiative_advantage;
  }

  toggleAttuned(item: EquipmentItem) {
    // Attuning an equipped item makes it count; attuning one in the inventory doesn't.
    if (!item.attuned && item.equipped && this.attunedCount >= this.maxActiveAttunements) {
      this.showAttunementLimit();
      return;
    }
    item.attuned = !item.attuned;
    this.invalidateEquipmentDerivedCache();
    this.cdr.markForCheck();
    this.save.emit();
  }

  onToggleEquipped(item: EquipmentItem) {
    if (!item.equipped && item.attuned && this.attunedCount >= this.maxActiveAttunements) {
      this.showAttunementLimit();
      return;
    }
    this.equipmentMutated = true;
    this.cdr.markForCheck();
    this.toggleEquipped.emit(item);
  }

  // --- Equipment list view (presentation only; rows keep their original index) ---
  equipmentFilter: EquipmentFilter = 'all';
  readonly equipmentFilters: { id: EquipmentFilter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'equipped', label: 'Equipped' },
    { id: 'attuned', label: 'Attuned' },
    { id: 'inventory', label: 'Inventory' },
  ];

  private matchesFilter(item: EquipmentItem, filter: EquipmentFilter): boolean {
    switch (filter) {
      case 'equipped':
        return !!item.equipped;
      case 'attuned':
        return !!item.attuned;
      case 'inventory':
        return !item.equipped;
      default:
        return true;
    }
  }

  equipmentCount(filter: EquipmentFilter): number {
    return (this.char.equipment || []).filter((item) => this.matchesFilter(item, filter)).length;
  }

  /**
   * "All" shows Equipped first, then the rest of the pack; other filters are a
   * single untitled group. `index` is the item's position in char.equipment, which
   * delete still relies on.
   */
  get equipmentGroups(): { title: string | null; rows: { item: EquipmentItem; index: number }[] }[] {
    const rows = (this.char.equipment || []).map((item, index) => ({ item, index }));
    if (this.equipmentFilter !== 'all') {
      return [{ title: null, rows: rows.filter((r) => this.matchesFilter(r.item, this.equipmentFilter)) }];
    }
    return [
      { title: 'Equipped', rows: rows.filter((r) => r.item.equipped) },
      { title: 'Inventory', rows: rows.filter((r) => !r.item.equipped) },
    ].filter((group) => group.rows.length > 0);
  }

  /**
   * AC from an item the rules catalog doesn't know (homebrew, custom magic items).
   * Below 10 it's a bonus (+2), 10 and up it's the armor's base AC; the server
   * recalculates Armor Class on save.
   */
  private static isSaveModifierKey(raw: string | undefined): boolean {
    const up = String(raw || '')
      .trim()
      .toUpperCase();
    return up === 'SAVES' || up === 'SAVE';
  }

  /** Total saving-throw bonus stored in `mod1`/`mod2` (`SAVES`). */
  itemSaveBonus(item: EquipmentItem): number {
    let total = 0;
    if (CombatPanelComponent.isSaveModifierKey(item.mod1)) {
      total += Math.trunc(Number(item.val1 ?? 0) || 0);
    }
    if (CombatPanelComponent.isSaveModifierKey(item.mod2)) {
      total += Math.trunc(Number(item.val2 ?? 0) || 0);
    }
    return total;
  }

  /** Effective flat saving-throw bonus shown in read-only inventory badges (explicit `mod1`/`mod2` or catalog default). */
  displayedItemSaveBonus(item: EquipmentItem): number {
    return this.itemSaveBonus(item) || catalogDefaultSaveBonus(item.name);
  }

  /** "+1 AC …" in an item's notes, when the item has no AC of its own yet. */
  acHintFromNotes(item: EquipmentItem): number | null {
    if (item.ac_bonus) return null;
    const match = /\+\s*(\d)\s*AC\b/i.exec(item.description || '');
    return match ? Number(match[1]) : null;
  }

  /** "+1 saving throws" / "+1 AC and saving throws" in an item's notes, when no Saves bonus is set yet. */
  saveHintFromNotes(item: EquipmentItem): number | null {
    if (this.displayedItemSaveBonus(item)) return null;
    const notes = item.description || '';
    const directMatch = /\+\s*(\d)\s*(?:to\s+)?(?:all\s+)?sav(?:ing\s+throws?|es)\b(?!\s*DC)/i.exec(notes);
    if (directMatch) return Number(directMatch[1]);
    const combinedMatch = /\+\s*(\d)\s*AC\b[^.\n,;]*?(?:and|&|\/)\s*(?:to\s+)?(?:all\s+)?sav(?:ing\s+throws?|es)\b(?!\s*DC)/i.exec(notes);
    return combinedMatch ? Number(combinedMatch[1]) : null;
  }

  onItemNameChange(item?: EquipmentItem): void {
    if (item) {
      delete item.resolved_weight_lb;
    }
    this.invalidateEquipmentDerivedCache();
    this.cdr.markForCheck();
    this.save.emit();
  }

  onItemAcChange(item: EquipmentItem, value: string | number | null) {
    item.ac_bonus = Math.max(0, Math.trunc(Number(value) || 0));
    this.save.emit();
  }

  onItemSaveChange(
    item: EquipmentItem,
    value: string | number | null,
    inputEl?: HTMLInputElement | null
  ) {
    const val = Math.max(0, Math.trunc(Number(value) || 0));
    const m1Save = CombatPanelComponent.isSaveModifierKey(item.mod1);
    const m2Save = CombatPanelComponent.isSaveModifierKey(item.mod2);
    const m1Empty = !item.mod1 || item.mod1.trim().toUpperCase() === 'NONE';
    const m2Empty = !item.mod2 || item.mod2.trim().toUpperCase() === 'NONE';

    if (val === 0) {
      if (m1Save) {
        item.mod1 = 'None';
        item.val1 = 0;
      }
      if (m2Save) {
        item.mod2 = 'None';
        item.val2 = 0;
      }
    } else if (m1Save) {
      item.mod1 = 'SAVES';
      item.val1 = val;
      if (m2Save) {
        item.mod2 = 'None';
        item.val2 = 0;
      }
    } else if (m2Save) {
      item.mod2 = 'SAVES';
      item.val2 = val;
    } else if (m1Empty) {
      item.mod1 = 'SAVES';
      item.val1 = val;
    } else if (m2Empty) {
      item.mod2 = 'SAVES';
      item.val2 = val;
    } else {
      if (inputEl) {
        const current = this.itemSaveBonus(item);
        inputEl.value = current ? String(current) : '';
      }
      this.rollToast.showMessage(
        '⚠️ MODIFIER SLOTS FULL',
        'Both modifier slots on this item are already in use; clear a modifier before adding a save bonus.'
      );
      return;
    }

    if (this.char?.saving_throw_values) {
      delete this.char.saving_throw_values;
    }
    this.save.emit();
  }

  adjustQuantity(item: EquipmentItem, delta: number, event: Event) {
    event.stopPropagation();
    const currentQty = item.quantity ?? 1;
    const newQty = Math.max(0, currentQty + delta);
    item.quantity = newQty;
    this.char.equipment = [...(this.char.equipment || [])];
    this.cdr.markForCheck();
    this.save.emit();
  }

  // --- Carrying Capacity & Consumables (#262) ---
  get encumbrance(): EncumbranceSummary {
    return computeEncumbranceSummary(this.char);
  }

  encumbranceTone(): 'accent' | 'danger' | 'success' | 'muted' {
    switch (this.encumbrance.status) {
      case 'over_capacity':
      case 'heavily_encumbered':
        return 'danger';
      case 'encumbered':
        return 'accent';
      default:
        return this.encumbrance.totalWeightLb > 0 ? 'success' : 'muted';
    }
  }

  encumbranceBarClass(): string {
    switch (this.encumbrance.status) {
      case 'over_capacity':
      case 'heavily_encumbered':
        return 'bg-red';
      case 'encumbered':
        return 'bg-accent';
      default:
        return 'bg-emerald';
    }
  }

  encumbranceStatusLabel(): string {
    switch (this.encumbrance.status) {
      case 'over_capacity':
        return 'Over Capacity';
      case 'heavily_encumbered':
        return 'Heavy Load (10× STR)';
      case 'encumbered':
        return 'Encumbered (5× STR)';
      default:
        return 'Normal';
    }
  }

  itemUnitWeightLb(item: EquipmentItem): number {
    return effectiveItemUnitWeightLb(item);
  }

  itemTotalWeightLb(item: EquipmentItem): number {
    if (item.weight_ignored) return 0;
    const qty = item.quantity !== undefined && item.quantity !== null ? Math.max(0, Math.trunc(item.quantity)) : 1;
    return Math.round(effectiveItemUnitWeightLb(item) * qty * 10) / 10;
  }

  onItemWeightChange(item: EquipmentItem, raw: unknown): void {
    item.weight =
      raw === '' || raw === null || raw === undefined ? null : Math.max(0, Number(raw) || 0);
    if (item.weight === null) {
      delete item.resolved_weight_lb;
    }
    this.char.equipment = [...(this.char.equipment || [])];
    this.cdr.markForCheck();
    this.save.emit();
  }

  toggleItemWeightIgnored(item: EquipmentItem, event?: Event): void {
    event?.stopPropagation();
    item.weight_ignored = !item.weight_ignored;
    this.char.equipment = [...(this.char.equipment || [])];
    this.cdr.markForCheck();
    this.save.emit();
  }

  utilityConsumable(item: EquipmentItem): UtilityConsumableAction | null {
    return classifyUtilityConsumable(item);
  }

  itemRemainingUses(item: EquipmentItem): { current: number; max: number } | null {
    const action = this.utilityConsumable(item);
    if (action?.kind !== 'charges') return null;
    const max = item.uses_max ?? action.maxUses ?? 10;
    const current = item.uses_current ?? max;
    return { current, max };
  }

  useItemConsumable(item: EquipmentItem, event: Event): void {
    event.stopPropagation();
    const action = this.utilityConsumable(item);
    if (!action) return;
    this.useConsumable.emit({ item, action });
  }

  /** "Potion of Healing", "Greater Healing Potion 4d4 + 4", "superior healing potion"… */
  isHealingPotion(item: EquipmentItem): boolean {
    const name = (item.name || '').toLowerCase();
    return name.includes('potion') && name.includes('healing');
  }

  drinkPotion(item: EquipmentItem, event: Event) {
    event.stopPropagation();
    const name = (item.name || '').toLowerCase();

    // Dice written on the sheet win ("Superior healing Potion 8d4 + 8").
    const written = /(\d+d\d+)\s*(?:\+\s*(\d+))?/.exec(name);
    if (written) {
      this.consumePotion.emit({ item, dice: written[1], bonus: Number(written[2] ?? 0), name: item.name });
      return;
    }

    let dice = '2d4';
    let bonus = 2;
    if (name.includes('supreme')) {
      dice = '10d4';
      bonus = 20;
    } else if (name.includes('superior')) {
      dice = '8d4';
      bonus = 8;
    } else if (name.includes('greater')) {
      dice = '4d4';
      bonus = 4;
    }

    this.consumePotion.emit({ item, dice, bonus, name: item.name });
  }

  // --- Mobile Companion Helpers & Inspectors ---
  get inspectedWeapon(): Weapon | null {
    const idx = this.inspectedWeaponIndex();
    if (idx === null || !this.char?.weapons || idx < 0 || idx >= this.char.weapons.length) {
      return null;
    }
    return this.char.weapons[idx];
  }

  openWeaponInspector(index: number): void {
    this.showWeaponConfigInSheet.set(false);
    this.inspectedWeaponIndex.set(index);
  }

  closeWeaponInspector(): void {
    this.inspectedWeaponIndex.set(null);
    this.showWeaponConfigInSheet.set(false);
  }

  get inspectedItem(): EquipmentItem | null {
    const idx = this.inspectedItemIndex();
    if (idx === null || !this.char?.equipment || idx < 0 || idx >= this.char.equipment.length) {
      return null;
    }
    return this.char.equipment[idx];
  }

  openItemInspector(index: number): void {
    this.inspectedItemIndex.set(index);
  }

  closeItemInspector(): void {
    this.inspectedItemIndex.set(null);
  }

  openFeatureInspector(feature: FeatureTrait): void {
    this.inspectedFeature.set(feature);
  }

  closeFeatureInspector(): void {
    this.inspectedFeature.set(null);
  }

  weaponMasteryName(weapon: Weapon): string | null {
    const explicit = String((weapon as any).mastery || '').trim();
    if (explicit) return explicit;
    const props = this.weaponProperties(weapon);
    for (const mastery of KNOWN_MASTERIES) {
      if (props.some((p) => p.toLowerCase().includes(mastery.toLowerCase()))) {
        return mastery;
      }
    }
    return null;
  }

  weaponMetaSummary(weapon: Weapon): string {
    const parts: string[] = [];
    const dmgType = this.weaponDamageType(weapon);
    if (dmgType) parts.push(dmgType);
    if (weapon.range) parts.push(weapon.range);
    const props = this.weaponProperties(weapon);
    if (props.length > 0) parts.push(props.slice(0, 3).join(', '));
    return parts.join(' · ');
  }

  get classResources(): ClassResource[] {
    return this.char?.class_resources ?? [];
  }

  resourcePipIndices(max: number): number[] {
    return Array.from({ length: Math.max(0, max) }, (_, idx) => idx + 1);
  }

  onResourcePipClick(res: ClassResource, pipIndex: number, event: Event): void {
    event.stopPropagation();
    this.haptics.lightTap();
    const nextCurrent = pipIndex === res.current ? pipIndex - 1 : pipIndex;
    this.char.class_resources = setClassResourceCurrent(this.char.class_resources, res, nextCurrent);
    this.save.emit();
    this.cdr.markForCheck();
  }

  adjustClassResource(res: ClassResource, delta: number, event: Event): void {
    event.stopPropagation();
    this.haptics.lightTap();
    const nextCurrent = Math.max(0, Math.min(res.max, (res.current ?? 0) + delta));
    if (nextCurrent === res.current) return;
    this.char.class_resources = setClassResourceCurrent(this.char.class_resources, res, nextCurrent);
    this.save.emit();
    this.cdr.markForCheck();
  }

  get resourceRulesMax(): number {
    return resourceRulesMax(this.editingResource);
  }

  get resourceEditedMax(): number {
    return resourceEditedMax(this.editingResource, this.newResourceMax, this.newResourceBonus);
  }

  openAddResourceModal(): void {
    this.editingResource = null;
    this.newResourceName = '';
    this.newResourceMax = 3;
    this.newResourceRecharge = 'long';
    this.showMobileResourceModal.set(true);
  }

  openEditResourceModal(index: number, event: Event): void {
    event.stopPropagation();
    const res = this.classResources[index];
    if (!res) return;
    this.editingResource = res;
    this.newResourceName = res.name;
    this.newResourceMax = res.max;
    this.newResourceBonus = res.bonus ?? 0;
    this.newResourceCurrent = res.current;
    this.newResourceRecharge = res.recharge;
    this.showMobileResourceModal.set(true);
  }

  closeResourceModal(): void {
    this.editingResource = null;
    this.showMobileResourceModal.set(false);
  }

  confirmMobileResource(): void {
    const next = upsertClassResourceList(this.char.class_resources, this.editingResource, {
      name: this.newResourceName,
      max: this.newResourceMax,
      recharge: this.newResourceRecharge,
      current: this.newResourceCurrent,
      bonus: this.newResourceBonus,
    });
    if (!next) return;
    this.char.class_resources = next;
    this.saveImmediate.emit();
    this.closeResourceModal();
    this.cdr.markForCheck();
  }

  deleteMobileResource(index: number, event: Event): void {
    event.stopPropagation();
    if (!this.char.class_resources) return;
    this.char.class_resources = removeClassResourceAt(this.char.class_resources, index);
    this.saveImmediate.emit();
    this.cdr.markForCheck();
  }

  get features(): FeatureTrait[] {
    const raw = this.char?.features_traits ?? [];
    return raw.filter((f) => {
      const name = (f.name || '').trim().toLowerCase();
      const desc = (f.description || '').trim().toLowerCase();
      if (name === 'roll' || name === 'average' || name === 'manual') return false;
      if (desc.includes('selected for level_up_class') || desc.includes('selected for hp_method')) return false;
      return true;
    });
  }

  classifyFeatureSource(feature: FeatureTrait): 'class' | 'subclass' | 'species' | 'feat' | 'other' {
    const src = (feature.source || '').trim().toLowerCase();
    const subclass = (this.char?.subclass || '').trim().toLowerCase();
    const race = (this.char?.race || '').trim().toLowerCase();
    const charClass = (this.char?.char_class || '').trim().toLowerCase();
    const classNames = (this.char?.classes || []).map((c) => (c.class_name || '').trim().toLowerCase()).filter(Boolean);
    const subclassNames = (this.char?.classes || []).map((c) => (c.subclass || '').trim().toLowerCase()).filter(Boolean);

    if (src.includes('feat') || src.includes('origin')) return 'feat';
    if (src.includes('subclass') || (subclass && src.includes(subclass)) || subclassNames.some((s) => src.includes(s))) {
      return 'subclass';
    }
    if (
      src.includes('species') ||
      src.includes('race') ||
      src.includes('racial') ||
      src.includes('lineage') ||
      src.includes('ancestry') ||
      (race && src.includes(race))
    ) {
      return 'species';
    }
    if (src.includes('class') || (charClass && src.includes(charClass)) || classNames.some((c) => src.includes(c))) {
      return 'class';
    }
    return 'other';
  }

  get filteredMobileFeatures(): FeatureTrait[] {
    const filter = this.mobileFeatureFilter();
    if (filter === 'all') return this.features;
    return this.features.filter((f) => this.classifyFeatureSource(f) === filter);
  }

  featureFilterCount(filter: MobileFeatureFilter): number {
    if (filter === 'all') return this.features.length;
    return this.features.filter((f) => this.classifyFeatureSource(f) === filter).length;
  }
}
