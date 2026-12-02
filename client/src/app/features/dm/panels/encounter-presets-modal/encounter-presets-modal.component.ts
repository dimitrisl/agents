import { CommonModule } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  EventEmitter,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeEmptyStateComponent,
  ForgeIconComponent,
  ForgeInputDirective,
  ForgeModalComponent,
  ForgeSelectDirective,
  ForgeSpinnerComponent,
  ForgeTextareaDirective,
  ForgeToggleComponent,
} from '../../../../shared/ui';
import type { BestiaryMonster } from '../../../../core/models/bestiary.model';
import type {
  EncounterPreset,
  EncounterPresetCombatant,
  LootStashItem,
} from '../../../../core/models/campaign-loot.model';
import { emptyCurrency, hasAnyCoins } from '../../../../core/models/campaign-loot.model';
import type { InitiativeCombatant } from '../../../../core/models/initiative.model';

export interface SavePresetSubmitEvent {
  presetId?: string;
  name: string;
  description: string;
  difficulty_hint: string | null;
  combatants: EncounterPresetCombatant[];
}

export interface LoadPresetEvent {
  preset: EncounterPreset;
  mode: 'replace' | 'append';
  includeParty: boolean;
}

@Component({
  selector: 'app-encounter-presets-modal',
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
    ForgeTextareaDirective,
    ForgeToggleComponent,
  ],
  templateUrl: './encounter-presets-modal.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class EncounterPresetsModalComponent implements OnChanges {
  @Input() open = false;
  @Input() presets: EncounterPreset[] = [];
  @Input() loading = false;
  @Input() saving = false;
  @Input() loadingPresetId: string | null = null;
  @Input() currentCombatants: InitiativeCombatant[] = [];
  @Input() bestiaryResults: BestiaryMonster[] = [];
  @Input() searchingBestiary = false;
  @Input() saveSuccessSeq = 0;

  @Output() closed = new EventEmitter<void>();
  @Output() savePreset = new EventEmitter<SavePresetSubmitEvent>();
  @Output() deletePreset = new EventEmitter<EncounterPreset>();
  @Output() loadPreset = new EventEmitter<LoadPresetEvent>();
  @Output() searchBestiary = new EventEmitter<string>();

  viewMode: 'list' | 'editor' = 'list';
  loadMode: 'replace' | 'append' = 'replace';
  includeParty = true;

  // Editor draft
  editingPresetId: string | null = null;
  draftName = '';
  draftDescription = '';
  draftDifficulty = '';
  draftCombatants: EncounterPresetCombatant[] = [];
  monsterSearch = '';
  manualMobName = '';
  manualMobHp = 15;
  manualMobAc = 13;

  // Expanded per-monster loot editor index
  expandedLootIndex: number | null = null;
  draftLootItemName = '';
  draftLootItemType: 'equipment' | 'weapon' = 'equipment';
  draftLootItemQty = 1;
  private lastSaveSuccessSeq = 0;

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['open'] && this.open) {
      this.viewMode = 'list';
      this.editingPresetId = null;
      this.expandedLootIndex = null;
    }
    if (changes['saveSuccessSeq']) {
      if (changes['saveSuccessSeq'].firstChange) {
        this.lastSaveSuccessSeq = this.saveSuccessSeq;
      } else if (this.saveSuccessSeq > this.lastSaveSuccessSeq) {
        this.lastSaveSuccessSeq = this.saveSuccessSeq;
        this.viewMode = 'list';
        this.editingPresetId = null;
        this.expandedLootIndex = null;
      }
    }
  }

  get currentMonsterCount(): number {
    return (this.currentCombatants || []).filter((c) => !c.is_player).length;
  }

  presetLootCount(preset: EncounterPreset): number {
    return (preset.combatants || []).filter(
      (c) => hasAnyCoins(c.loot_currency) || (c.loot_items && c.loot_items.length > 0)
    ).length;
  }

  presetSummary(preset: EncounterPreset): string {
    const counts = new Map<string, number>();
    for (const c of preset.combatants || []) {
      const base = (c.name || 'Monster').replace(/\s+(?:#)?\d+$/, '').trim();
      counts.set(base, (counts.get(base) || 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([n, cnt]) => `${cnt}× ${n}`)
      .join(' · ');
  }

  difficultyTone(hint?: string | null): 'danger' | 'accent' | 'muted' {
    const v = (hint || '').toLowerCase();
    if (v.includes('deadly') || v.includes('high')) return 'danger';
    if (v.includes('hard') || v.includes('medium') || v.includes('moderate')) return 'accent';
    return 'muted';
  }

  openNewPreset(): void {
    this.editingPresetId = null;
    this.draftName = '';
    this.draftDescription = '';
    this.draftDifficulty = '';
    this.draftCombatants = [];
    this.monsterSearch = '';
    this.expandedLootIndex = null;
    this.viewMode = 'editor';
  }

  openSaveFromCurrent(): void {
    this.editingPresetId = null;
    this.draftName = '';
    this.draftDescription = '';
    this.draftDifficulty = '';
    this.monsterSearch = '';
    this.draftCombatants = (this.currentCombatants || [])
      .filter((c) => !c.is_player)
      .map((c) => ({
        name: c.name,
        hp: Math.max(1, c.max_hp || c.hp || 10),
        max_hp: Math.max(1, c.max_hp || c.hp || 10),
        ac: Math.max(1, c.ac || 12),
        dex: c.dex || 10,
        initiative: 0,
        cr: c.cr ?? null,
        xp: c.xp ?? null,
        size: c.size != null ? String(c.size) : null,
        statblock: c.statblock ?? null,
        portrait: c.portrait ?? null,
        stats: c.stats ?? null,
        traits: c.traits ? [...c.traits] : [],
        actions: c.actions ? [...c.actions] : [],
        legendary_actions: c.legendary_actions ? [...c.legendary_actions] : [],
        loot_currency: emptyCurrency(),
        loot_items: [],
        loot_dm_notes: '',
      }));
    this.expandedLootIndex = null;
    this.viewMode = 'editor';
  }

  openEditPreset(preset: EncounterPreset): void {
    this.editingPresetId = preset.preset_id;
    this.draftName = preset.name;
    this.draftDescription = preset.description || '';
    this.draftDifficulty = preset.difficulty_hint || '';
    this.monsterSearch = '';
    this.draftCombatants = (preset.combatants || []).map((c) => ({
      ...c,
      loot_currency: { ...emptyCurrency(), ...(c.loot_currency || {}) },
      loot_items: (c.loot_items || []).map((it) => ({ ...it })),
      loot_dm_notes: c.loot_dm_notes || '',
    }));
    this.expandedLootIndex = null;
    this.viewMode = 'editor';
  }

  onMonsterSearchChange(q: string): void {
    this.monsterSearch = q;
    if (q.trim().length >= 2) {
      this.searchBestiary.emit(q.trim());
    }
  }

  addBestiaryMonster(mob: BestiaryMonster): void {
    const hp = Math.max(1, Number(mob.hp) || 10);
    const dex = Number(mob.stats?.dex ?? 10) || 10;
    this.draftCombatants = [
      ...this.draftCombatants,
      {
        name: mob.name,
        hp,
        max_hp: hp,
        ac: Math.max(1, Number(mob.ac) || 12),
        dex,
        initiative: 0,
        cr: mob.cr ?? null,
        xp: mob.xp ?? null,
        size: mob.size ?? null,
        stats: mob.stats ?? null,
        traits: mob.traits ? [...mob.traits] : [],
        actions: mob.actions ? [...mob.actions] : [],
        legendary_actions: mob.legendary_actions ? [...mob.legendary_actions] : [],
        loot_currency: emptyCurrency(),
        loot_items: [],
        loot_dm_notes: '',
      },
    ];
    this.monsterSearch = '';
  }

  addManualMonster(): void {
    const name = this.manualMobName.trim();
    if (!name) return;
    const hp = Math.max(1, Math.floor(Number(this.manualMobHp) || 10));
    const ac = Math.max(1, Math.min(35, Math.floor(Number(this.manualMobAc) || 12)));
    this.draftCombatants = [
      ...this.draftCombatants,
      {
        name,
        hp,
        max_hp: hp,
        ac,
        dex: 10,
        initiative: 0,
        loot_currency: emptyCurrency(),
        loot_items: [],
        loot_dm_notes: '',
      },
    ];
    this.manualMobName = '';
  }

  removeDraftCombatant(idx: number): void {
    this.draftCombatants = this.draftCombatants.filter((_, i) => i !== idx);
    if (this.expandedLootIndex === idx) {
      this.expandedLootIndex = null;
    } else if (this.expandedLootIndex !== null && this.expandedLootIndex > idx) {
      this.expandedLootIndex -= 1;
    }
  }

  toggleLootEditor(idx: number): void {
    this.expandedLootIndex = this.expandedLootIndex === idx ? null : idx;
    this.draftLootItemName = '';
    this.draftLootItemType = 'equipment';
    this.draftLootItemQty = 1;
  }

  addLootItemToCombatant(idx: number): void {
    const name = this.draftLootItemName.trim();
    if (!name) return;
    const maxQty = this.draftLootItemType === 'weapon' ? 20 : 999;
    const qty = Math.max(1, Math.min(maxQty, Math.floor(Number(this.draftLootItemQty) || 1)));
    const newItem: LootStashItem = {
      item_id:
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `item-${Date.now()}`,
      name,
      item_type: this.draftLootItemType,
      quantity: qty,
    };
    this.draftCombatants = this.draftCombatants.map((c, i) =>
      i === idx ? { ...c, loot_items: [...(c.loot_items || []), newItem] } : c
    );
    this.draftLootItemName = '';
    this.draftLootItemType = 'equipment';
    this.draftLootItemQty = 1;
  }

  removeLootItemFromCombatant(mobIdx: number, itemIdx: number): void {
    this.draftCombatants = this.draftCombatants.map((c, i) =>
      i === mobIdx
        ? { ...c, loot_items: (c.loot_items || []).filter((_, j) => j !== itemIdx) }
        : c
    );
  }

  hasCombatantLoot(c: EncounterPresetCombatant): boolean {
    return hasAnyCoins(c.loot_currency) || (c.loot_items?.length ?? 0) > 0;
  }

  submitPreset(): void {
    const name = this.draftName.trim();
    if (!name || this.saving) return;
    this.savePreset.emit({
      presetId: this.editingPresetId || undefined,
      name,
      description: this.draftDescription.trim(),
      difficulty_hint: this.draftDifficulty.trim() || null,
      combatants: this.draftCombatants,
    });
  }

  triggerLoad(preset: EncounterPreset): void {
    this.loadPreset.emit({
      preset,
      mode: this.loadMode,
      includeParty: this.includeParty,
    });
  }
}
