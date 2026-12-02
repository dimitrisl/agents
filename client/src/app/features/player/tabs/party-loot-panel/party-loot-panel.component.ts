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
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeIconComponent,
  ForgeInputDirective,
  ForgeModalComponent,
  ForgeSelectDirective,
  ForgeSpinnerComponent,
} from '../../../../shared/ui';
import type { CharacterSchema } from '../../../../core/models/character.model';
import type {
  CurrencySchema,
  LootContainer,
  LootStashItem,
  PartyTreasury,
} from '../../../../core/models/campaign-loot.model';
import {
  emptyCurrency,
  formatCoinsSummary,
  hasAnyCoins,
} from '../../../../core/models/campaign-loot.model';

export interface PlayerDepositEvent {
  currency?: CurrencySchema;
  hero_equipment_index?: number | null;
  hero_weapon_index?: number | null;
  reason?: string;
}

export interface PlayerWithdrawEvent {
  currency: CurrencySchema;
  reason?: string;
}

@Component({
  selector: 'app-party-loot-panel',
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
    ForgeSpinnerComponent,
  ],
  templateUrl: './party-loot-panel.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0' },
})
export class PartyLootPanelComponent implements OnChanges {
  @Input({ required: true }) char!: CharacterSchema;
  @Input() treasury: PartyTreasury | null = null;
  @Input() containers: LootContainer[] = [];
  @Input() loading = false;
  @Input() busyKey: string | null = null;
  @Input() saveSuccessSeq = 0;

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

  expanded = signal(true);
  showDepositModal = signal(false);
  showWithdrawModal = signal(false);

  depositCoins: CurrencySchema = emptyCurrency();
  depositItemSelection = '';
  depositReason = '';

  withdrawCoins: CurrencySchema = emptyCurrency();
  withdrawReason = '';

  private lastHeroId: string | undefined;
  private lastSaveSuccessSeq = 0;

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['char']) {
      const prev = changes['char'].previousValue as CharacterSchema | undefined;
      const prevId = prev?.char_id || this.lastHeroId;
      const nextId = this.char?.char_id;
      if (prevId !== undefined && nextId !== prevId) {
        this.showDepositModal.set(false);
        this.showWithdrawModal.set(false);
      }
      this.lastHeroId = nextId;
    }
    if (changes['saveSuccessSeq']) {
      if (changes['saveSuccessSeq'].firstChange) {
        this.lastSaveSuccessSeq = this.saveSuccessSeq;
      } else if (this.saveSuccessSeq > this.lastSaveSuccessSeq) {
        this.lastSaveSuccessSeq = this.saveSuccessSeq;
        this.showDepositModal.set(false);
        this.showWithdrawModal.set(false);
      }
    }
  }

  get activeContainers(): LootContainer[] {
    return (this.containers || []).filter(
      (c) => c.is_revealed && (hasAnyCoins(c.currency) || (c.items?.length ?? 0) > 0)
    );
  }

  get allowWithdraw(): boolean {
    return this.treasury?.allow_player_withdraw ?? true;
  }

  get recentLedger(): PartyTreasury['ledger'] {
    return [...(this.treasury?.ledger || [])].reverse().slice(0, 2);
  }

  get depositableEquipment(): { value: string; label: string }[] {
    const out: { value: string; label: string }[] = [];
    (this.char?.equipment || []).forEach((eq, idx) => {
      if (typeof eq !== 'string' && eq?.quantity != null && Number(eq.quantity) <= 0) {
        return;
      }
      const name = typeof eq === 'string' ? eq : eq?.name;
      if (name) {
        const qty = typeof eq === 'string' ? 1 : Number(eq?.quantity ?? 1);
        out.push({ value: `eq:${idx}`, label: qty > 1 ? `${qty}× ${name}` : name });
      }
    });
    (this.char?.weapons || []).forEach((w, idx) => {
      if (w?.name) {
        out.push({ value: `wp:${idx}`, label: `⚔️ ${w.name}` });
      }
    });
    return out;
  }

  hasCoins(curr?: CurrencySchema | null): boolean {
    return hasAnyCoins(curr);
  }

  coinsSummary(curr?: CurrencySchema | null): string {
    return formatCoinsSummary(curr);
  }

  kindEmoji(kind: LootContainer['kind']): string {
    if (kind === 'corpse') return '💀';
    if (kind === 'chest') return '📦';
    return '🎒';
  }

  get canSubmitDeposit(): boolean {
    return hasAnyCoins(this.depositCoins) || !!this.depositItemSelection;
  }

  get canSubmitWithdraw(): boolean {
    return hasAnyCoins(this.withdrawCoins);
  }

  openDeposit(): void {
    this.depositCoins = emptyCurrency();
    this.depositItemSelection = '';
    this.depositReason = '';
    this.showDepositModal.set(true);
  }

  submitDeposit(): void {
    let equipIdx: number | null = null;
    let weaponIdx: number | null = null;
    if (this.depositItemSelection.startsWith('eq:')) {
      equipIdx = parseInt(this.depositItemSelection.slice(3), 10);
    } else if (this.depositItemSelection.startsWith('wp:')) {
      weaponIdx = parseInt(this.depositItemSelection.slice(3), 10);
    }
    const hasC = hasAnyCoins(this.depositCoins);
    if (!hasC && equipIdx === null && weaponIdx === null) return;
    if (this.busyKey === 'deposit') return;
    this.depositToTreasury.emit({
      currency: hasC ? { ...this.depositCoins } : undefined,
      hero_equipment_index: equipIdx,
      hero_weapon_index: weaponIdx,
      reason: this.depositReason.trim() || undefined,
    });
  }

  openWithdraw(): void {
    this.withdrawCoins = emptyCurrency();
    this.withdrawReason = '';
    this.showWithdrawModal.set(true);
  }

  submitWithdraw(): void {
    if (!hasAnyCoins(this.withdrawCoins) || this.busyKey === 'withdraw') return;
    this.withdrawFromTreasury.emit({
      currency: { ...this.withdrawCoins },
      reason: this.withdrawReason.trim() || undefined,
    });
  }
}
