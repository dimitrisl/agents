import { HttpClient } from '@angular/common/http';
import { DestroyRef, Injectable, OnDestroy, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { finalize } from 'rxjs';
import type { CharacterSchema } from '../../../core/models/character.model';
import {
  CampaignMessages,
  CampaignRollLog,
  RollRequest,
  Whisper,
  campaignUrl,
} from '../../../core/models/campaign.model';
import { buildInboxFeed, type InboxEntry } from '../../../core/models/campaign-inbox';
import type { LootContainer, PartyTreasury } from '../../../core/models/campaign-loot.model';
import {
  ROLL_PROMPT_TIMEOUT_SECONDS,
  dropStalePrompts,
  isAwaitingPlayer,
  shouldPrompt,
} from '../../../core/models/roll-prompt';
import type { ScenePopupDismissPayload, ScenePopupPayload } from '../../../core/models/story-scene.model';
import { isAutoFailSave, isDeceasedByExhaustion } from '../../../core/rules';
import { CampaignLootService } from '../../../core/services/campaign-loot.service';
import { CharacterStateService } from '../../../core/services/character-state.service';
import type { DiceRoll, RollMode } from '../../../core/services/dice.service';
import { HapticsService } from '../../../core/services/haptics.service';
import { HomebrewService } from '../../../core/services/homebrew.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import type { WsMessage } from '../../../core/services/websocket.service';
import { ForgeConfirmService } from '../../../shared/ui';
import { environment } from '../../../../environments/environment';
import { PlayerCombatRollService } from './player-combat-roll.service';
import { PlayerLootChronicleService } from './player-loot-chronicle.service';
import { PlayerSaveCoordinatorService } from './player-save-coordinator.service';
import {
  RollTarget,
  applyExhaustionDelta,
  formatLootSummary,
  getConditionAutoFailReason,
  isOwnWhisper,
  isRollRequestForCharacter,
  isWhisperForCharacter,
  mergePartyUpdateFields,
  timestampSortValue,
} from './player-sheet.utils';

export interface PlayerCampaignSyncHost {
  isCompanionMode: () => boolean;
  isViewingMobileWhisperChat: () => boolean;
  onCampaignJoined: () => void;
  markForCheck: () => void;
}

@Injectable()
export class PlayerCampaignSyncService implements OnDestroy {
  private readonly destroyRef = inject(DestroyRef);
  private readonly http = inject(HttpClient);
  private readonly router = inject(Router);
  private readonly charState = inject(CharacterStateService);
  private readonly campaignLootService = inject(CampaignLootService);
  private readonly homebrewService = inject(HomebrewService);
  private readonly rollToast = inject(RollToastService);
  private readonly haptics = inject(HapticsService);
  private readonly confirmDialog = inject(ForgeConfirmService);
  private readonly saveCoord = inject(PlayerSaveCoordinatorService);
  private readonly combatRoll = inject(PlayerCombatRollService);
  private readonly lootChronicle = inject(PlayerLootChronicleService);

  private host: Partial<PlayerCampaignSyncHost> = {};

  showJoinModal = signal(false);
  isJoining = signal(false);
  joinInviteCode = '';
  showWhisperInbox = signal(false);
  latestUnreadWhisper = signal<Whisper | null>(null);
  unreadWhisperCount = signal<number>(0);
  activeScenePopup = signal<ScenePopupPayload | null>(null);

  encounterState: any = null;
  whisperHistory: Whisper[] = [];
  rollRequestHistory: RollRequest[] = [];
  rollLogHistory: CampaignRollLog[] = [];
  inboxFeed: InboxEntry[] = [];
  unreadMessages = 0;
  whisperReply = '';
  isSendingWhisperReply = false;
  pendingFeedScroll = false;

  activeRollPrompt: RollRequest | null = null;
  promptRollMode: RollMode = 'normal';
  promptSituationalBonus = 0;
  promptManualRoll: number | null = null;
  promptSecondsRemaining = 0;

  private loadedCampaignMessageKey: string | null = null;
  private resolvedRollRequestIds = new Set<string>();
  private rollPromptQueue: RollRequest[] = [];
  private promptTimer: ReturnType<typeof setInterval> | null = null;

  bindHost(host: PlayerCampaignSyncHost): void {
    this.host = host;
  }

  ngOnDestroy(): void {
    this.clearPromptCountdown();
  }

  resetCommsState(): void {
    this.whisperHistory = [];
    this.rollRequestHistory = [];
    this.rollLogHistory = [];
    this.unreadMessages = 0;
    this.unreadWhisperCount.set(0);
    this.latestUnreadWhisper.set(null);
    this.whisperReply = '';
    this.showWhisperInbox.set(false);
    this.loadedCampaignMessageKey = null;
    this.encounterState = null;
    this.activeScenePopup.set(null);
    this.clearRollPrompts();
    this.rebuildInboxFeed();
  }

  clearMobileUnreadWhispers(): void {
    this.unreadMessages = 0;
    this.unreadWhisperCount.set(0);
    this.latestUnreadWhisper.set(null);
    this.pendingFeedScroll = true;
  }

  rebuildInboxFeed(): void {
    this.inboxFeed = buildInboxFeed(
      this.whisperHistory,
      this.rollRequestHistory,
      this.rollLogHistory
    );
    this.pendingFeedScroll = true;
  }

  get isMyTurn(): boolean {
    const char = this.charState.activeCharacter();
    if (!char || !this.encounterState?.combatants?.length) return false;
    const active = this.encounterState.combatants.find(
      (c: any) => c.id === this.encounterState.activeCombatantId
    );
    return active ? (active.name || '').toLowerCase() === (char.char_name || '').toLowerCase() : false;
  }

  get isOnDeck(): boolean {
    const char = this.charState.activeCharacter();
    if (!char || !this.encounterState?.combatants?.length || this.isMyTurn) return false;
    const combatants = this.encounterState.combatants;
    const activeIdx = combatants.findIndex((c: any) => c.id === this.encounterState.activeCombatantId);
    if (activeIdx < 0) return false;
    const nextIdx = (activeIdx + 1) % combatants.length;
    const next = combatants[nextIdx];
    return next ? (next.name || '').toLowerCase() === (char.char_name || '').toLowerCase() : false;
  }

  // --- Active Encounter & Campaign Message History ---

  loadActiveEncounter(campaignName: string): void {
    if (!campaignName) {
      this.encounterState = null;
      return;
    }
    this.http
      .get<any>(campaignUrl(campaignName, 'encounter'))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (enc) => {
          if (this.charState.activeCharacter()?.active_campaign === campaignName) {
            this.encounterState = enc;
          }
        },
        error: () => {
          // Safe fallback if encounter endpoint errors or no active encounter
        },
      });
  }

  loadCampaignMessageHistory(
    campaignName: string,
    charSnapshot: CharacterSchema,
    isCatchUp = false
  ): void {
    const charKey = charSnapshot.char_id || charSnapshot.char_name;
    const key = `${campaignName}::${charKey}`;
    if (!isCatchUp && this.loadedCampaignMessageKey === key) return;

    this.http
      .get<CampaignMessages>(campaignUrl(campaignName, 'messages'))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (messages) => {
          const char = this.charState.activeCharacter();
          const currentCharKey = char?.char_id || char?.char_name;
          if (char?.active_campaign !== campaignName || currentCharKey !== charKey) return;
          if (!isCatchUp) {
            this.loadedCampaignMessageKey = key;
          }

          const whispers = (messages.whispers || []).filter((whisper) =>
            isWhisperForCharacter(whisper, char)
          );
          const requests = (messages.roll_requests || []).filter((request) =>
            isRollRequestForCharacter(request, char)
          );
          const rollLogs = messages.roll_logs || [];

          if (!isCatchUp) {
            this.whisperHistory = whispers.sort(
              (a, b) => timestampSortValue(a.timestamp) - timestampSortValue(b.timestamp)
            );
            this.rollRequestHistory = requests.sort(
              (a, b) => timestampSortValue(a.created_at) - timestampSortValue(b.created_at)
            );
            this.rollLogHistory = [...rollLogs].sort(
              (a, b) => timestampSortValue(a.created_at) - timestampSortValue(b.created_at)
            );
            this.unreadMessages = 0;
            this.rebuildInboxFeed();

            for (const req of this.rollRequestHistory) {
              if (req.status === 'pending') {
                this.enqueueRollPrompt(req);
              }
            }
            return;
          }

          for (const whisper of whispers) {
            this.addWhisper(whisper, !isOwnWhisper(whisper, char));
          }
          for (const request of requests) {
            this.mergeRollRequestFromHistory(request);
          }
          if (rollLogs.length > 0) {
            const seenIds = new Set(this.rollLogHistory.map((item) => item.id).filter(Boolean));
            const incoming = rollLogs.filter((item) => !item.id || !seenIds.has(item.id));
            if (incoming.length > 0) {
              this.rollLogHistory = [...this.rollLogHistory, ...incoming].sort(
                (a, b) => timestampSortValue(a.created_at) - timestampSortValue(b.created_at)
              );
              this.rebuildInboxFeed();
            }
          }
        },
        error: () => {
          if (isCatchUp) return;
          this.whisperHistory = [];
          this.rollRequestHistory = [];
          this.rollLogHistory = [];
          this.rebuildInboxFeed();
        },
      });
  }

  private mergeRollRequestFromHistory(request: RollRequest): void {
    const existing = request.id
      ? this.rollRequestHistory.find((item) => item.id === request.id)
      : undefined;

    if (!existing) {
      this.addRollRequest(request, true);
      this.enqueueRollPrompt(request);
      return;
    }

    if (existing.status !== request.status || existing.result !== request.result) {
      this.rollRequestHistory = this.rollRequestHistory.map((item) =>
        item.id === request.id ? request : item
      );
      this.rebuildInboxFeed();
    }

    this.rollPromptQueue = dropStalePrompts(this.rollPromptQueue, request);
    if (this.activeRollPrompt?.id === request.id && !isAwaitingPlayer(request)) {
      this.finishRollPrompt();
    }
  }

  // --- WebSocket Event Dispatcher ---

  handleWsMessage(msg: WsMessage): void {
    const char = this.charState.activeCharacter();
    if (!char) return;

    if (msg.type === 'roll_request') {
      const req = msg['payload'] as RollRequest | undefined;
      if (!req) return;
      if (isRollRequestForCharacter(req, char)) {
        this.addRollRequest(req, true);
        this.enqueueRollPrompt(req);
      } else if (char.active_campaign) {
        const sibling = this.findOtherOwnedCampaignCharacter(
          char.active_campaign,
          char,
          req.target_char_id
        );
        if (sibling) {
          this.rollToast.showMessage(
            `🎲 ROLL REQUEST → ${sibling.char_name}`,
            `Switch sheet to ${sibling.char_name} for ${req.stat || req.roll_type}${req.reason ? ' · ' + req.reason : ''}.`
          );
        }
      }
    } else if (msg.type === 'encounter_update') {
      const wasMyTurn = this.isMyTurn;
      this.encounterState = msg['payload'];
      if (!wasMyTurn && this.isMyTurn) {
        this.haptics.turnAlert();
        this.rollToast.showMessage("⚔️ IT'S YOUR TURN!", 'The DM advanced initiative to your turn!');
      }
    } else if (msg.type === 'party_update') {
      const payload = msg['payload'];
      if (payload && payload.action === 'removed' && payload.char_id === char.char_id) {
        this.charState
          .loadCharacters()
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe(() => this.router.navigate(['/']));
        return;
      }
      this.applyDmPartyUpdate(payload, char);
    } else if (msg.type === 'campaign_deleted') {
      this.charState
        .loadCharacters()
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe(() => this.router.navigate(['/']));
    } else if (msg.type === 'homebrew_created') {
      if (char.active_campaign) {
        this.homebrewService
          .loadHomebrew(char.active_campaign)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe();
      }
    } else if (msg.type === 'loot_distributed') {
      this.handleLootDistributedWs(msg['payload'], char);
    } else if (msg.type === 'treasury_update') {
      this.campaignLootService.applyTreasuryUpdate(msg['payload'] as PartyTreasury);
    } else if (msg.type === 'loot_containers_update') {
      this.campaignLootService.applyContainersUpdate(
        msg['payload'] as LootContainer[],
        msg['campaign_name'] as string | undefined
      );
    } else if (msg.type === 'loot_claimed') {
      this.handleLootClaimedWs(msg['payload'], char);
    } else if (msg.type === 'whisper') {
      this.handleWhisperWs(msg['payload'] as Whisper | undefined, char);
    } else if (msg.type === 'campaign_roll') {
      const rollLog = msg['payload'] as CampaignRollLog | undefined;
      if (rollLog) this.addRollLog(rollLog);
    } else if (msg.type === 'scene_popup') {
      this.handleScenePopupWs(msg['payload'] as ScenePopupPayload | undefined, char);
    } else if (msg.type === 'scene_popup_dismiss') {
      this.handleScenePopupDismissWs(msg['payload'] as ScenePopupDismissPayload | undefined, char);
    } else if (msg.type === 'chronicle_update') {
      const payload = msg['payload'];
      if (
        char.active_campaign &&
        (!payload?.campaign_name || payload.campaign_name === char.active_campaign)
      ) {
        this.lootChronicle.refreshPlayerChronicleSection(char.active_campaign, payload?.section);
      }
    }
  }

  private handleLootDistributedWs(payload: any, char: CharacterSchema): void {
    if (payload?.to_treasury) {
      const summary = formatLootSummary(payload.currency, payload.items);
      this.rollToast.showMessage(
        '🏦 PARTY TREASURY',
        `The DM added loot to the Shared Party Treasury${summary}!`
      );
    } else if (char.char_id && payload?.character_ids?.includes(char.char_id)) {
      this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
      const mine = payload.per_character?.[char.char_id];
      const summary = formatLootSummary(
        mine ? mine.currency : payload.currency,
        mine ? mine.items : payload.items
      );
      this.rollToast.showMessage('💰 LOOT RECEIVED', `The DM awarded loot${summary}!`);
    } else if (char.active_campaign && Array.isArray(payload?.character_ids)) {
      const sibling = payload.character_ids
        .map((cid: string) => this.findOtherOwnedCampaignCharacter(char.active_campaign!, char, cid))
        .find((other: CharacterSchema | null) => !!other);
      if (sibling?.char_id) {
        this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
        const theirs = payload.per_character?.[sibling.char_id];
        const summary = formatLootSummary(
          theirs ? theirs.currency : payload.currency,
          theirs ? theirs.items : payload.items
        );
        this.rollToast.showMessage(
          `💰 LOOT → ${sibling.char_name}`,
          `The DM awarded loot to ${sibling.char_name}${summary}!`
        );
      }
    }
  }

  private handleLootClaimedWs(p: any, char: CharacterSchema): void {
    if (char.char_id === p?.char_id && this.lootChronicle.isOwnRecentClaim(char.char_id)) {
      return;
    }
    if (p?.claimant_name && p?.summary) {
      const dest = p.target === 'treasury' ? ' → Party Treasury' : '';
      this.rollToast.showMessage(
        '🎁 LOOT CLAIMED',
        `${p.claimant_name} looted ${p.summary} from ${p.container_name || 'container'}${dest}.`
      );
    }
    if (p?.char_id && p.target === 'character') {
      const isActiveChar = char.char_id === p.char_id;
      const isSiblingChar =
        !isActiveChar &&
        !!char.active_campaign &&
        !!this.findOtherOwnedCampaignCharacter(char.active_campaign, char, p.char_id);
      if (isActiveChar || isSiblingChar) {
        this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
      }
    }
  }

  private handleWhisperWs(whisper: Whisper | undefined, char: CharacterSchema): void {
    if (!whisper) return;
    if (!isWhisperForCharacter(whisper, char)) {
      if (char.active_campaign) {
        const sibling = this.findOtherOwnedCampaignCharacter(
          char.active_campaign,
          char,
          whisper.recipient_character_id
        );
        if (sibling) {
          this.rollToast.showMessage(
            `💬 WHISPER → ${sibling.char_name}`,
            `From ${whisper.sender}: ${whisper.message}`
          );
        }
      }
      return;
    }

    const ownReply = isOwnWhisper(whisper, char);
    this.addWhisper(whisper, !ownReply);
    if (!ownReply) {
      if (this.host.isCompanionMode?.()) {
        this.haptics.lightTap();
      } else {
        this.rollToast.showMessage(`💬 WHISPER FROM ${whisper.sender}`, whisper.message);
      }
    }
  }

  private handleScenePopupWs(popup: ScenePopupPayload | undefined, char: CharacterSchema): void {
    if (!char.active_campaign || !popup || !popup.image_url) return;
    const isTargetedToOthers =
      popup.target_mode === 'selected' &&
      Array.isArray(popup.target_char_ids) &&
      (!char.char_id || !popup.target_char_ids.includes(char.char_id));
    if (isTargetedToOthers) {
      const targetSibling = popup.target_char_ids!
        .map((cid) => this.findOtherOwnedCampaignCharacter(char.active_campaign!, char, cid))
        .find((sibling) => !!sibling);
      if (targetSibling) {
        this.rollToast.showMessage(
          `🎭 SCENE REVEAL → ${targetSibling.char_name}`,
          `Private reveal "${popup.title}" was sent to ${targetSibling.char_name}. Switch sheets and ask the DM to re-cast if needed.`
        );
      }
      return;
    }
    this.activeScenePopup.set(popup);
    if (this.host.isCompanionMode?.()) {
      this.haptics.lightTap();
    }
    this.host.markForCheck?.();
  }

  private handleScenePopupDismissWs(
    payload: ScenePopupDismissPayload | undefined,
    char: CharacterSchema
  ): void {
    if (!char.active_campaign || !this.activeScenePopup()) return;
    const appliesToMe =
      !payload ||
      payload.target_mode !== 'selected' ||
      !Array.isArray(payload.target_char_ids) ||
      (!!char.char_id && payload.target_char_ids.includes(char.char_id));
    if (appliesToMe) {
      this.activeScenePopup.set(null);
      this.host.markForCheck?.();
    }
  }

  private findOtherOwnedCampaignCharacter(
    campaignName: string,
    activeChar: CharacterSchema,
    targetCharId?: string | null
  ): CharacterSchema | undefined {
    if (!targetCharId) return undefined;
    return this.charState.characters().find(
      (candidate) =>
        candidate.active_campaign === campaignName &&
        candidate.char_id === targetCharId &&
        candidate.char_id !== activeChar.char_id
    );
  }

  // --- DM Party Update Synchronization ---

  private applyDmPartyUpdate(payload: any, char: CharacterSchema): void {
    if (!payload || payload.char_id !== char.char_id) return;

    const hasServerDerived = payload.skills !== undefined || payload.saving_throw_values !== undefined;

    if (payload.source === 'player') {
      if (typeof payload.version === 'number' && this.saveCoord.hasPendingSave(char.char_id)) {
        // Record server version from an in-flight local save without clobbering newer optimistic edits
        this.saveCoord.rememberVersion({ ...char, version: payload.version });
        return;
      }
      if (typeof payload.version === 'number' && payload.version > this.saveCoord.knownVersion(char)) {
        let synced: CharacterSchema = { ...char };
        if (typeof payload.exhaustion_level === 'number' && !hasServerDerived) {
          synced = applyExhaustionDelta(synced, payload.exhaustion_level);
        }
        mergePartyUpdateFields(synced, payload, hasServerDerived || typeof payload.exhaustion_level !== 'number');
        this.saveCoord.rememberVersion(synced);
        this.charState.activeCharacter.set(synced);
        this.charState.upsertCharacter(synced);
        if (payload.action === 'level_up') {
          this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
        }
      }
      return;
    }

    const previousHp = char.hp_current ?? char.hp_max;
    const prevShortUnlocked = !!char.dm_short_rest_unlocked;
    const prevLongUnlocked = !!char.dm_long_rest_unlocked;
    const prevLevelUpUnlocked = !!char.dm_level_up_unlocked;
    const prevMagicSuppressed = !!char.magic_items_suppressed;
    const prevDeceased = isDeceasedByExhaustion(char);

    let updated: CharacterSchema = { ...char };
    if (typeof payload.exhaustion_level === 'number' && !hasServerDerived) {
      if (typeof payload.exhaustion_bypass === 'boolean') {
        updated.exhaustion_bypass = payload.exhaustion_bypass;
      }
      updated = applyExhaustionDelta(updated, payload.exhaustion_level);
    }
    mergePartyUpdateFields(updated, payload, hasServerDerived);

    if (previousHp === 0 && (updated.hp_current ?? 0) > 0) {
      updated.death_saves = { successes: 0, failures: 0 };
    }

    const hp = updated.hp_current ?? updated.hp_max;
    const nextDeceased = isDeceasedByExhaustion(updated);

    if (payload.action === 'long_rest') {
      this.combatRoll.showConcentrationPrompt.set(false);
      this.rollToast.showMessage(
        '🌙 DM GRANTED LONG REST',
        `${updated.char_name} recovered HP (${hp}/${updated.hp_max}), spell slots, and resources.`
      );
    } else if (!prevDeceased && nextDeceased) {
      this.combatRoll.showConcentrationPrompt.set(false);
      this.rollToast.showMessage(
        '💀 EXHAUSTION LEVEL 6 — DECEASED',
        `${updated.char_name} reached Exhaustion Level 6 (HP 0, Speed 0).`
      );
    } else if (hp !== previousHp) {
      const delta = hp - previousHp;
      const verb = delta < 0 ? `took ${Math.abs(delta)} damage` : `healed ${delta}`;
      this.rollToast.showMessage('❤️ DM UPDATED YOUR HP', `You ${verb} — now ${hp}/${updated.hp_max}.`);

      if (delta < 0) {
        if (hp === 0) {
          updated.concentrating_on = undefined;
          this.combatRoll.showConcentrationPrompt.set(false);
          this.rollToast.showMessage('💥 CONCENTRATION BROKEN', 'You dropped to 0 HP and lost concentration.');
        } else if (updated.concentrating_on) {
          const damage = Math.abs(delta);
          const dc = Math.max(10, Math.floor(damage / 2));
          this.combatRoll.concentrationDc.set(dc);
          this.combatRoll.showConcentrationPrompt.set(true);
        }
      }
    }

    if (!prevShortUnlocked && updated.dm_short_rest_unlocked) {
      this.rollToast.showMessage('🔓 SHORT REST UNLOCKED', 'The DM granted your party a Short Rest.');
    }
    if (!prevLongUnlocked && updated.dm_long_rest_unlocked) {
      this.rollToast.showMessage('🔓 LONG REST UNLOCKED', 'The DM granted your party a Long Rest.');
    }
    if (!prevLevelUpUnlocked && updated.dm_level_up_unlocked) {
      this.rollToast.showMessage('🔓 LEVEL UP UNLOCKED', 'The DM unlocked Level Up for your hero!');
    }
    if (prevMagicSuppressed !== !!updated.magic_items_suppressed) {
      this.rollToast.showMessage(
        updated.magic_items_suppressed ? '🏜️ MAGIC ITEMS SUPPRESSED' : '✨ MAGIC ITEMS RESTORED',
        updated.magic_items_suppressed
          ? 'The DM suppressed magic item properties (Athas / Antimagic).'
          : 'Your magic item bonuses are active again.'
      );
    }

    this.saveCoord.rememberVersion(updated);
    this.charState.activeCharacter.set(updated);
    this.charState.upsertCharacter(updated);
  }

  // --- Roll Request Prompt Queue (#26) ---

  get queuedRollPromptCount(): number {
    return this.rollPromptQueue.length;
  }

  get activeRollPromptLabel(): string {
    return this.activeRollPromptTarget?.label ?? '';
  }

  get activeRollPromptModifier(): number {
    return this.activeRollPromptTarget?.modifier ?? 0;
  }

  private get activeRollPromptTarget(): RollTarget | null {
    const request = this.activeRollPrompt;
    return request ? this.combatRoll.resolveTarget(request.roll_type, request.stat) : null;
  }

  get activeRollPromptAutoFailReason(): string | null {
    const request = this.activeRollPrompt;
    const char = this.charState.activeCharacter();
    if (!request || !char) return null;
    const norm = request.roll_type.toLowerCase().replace(/[\s-]+/g, '_');
    const isSave = norm === 'save' || norm === 'saving_throw' || norm === 'savingthrow';
    if (isSave && isAutoFailSave(char, request.stat)) {
      return getConditionAutoFailReason(char);
    }
    return null;
  }

  enqueueRollPrompt(request: RollRequest): void {
    const promptable = shouldPrompt(request, {
      answeredIds: this.resolvedRollRequestIds,
      queued: this.rollPromptQueue,
      active: this.activeRollPrompt,
    });
    if (!promptable) return;

    if (this.activeRollPrompt) {
      this.rollPromptQueue = [...this.rollPromptQueue, request];
      this.rollToast.showMessage(
        '🎲 ANOTHER ROLL QUEUED',
        `The DM also wants a ${request.roll_type} (${request.stat}). You will be asked next.`
      );
      return;
    }

    this.startRollPrompt(request);
  }

  openRollPrompt(request: RollRequest): void {
    if (request.id && this.resolvedRollRequestIds.has(request.id)) return;
    if (this.activeRollPrompt?.id === request.id) return;

    if (this.activeRollPrompt) {
      if (!this.rollPromptQueue.some((queued) => queued.id === request.id)) {
        this.rollPromptQueue = [...this.rollPromptQueue, request];
      }
      return;
    }

    this.rollPromptQueue = this.rollPromptQueue.filter((queued) => queued.id !== request.id);
    this.startRollPrompt(request);
  }

  confirmRollPrompt(): void {
    const request = this.activeRollPrompt;
    if (!request) return;

    const activeChar = this.charState.activeCharacter();
    const normReq = request.roll_type.toLowerCase().replace(/[\s-]+/g, '_');
    const isSaveReq = normReq === 'save' || normReq === 'saving_throw' || normReq === 'savingthrow';
    if (isSaveReq && isAutoFailSave(activeChar, request.stat)) {
      this.rollForRequest(request, this.promptRollMode, this.promptSituationalBonus);
    } else if (
      this.promptManualRoll !== null &&
      this.promptManualRoll !== undefined &&
      `${this.promptManualRoll}`.trim() !== ''
    ) {
      const raw = Math.max(1, Math.min(20, Number(this.promptManualRoll)));
      const target = this.combatRoll.resolveTarget(request.roll_type, request.stat);
      const modifier = (target ? target.modifier : 0) + this.promptSituationalBonus;
      const total = raw + modifier;
      const roll: DiceRoll = {
        total,
        expression: `1d20 (${raw}) ${modifier >= 0 ? '+' + modifier : modifier}`,
        raw,
        rolls: [raw],
        sides: 20,
        numDice: 1,
        modifier,
        mode: this.promptRollMode,
        isNat20: raw === 20,
        isNat1: raw === 1,
      };
      if (request.id) {
        this.resolvedRollRequestIds.add(request.id);
      }
      this.markRollRequestResolved(request, roll, this.promptSituationalBonus);
      this.submitRollRequestResult(request, roll, this.promptSituationalBonus);
      this.rollToast.showMessage(
        '🎲 PHYSICAL ROLL RECORDED',
        `Entered ${raw} for ${target ? target.label : request.stat} (Total: ${total}).`
      );
    } else {
      this.rollForRequest(request, this.promptRollMode, this.promptSituationalBonus);
    }
    this.promptManualRoll = null;
    this.finishRollPrompt();
  }

  dismissRollPrompt(): void {
    const request = this.activeRollPrompt;
    if (!request) return;

    this.markRollRequestMissed(request);
    this.finishRollPrompt();
  }

  onRollPromptOpenChange(open: boolean): void {
    if (!open && this.activeRollPrompt) {
      this.dismissRollPrompt();
    }
  }

  private rollForRequest(request: RollRequest, mode: RollMode, situationalBonus: number): void {
    if (request.id && this.resolvedRollRequestIds.has(request.id)) return;

    const roll = this.combatRoll.executeRollRequest(request.roll_type, request.stat, mode, situationalBonus);
    if (!roll) return;

    if (request.id) {
      this.resolvedRollRequestIds.add(request.id);
    }
    this.markRollRequestResolved(request, roll, situationalBonus);
    this.submitRollRequestResult(request, roll, situationalBonus);
  }

  private startRollPrompt(request: RollRequest): void {
    this.activeRollPrompt = request;
    this.promptRollMode = 'normal';
    this.promptSituationalBonus = 0;
    this.promptManualRoll = null;
    this.promptSecondsRemaining = ROLL_PROMPT_TIMEOUT_SECONDS;
    this.startPromptCountdown();
  }

  private finishRollPrompt(): void {
    this.clearPromptCountdown();
    this.activeRollPrompt = null;

    const [next, ...rest] = this.rollPromptQueue;
    if (!next) return;

    this.rollPromptQueue = rest;
    this.startRollPrompt(next);
  }

  private startPromptCountdown(): void {
    this.clearPromptCountdown();
    this.promptTimer = setInterval(() => {
      this.promptSecondsRemaining -= 1;
      if (this.promptSecondsRemaining > 0) return;

      const request = this.activeRollPrompt;
      this.dismissRollPrompt();
      if (request) {
        this.rollToast.showMessage(
          '⌛ ROLL MISSED',
          `You did not answer the DM's ${request.roll_type} (${request.stat}) in time. You can still roll it from the inbox.`
        );
      }
    }, 1000);
  }

  clearPromptCountdown(): void {
    if (this.promptTimer === null) return;
    clearInterval(this.promptTimer);
    this.promptTimer = null;
  }

  clearRollPrompts(): void {
    this.clearPromptCountdown();
    this.activeRollPrompt = null;
    this.rollPromptQueue = [];
    this.promptSecondsRemaining = 0;
  }

  // --- Inbox, Whispers & Campaign Join ---

  toggleWhisperInbox(): void {
    this.showWhisperInbox.set(!this.showWhisperInbox());
    if (this.showWhisperInbox()) {
      this.unreadMessages = 0;
      this.unreadWhisperCount.set(0);
      this.latestUnreadWhisper.set(null);
      this.pendingFeedScroll = true;
    }
  }

  closeWhisperInbox(): void {
    this.showWhisperInbox.set(false);
  }

  sendWhisperReply(): void {
    const char = this.charState.activeCharacter();
    const message = this.whisperReply.trim();
    if (!char?.active_campaign || !message || this.isSendingWhisperReply) return;

    this.isSendingWhisperReply = true;
    this.http
      .post<{ whisper: Whisper }>(campaignUrl(char.active_campaign, 'whisper'), {
        sender: char.char_name,
        sender_character_id: char.char_id,
        recipient: 'DM',
        message,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.isSendingWhisperReply = false;
          this.whisperReply = '';
          if (res?.whisper) {
            this.addWhisper(res.whisper, false);
          }
        },
        error: () => {
          this.isSendingWhisperReply = false;
          this.rollToast.showMessage(
            '⚠️ REPLY NOT SENT',
            'Your whisper did not reach the DM — try again.'
          );
        },
      });
  }

  sendQuickWhisper(text: string): void {
    this.whisperReply = text;
    this.sendWhisperReply();
  }

  async reportWhisper(whisper: Whisper): Promise<void> {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || !whisper.id) return;
    const reason = await this.confirmDialog.askPrompt({
      title: 'Report Message',
      message: 'Describe why this table message should be reviewed by moderators.',
      promptLabel: 'Reason',
      promptPlaceholder: 'Enter report reason...',
      confirmLabel: 'Submit Report',
      tone: 'danger',
    });
    if (!reason) return;

    this.http
      .post<{ success: boolean; message: string }>(
        campaignUrl(char.active_campaign, `whispers/${encodeURIComponent(whisper.id)}/report`),
        { reason }
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.whisperHistory = this.whisperHistory.map((w) =>
            w.id === whisper.id ? { ...w, has_open_report: true } : w
          );
          this.rebuildInboxFeed();
          this.rollToast.showMessage('REPORT SUBMITTED', 'Whisper has been reported to moderators.');
        },
        error: (err) => {
          const detail = err.error?.detail || 'Failed to submit report.';
          this.rollToast.showMessage('REPORT FAILED', detail);
        },
      });
  }

  addWhisper(whisper: Whisper, markUnread: boolean): void {
    if (whisper.id && this.whisperHistory.some((item) => item.id === whisper.id)) return;

    this.whisperHistory = [...this.whisperHistory, whisper].sort(
      (a, b) => timestampSortValue(a.timestamp) - timestampSortValue(b.timestamp)
    );
    this.rebuildInboxFeed();

    const inboxVisible = this.showWhisperInbox() || (this.host.isViewingMobileWhisperChat?.() ?? false);
    if (markUnread && !inboxVisible) {
      this.unreadMessages += 1;
      if (this.host.isCompanionMode?.()) {
        this.unreadWhisperCount.update((c) => c + 1);
        this.latestUnreadWhisper.set(whisper);
      }
    }
  }

  addRollLog(rollLog: CampaignRollLog): void {
    if (rollLog.id && this.rollLogHistory.some((item) => item.id === rollLog.id)) return;

    this.rollLogHistory = [...this.rollLogHistory, rollLog].sort(
      (a, b) => timestampSortValue(a.created_at) - timestampSortValue(b.created_at)
    );
    this.rebuildInboxFeed();
  }

  addRollRequest(request: RollRequest, markUnread: boolean): void {
    if (request.id && this.rollRequestHistory.some((item) => item.id === request.id)) return;

    this.rollRequestHistory = [...this.rollRequestHistory, request].sort(
      (a, b) => timestampSortValue(a.created_at) - timestampSortValue(b.created_at)
    );
    this.rebuildInboxFeed();

    const inboxVisible = this.showWhisperInbox() || (this.host.isViewingMobileWhisperChat?.() ?? false);
    if (markUnread && !inboxVisible) {
      this.unreadMessages += 1;
    }
  }

  private markRollRequestResolved(
    request: RollRequest,
    roll: DiceRoll,
    situationalBonus: number
  ): void {
    if (!request.id) return;

    this.rollRequestHistory = this.rollRequestHistory.map((item) =>
      item.id === request.id
        ? {
            ...item,
            status: 'resolved',
            result: {
              total: roll.total,
              expression: roll.expression,
              raw: roll.raw,
              rolls: roll.rolls,
              modifier: roll.modifier,
              mode: roll.mode,
              situational_bonus: situationalBonus,
            },
          }
        : item
    );
    this.rebuildInboxFeed();
  }

  private submitRollRequestResult(
    request: RollRequest,
    roll: DiceRoll,
    situationalBonus: number
  ): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || !request.id) return;

    this.http
      .post(campaignUrl(char.active_campaign, `roll-request/${request.id}/result`), {
        total: roll.total,
        expression: roll.expression,
        raw: roll.raw,
        rolls: roll.rolls,
        modifier: roll.modifier,
        mode: roll.mode,
        situational_bonus: situationalBonus,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        error: () =>
          this.rollToast.showMessage(
            '⚠️ ROLL RESULT NOT SENT',
            'The roll completed locally, but the DM did not receive the result.'
          ),
      });
  }

  private markRollRequestMissed(request: RollRequest): void {
    if (!request.id) return;

    this.rollRequestHistory = this.rollRequestHistory.map((item) =>
      item.id === request.id ? { ...item, status: 'missed' } : item
    );
    this.rebuildInboxFeed();

    const char = this.charState.activeCharacter();
    if (!char?.active_campaign) return;

    this.http
      .post(campaignUrl(char.active_campaign, `roll-request/${request.id}/miss`), {})
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ error: () => undefined });
  }

  joinCampaign(): void {
    const char = this.charState.activeCharacter();
    const code = this.joinInviteCode.trim();
    if (!char || !code || this.isJoining()) return;

    this.isJoining.set(true);
    this.http
      .post<any>(`${environment.apiBaseUrl}/campaigns/join`, {
        invite_code: code,
        char_filename: `${char.char_name.toLowerCase().replace(/\s+/g, '_')}_${char.char_id}.json`,
        character_id: char.char_id,
      })
      .pipe(
        finalize(() => this.isJoining.set(false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (res) => {
          this.showJoinModal.set(false);
          this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
          this.loadedCampaignMessageKey = null;
          this.host.onCampaignJoined?.();
          this.rollToast.showMessage(
            '🏰 CAMPAIGN JOINED',
            `Joined campaign "${res.campaign_name}" successfully!`
          );
        },
        error: (err) =>
          this.rollToast.showMessage('⚠️ JOIN FAILED', err.error?.detail || 'Failed to join campaign.'),
      });
  }
}
