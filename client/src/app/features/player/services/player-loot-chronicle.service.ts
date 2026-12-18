import { DestroyRef, Injectable, OnDestroy, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription, finalize } from 'rxjs';
import type { LootContainer, LootStashItem } from '../../../core/models/campaign-loot.model';
import type {
  ChronicleNoteCreateRequest,
  ChronicleNoteUpdateRequest,
} from '../../../core/models/chronicle.model';
import { AssetService } from '../../../core/services/asset.service';
import { CampaignLootService } from '../../../core/services/campaign-loot.service';
import { CharacterStateService } from '../../../core/services/character-state.service';
import { ChronicleService } from '../../../core/services/chronicle.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { ForgeConfirmService } from '../../../shared/ui';
import type {
  PlayerDepositEvent,
  PlayerWithdrawEvent,
} from '../tabs/party-loot-panel/party-loot-panel.component';

@Injectable()
export class PlayerLootChronicleService implements OnDestroy {
  private readonly destroyRef = inject(DestroyRef);
  private readonly charState = inject(CharacterStateService);
  private readonly campaignLootService = inject(CampaignLootService);
  private readonly chronicleService = inject(ChronicleService);
  private readonly assetService = inject(AssetService);
  private readonly rollToast = inject(RollToastService);
  private readonly confirmDialog = inject(ForgeConfirmService);

  partyLootBusyKey = signal<string | null>(null);
  partyLootSaveSuccessSeq = signal(0);
  chronicleBusyKeys = signal<ReadonlySet<string>>(new Set());
  chronicleSaveSuccessSeq = signal(0);
  resolvedChronicleEntityImages = signal<Record<string, string>>({});

  recentLocalClaim: { charId: string; at: number } | null = null;
  loadedPlayerChronicleCampaign: string | null = null;

  private chronicleEntityObjectUrls: string[] = [];
  private chronicleEntityImgSubs: Subscription[] = [];
  private opEpoch = 0;

  ngOnDestroy(): void {
    this.campaignLootService.reset(null);
    this.chronicleService.reset(null);
    this.clearResolvedChronicleEntityImages();
  }

  resetForHeroSwitch(): void {
    this.opEpoch += 1;
    this.partyLootBusyKey.set(null);
    this.recentLocalClaim = null;
  }

  resetAll(): void {
    this.opEpoch += 1;
    this.campaignLootService.reset(null);
    this.loadedPlayerChronicleCampaign = null;
    this.chronicleBusyKeys.set(new Set());
    this.chronicleService.reset(null);
    this.clearResolvedChronicleEntityImages();
  }

  resetChronicleForCampaign(campaignName: string, shouldLoadNow: boolean): void {
    if (this.loadedPlayerChronicleCampaign !== campaignName) {
      this.opEpoch += 1;
      this.loadedPlayerChronicleCampaign = null;
      this.chronicleBusyKeys.set(new Set());
      this.chronicleService.reset(campaignName);
      this.clearResolvedChronicleEntityImages();
      if (shouldLoadNow) {
        this.ensurePlayerChronicleLoaded(campaignName, true);
      }
    }
  }

  private clearPartyLootBusyIfCurrent(epoch: number, camp: string, charId: string, key: string): void {
    const active = this.charState.activeCharacter();
    if (
      this.opEpoch === epoch &&
      active?.active_campaign === camp &&
      active.char_id === charId &&
      this.partyLootBusyKey() === key
    ) {
      this.partyLootBusyKey.set(null);
    }
  }

  private clearChronicleBusyIfCurrent(epoch: number, camp: string, key: string): void {
    if (this.opEpoch === epoch && this.charState.activeCharacter()?.active_campaign === camp) {
      this.setChronicleBusy(key, false);
    }
  }

  invalidateChronicleIfLoaded(campaignName: string): void {
    if (this.loadedPlayerChronicleCampaign === campaignName) {
      this.loadedPlayerChronicleCampaign = null;
    }
  }

  isOwnRecentClaim(charId: string | undefined): boolean {
    return (
      !!charId &&
      !!this.recentLocalClaim &&
      this.recentLocalClaim.charId === charId &&
      Date.now() - this.recentLocalClaim.at < 3000
    );
  }

  // --- Player Party Treasury & Corpse Loot Handlers (#276) ---

  loadCampaignLootForPlayer(campaignName: string): void {
    this.campaignLootService.reset(campaignName);
    this.refreshCampaignLootForPlayer(campaignName);
  }

  refreshCampaignLootForPlayer(campaignName: string): void {
    this.campaignLootService
      .loadTreasury(campaignName)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ error: () => {} });
    this.campaignLootService
      .loadContainers(campaignName)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ error: () => {} });
  }

  onPlayerDepositTreasury(event: PlayerDepositEvent): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || !char.char_id) return;
    const camp = char.active_campaign;
    const charId = char.char_id;
    const key = 'deposit';
    if (this.partyLootBusyKey() === key) return;
    const epoch = this.opEpoch;
    this.partyLootBusyKey.set(key);
    this.campaignLootService
      .depositTreasury(camp, {
        char_id: charId,
        currency: event.currency,
        hero_equipment_index: event.hero_equipment_index,
        hero_weapon_index: event.hero_weapon_index,
        reason: event.reason,
      })
      .pipe(
        finalize(() => this.clearPartyLootBusyIfCurrent(epoch, camp, charId, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign === camp && active.char_id === charId) {
            this.partyLootSaveSuccessSeq.update((n) => n + 1);
            this.rollToast.showMessage('🏦 DEPOSITED', 'Transferred loot to Shared Party Treasury.');
          }
          this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
        },
        error: (err) => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign !== camp || active.char_id !== charId) return;
          this.rollToast.showMessage(
            '⚠️ DEPOSIT FAILED',
            err?.error?.detail || 'Could not deposit into Party Treasury.'
          );
        },
      });
  }

  onPlayerWithdrawTreasury(event: PlayerWithdrawEvent): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || !char.char_id) return;
    const camp = char.active_campaign;
    const charId = char.char_id;
    const key = 'withdraw';
    if (this.partyLootBusyKey() === key) return;
    const epoch = this.opEpoch;
    this.partyLootBusyKey.set(key);
    this.campaignLootService
      .withdrawTreasury(camp, {
        char_id: charId,
        currency: event.currency,
        reason: event.reason,
      })
      .pipe(
        finalize(() => this.clearPartyLootBusyIfCurrent(epoch, camp, charId, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign === camp && active.char_id === charId) {
            this.partyLootSaveSuccessSeq.update((n) => n + 1);
            this.rollToast.showMessage('💰 WITHDRAWN', 'Withdrew coins from Shared Party Treasury.');
          }
          this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
        },
        error: (err) => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign !== camp || active.char_id !== charId) return;
          this.rollToast.showMessage(
            '⚠️ WITHDRAW FAILED',
            err?.error?.detail || 'Could not withdraw coins from Party Treasury.'
          );
        },
      });
  }

  onPlayerClaimTreasuryItem(item: LootStashItem): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || !char.char_id) return;
    const camp = char.active_campaign;
    const charId = char.char_id;
    const key = `treasury-claim:${item.item_id}`;
    if (this.partyLootBusyKey() === key) return;
    const epoch = this.opEpoch;
    this.partyLootBusyKey.set(key);
    this.recentLocalClaim = { charId, at: Date.now() };
    this.campaignLootService
      .claimTreasuryItem(camp, item.item_id, charId)
      .pipe(
        finalize(() => this.clearPartyLootBusyIfCurrent(epoch, camp, charId, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign === camp && active.char_id === charId) {
            this.recentLocalClaim = { charId, at: Date.now() };
            this.rollToast.showMessage('🎁 CLAIMED', `Claimed "${item.name}" from Party Treasury.`);
          }
          this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
        },
        error: (err) => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign !== camp || active.char_id !== charId) return;
          this.recentLocalClaim = null;
          if (err?.status === 409) {
            this.campaignLootService
              .loadTreasury(camp)
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({ error: () => {} });
          }
          this.rollToast.showMessage(
            '⚠️ CLAIM FAILED',
            err?.error?.detail || 'Item could not be claimed.'
          );
        },
      });
  }

  onPlayerClaimContainerItem(event: {
    container: LootContainer;
    item: LootStashItem;
    target: 'character' | 'treasury';
  }): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || !char.char_id) return;
    const camp = char.active_campaign;
    const charId = char.char_id;
    const key = `item:${event.container.container_id}:${event.item.item_id}:${event.target}`;
    if (this.partyLootBusyKey() === key) return;
    const epoch = this.opEpoch;
    this.partyLootBusyKey.set(key);
    this.recentLocalClaim = { charId, at: Date.now() };
    this.campaignLootService
      .claimContainerItem(camp, event.container.container_id, {
        item_id: event.item.item_id,
        target: event.target,
        char_id: charId,
      })
      .pipe(
        finalize(() => this.clearPartyLootBusyIfCurrent(epoch, camp, charId, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign === camp && active.char_id === charId) {
            this.recentLocalClaim = { charId, at: Date.now() };
            const dest = event.target === 'treasury' ? ' → Party Treasury' : '';
            this.rollToast.showMessage(
              '🎁 LOOT CLAIMED',
              `Looted ${event.item.name} from ${event.container.name}${dest}.`
            );
          }
          if (event.target === 'character') {
            this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
          }
        },
        error: (err) => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign !== camp || active.char_id !== charId) return;
          this.recentLocalClaim = null;
          if (err?.status === 409) {
            this.campaignLootService
              .loadContainers(camp)
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({ error: () => {} });
          }
          this.rollToast.showMessage(
            '⚠️ LOOT FAILED',
            err?.error?.detail || 'Item was already looted.'
          );
        },
      });
  }

  onPlayerClaimContainerCoins(event: {
    container: LootContainer;
    target: 'character' | 'treasury';
  }): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || !char.char_id) return;
    const camp = char.active_campaign;
    const charId = char.char_id;
    const key = `coins:${event.container.container_id}:${event.target}`;
    if (this.partyLootBusyKey() === key) return;
    const epoch = this.opEpoch;
    this.partyLootBusyKey.set(key);
    this.recentLocalClaim = { charId, at: Date.now() };
    this.campaignLootService
      .claimContainerCurrency(camp, event.container.container_id, {
        target: event.target,
        char_id: charId,
        take_all: true,
      })
      .pipe(
        finalize(() => this.clearPartyLootBusyIfCurrent(epoch, camp, charId, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign === camp && active.char_id === charId) {
            this.recentLocalClaim = { charId, at: Date.now() };
            const dest = event.target === 'treasury' ? ' → Party Treasury' : '';
            this.rollToast.showMessage(
              '💰 COINS LOOTED',
              `Looted coins from ${event.container.name}${dest}.`
            );
          }
          if (event.target === 'character') {
            this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
          }
        },
        error: (err) => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign !== camp || active.char_id !== charId) return;
          this.recentLocalClaim = null;
          if (err?.status === 409) {
            this.campaignLootService
              .loadContainers(camp)
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({ error: () => {} });
          }
          this.rollToast.showMessage(
            '⚠️ LOOT FAILED',
            err?.error?.detail || 'Coins were already looted.'
          );
        },
      });
  }

  // --- Party Adventure Chronicle & Quest Log (#277) ---

  clearResolvedChronicleEntityImages(): void {
    for (const sub of this.chronicleEntityImgSubs) sub.unsubscribe();
    this.chronicleEntityImgSubs = [];
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      for (const u of this.chronicleEntityObjectUrls) URL.revokeObjectURL(u);
    }
    this.chronicleEntityObjectUrls = [];
    this.resolvedChronicleEntityImages.set({});
  }

  private resolveChronicleEntityImages(entities: ReadonlyArray<{ id?: string; image_url?: string }>): void {
    this.clearResolvedChronicleEntityImages();
    for (const ent of entities) {
      const id = ent.id;
      const raw = (ent.image_url || '').trim();
      if (!id || !raw) continue;
      if (!this.assetService.isProtectedCampaignAssetUrl(raw)) {
        this.resolvedChronicleEntityImages.update((map) => ({ ...map, [id]: raw }));
        continue;
      }
      const sub = this.assetService
        .resolveDisplayImage(raw)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (res) => {
            if (res.isObjectUrl) this.chronicleEntityObjectUrls.push(res.src);
            this.resolvedChronicleEntityImages.update((map) => ({ ...map, [id]: res.src }));
          },
          error: () => {},
        });
      this.chronicleEntityImgSubs.push(sub);
    }
  }

  private setChronicleBusy(key: string, busy: boolean): void {
    const next = new Set(this.chronicleBusyKeys());
    if (busy) next.add(key);
    else next.delete(key);
    this.chronicleBusyKeys.set(next);
  }

  ensurePlayerChronicleLoaded(campaignName: string, force = false): void {
    if (!campaignName) return;
    if (!force && this.loadedPlayerChronicleCampaign === campaignName) return;
    this.loadedPlayerChronicleCampaign = campaignName;
    this.chronicleService.loadSessions(campaignName).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    this.chronicleService
      .loadEntities(campaignName)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (ents) => this.resolveChronicleEntityImages(ents),
        error: () => {},
      });
    this.chronicleService.loadQuests(campaignName).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    this.chronicleService.loadNotes(campaignName).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
  }

  refreshPlayerChronicleSection(campaignName: string, section?: string): void {
    if (this.loadedPlayerChronicleCampaign !== campaignName) return;
    if (!section || section === 'sessions') {
      this.chronicleService.loadSessions(campaignName).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    }
    if (!section || section === 'entities') {
      this.chronicleService
        .loadEntities(campaignName)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (ents) => this.resolveChronicleEntityImages(ents),
          error: () => {},
        });
    }
    if (!section || section === 'quests') {
      this.chronicleService.loadQuests(campaignName).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    }
    if (!section || section === 'notes') {
      this.chronicleService.loadNotes(campaignName).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    }
  }

  onPlayerCreateChronicleNote(payload: ChronicleNoteCreateRequest): void {
    const camp = this.charState.activeCharacter()?.active_campaign;
    if (!camp || this.chronicleBusyKeys().has('save-note')) return;
    const epoch = this.opEpoch;
    this.setChronicleBusy('save-note', true);
    this.chronicleService
      .createNote(camp, payload)
      .pipe(
        finalize(() => this.clearChronicleBusyIfCurrent(epoch, camp, 'save-note')),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (n) => {
          if (this.charState.activeCharacter()?.active_campaign !== camp) return;
          this.chronicleSaveSuccessSeq.update((s) => s + 1);
          this.rollToast.showMessage('📝 NOTE POSTED', `Shared "${n.title}" with the party.`);
        },
        error: () => {
          this.rollToast.showMessage('⚠️ NOTE FAILED', 'Could not post shared party note.');
        },
      });
  }

  onPlayerUpdateChronicleNote(event: { noteId: string; payload: ChronicleNoteUpdateRequest }): void {
    const camp = this.charState.activeCharacter()?.active_campaign;
    if (!camp || this.chronicleBusyKeys().has('save-note')) return;
    const epoch = this.opEpoch;
    this.setChronicleBusy('save-note', true);
    this.chronicleService
      .updateNote(camp, event.noteId, event.payload)
      .pipe(
        finalize(() => this.clearChronicleBusyIfCurrent(epoch, camp, 'save-note')),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (n) => {
          if (this.charState.activeCharacter()?.active_campaign !== camp) return;
          this.chronicleSaveSuccessSeq.update((s) => s + 1);
          this.rollToast.showMessage('📝 NOTE UPDATED', `Updated "${n.title}".`);
        },
        error: () => {
          this.rollToast.showMessage('⚠️ UPDATE FAILED', 'Could not update party note.');
        },
      });
  }

  async onPlayerDeleteChronicleNote(noteId: string): Promise<void> {
    const camp = this.charState.activeCharacter()?.active_campaign;
    if (!camp) return;
    const ok = await this.confirmDialog.ask({
      title: 'Delete Party Note?',
      message: 'Remove your note from the shared party journal?',
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok || this.charState.activeCharacter()?.active_campaign !== camp) return;
    const epoch = this.opEpoch;
    const key = `del-note:${noteId}`;
    this.setChronicleBusy(key, true);
    this.chronicleService
      .deleteNote(camp, noteId)
      .pipe(
        finalize(() => this.clearChronicleBusyIfCurrent(epoch, camp, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          if (this.charState.activeCharacter()?.active_campaign !== camp) return;
          this.rollToast.showMessage('🗑️ NOTE DELETED', 'Removed note from party journal.');
        },
        error: () => {
          this.rollToast.showMessage('⚠️ DELETE FAILED', 'Could not delete party note.');
        },
      });
  }
}
