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
  WildShapeState,
} from '../../../../core/models/character.model';
import {
  activateWildShape,
  BeastPreset,
  buildCompanionTemplates,
  canWildShapeFly,
  canWildShapeSwim,
  instantiateCompanionFromBeast,
  instantiateCompanionFromTemplate,
  is2024Edition,
  isBeastEligibleForWildShape,
  isCompanionAttackRoll,
  isDruid,
  isMoonDruid,
  normalizeStatBlock,
  revertWildShape,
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

type AddCompanionMode = 'templates' | 'bestiary' | 'custom';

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
  @Input() exportingPdfKey: string | null = null;
  @Input() wildShapeBeasts: BeastPreset[] = [];
  @Input() bestiaryCreatures: BeastPreset[] = [];

  @Output() requestBeasts = new EventEmitter<void>();
  @Output() requestBestiary = new EventEmitter<void>();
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
  wildShapeDamageInput = 5;

  // Custom / Edit companion draft
  draftName = '';
  draftKind: CompanionKind = 'custom';
  draftAutoScale = false;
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
    { id: 'bestiary', label: 'Bestiary' },
    { id: 'custom', label: 'Custom' },
  ];

  readonly kindOptions: { value: CompanionKind; label: string }[] = [
    { value: 'familiar', label: 'Familiar' },
    { value: 'primal_companion', label: 'Primal Companion' },
    { value: 'steel_defender', label: 'Steel Defender' },
    { value: 'eldritch_cannon', label: 'Eldritch Cannon' },
    { value: 'drake_companion', label: 'Drake Companion' },
    { value: 'steed', label: 'Bonded Steed' },
    { value: 'summon', label: 'Summon' },
    { value: 'custom', label: 'Custom Ally' },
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
    this.resetCustomDraft();
    this.showAddModal.set(true);
  }

  onAddTabChange(tabId: string): void {
    const mode = tabId as AddCompanionMode;
    this.addMode.set(mode);
    if (mode === 'bestiary' && !this.bestiaryCreatures.length) {
      this.requestBestiary.emit();
    }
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
        const keepAutoScale = !!c.template_id && this.draftAutoScale;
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
        return {
          ...c,
          name,
          kind: this.draftKind,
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
    const created: Companion = {
      id,
      name,
      kind: this.draftKind,
      auto_scale: false,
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
    };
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
