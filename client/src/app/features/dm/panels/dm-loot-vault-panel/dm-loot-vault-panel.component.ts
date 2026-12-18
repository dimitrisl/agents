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
import type {
  CurrencySchema,
  LootContainer,
  LootContainerKind,
  LootStashItem,
  PartyTreasury,
} from '../../../../core/models/campaign-loot.model';
import {
  emptyCurrency,
  formatCoinsSummary,
  hasAnyCoins,
} from '../../../../core/models/campaign-loot.model';
import type { PartyMember } from '../../../../core/models/party.model';
import type {
  CreateContainerPayload,
  TreasuryDepositPayload,
  UpdateContainerPayload,
} from '../../../../core/services/campaign-loot.service';

@Component({
  selector: 'app-dm-loot-vault-panel',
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
  templateUrl: './dm-loot-vault-panel.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0' },
})
export class DmLootVaultPanelComponent implements OnChanges {
  @Input() campaignName = '';
  @Input() treasury: PartyTreasury | null = null;
  @Input() containers: LootContainer[] = [];
  @Input() partyMembers: PartyMember[] = [];
  @Input() loading = false;
  @Input() busyKey: string | null = null;
  @Input() prefillCombatant: { id: string; name: string } | null = null;
  @Input() saveSuccessSeq = 0;

  @Output() openDistributeLoot = new EventEmitter<void>();
  @Output() toggleWithdrawPolicy = new EventEmitter<boolean>();
  @Output() depositToTreasury = new EventEmitter<TreasuryDepositPayload>();
  @Output() assignTreasuryItem = new EventEmitter<{ itemId: string; charId: string }>();
  @Output() deleteTreasuryItem = new EventEmitter<LootStashItem>();
  @Output() createContainer = new EventEmitter<CreateContainerPayload>();
  @Output() updateContainer = new EventEmitter<{
    containerId: string;
    payload: UpdateContainerPayload;
  }>();
  @Output() deleteContainer = new EventEmitter<LootContainer>();
  @Output() prefillConsumed = new EventEmitter<void>();

  showLedgerModal = false;
  showTreasuryAddModal = false;
  showContainerModal = false;
  editingContainerId: string | null = null;
  editingContainerVersion: number | undefined;

  // Assign-item dropdown selection per item_id
  assignTargetByItem: Record<string, string> = {};

  // DM direct treasury add draft
  addTreasuryCoins: CurrencySchema = emptyCurrency();
  addTreasuryItemName = '';
  addTreasuryItemType: 'equipment' | 'weapon' = 'equipment';
  addTreasuryWeaponDice = '';
  addTreasuryItemDesc = '';
  addTreasuryItemQty = 1;
  addTreasuryReason = 'DM Grant';

  // Container create / edit draft
  draftName = '';
  draftKind: LootContainerKind = 'chest';
  draftCombatantId: string | null = null;
  draftCombatantName: string | null = null;
  draftRevealed = false;
  draftLocked = false;
  draftDmNotes = '';
  draftCoins: CurrencySchema = emptyCurrency();
  draftItems: Partial<LootStashItem>[] = [];
  draftNewItemName = '';
  draftNewItemType: 'equipment' | 'weapon' = 'equipment';
  draftNewWeaponDice = '';
  draftNewItemQty = 1;
  draftNewItemDesc = '';
  private lastSaveSuccessSeq = 0;

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['campaignName'] && !changes['campaignName'].firstChange) {
      this.showLedgerModal = false;
      this.showTreasuryAddModal = false;
      this.showContainerModal = false;
      this.editingContainerId = null;
      this.editingContainerVersion = undefined;
      this.assignTargetByItem = {};
    }
    if (changes['partyMembers']) {
      const validIds = new Set(this.targetableMembers.map((m) => m.char_id!));
      const pruned: Record<string, string> = {};
      for (const [itemId, charId] of Object.entries(this.assignTargetByItem)) {
        if (validIds.has(charId)) {
          pruned[itemId] = charId;
        }
      }
      this.assignTargetByItem = pruned;
    }
    if (changes['prefillCombatant'] && this.prefillCombatant) {
      this.openCreateForCombatant(this.prefillCombatant.id, this.prefillCombatant.name);
    }
    if (changes['saveSuccessSeq']) {
      if (changes['saveSuccessSeq'].firstChange) {
        this.lastSaveSuccessSeq = this.saveSuccessSeq;
      } else if (this.saveSuccessSeq > this.lastSaveSuccessSeq) {
        this.lastSaveSuccessSeq = this.saveSuccessSeq;
        if (this.showContainerModal) {
          this.closeContainerModal();
        }
        if (this.showTreasuryAddModal) {
          this.showTreasuryAddModal = false;
        }
      }
    }
  }

  get targetableMembers(): PartyMember[] {
    return (this.partyMembers || []).filter((m) => !!m.char_id);
  }

  get revealedCount(): number {
    return (this.containers || []).filter((c) => c.is_revealed).length;
  }

  get hiddenCount(): number {
    return (this.containers || []).filter((c) => !c.is_revealed).length;
  }

  get recentLedger(): PartyTreasury['ledger'] {
    const all = this.treasury?.ledger || [];
    return [...all].reverse().slice(0, 3);
  }

  get fullLedger(): PartyTreasury['ledger'] {
    return [...(this.treasury?.ledger || [])].reverse();
  }

  coinsSummary(curr?: CurrencySchema | null): string {
    return formatCoinsSummary(curr);
  }

  hasCoins(curr?: CurrencySchema | null): boolean {
    return hasAnyCoins(curr);
  }

  kindEmoji(kind: LootContainerKind): string {
    if (kind === 'corpse') return '💀';
    if (kind === 'chest') return '📦';
    return '🎒';
  }

  get canSubmitTreasuryAdd(): boolean {
    return hasAnyCoins(this.addTreasuryCoins) || !!this.addTreasuryItemName.trim();
  }

  openTreasuryAdd(): void {
    this.addTreasuryCoins = emptyCurrency();
    this.addTreasuryItemName = '';
    this.addTreasuryItemType = 'equipment';
    this.addTreasuryWeaponDice = '';
    this.addTreasuryItemDesc = '';
    this.addTreasuryItemQty = 1;
    this.addTreasuryReason = 'DM Grant';
    this.showTreasuryAddModal = true;
  }

  submitTreasuryAdd(): void {
    const items: Partial<LootStashItem>[] = [];
    if (this.addTreasuryItemName.trim()) {
      const maxQty = this.addTreasuryItemType === 'weapon' ? 20 : 999;
      items.push({
        name: this.addTreasuryItemName.trim(),
        item_type: this.addTreasuryItemType,
        quantity: Math.max(1, Math.min(maxQty, Math.floor(Number(this.addTreasuryItemQty) || 1))),
        description: this.addTreasuryItemDesc.trim(),
        data:
          this.addTreasuryItemType === 'weapon' && this.addTreasuryWeaponDice.trim()
            ? { damage_dice: this.addTreasuryWeaponDice.trim() }
            : {},
      });
    }
    if (!hasAnyCoins(this.addTreasuryCoins) && items.length === 0) return;
    if (this.busyKey === 'treasury-add') return;
    this.depositToTreasury.emit({
      currency: { ...this.addTreasuryCoins },
      items,
      reason: this.addTreasuryReason.trim() || 'DM Grant',
    });
  }

  submitAssignItem(item: LootStashItem): void {
    const validIds = new Set(this.targetableMembers.map((m) => m.char_id!));
    const selected = this.assignTargetByItem[item.item_id];
    const charId =
      (selected && validIds.has(selected) ? selected : '') ||
      this.targetableMembers[0]?.char_id ||
      '';
    if (!charId) return;
    this.assignTreasuryItem.emit({ itemId: item.item_id, charId });
  }

  openCreateContainer(): void {
    this.editingContainerId = null;
    this.editingContainerVersion = undefined;
    this.draftName = '';
    this.draftKind = 'chest';
    this.draftCombatantId = null;
    this.draftCombatantName = null;
    this.draftRevealed = false;
    this.draftLocked = false;
    this.draftDmNotes = '';
    this.draftCoins = emptyCurrency();
    this.draftItems = [];
    this.draftNewItemName = '';
    this.draftNewItemType = 'equipment';
    this.draftNewWeaponDice = '';
    this.draftNewItemQty = 1;
    this.draftNewItemDesc = '';
    this.showContainerModal = true;
  }

  openCreateForCombatant(combatantId: string, combatantName: string): void {
    const existing = (this.containers || []).find((c) => c.combatant_id === combatantId);
    if (existing) {
      this.openEditContainer(existing);
      return;
    }
    this.openCreateContainer();
    this.draftKind = 'corpse';
    this.draftName = `${combatantName} Corpse`;
    this.draftCombatantId = combatantId;
    this.draftCombatantName = combatantName;
  }

  openEditContainer(c: LootContainer): void {
    this.editingContainerId = c.container_id;
    this.editingContainerVersion = c.version;
    this.draftName = c.name;
    this.draftKind = c.kind;
    this.draftCombatantId = c.combatant_id ?? null;
    this.draftCombatantName = c.combatant_name ?? null;
    this.draftRevealed = c.is_revealed;
    this.draftLocked = c.is_locked;
    this.draftDmNotes = c.dm_notes || '';
    this.draftCoins = { ...emptyCurrency(), ...(c.currency || {}) };
    this.draftItems = (c.items || []).map((it) => ({ ...it }));
    this.draftNewItemName = '';
    this.draftNewItemType = 'equipment';
    this.draftNewWeaponDice = '';
    this.draftNewItemQty = 1;
    this.draftNewItemDesc = '';
    this.showContainerModal = true;
  }

  addDraftItem(): void {
    const name = this.draftNewItemName.trim();
    if (!name) return;
    const maxQty = this.draftNewItemType === 'weapon' ? 20 : 999;
    this.draftItems = [
      ...this.draftItems,
      {
        item_id:
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `item-${Date.now()}`,
        name,
        item_type: this.draftNewItemType,
        quantity: Math.max(1, Math.min(maxQty, Math.floor(Number(this.draftNewItemQty) || 1))),
        description: this.draftNewItemDesc.trim(),
        data:
          this.draftNewItemType === 'weapon' && this.draftNewWeaponDice.trim()
            ? { damage_dice: this.draftNewWeaponDice.trim() }
            : {},
      },
    ];
    this.draftNewItemName = '';
    this.draftNewItemType = 'equipment';
    this.draftNewWeaponDice = '';
    this.draftNewItemQty = 1;
    this.draftNewItemDesc = '';
  }

  removeDraftItem(idx: number): void {
    this.draftItems = this.draftItems.filter((_, i) => i !== idx);
  }

  closeContainerModal(): void {
    this.showContainerModal = false;
    this.prefillConsumed.emit();
  }

  submitContainer(): void {
    const name = this.draftName.trim();
    if (!name || this.busyKey === 'container-save') return;
    if (this.draftNewItemName.trim()) {
      this.addDraftItem();
    }
    if (this.editingContainerId) {
      this.updateContainer.emit({
        containerId: this.editingContainerId,
        payload: {
          name,
          kind: this.draftKind,
          is_revealed: this.draftRevealed,
          is_locked: this.draftLocked,
          dm_notes: this.draftDmNotes.trim(),
          currency: { ...this.draftCoins },
          items: this.draftItems,
          expected_version: this.editingContainerVersion,
        },
      });
    } else {
      this.createContainer.emit({
        name,
        kind: this.draftKind,
        combatant_id: this.draftCombatantId,
        combatant_name: this.draftCombatantName,
        is_revealed: this.draftRevealed,
        is_locked: this.draftLocked,
        dm_notes: this.draftDmNotes.trim(),
        currency: { ...this.draftCoins },
        items: this.draftItems,
      });
    }
  }

  toggleReveal(c: LootContainer): void {
    this.updateContainer.emit({
      containerId: c.container_id,
      payload: { is_revealed: !c.is_revealed },
    });
  }

  toggleLock(c: LootContainer): void {
    this.updateContainer.emit({
      containerId: c.container_id,
      payload: { is_locked: !c.is_locked },
    });
  }
}
