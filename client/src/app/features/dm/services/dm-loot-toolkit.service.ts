import { HttpClient } from '@angular/common/http';
import { DestroyRef, Injectable, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize } from 'rxjs/operators';
import type { BestiaryMonster } from '../../../core/models/bestiary.model';
import type {
  EncounterPreset,
  LootContainer,
  LootStashItem,
  PartyTreasury,
} from '../../../core/models/campaign-loot.model';
import type { InitiativeCombatant } from '../../../core/models/initiative.model';
import type { OfficialLootItem } from '../../../core/models/loot.model';
import { BestiaryService } from '../../../core/services/bestiary.service';
import {
  CampaignLootService,
  CreateContainerPayload,
  TreasuryDepositPayload,
  UpdateContainerPayload,
} from '../../../core/services/campaign-loot.service';
import { HomebrewItem, HomebrewService } from '../../../core/services/homebrew.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { ForgeConfirmService } from '../../../shared/ui';
import { environment } from '../../../../environments/environment';
import type { LoadPresetEvent, SavePresetSubmitEvent } from '../panels/encounter-presets-modal/encounter-presets-modal.component';
import { formatApiError } from './dm-workspace.utils';

export interface DmLootToolkitHost {
  getCampaignName: () => string;
  getEditionShort: () => string;
  loadParty: () => void;
  onPresetEncounterBeforeLoad: () => void;
  onPresetEncounterLoaded: (camp: string, res: any) => void;
}

@Injectable()
export class DmLootToolkitService {
  private readonly destroyRef = inject(DestroyRef);
  private readonly http = inject(HttpClient);
  private readonly campaignLootService = inject(CampaignLootService);
  private readonly homebrewService = inject(HomebrewService);
  private readonly bestiaryService = inject(BestiaryService);
  private readonly confirmDialog = inject(ForgeConfirmService);
  private readonly rollToast = inject(RollToastService);

  private host!: DmLootToolkitHost;

  homebrewItems: HomebrewItem[] = [];
  officialLootItems: OfficialLootItem[] = [];
  loadingOfficialLootItems = false;
  showLootModal = false;

  showEncounterPresetsModal = false;
  savingEncounterPreset = false;
  presetSaveSuccessSeq = 0;
  loadingPresetId: string | null = null;
  presetBestiaryResults: BestiaryMonster[] = [];
  searchingPresetBestiary = false;
  lootVaultBusyKey: string | null = null;
  lootVaultSaveSuccessSeq = 0;
  prefillLootCombatant: { id: string; name: string } | null = null;

  private loadedLootVaultCampaign: string | null = null;
  private containersResolvedCampaign: string | null = null;
  private pendingContainersReady: Array<{ camp: string; cb: () => void }> = [];
  private loadedPresetsCampaign: string | null = null;
  private presetBestiaryReqSeq = 0;
  private opEpoch = 0;

  bindHost(host: DmLootToolkitHost): void {
    this.host = host;
  }

  reset(campaignName: string | null): void {
    this.opEpoch += 1;
    this.homebrewItems = [];
    this.showLootModal = false;
    this.showEncounterPresetsModal = false;
    this.savingEncounterPreset = false;
    this.loadingPresetId = null;
    this.presetBestiaryResults = [];
    this.searchingPresetBestiary = false;
    this.lootVaultBusyKey = null;
    this.prefillLootCombatant = null;
    this.loadedLootVaultCampaign = null;
    this.containersResolvedCampaign = null;
    this.pendingContainersReady = [];
    this.loadedPresetsCampaign = null;
    this.presetBestiaryReqSeq += 1;
    this.campaignLootService.reset(campaignName);
  }

  private clearBusyKeyIfCurrent(epoch: number, camp: string, key: string): void {
    if (this.opEpoch === epoch && this.host.getCampaignName() === camp && this.lootVaultBusyKey === key) {
      this.lootVaultBusyKey = null;
    }
  }

  openLootModal(): void {
    this.showLootModal = true;
    const camp = this.host.getCampaignName();
    if (camp) {
      this.homebrewService
        .loadHomebrew(camp)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (items) => {
            if (this.host.getCampaignName() === camp) {
              this.homebrewItems = items || [];
            }
          },
          error: () => {
            // Non-blocking: DM can still award currency, official SRD, or custom items
          },
        });
    }
  }

  loadOfficialLootItems(): void {
    if (this.officialLootItems.length > 0 || this.loadingOfficialLootItems) return;
    this.loadingOfficialLootItems = true;
    this.http
      .get<OfficialLootItem[]>(`${environment.apiBaseUrl}/rules/items`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (items) => {
          this.officialLootItems = (items || []).slice().sort((a, b) => a.name.localeCompare(b.name));
          this.loadingOfficialLootItems = false;
        },
        error: () => {
          this.loadingOfficialLootItems = false;
          this.rollToast.showMessage('⚠️ CATALOG UNAVAILABLE', 'Could not load official D&D items catalog.');
        },
      });
  }

  ensurePresetsLoaded(forceRefresh = false): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    if (!forceRefresh && this.loadedPresetsCampaign === camp) return;
    this.loadedPresetsCampaign = camp;
    this.campaignLootService
      .loadPresets(camp)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        error: () => {
          if (this.loadedPresetsCampaign === camp) {
            this.loadedPresetsCampaign = null;
          }
        },
      });
  }

  ensureLootVaultLoaded(forceRefresh = false, onContainersReady?: () => void): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    if (!forceRefresh && this.containersResolvedCampaign === camp) {
      onContainersReady?.();
      return;
    }
    if (!forceRefresh && this.loadedLootVaultCampaign === camp) {
      if (onContainersReady) {
        this.pendingContainersReady.push({ camp, cb: onContainersReady });
      }
      return;
    }
    this.loadedLootVaultCampaign = camp;
    if (onContainersReady) {
      this.pendingContainersReady.push({ camp, cb: onContainersReady });
    }
    this.campaignLootService
      .loadTreasury(camp)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        error: () => {
          if (this.loadedLootVaultCampaign === camp) {
            this.loadedLootVaultCampaign = null;
          }
        },
      });
    this.campaignLootService
      .loadContainers(camp)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.host.getCampaignName() === camp) {
            this.containersResolvedCampaign = camp;
            const callbacks = this.pendingContainersReady.filter((entry) => entry.camp === camp);
            this.pendingContainersReady = this.pendingContainersReady.filter(
              (entry) => entry.camp !== camp
            );
            for (const entry of callbacks) {
              entry.cb();
            }
          }
        },
        error: () => {
          if (this.loadedLootVaultCampaign === camp) {
            this.loadedLootVaultCampaign = null;
            this.containersResolvedCampaign = null;
          }
          this.pendingContainersReady = this.pendingContainersReady.filter(
            (entry) => entry.camp !== camp
          );
        },
      });
  }

  openEncounterPresetsModal(): void {
    this.showEncounterPresetsModal = true;
    this.ensurePresetsLoaded(true);
  }

  onLootDistributed(res?: any): void {
    const camp = this.host.getCampaignName();
    if (res?.treasury) {
      this.campaignLootService.applyTreasuryUpdate(res.treasury as PartyTreasury);
    } else if (res?.to_treasury && camp) {
      this.campaignLootService
        .loadTreasury(camp)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({ error: () => {} });
    } else {
      this.host.loadParty();
    }
  }

  onSearchPresetBestiary(query: string): void {
    const camp = this.host.getCampaignName();
    const reqSeq = ++this.presetBestiaryReqSeq;
    this.searchingPresetBestiary = true;
    const edition = this.host.getEditionShort() === '2024' ? '2024' : '2014';
    this.bestiaryService
      .getMonsters(
        {
          search: query,
          edition,
          include_official: true,
          include_mine: true,
          include_community: false,
        },
        false
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (list: BestiaryMonster[]) => {
          if (this.host.getCampaignName() !== camp || reqSeq !== this.presetBestiaryReqSeq) return;
          this.presetBestiaryResults = list || [];
          this.searchingPresetBestiary = false;
        },
        error: () => {
          if (this.host.getCampaignName() !== camp || reqSeq !== this.presetBestiaryReqSeq) return;
          this.searchingPresetBestiary = false;
        },
      });
  }

  onSaveEncounterPreset(event: SavePresetSubmitEvent): void {
    const camp = this.host.getCampaignName();
    if (!camp || this.savingEncounterPreset) return;
    const epoch = this.opEpoch;
    this.savingEncounterPreset = true;
    const req$ = event.presetId
      ? this.campaignLootService.updatePreset(camp, event.presetId, {
          name: event.name,
          description: event.description,
          difficulty_hint: event.difficulty_hint,
          combatants: event.combatants,
        })
      : this.campaignLootService.createPreset(camp, {
          name: event.name,
          description: event.description,
          difficulty_hint: event.difficulty_hint,
          combatants: event.combatants,
        });

    req$
      .pipe(
        finalize(() => {
          if (this.opEpoch === epoch && this.host.getCampaignName() === camp) {
            this.savingEncounterPreset = false;
          }
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (saved) => {
          if (this.opEpoch !== epoch || this.host.getCampaignName() !== camp) return;
          this.presetSaveSuccessSeq += 1;
          this.rollToast.showMessage('📚 PRESET SAVED', `Saved encounter preset "${saved.name}".`);
        },
        error: (err) => {
          if (this.opEpoch !== epoch || this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage(
            '⚠️ SAVE FAILED',
            formatApiError(err, 'Could not save encounter preset.')
          );
        },
      });
  }

  async onDeleteEncounterPreset(preset: EncounterPreset): Promise<void> {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const ok = await this.confirmDialog.ask({
      title: 'Delete Encounter Preset?',
      message: `Remove "${preset.name}" from ${camp}?`,
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok || this.host.getCampaignName() !== camp) return;
    this.campaignLootService
      .deletePreset(camp, preset.preset_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('🗑️ PRESET DELETED', `Deleted "${preset.name}".`);
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage(
            '⚠️ DELETE FAILED',
            formatApiError(err, 'Could not delete encounter preset.')
          );
        },
      });
  }

  onLoadEncounterPreset(event: LoadPresetEvent): void {
    const camp = this.host.getCampaignName();
    if (!camp || this.loadingPresetId) return;
    const epoch = this.opEpoch;
    this.host.onPresetEncounterBeforeLoad();
    this.loadingPresetId = event.preset.preset_id;
    this.campaignLootService
      .loadPresetIntoEncounter(camp, event.preset.preset_id, event.mode, event.includeParty)
      .pipe(
        finalize(() => {
          if (
            this.opEpoch === epoch &&
            this.host.getCampaignName() === camp &&
            this.loadingPresetId === event.preset.preset_id
          ) {
            this.loadingPresetId = null;
          }
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (res) => {
          if (this.opEpoch !== epoch || this.host.getCampaignName() !== camp) return;
          this.host.onPresetEncounterLoaded(camp, res);
          if (res.spawned_containers_count > 0) {
            this.campaignLootService
              .loadContainers(camp)
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({ error: () => {} });
          }
          this.showEncounterPresetsModal = false;
          const lootNote =
            res.spawned_containers_count > 0
              ? ` (${res.spawned_containers_count} hidden corpse loot container${res.spawned_containers_count > 1 ? 's' : ''} seeded)`
              : '';
          this.rollToast.showMessage(
            '⚔️ ENCOUNTER LOADED',
            `Loaded "${event.preset.name}" into Initiative${lootNote}.`
          );
        },
        error: (err) => {
          if (this.opEpoch !== epoch || this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage(
            '⚠️ LOAD FAILED',
            formatApiError(err, 'Could not load encounter preset.')
          );
        },
      });
  }

  prefillCombatantLoot(combatant: InitiativeCombatant, onReadyCheck: () => boolean): void {
    this.prefillLootCombatant = null;
    this.ensureLootVaultLoaded(false, () => {
      if (onReadyCheck()) {
        this.prefillLootCombatant = { id: combatant.id, name: combatant.name };
      }
    });
  }

  onToggleTreasuryWithdrawPolicy(allow: boolean): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    this.campaignLootService
      .updateTreasuryPolicy(camp, allow)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage(
            '🏦 TREASURY POLICY',
            allow ? 'Players can now withdraw & claim treasury loot.' : 'Player treasury withdrawals locked.'
          );
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage(
            '⚠️ POLICY UPDATE FAILED',
            formatApiError(err, 'Could not update treasury policy.')
          );
        },
      });
  }

  onDmDepositTreasury(payload: TreasuryDepositPayload): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const key = 'treasury-add';
    if (this.lootVaultBusyKey === key) return;
    const epoch = this.opEpoch;
    this.lootVaultBusyKey = key;
    this.campaignLootService
      .depositTreasury(camp, payload)
      .pipe(
        finalize(() => this.clearBusyKeyIfCurrent(epoch, camp, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          if (this.host.getCampaignName() !== camp) return;
          this.lootVaultSaveSuccessSeq += 1;
          this.rollToast.showMessage('🏦 TREASURY UPDATED', 'Added loot to Party Treasury.');
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage(
            '⚠️ DEPOSIT FAILED',
            formatApiError(err, 'Could not update Party Treasury.')
          );
        },
      });
  }

  onDmAssignTreasuryItem(event: { itemId: string; charId: string }): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const key = `assign:${event.itemId}`;
    if (this.lootVaultBusyKey === key) return;
    const epoch = this.opEpoch;
    this.lootVaultBusyKey = key;
    this.campaignLootService
      .claimTreasuryItem(camp, event.itemId, event.charId)
      .pipe(
        finalize(() => this.clearBusyKeyIfCurrent(epoch, camp, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          if (this.host.getCampaignName() !== camp) return;
          this.host.loadParty();
          this.rollToast.showMessage('🎁 ITEM ASSIGNED', 'Assigned treasury item to hero sheet.');
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage(
            '⚠️ ASSIGN FAILED',
            formatApiError(err, 'Could not assign item.')
          );
        },
      });
  }

  async onDmDeleteTreasuryItem(item: LootStashItem): Promise<void> {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const ok = await this.confirmDialog.ask({
      title: 'Remove Treasury Item?',
      message: `Remove "${item.name}" from the Shared Party Treasury?`,
      confirmLabel: 'Remove',
      tone: 'danger',
    });
    if (!ok || this.host.getCampaignName() !== camp) return;
    const key = `delete-item:${item.item_id}`;
    if (this.lootVaultBusyKey === key) return;
    const epoch = this.opEpoch;
    this.lootVaultBusyKey = key;
    this.campaignLootService
      .deleteTreasuryItem(camp, item.item_id)
      .pipe(
        finalize(() => this.clearBusyKeyIfCurrent(epoch, camp, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('🗑️ REMOVED', `Removed "${item.name}" from treasury.`);
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage(
            '⚠️ REMOVE FAILED',
            formatApiError(err, 'Could not remove item.')
          );
        },
      });
  }

  onDmCreateContainer(payload: CreateContainerPayload): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const key = 'container-save';
    if (this.lootVaultBusyKey === key) return;
    const epoch = this.opEpoch;
    this.lootVaultBusyKey = key;
    this.campaignLootService
      .createContainer(camp, payload)
      .pipe(
        finalize(() => this.clearBusyKeyIfCurrent(epoch, camp, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (created) => {
          if (this.host.getCampaignName() !== camp) return;
          this.prefillLootCombatant = null;
          this.lootVaultSaveSuccessSeq += 1;
          this.rollToast.showMessage(
            '🎁 CONTAINER CREATED',
            `Created "${created.name}" (${created.is_revealed ? 'Revealed' : 'Hidden'}).`
          );
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage(
            '⚠️ CREATE FAILED',
            formatApiError(err, 'Could not create loot container.')
          );
        },
      });
  }

  onDmUpdateContainer(event: { containerId: string; payload: UpdateContainerPayload }): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const isModalEdit = event.payload.name !== undefined;
    let key: string;
    if (isModalEdit) {
      key = 'container-save';
    } else if (event.payload.is_revealed !== undefined) {
      key = `reveal:${event.containerId}`;
    } else if (event.payload.is_locked !== undefined) {
      key = `lock:${event.containerId}`;
    } else {
      key = `update:${event.containerId}`;
    }
    if (this.lootVaultBusyKey === key) return;
    const epoch = this.opEpoch;
    this.lootVaultBusyKey = key;
    this.campaignLootService
      .updateContainer(camp, event.containerId, event.payload)
      .pipe(
        finalize(() => this.clearBusyKeyIfCurrent(epoch, camp, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (updated) => {
          if (this.host.getCampaignName() !== camp) return;
          if (isModalEdit) {
            this.prefillLootCombatant = null;
            this.lootVaultSaveSuccessSeq += 1;
            this.rollToast.showMessage('🎁 CONTAINER UPDATED', `Updated "${updated.name}".`);
          } else if (event.payload.is_revealed !== undefined) {
            this.rollToast.showMessage(
              updated.is_revealed ? '👁️ LOOT REVEALED' : '🙈 LOOT HIDDEN',
              updated.is_revealed
                ? `"${updated.name}" is now visible for players to loot.`
                : `"${updated.name}" is now hidden from players.`
            );
          } else {
            this.rollToast.showMessage('🎁 CONTAINER UPDATED', `Updated "${updated.name}".`);
          }
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          if (err?.status === 409) {
            this.campaignLootService
              .loadContainers(camp)
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({ error: () => {} });
          }
          this.rollToast.showMessage(
            '⚠️ UPDATE FAILED',
            formatApiError(err, 'Could not update loot container.')
          );
        },
      });
  }

  async onDmDeleteContainer(container: LootContainer): Promise<void> {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const ok = await this.confirmDialog.ask({
      title: 'Delete Loot Container?',
      message: `Delete "${container.name}" and any unclaimed loot inside it?`,
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok || this.host.getCampaignName() !== camp) return;
    const key = `delete-container:${container.container_id}`;
    if (this.lootVaultBusyKey === key) return;
    const epoch = this.opEpoch;
    this.lootVaultBusyKey = key;
    this.campaignLootService
      .deleteContainer(camp, container.container_id)
      .pipe(
        finalize(() => this.clearBusyKeyIfCurrent(epoch, camp, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('🗑️ DELETED', `Deleted "${container.name}".`);
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage(
            '⚠️ DELETE FAILED',
            formatApiError(err, 'Could not delete loot container.')
          );
        },
      });
  }
}
