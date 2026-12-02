import { Injectable, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, tap } from 'rxjs';
import { campaignUrl } from '../config/api-urls';
import type {
  CurrencySchema,
  EncounterPreset,
  EncounterPresetCombatant,
  EncounterPresetLoadResponse,
  LootClaimResponse,
  LootContainer,
  LootContainerKind,
  LootStashItem,
  PartyTreasury,
} from '../models/campaign-loot.model';

export interface CreatePresetPayload {
  name: string;
  description?: string;
  difficulty_hint?: string | null;
  combatants: EncounterPresetCombatant[];
}

export interface CreateContainerPayload {
  name: string;
  kind: LootContainerKind;
  combatant_id?: string | null;
  combatant_name?: string | null;
  is_revealed: boolean;
  is_locked?: boolean;
  dm_notes?: string;
  currency: CurrencySchema;
  items: Partial<LootStashItem>[];
}

export interface UpdateContainerPayload {
  name?: string;
  kind?: LootContainerKind;
  is_revealed?: boolean;
  is_locked?: boolean;
  dm_notes?: string;
  currency?: CurrencySchema;
  items?: Partial<LootStashItem>[];
  expected_version?: number;
}

export interface TreasuryDepositPayload {
  char_id?: string | null;
  currency?: CurrencySchema;
  items?: Partial<LootStashItem>[];
  homebrew_item_ids?: string[];
  hero_equipment_index?: number | null;
  hero_weapon_index?: number | null;
  reason?: string;
}

@Injectable({
  providedIn: 'root',
})
export class CampaignLootService {
  readonly presets = signal<EncounterPreset[]>([]);
  readonly treasury = signal<PartyTreasury | null>(null);
  readonly containers = signal<LootContainer[]>([]);
  readonly presetsLoading = signal(false);
  readonly treasuryLoading = signal(false);
  readonly containersLoading = signal(false);

  private activeCampaign: string | null = null;
  private presetsReqSeq = 0;
  private treasuryReqSeq = 0;
  private containersReqSeq = 0;

  constructor(private http: HttpClient) {}

  reset(campaignName: string | null = null): void {
    this.activeCampaign = campaignName;
    this.presetsReqSeq += 1;
    this.treasuryReqSeq += 1;
    this.containersReqSeq += 1;
    this.presets.set([]);
    this.treasury.set(null);
    this.containers.set([]);
    this.presetsLoading.set(false);
    this.treasuryLoading.set(false);
    this.containersLoading.set(false);
  }

  applyTreasuryUpdate(treasury: PartyTreasury | null): void {
    if (!treasury) return;
    if (this.activeCampaign && treasury.campaign_name !== this.activeCampaign) return;
    this.treasury.set(treasury);
  }

  applyContainersUpdate(containers: LootContainer[], campaignName?: string): void {
    if (!Array.isArray(containers)) return;
    if (this.activeCampaign) {
      const msgCampaign = campaignName || containers[0]?.campaign_name;
      if (msgCampaign && msgCampaign !== this.activeCampaign) return;
    }
    this.containers.set(containers);
  }

  // --- Encounter Presets (DM only) ---

  loadPresets(campaignName: string): Observable<EncounterPreset[]> {
    this.activeCampaign = campaignName;
    const seq = ++this.presetsReqSeq;
    this.presetsLoading.set(true);
    return this.http
      .get<EncounterPreset[]>(campaignUrl(campaignName, 'encounter-presets'))
      .pipe(
        tap({
          next: (list) => {
            if (seq === this.presetsReqSeq && this.activeCampaign === campaignName) {
              this.presets.set(list || []);
              this.presetsLoading.set(false);
            }
          },
          error: () => {
            if (seq === this.presetsReqSeq) {
              this.presetsLoading.set(false);
            }
          },
        })
      );
  }

  createPreset(campaignName: string, payload: CreatePresetPayload): Observable<EncounterPreset> {
    return this.http
      .post<EncounterPreset>(campaignUrl(campaignName, 'encounter-presets'), payload)
      .pipe(
        tap((created) => {
          if (this.activeCampaign === campaignName) {
            this.presets.set([
              created,
              ...this.presets().filter((p) => p.preset_id !== created.preset_id),
            ]);
          }
        })
      );
  }

  updatePreset(
    campaignName: string,
    presetId: string,
    payload: Partial<CreatePresetPayload>
  ): Observable<EncounterPreset> {
    return this.http
      .put<EncounterPreset>(
        campaignUrl(campaignName, `encounter-presets/${encodeURIComponent(presetId)}`),
        payload
      )
      .pipe(
        tap((updated) => {
          if (this.activeCampaign === campaignName) {
            this.presets.set(
              this.presets().map((p) => (p.preset_id === updated.preset_id ? updated : p))
            );
          }
        })
      );
  }

  deletePreset(campaignName: string, presetId: string): Observable<{ success: boolean }> {
    return this.http
      .delete<{ success: boolean }>(
        campaignUrl(campaignName, `encounter-presets/${encodeURIComponent(presetId)}`)
      )
      .pipe(
        tap(() => {
          if (this.activeCampaign === campaignName) {
            this.presets.set(this.presets().filter((p) => p.preset_id !== presetId));
          }
        })
      );
  }

  loadPresetIntoEncounter(
    campaignName: string,
    presetId: string,
    mode: 'replace' | 'append' = 'replace',
    includeParty = true
  ): Observable<EncounterPresetLoadResponse> {
    return this.http.post<EncounterPresetLoadResponse>(
      campaignUrl(campaignName, `encounter-presets/${encodeURIComponent(presetId)}/load`),
      { mode, include_party: includeParty }
    );
  }

  // --- Shared Party Treasury ---

  loadTreasury(campaignName: string): Observable<PartyTreasury> {
    this.activeCampaign = campaignName;
    const seq = ++this.treasuryReqSeq;
    this.treasuryLoading.set(true);
    return this.http.get<PartyTreasury>(campaignUrl(campaignName, 'treasury')).pipe(
      tap({
        next: (doc) => {
          if (seq === this.treasuryReqSeq && this.activeCampaign === campaignName) {
            this.treasury.set(doc);
            this.treasuryLoading.set(false);
          }
        },
        error: () => {
          if (seq === this.treasuryReqSeq) {
            this.treasuryLoading.set(false);
          }
        },
      })
    );
  }

  updateTreasuryPolicy(
    campaignName: string,
    allowPlayerWithdraw: boolean
  ): Observable<PartyTreasury> {
    return this.http
      .patch<PartyTreasury>(campaignUrl(campaignName, 'treasury/policy'), {
        allow_player_withdraw: allowPlayerWithdraw,
      })
      .pipe(tap((doc) => this.applyTreasuryUpdate(doc)));
  }

  depositTreasury(
    campaignName: string,
    payload: TreasuryDepositPayload
  ): Observable<PartyTreasury> {
    return this.http
      .post<PartyTreasury>(campaignUrl(campaignName, 'treasury/deposit'), payload)
      .pipe(tap((doc) => this.applyTreasuryUpdate(doc)));
  }

  withdrawTreasury(
    campaignName: string,
    payload: { char_id?: string | null; currency: CurrencySchema; reason?: string }
  ): Observable<PartyTreasury> {
    return this.http
      .post<PartyTreasury>(campaignUrl(campaignName, 'treasury/withdraw'), payload)
      .pipe(tap((doc) => this.applyTreasuryUpdate(doc)));
  }

  claimTreasuryItem(
    campaignName: string,
    itemId: string,
    charId: string
  ): Observable<PartyTreasury> {
    return this.http
      .post<PartyTreasury>(campaignUrl(campaignName, 'treasury/claim-item'), {
        item_id: itemId,
        char_id: charId,
      })
      .pipe(tap((doc) => this.applyTreasuryUpdate(doc)));
  }

  deleteTreasuryItem(campaignName: string, itemId: string): Observable<PartyTreasury> {
    return this.http
      .delete<PartyTreasury>(
        campaignUrl(campaignName, `treasury/items/${encodeURIComponent(itemId)}`)
      )
      .pipe(tap((doc) => this.applyTreasuryUpdate(doc)));
  }

  // --- Loot Containers (Corpses / Chests) ---

  loadContainers(campaignName: string): Observable<LootContainer[]> {
    this.activeCampaign = campaignName;
    const seq = ++this.containersReqSeq;
    this.containersLoading.set(true);
    return this.http.get<LootContainer[]>(campaignUrl(campaignName, 'loot-containers')).pipe(
      tap({
        next: (list) => {
          if (seq === this.containersReqSeq && this.activeCampaign === campaignName) {
            this.containers.set(list || []);
            this.containersLoading.set(false);
          }
        },
        error: () => {
          if (seq === this.containersReqSeq) {
            this.containersLoading.set(false);
          }
        },
      })
    );
  }

  createContainer(
    campaignName: string,
    payload: CreateContainerPayload
  ): Observable<LootContainer> {
    return this.http
      .post<LootContainer>(campaignUrl(campaignName, 'loot-containers'), payload)
      .pipe(
        tap((created) => {
          if (this.activeCampaign === campaignName) {
            this.containers.set([
              created,
              ...this.containers().filter((c) => c.container_id !== created.container_id),
            ]);
          }
        })
      );
  }

  updateContainer(
    campaignName: string,
    containerId: string,
    payload: UpdateContainerPayload
  ): Observable<LootContainer> {
    return this.http
      .patch<LootContainer>(
        campaignUrl(campaignName, `loot-containers/${encodeURIComponent(containerId)}`),
        payload
      )
      .pipe(
        tap((updated) => {
          if (this.activeCampaign === campaignName) {
            this.containers.set(
              this.containers().map((c) =>
                c.container_id === updated.container_id ? updated : c
              )
            );
          }
        })
      );
  }

  deleteContainer(campaignName: string, containerId: string): Observable<{ success: boolean }> {
    return this.http
      .delete<{ success: boolean }>(
        campaignUrl(campaignName, `loot-containers/${encodeURIComponent(containerId)}`)
      )
      .pipe(
        tap(() => {
          if (this.activeCampaign === campaignName) {
            this.containers.set(this.containers().filter((c) => c.container_id !== containerId));
          }
        })
      );
  }

  claimContainerItem(
    campaignName: string,
    containerId: string,
    payload: { item_id: string; target: 'character' | 'treasury'; char_id?: string | null }
  ): Observable<LootClaimResponse> {
    return this.http
      .post<LootClaimResponse>(
        campaignUrl(campaignName, `loot-containers/${encodeURIComponent(containerId)}/claim-item`),
        payload
      )
      .pipe(
        tap((res) => {
          if (this.activeCampaign === campaignName && res.container) {
            this.containers.set(
              this.containers().map((c) =>
                c.container_id === res.container.container_id ? res.container : c
              )
            );
          }
          if (res.treasury) {
            this.applyTreasuryUpdate(res.treasury);
          }
        })
      );
  }

  claimContainerCurrency(
    campaignName: string,
    containerId: string,
    payload: {
      target: 'character' | 'treasury';
      char_id?: string | null;
      currency?: CurrencySchema;
      take_all?: boolean;
    }
  ): Observable<LootClaimResponse> {
    return this.http
      .post<LootClaimResponse>(
        campaignUrl(
          campaignName,
          `loot-containers/${encodeURIComponent(containerId)}/claim-currency`
        ),
        payload
      )
      .pipe(
        tap((res) => {
          if (this.activeCampaign === campaignName && res.container) {
            this.containers.set(
              this.containers().map((c) =>
                c.container_id === res.container.container_id ? res.container : c
              )
            );
          }
          if (res.treasury) {
            this.applyTreasuryUpdate(res.treasury);
          }
        })
      );
  }
}
