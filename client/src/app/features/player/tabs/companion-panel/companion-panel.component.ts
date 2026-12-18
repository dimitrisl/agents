import { CommonModule } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  EventEmitter,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  CharacterSchema,
  Companion,
  CompanionAttack,
  CompanionKind,
  OfficialSidekickDoc,
  SidekickClass,
  SidekickRole,
  WildShapeState,
} from '../../../../core/models/character.model';
import {
  activateWildShape,
  BeastPreset,
  buildCompanionTemplates,
  canWildShapeFly,
  canWildShapeSwim,
  computeSidekickState,
  inferHitDieFromSize,
  instantiateCompanionFromBeast,
  instantiateCompanionFromTemplate,
  is2024Edition,
  isBeastEligibleForWildShape,
  isCompanionAttackRoll,
  isDruid,
  isMoonDruid,
  normalizeStatBlock,
  promoteCreatureToSidekick,
  revertWildShape,
  SIDEKICK_STARTER_PRESETS,
  SidekickStarterPreset,
  stripSidekickMetadata,
  toggleSidekickSpellSlot,
  wildShapeMaxCr,
} from '../../../../core/rules';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeEmptyStateComponent,
  ForgeIconComponent,
  ForgeInputDirective,
  ForgeModalComponent,
  ForgeSelectDirective,
  ForgeSpinnerComponent,
  ForgeTab,
  ForgeTabsComponent,
  ForgeTextareaDirective,
  ForgeToggleComponent,
} from '../../../../shared/ui';

type AddCompanionMode = 'templates' | 'sidekicks' | 'bestiary' | 'custom';

export interface CompanionRollRequest {
  sourceName: string;
  attack: CompanionAttack;
  mode: 'attack' | 'damage' | 'effect';
}

@Component({
  selector: 'app-companion-panel',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ForgeBadgeComponent,
    ForgeButtonDirective,
    ForgeEmptyStateComponent,
    ForgeIconComponent,
    ForgeInputDirective,
    ForgeModalComponent,
    ForgeSelectDirective,
    ForgeSpinnerComponent,
    ForgeTabsComponent,
    ForgeTextareaDirective,
    ForgeToggleComponent,
  ],
  templateUrl: './companion-panel.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0' },
})
export class CompanionPanelComponent implements OnChanges {
  @Input({ required: true }) char!: CharacterSchema;
  @Input() compactMobile = false;
  @Input() beastsLoading = false;
  @Input() bestiaryLoading = false;
  @Input() companionCatalogLoading = false;
  @Input() exportingPdfKey: string | null = null;
  @Input() wildShapeBeasts: BeastPreset[] = [];
  @Input() bestiaryCreatures: BeastPreset[] = [];
  @Input() sidekickCatalog: OfficialSidekickDoc[] = [];
  @Input() dbCompanionTemplates: Companion[] = [];

  @Output() requestBeasts = new EventEmitter<void>();
  @Output() requestBestiary = new EventEmitter<void>();
  @Output() requestSidekickCatalog = new EventEmitter<void>();
  @Output() charPatch = new EventEmitter<Partial<CharacterSchema>>();
  @Output() charPatchDebounced = new EventEmitter<Partial<CharacterSchema>>();
  @Output() deleteCompanion = new EventEmitter<Companion>();
  @Output() rollCompanionAttack = new EventEmitter<CompanionRollRequest>();
  @Output() applyHeroDamage = new EventEmitter<number>();
  @Output() exportCompanionPdf = new EventEmitter<Companion>();
  @Output() exportWildShapePdf = new EventEmitter<void>();

  sectionExpanded = signal(true);
  showWildShapeModal = signal(false);
  showAddModal = signal(false);
  addMode = signal<AddCompanionMode>('templates');
  editingCompanionId = signal<string | null>(null);
  editingHasTemplate = signal(false);

  beastSearch = '';
  bestiarySearch = '';
  sidekickBestiarySearch = '';
  wildShapeDamageInput = 5;

  // Sidekick Builder state (zero CR limit)
  readonly starterSidekicks: SidekickStarterPreset[] = SIDEKICK_STARTER_PRESETS;
  readonly sidekickHitDieOptions = [4, 6, 8, 10, 12, 20];
  skSourceMode: 'starter' | 'bestiary' = 'starter';
  selectedStarterId = 'starter_guard';
  selectedSidekickBeast: BeastPreset | null = null;
  skClass: SidekickClass = 'warrior';
  skRole: SidekickRole = 'attacker';
  skAutoScale = true;
  skLevel = 1;
  skHitDie = 8;
  skCustomName = '';

  // Custom / Edit companion draft
  draftName = '';
  draftKind: CompanionKind = 'custom';
  draftAutoScale = false;
  draftSidekickClass: SidekickClass = 'warrior';
  draftSidekickRole: SidekickRole = 'attacker';
  draftSidekickLevel = 1;
  draftHitDie = 8;
  draftCreatureType = 'Beast';
  draftSize = 'Medium';
  draftAc = 13;
  draftHpMax = 15;
  draftSpeed = '30 ft.';
  draftAttackName = 'Strike';
  draftAttackKind: 'attack' | 'save' | 'utility' = 'attack';
  draftAttackBonus = 4;
  draftAttackDamage = '1d6+2';
  draftAttackType = 'slashing';
  draftNotes = '';

  private lastHeroId: string | undefined;

  readonly addModeTabs: ForgeTab[] = [
    { id: 'templates', label: 'Class Templates' },
    { id: 'sidekicks', label: 'Sidekicks' },
    { id: 'bestiary', label: 'Bestiary' },
    { id: 'custom', label: 'Custom' },
  ];

  readonly kindOptions: { value: CompanionKind; label: string }[] = [
    { value: 'sidekick', label: 'Sidekick (Warrior / Expert / Spellcaster)' },
    { value: 'familiar', label: 'Familiar' },
    { value: 'primal_companion', label: 'Primal Companion' },
    { value: 'steel_defender', label: 'Steel Defender' },
    { value: 'eldritch_cannon', label: 'Eldritch Cannon' },
    { value: 'drake_companion', label: 'Drake Companion' },
    { value: 'steed', label: 'Bonded Steed' },
    { value: 'summon', label: 'Summon' },
    { value: 'custom', label: 'Custom Ally' },
  ];

  readonly sidekickClassOptions: { value: SidekickClass; label: string }[] = [
    { value: 'warrior', label: 'Warrior (Martial)' },
    { value: 'expert', label: 'Expert (Utility / Skill)' },
    { value: 'spellcaster', label: 'Spellcaster (Half-Caster)' },
  ];

  readonly attackKindOptions: { value: 'attack' | 'save' | 'utility'; label: string }[] = [
    { value: 'attack', label: 'Attack Roll' },
    { value: 'save', label: 'Saving Throw' },
    { value: 'utility', label: 'Utility / Effect' },
  ];

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['char']) {
      const prevChar = changes['char'].previousValue as CharacterSchema | undefined;
      const prevId = prevChar?.char_id || prevChar?.char_name || this.lastHeroId;
      const nextId = this.char?.char_id || this.char?.char_name;
      if (prevId !== undefined && nextId !== prevId) {
        this.showWildShapeModal.set(false);
        this.showAddModal.set(false);
        this.editingCompanionId.set(null);
        this.editingHasTemplate.set(false);
        this.beastSearch = '';
        this.bestiarySearch = '';
        this.sidekickBestiarySearch = '';
        this.selectedSidekickBeast = null;
      }
      this.lastHeroId = nextId;
    }
  }

  get isDruidHero(): boolean {
    return isDruid(this.char) || !!this.char?.wild_shape?.active;
  }

  get activeWildShape(): WildShapeState | null {
    return this.char?.wild_shape?.active ? this.char.wild_shape : null;
  }

  get is2024(): boolean {
    return is2024Edition(this.char);
  }

  get isMoon(): boolean {
    return isMoonDruid(this.char);
  }

  get maxWildShapeCrLabel(): string {
    const maxCr = wildShapeMaxCr(this.char);
    if (maxCr < 0) return 'N/A';
    if (maxCr === 0.25) return '1/4';
    if (maxCr === 0.5) return '1/2';
    return String(maxCr);
  }

  get canSwim(): boolean {
    return canWildShapeSwim(this.char);
  }

  get canFly(): boolean {
    return canWildShapeFly(this.char);
  }

  get wildShapeUsesRemaining(): number {
    const pool = (this.char?.class_resources || []).find((r) =>
      r.name.toLowerCase().includes('wild shape')
    );
    return pool ? pool.current : 0;
  }

  get wildShapeUsesMax(): number {
    const pool = (this.char?.class_resources || []).find((r) =>
      r.name.toLowerCase().includes('wild shape')
    );
    return pool ? pool.max : 0;
  }

  get companions(): Companion[] {
    return this.char?.companions || [];
  }

  get templates(): Companion[] {
    if (this.dbCompanionTemplates && this.dbCompanionTemplates.length > 0) {
      return this.dbCompanionTemplates;
    }
    return this.char ? buildCompanionTemplates(this.char) : [];
  }

  get filteredWildShapeBeasts(): BeastPreset[] {
    const q = this.beastSearch.trim().toLowerCase();
    return (this.wildShapeBeasts || []).filter((b) => {
      if (!isBeastEligibleForWildShape(this.char, b)) return false;
      if (!q) return true;
      return (
        b.name.toLowerCase().includes(q) ||
        String(b.cr || '').toLowerCase().includes(q) ||
        String(b.speed || '').toLowerCase().includes(q)
      );
    });
  }

  get filteredBestiaryCreatures(): BeastPreset[] {
    const q = this.bestiarySearch.trim().toLowerCase();
    const list = this.bestiaryCreatures || [];
    return list
      .filter((m) => {
        if (!q) return true;
        return (
          m.name.toLowerCase().includes(q) ||
          String(m.type || '').toLowerCase().includes(q) ||
          String(m.cr || '').toLowerCase().includes(q)
        );
      })
      .slice(0, 40);
  }

  get filteredSidekickBestiaryCreatures(): BeastPreset[] {
    const q = this.sidekickBestiarySearch.trim().toLowerCase();
    const list = this.bestiaryCreatures || [];
    return list
      .filter((m) => {
        if (!q) return true;
        return (
          m.name.toLowerCase().includes(q) ||
          String(m.type || '').toLowerCase().includes(q) ||
          String(m.cr || '').toLowerCase().includes(q)
        );
      })
      .slice(0, 40);
  }

  sidekickRoleOptions(skClass: SidekickClass): { value: string; label: string }[] {
    if (skClass === 'warrior') {
      return [
        { value: 'attacker', label: 'Attacker (+2 Hit)' },
        { value: 'defender', label: 'Defender (Protect Ally)' },
      ];
    }
    if (skClass === 'spellcaster') {
      return [
        { value: 'mage', label: 'Mage (Wizard · INT)' },
        { value: 'healer', label: 'Healer (Cleric/Druid · WIS)' },
        { value: 'prodigy', label: 'Prodigy (Bard/Warlock · CHA)' },
      ];
    }
    return [];
  }

  sidekickClassSummary(skClass: SidekickClass): string {
    const catalogDoc = (this.sidekickCatalog || []).find((d) => d.sidekick_class === skClass);
    if (catalogDoc?.summary) return catalogDoc.summary;
    if (skClass === 'warrior') return 'Frontline martial scaling in attacks, critical range, Extra Attack, and AC (no CR cap).';
    if (skClass === 'expert') return 'Bonus-action Help specialist with Expertise, Evasion, and Reliable Talent (no CR cap).';
    return 'Half-caster scaling spell slots up to 5th level, cantrips, and Spell Save DC (no CR cap).';
  }

  isAttackAction(atk: CompanionAttack): boolean {
    return isCompanionAttackRoll(atk);
  }

  hasDamageFormula(atk: CompanionAttack): boolean {
    const d = (atk.damage || '').trim();
    return !!d && d !== '0';
  }

  openWildShapePicker(): void {
    this.beastSearch = '';
    this.showWildShapeModal.set(true);
    if (!this.wildShapeBeasts.length) {
      this.requestBeasts.emit();
    }
  }

  selectWildShapeBeast(beast: BeastPreset): void {
    const next = activateWildShape(this.char, beast, true);
    this.charPatch.emit({
      wild_shape: next.wild_shape,
      class_resources: next.class_resources,
      hp_temp: next.hp_temp,
    });
    this.showWildShapeModal.set(false);
  }

  onRevertWildShape(): void {
    const next = revertWildShape(this.char);
    this.charPatch.emit({ wild_shape: next.wild_shape });
  }

  adjustWildShapeHp(delta: number): void {
    const ws = this.char?.wild_shape;
    if (!ws?.active) return;
    if (delta < 0) {
      this.applyHeroDamage.emit(Math.abs(delta));
      return;
    }
    if (ws.edition_mode === '2014') {
      const nextHp = Math.min(ws.beast_hp_max, Math.max(0, ws.beast_hp_current + delta));
      this.charPatchDebounced.emit({
        wild_shape: { ...ws, beast_hp_current: nextHp },
      });
    }
  }

  submitWildShapeDamage(): void {
    const dmg = Math.max(0, Math.floor(Number(this.wildShapeDamageInput) || 0));
    if (dmg > 0) {
      this.applyHeroDamage.emit(dmg);
    }
  }

  openAddCompanionModal(): void {
    this.editingCompanionId.set(null);
    this.editingHasTemplate.set(false);
    this.addMode.set('templates');
    this.bestiarySearch = '';
    this.sidekickBestiarySearch = '';
    this.selectedSidekickBeast = null;
    this.skSourceMode = 'starter';
    this.skAutoScale = true;
    this.skLevel = Math.max(1, Math.min(20, this.char?.char_level || 1));
    this.skCustomName = '';
    this.resetCustomDraft();
    this.showAddModal.set(true);
    if (!this.sidekickCatalog.length && !this.companionCatalogLoading) {
      this.requestSidekickCatalog.emit();
    }
  }

  onAddTabChange(tabId: string): void {
    const mode = tabId as AddCompanionMode;
    this.addMode.set(mode);
    if (mode === 'bestiary' && !this.bestiaryCreatures.length) {
      this.requestBestiary.emit();
    }
    if ((mode === 'sidekicks' || mode === 'templates') && !this.sidekickCatalog.length && !this.companionCatalogLoading) {
      this.requestSidekickCatalog.emit();
    }
    if (mode === 'sidekicks' && this.skSourceMode === 'bestiary' && !this.bestiaryCreatures.length) {
      this.requestBestiary.emit();
    }
  }

  selectSidekickBeast(beast: BeastPreset): void {
    this.selectedSidekickBeast = beast;
    this.skHitDie = inferHitDieFromSize(beast.size);
  }

  setSidekickSourceMode(mode: 'starter' | 'bestiary'): void {
    this.skSourceMode = mode;
    if (mode === 'bestiary' && !this.bestiaryCreatures.length) {
      this.requestBestiary.emit();
    }
  }

  selectSidekickClass(skClass: SidekickClass, isDraft = false): void {
    const defaultRole = skClass === 'warrior' ? 'attacker' : skClass === 'spellcaster' ? 'mage' : '';
    if (isDraft) {
      this.draftSidekickClass = skClass;
      this.draftSidekickRole = defaultRole;
    } else {
      this.skClass = skClass;
      this.skRole = defaultRole;
    }
  }

  selectStarterSidekick(preset: SidekickStarterPreset): void {
    this.selectedStarterId = preset.id;
    this.skClass = preset.defaultClass;
    this.skRole = preset.defaultRole || '';
    this.skHitDie = inferHitDieFromSize(preset.creature.size);
  }

  promoteBeastFromBestiary(beast: BeastPreset): void {
    this.skSourceMode = 'bestiary';
    this.selectedSidekickBeast = beast;
    this.skHitDie = inferHitDieFromSize(beast.size);
    this.skCustomName = '';
    this.addMode.set('sidekicks');
    if (!this.sidekickCatalog.length && !this.companionCatalogLoading) {
      this.requestSidekickCatalog.emit();
    }
  }

  promoteExistingToSidekick(comp: Companion): void {
    this.openEditCompanion(comp);
    this.draftKind = 'sidekick';
    this.draftAutoScale = true;
    this.draftSidekickClass = comp.sidekick_class || 'warrior';
    this.draftSidekickRole =
      comp.sidekick_subclass || (this.draftSidekickClass === 'spellcaster' ? 'mage' : 'attacker');
    this.draftSidekickLevel = comp.sidekick_level || Math.max(1, Math.min(20, this.char?.char_level || 1));
    this.draftHitDie = comp.hit_die || inferHitDieFromSize(comp.size);
    if (!this.sidekickCatalog.length && !this.companionCatalogLoading) {
      this.requestSidekickCatalog.emit();
    }
  }

  createSidekickFromBuilder(): void {
    const starter =
      this.starterSidekicks.find((s) => s.id === this.selectedStarterId) ||
      this.starterSidekicks[0];
    const baseCreature =
      this.skSourceMode === 'bestiary' && this.selectedSidekickBeast
        ? this.selectedSidekickBeast
        : starter.creature;
    const customName = this.skCustomName.trim();
    const namedCreature = customName ? { ...baseCreature, name: customName } : baseCreature;

    const created = promoteCreatureToSidekick(
      namedCreature,
      {
        sidekickClass: this.skClass,
        sidekickSubclass: this.skClass === 'expert' ? null : this.skRole || null,
        autoScale: this.skAutoScale,
        sidekickLevel: this.skLevel,
        hitDie: this.skHitDie,
      },
      this.char,
      this.sidekickCatalog
    );
    this.charPatch.emit({ companions: [...this.companions, created] });
    this.showAddModal.set(false);
  }

  adjustSidekickLevel(comp: Companion, delta: number): void {
    if (comp.kind !== 'sidekick') return;
    const curr = comp.sidekick_level || this.char?.char_level || 1;
    const nextLvl = Math.max(1, Math.min(20, curr + delta));
    if (nextLvl === curr) return;
    const updated = computeSidekickState(
      { ...comp, auto_scale: false, sidekick_level: nextLvl },
      this.char,
      undefined,
      this.sidekickCatalog
    );
    const next = this.companions.map((c) => (c.id === comp.id ? updated : c));
    this.charPatch.emit({ companions: next });
  }

  toggleSidekickSlot(comp: Companion, levelKey: string, pipIndex: number): void {
    const currentUsed = comp.spell_slots?.[levelKey]?.used || 0;
    const nextUsed = pipIndex < currentUsed ? pipIndex : pipIndex + 1;
    const updated = toggleSidekickSpellSlot(comp, levelKey, nextUsed);
    const next = this.companions.map((c) => (c.id === comp.id ? updated : c));
    this.charPatchDebounced.emit({ companions: next });
  }

  sidekickSlotEntries(
    comp: Companion
  ): Array<{
    level: string;
    label: string;
    max: number;
    used: number;
    pips: Array<{ index: number; isUsed: boolean }>;
  }> {
    const slots = comp.spell_slots || {};
    return Object.keys(slots)
      .sort((a, b) => Number(a) - Number(b))
      .map((lvl) => {
        const entry = slots[lvl];
        const max = Math.max(0, Number(entry?.max || 0));
        const used = Math.max(0, Math.min(max, Number(entry?.used || 0)));
        const n = Number(lvl);
        const suffix = n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`;
        return {
          level: lvl,
          label: suffix,
          max,
          used,
          pips: Array.from({ length: max }, (_, i) => ({ index: i, isUsed: i < used })),
        };
      });
  }

  addFromTemplate(tpl: Companion): void {
    const created = instantiateCompanionFromTemplate(tpl);
    this.charPatch.emit({ companions: [...this.companions, created] });
    this.showAddModal.set(false);
  }

  addFromBestiary(beast: BeastPreset): void {
    const created = instantiateCompanionFromBeast(beast);
    this.charPatch.emit({ companions: [...this.companions, created] });
    this.showAddModal.set(false);
  }

  openEditCompanion(comp: Companion): void {
    this.editingCompanionId.set(comp.id);
    this.editingHasTemplate.set(!!comp.template_id);
    this.addMode.set('custom');
    this.draftName = comp.name;
    this.draftKind = comp.kind;
    this.draftAutoScale = !!comp.auto_scale;
    this.draftSidekickClass = comp.sidekick_class || 'warrior';
    this.draftSidekickRole =
      comp.sidekick_subclass ||
      (this.draftSidekickClass === 'spellcaster' ? 'mage' : this.draftSidekickClass === 'warrior' ? 'attacker' : '');
    this.draftSidekickLevel = comp.sidekick_level || Math.max(1, Math.min(20, this.char?.char_level || 1));
    this.draftHitDie = comp.hit_die || inferHitDieFromSize(comp.size);
    this.draftCreatureType = comp.creature_type || 'Beast';
    this.draftSize = comp.size || 'Medium';
    this.draftAc = comp.ac;
    this.draftHpMax = comp.hp_max;
    this.draftSpeed = comp.speed || '30 ft.';
    const firstAtk = comp.attacks?.[0];
    this.draftAttackName = firstAtk?.name || 'Strike';
    this.draftAttackKind = firstAtk?.kind || 'attack';
    this.draftAttackBonus = firstAtk?.attack_bonus ?? 4;
    this.draftAttackDamage = firstAtk?.damage || '1d6+2';
    this.draftAttackType = firstAtk?.damage_type || 'slashing';
    this.draftNotes = comp.notes || '';
    this.showAddModal.set(true);
  }

  saveCustomCompanion(): void {
    const name = this.draftName.trim() || 'Companion';
    const hpMax = Math.max(1, Math.floor(Number(this.draftHpMax) || 1));
    const ac = Math.max(1, Math.min(35, Math.floor(Number(this.draftAc) || 10)));
    const attack: CompanionAttack = {
      name: this.draftAttackName.trim() || 'Strike',
      kind: this.draftAttackKind,
      attack_bonus:
        this.draftAttackKind === 'attack' ? Math.floor(Number(this.draftAttackBonus) || 0) : 0,
      damage: this.draftAttackDamage.trim() || '1d4',
      damage_type: this.draftAttackType.trim() || 'bludgeoning',
    };

    const editId = this.editingCompanionId();
    if (editId) {
      const next = this.companions.map((c) => {
        if (c.id !== editId) return c;
        if (this.draftKind === 'sidekick') {
          const skLevel = Math.max(1, Math.min(20, Math.floor(Number(this.draftSidekickLevel) || 1)));
          const hitDie = Math.max(4, Math.min(20, Math.floor(Number(this.draftHitDie) || 8)));
          const candidate: Companion = {
            ...c,
            name,
            kind: 'sidekick',
            auto_scale: this.draftAutoScale,
            creature_type: this.draftCreatureType.trim() || c.creature_type || 'Humanoid',
            size: this.draftSize.trim() || c.size || 'Medium',
            speed: this.draftSpeed.trim() || c.speed || '30 ft.',
            template_id: null,
            sidekick_class: this.draftSidekickClass,
            sidekick_subclass:
              this.draftSidekickClass === 'expert' ? null : this.draftSidekickRole || null,
            sidekick_level: skLevel,
            hit_die: hitDie,
            base_hp_max: c.base_hp_max ?? c.hp_max,
            base_ac: c.base_ac ?? c.ac,
            base_stats: c.base_stats ? { ...c.base_stats } : { ...c.stats },
            notes: this.draftNotes.trim(),
          };
          return computeSidekickState(candidate, this.char, undefined, this.sidekickCatalog);
        }
        const keepAutoScale = !!c.template_id && this.draftAutoScale && c.kind === this.draftKind;
        if (keepAutoScale) {
          return {
            ...c,
            name,
            auto_scale: true,
            notes: this.draftNotes.trim(),
          };
        }
        const primaryAttack: CompanionAttack = {
          ...attack,
          notes: c.attacks?.[0]?.notes ?? '',
        };
        const nextAttacks =
          c.attacks && c.attacks.length > 1
            ? [primaryAttack, ...c.attacks.slice(1)]
            : [primaryAttack];
        const editedBase =
          c.kind === 'sidekick' || c.sidekick_class ? stripSidekickMetadata(c) : c;
        return {
          ...editedBase,
          name,
          kind: this.draftKind,
          template_id: c.kind === this.draftKind ? c.template_id : null,
          auto_scale: false,
          creature_type: this.draftCreatureType.trim() || 'Beast',
          size: this.draftSize.trim() || 'Medium',
          ac,
          hp_max: hpMax,
          hp_current: Math.min(hpMax, c.hp_current),
          speed: this.draftSpeed.trim() || '30 ft.',
          attacks: nextAttacks,
          notes: this.draftNotes.trim(),
        };
      });
      this.charPatch.emit({ companions: next });
      this.showAddModal.set(false);
      return;
    }

    const id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `comp-${Date.now()}`;
    const rawCreated: Companion = {
      id,
      name,
      kind: this.draftKind,
      auto_scale: this.draftKind === 'sidekick' ? this.draftAutoScale : false,
      creature_type: this.draftCreatureType.trim() || 'Beast',
      size: this.draftSize.trim() || 'Medium',
      ac,
      hp_current: hpMax,
      hp_max: hpMax,
      hp_temp: 0,
      speed: this.draftSpeed.trim() || '30 ft.',
      stats: normalizeStatBlock(null),
      senses: [],
      attacks: [attack],
      traits: [],
      is_active: true,
      notes: this.draftNotes.trim(),
      ...(this.draftKind === 'sidekick'
        ? {
            sidekick_class: this.draftSidekickClass,
            sidekick_subclass:
              this.draftSidekickClass === 'expert' ? null : this.draftSidekickRole || null,
            sidekick_level: Math.max(1, Math.min(20, Math.floor(Number(this.draftSidekickLevel) || 1))),
            hit_die: Math.max(4, Math.min(20, Math.floor(Number(this.draftHitDie) || 8))),
            base_hp_max: hpMax,
            base_ac: ac,
            base_stats: normalizeStatBlock(null),
          }
        : {}),
    };
    const created =
      this.draftKind === 'sidekick'
        ? computeSidekickState(rawCreated, this.char, undefined, this.sidekickCatalog)
        : rawCreated;
    this.charPatch.emit({ companions: [...this.companions, created] });
    this.showAddModal.set(false);
  }

  adjustCompanionHp(comp: Companion, delta: number): void {
    const nextHp = Math.min(comp.hp_max, Math.max(0, (comp.hp_current ?? comp.hp_max) + delta));
    const next = this.companions.map((c) =>
      c.id === comp.id ? { ...c, hp_current: nextHp } : c
    );
    this.charPatchDebounced.emit({ companions: next });
  }

  toggleCompanionActive(comp: Companion): void {
    const next = this.companions.map((c) =>
      c.id === comp.id ? { ...c, is_active: !c.is_active } : c
    );
    this.charPatch.emit({ companions: next });
  }

  requestDeleteCompanion(comp: Companion): void {
    this.deleteCompanion.emit(comp);
  }

  triggerRoll(
    sourceName: string,
    attack: CompanionAttack,
    mode: 'attack' | 'damage' | 'effect'
  ): void {
    this.rollCompanionAttack.emit({ sourceName, attack, mode });
  }

  kindLabel(comp: Companion): string {
    if (comp.kind === 'sidekick') {
      const cls = comp.sidekick_class || 'warrior';
      const clsTitle = cls.charAt(0).toUpperCase() + cls.slice(1);
      const rolePart = comp.sidekick_subclass
        ? ` · ${comp.sidekick_subclass.charAt(0).toUpperCase() + comp.sidekick_subclass.slice(1)}`
        : '';
      const lvlPart = ` · Lv ${comp.sidekick_level || this.char?.char_level || 1}`;
      const syncPart = comp.auto_scale ? ' · Synced' : '';
      return `Sidekick · ${clsTitle}${rolePart}${lvlPart}${syncPart}`;
    }
    if (comp.auto_scale) {
      return `${comp.kind.replace(/_/g, ' ')} · Auto-Scaled`;
    }
    return comp.kind.replace(/_/g, ' ');
  }

  formatSigned(val: number): string {
    return val >= 0 ? `+${val}` : String(val);
  }

  private resetCustomDraft(): void {
    this.draftName = '';
    this.draftKind = 'custom';
    this.draftAutoScale = false;
    this.draftSidekickClass = 'warrior';
    this.draftSidekickRole = 'attacker';
    this.draftSidekickLevel = Math.max(1, Math.min(20, this.char?.char_level || 1));
    this.draftHitDie = 8;
    this.draftCreatureType = 'Beast';
    this.draftSize = 'Medium';
    this.draftAc = 13;
    this.draftHpMax = 15;
    this.draftSpeed = '30 ft.';
    this.draftAttackName = 'Strike';
    this.draftAttackKind = 'attack';
    this.draftAttackBonus = 4;
    this.draftAttackDamage = '1d6+2';
    this.draftAttackType = 'slashing';
    this.draftNotes = '';
  }
}
