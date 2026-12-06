import { HttpClient } from '@angular/common/http';
import { DestroyRef, Injectable, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { EMPTY, Subject } from 'rxjs';
import { catchError, debounceTime, switchMap, tap } from 'rxjs/operators';
import {
  CampaignMessages,
  CampaignRollLog,
  RollRequest,
  Whisper,
  campaignUrl,
} from '../../../core/models/campaign.model';
import type { PartyMember } from '../../../core/models/party.model';
import {
  abilityCheckModifier,
  hasConditionAdvantage,
  hasConditionDisadvantage,
  hasExhaustionDisadvantage,
  resolveRollMode,
} from '../../../core/rules';
import { DiceService } from '../../../core/services/dice.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { ForgeConfirmService } from '../../../shared/ui';
import { environment } from '../../../../environments/environment';
import type { DmModifiersSaveEvent } from '../modals/dm-modifiers-modal/dm-modifiers-modal.component';
import {
  LoadStatus,
  PARTY_STATE_DEBOUNCE_MS,
  PartyStateChanges,
  PartyStatePayload,
  findPartyTarget,
  formatApiError,
  formatRollSummary,
  isSameMember,
  mapServerPartyMember,
  memberAsRuleSheet,
  mergePartyUpdatePayload,
  readCustomPartyMembers,
  saveCustomPartyMembers,
  timestampSortValue,
} from './dm-workspace.utils';

export interface DmPartyCommsHost {
  getCampaignName: () => string;
  getActiveEdition: () => string;
  handleAuthFailure: (err: unknown) => boolean;
  onPartyLoaded: () => void;
  onPartyLoadError: () => void;
  onCustomMemberAdded: () => void;
  projectMemberOntoCombatants: (member: PartyMember) => void;
  addConditionToCombatants: (member: PartyMember, condition: string, expiresAtRound: number | null) => void;
  dropConditionFromCombatants: (member: PartyMember, condition: string) => void;
  ensurePartyMembersInCombat: (targets: PartyMember[]) => void;
}

@Injectable()
export class DmPartyCommsService {
  private readonly destroyRef = inject(DestroyRef);
  private readonly http = inject(HttpClient);
  private readonly dice = inject(DiceService);
  private readonly rollToast = inject(RollToastService);
  private readonly confirmDialog = inject(ForgeConfirmService);

  private host!: DmPartyCommsHost;

  partyStatus: LoadStatus = 'ready';
  partyMembers: PartyMember[] = [];
  onlineCharacters = new Set<string>();

  showModifiersModal = false;
  selectedModifierMember: PartyMember | null = null;

  showWhisperModal = false;
  whisperRecipient = 'All';
  whisperMessage = '';

  showDmInbox = false;
  inboxWhispers: Whisper[] = [];
  inboxRollRequests: RollRequest[] = [];
  inboxRollLogs: CampaignRollLog[] = [];
  unreadInboxMessages = 0;
  inboxReplyRecipient = 'All';
  inboxReplyMessage = '';
  isSendingInboxReply = false;

  private readonly defaultSaveReason = 'Dragon Breath Fire Save';
  private readonly defaultInitiativeReason = 'Combat begins — roll Initiative!';

  showRollModal = false;
  rollTargetMember = '';
  rollType = 'saving_throw';
  rollStat = 'DEX';
  rollReason = this.defaultSaveReason;
  isSecretRoll = false;
  manualRoll: number | null = null;

  private pendingPartyState = new Map<string, PartyStateChanges>();
  private partyStateSubjects = new Map<string, Subject<void>>();

  bindHost(host: DmPartyCommsHost): void {
    this.host = host;
  }

  get hasPendingPartyWrites(): boolean {
    return this.pendingPartyState.size > 0;
  }

  resetWorkspaceState(): void {
    this.flushAllPendingPartyState(null);
    this.partyMembers = [];
    this.partyStatus = 'ready';
    this.onlineCharacters.clear();
    this.rollTargetMember = '';
    this.inboxWhispers = [];
    this.inboxRollRequests = [];
    this.inboxRollLogs = [];
    this.unreadInboxMessages = 0;
    this.showDmInbox = false;
    this.isSendingInboxReply = false;
    this.showModifiersModal = false;
    this.selectedModifierMember = null;
    this.showWhisperModal = false;
    this.showRollModal = false;
  }

  resetForCampaignSwitch(): void {
    this.showDmInbox = false;
    this.inboxReplyMessage = '';
    this.inboxReplyRecipient = 'All';
    this.isSendingInboxReply = false;
  }

  get partyAverageLevel(): number {
    if (this.partyMembers.length === 0) return 0;
    const total = this.partyMembers.reduce((sum, member) => sum + (member.level || 0), 0);
    return Math.round(total / this.partyMembers.length);
  }

  findTarget(value: string): PartyMember | undefined {
    return findPartyTarget(this.partyMembers, value);
  }

  onDmInboxOpenChange(open: boolean): void {
    this.showDmInbox = open;
    if (open) {
      this.unreadInboxMessages = 0;
    }
  }

  onRollTypeChange(newType: string): void {
    this.rollType = newType;
    const isDefaultReason =
      !this.rollReason.trim() ||
      this.rollReason === this.defaultSaveReason ||
      this.rollReason === this.defaultInitiativeReason;

    if (newType === 'skill_check') {
      this.rollStat = 'Perception';
      if (isDefaultReason) this.rollReason = this.defaultSaveReason;
    } else if (newType === 'initiative') {
      this.rollStat = 'Initiative';
      if (isDefaultReason) this.rollReason = this.defaultInitiativeReason;
    } else {
      this.rollStat = 'DEX';
      if (isDefaultReason) this.rollReason = this.defaultSaveReason;
    }
  }

  applyPresenceSync(characters: string[]): void {
    this.onlineCharacters = new Set(characters);
    this.partyMembers = this.partyMembers.map((m) => {
      const isOnline = this.onlineCharacters.has(m.name);
      m.isOnline = isOnline;
      return { ...m, isOnline };
    });
  }

  applyPresenceUpdate(character: string, status: string): void {
    if (status === 'online') {
      this.onlineCharacters.add(character);
    } else {
      this.onlineCharacters.delete(character);
    }
    const isOnline = status === 'online';
    this.partyMembers = this.partyMembers.map((m) => {
      if (m.name === character) {
        m.isOnline = isOnline;
        return { ...m, isOnline };
      }
      return m;
    });
  }

  loadParty(): void {
    const requestedCampaign = this.host.getCampaignName();
    if (!requestedCampaign) return;

    this.partyStatus = 'loading';
    this.http
      .get<any[]>(campaignUrl(requestedCampaign, 'party'))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (chars) => {
          if (requestedCampaign !== this.host.getCampaignName()) return;
          const serverMembers = (chars || []).map((char) =>
            mapServerPartyMember(char, this.onlineCharacters)
          );
          const customMembers = readCustomPartyMembers(requestedCampaign);
          this.partyMembers = [...serverMembers, ...customMembers];
          this.partyStatus = 'ready';
          this.rollTargetMember = this.partyMembers[0]?.char_id || this.partyMembers[0]?.name || '';
          this.host.onPartyLoaded();
        },
        error: (err) => {
          if (requestedCampaign !== this.host.getCampaignName()) return;
          if (this.host.handleAuthFailure(err)) return;
          this.partyMembers = [];
          this.partyStatus = 'error';
          this.rollTargetMember = '';
          this.host.onPartyLoadError();
        },
      });
  }

  addCustomPartyMember(params: {
    name: string;
    charClass: string;
    level: number;
    hp: number;
    ac: number;
  }): boolean {
    const camp = this.host.getCampaignName();
    const name = params.name.trim();
    if (!name || !camp) return false;

    const hp = Math.max(1, Number(params.hp) || 10);
    const ac = Math.max(1, Number(params.ac) || 10);
    const level = Math.max(1, Math.min(20, Number(params.level) || 1));
    const paperHero: PartyMember = {
      name,
      char_class: params.charClass.trim() || 'Adventurer',
      level,
      hp_current: hp,
      hp_max: hp,
      ac,
      passive_perception: 10,
      conditions: [],
      stats: { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 },
    };

    this.partyMembers = [...this.partyMembers, paperHero];
    saveCustomPartyMembers(camp, this.partyMembers);
    this.host.onCustomMemberAdded();
    this.rollToast.showMessage('📝 PAPER HERO ADDED', `${name} added to the table roster.`);
    return true;
  }

  longRestParty(): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    this.http
      .post<any>(campaignUrl(camp, 'party/long-rest'), {})
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (res) => {
        this.rollToast.showMessage(
          '⛺ LONG REST COMPLETE',
          res?.message || 'Party HP, spell slots, hit dice, and exhaustion updated.'
        );
        this.loadParty();
      },
      error: (err) => {
        if (!this.host.handleAuthFailure(err)) {
          this.rollToast.showMessage('❌ ERROR', 'Could not apply party long rest.');
        }
      },
    });
  }

  async removePartyMember(member: PartyMember): Promise<void> {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const confirmed = await this.confirmDialog.ask({
      title: `Remove ${member.name}?`,
      message: member.char_id
        ? `${member.name} will leave the campaign. Their character stays in the player's vault.`
        : `${member.name} will be removed from the table roster.`,
      confirmLabel: 'Remove from campaign',
      tone: 'danger',
    });
    if (!confirmed) return;

    if (!member.char_id) {
      this.partyMembers = this.partyMembers.filter((m) => !isSameMember(m, member));
      saveCustomPartyMembers(camp, this.partyMembers);
      this.rollToast.showMessage('👋 MEMBER REMOVED', `${member.name} has been removed from the roster.`);
      return;
    }

    this.http
      .delete(campaignUrl(camp, `party/${encodeURIComponent(member.char_id)}`))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: () => {
        this.rollToast.showMessage('👋 MEMBER REMOVED', `${member.name} has been removed from the campaign.`);
        this.loadParty();
      },
      error: (err) => {
        this.host.handleAuthFailure(err);
        this.rollToast.showMessage('❌ ERROR', 'Failed to remove member.');
      },
    });
  }

  adjustExhaustion(member: PartyMember, delta: number): void {
    const currentMember = this.partyMembers.find((m) => isSameMember(m, member)) || member;
    const prev = currentMember.exhaustion_level ?? 0;
    const next = Math.max(0, Math.min(6, prev + delta));
    if (next === prev || !currentMember.char_id) return;

    const updatedMember: PartyMember = { ...currentMember, exhaustion_level: next };
    this.partyMembers = this.partyMembers.map((m) =>
      isSameMember(m, currentMember) ? updatedMember : m
    );
    this.pushPartyState(updatedMember, { exhaustion_level: next });
  }

  toggleMemberAction(
    member: PartyMember,
    field:
      | 'dm_short_rest_unlocked'
      | 'dm_long_rest_unlocked'
      | 'dm_level_up_unlocked'
      | 'magic_items_suppressed'
      | 'exhaustion_bypass'
      | 'inspiration',
    value: boolean
  ): void {
    const currentMember = this.partyMembers.find((m) => isSameMember(m, member)) || member;
    if (!currentMember.char_id) return;
    const updatedMember: PartyMember = { ...currentMember, [field]: value };
    this.partyMembers = this.partyMembers.map((m) =>
      isSameMember(m, currentMember) ? updatedMember : m
    );
    this.pushPartyState(updatedMember, { [field]: value } as PartyStateChanges);
  }

  openDmModifiersModal(member: PartyMember): void {
    this.selectedModifierMember = member;
    this.showModifiersModal = true;
  }

  saveDmModifiers(event: DmModifiersSaveEvent): void {
    const currentMember =
      this.partyMembers.find((m) => isSameMember(m, event.member)) || event.member;
    if (!currentMember.char_id || !this.host.getCampaignName()) return;

    const patch: PartyStateChanges = {
      exhaustion_level: event.exhaustion_level,
      exhaustion_bypass: event.exhaustion_bypass,
      magic_items_suppressed: event.magic_items_suppressed,
      dm_modifiers: event.dm_modifiers,
    };
    const updatedMember: PartyMember = {
      ...currentMember,
      ...patch,
    };
    this.partyMembers = this.partyMembers.map((m) =>
      isSameMember(m, currentMember) ? updatedMember : m
    );
    this.showModifiersModal = false;
    this.pushPartyState(updatedMember, patch);
    this.rollToast.showMessage('⚙️ DM ADJUSTMENTS SAVED', `Updated modifiers for ${currentMember.name}.`);
  }

  unlockPartyAction(
    actionType: 'short_rest' | 'long_rest' | 'level_up' | 'suppress_magic_items',
    unlocked: boolean
  ): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    this.http
      .post<any>(campaignUrl(camp, 'party/action-unlock'), {
        action_type: actionType,
        unlocked,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.rollToast.showMessage(
            actionType === 'suppress_magic_items'
              ? unlocked
                ? '🏜️ MAGIC ITEMS SUPPRESSED'
                : '✨ MAGIC ITEMS RESTORED'
              : unlocked
                ? '🔓 PARTY UNLOCKED'
                : '🔒 PARTY LOCKED',
            res?.message || 'Updated party state.'
          );
          this.loadParty();
        },
        error: (err) => {
          if (!this.host.handleAuthFailure(err)) {
            this.rollToast.showMessage('❌ ERROR', formatApiError(err, 'Failed to update party state.'));
          }
        },
      });
  }

  adjustHp(member: PartyMember, delta: number): void {
    this.setPartyHp(member, member.hp_current + delta);
  }

  setPartyHp(member: PartyMember, hp: number): void {
    const currentMember = this.partyMembers.find((m) => isSameMember(m, member)) || member;
    const clamped = Math.max(0, Math.min(currentMember.hp_max, Math.round(hp) || 0));
    if (clamped === currentMember.hp_current) return;

    member.hp_current = clamped;
    currentMember.hp_current = clamped;
    const updatedMember = { ...currentMember, hp_current: clamped };
    this.partyMembers = this.partyMembers.map((m) =>
      isSameMember(m, currentMember) ? updatedMember : m
    );
    this.host.projectMemberOntoCombatants(updatedMember);
    this.pushPartyState(updatedMember, { hp_current: clamped });
  }

  toggleCondition(member: PartyMember, cond: string): void {
    const currentMember = this.partyMembers.find((m) => isSameMember(m, member)) || member;
    const condLow = cond.trim().toLowerCase();
    const exists = (currentMember.conditions || []).some(
      (c) => String(c || '').trim().toLowerCase() === condLow
    );
    let nextConditions: string[];
    if (exists) {
      nextConditions = currentMember.conditions.filter(
        (c) => String(c || '').trim().toLowerCase() !== condLow
      );
      member.conditions = nextConditions;
      currentMember.conditions = nextConditions;
      this.host.dropConditionFromCombatants(currentMember, cond);
    } else {
      nextConditions = [...currentMember.conditions, cond];
      member.conditions = nextConditions;
      currentMember.conditions = nextConditions;
      this.host.addConditionToCombatants(currentMember, cond, null);
    }

    const updatedMember = { ...currentMember, conditions: nextConditions };
    this.partyMembers = this.partyMembers.map((m) =>
      isSameMember(m, currentMember) ? updatedMember : m
    );
    this.pushPartyState(updatedMember, { conditions: nextConditions });
  }

  quickDmStatRoll(member: PartyMember, stat: string): void {
    const sheet = memberAsRuleSheet(member, this.host.getActiveEdition());
    const mod = abilityCheckModifier(sheet, stat);
    const resolved = resolveRollMode(
      'normal',
      hasExhaustionDisadvantage(sheet, 'check') || hasConditionDisadvantage(sheet, 'check', stat),
      hasConditionAdvantage(sheet, 'check')
    );
    const roll = this.dice.rollD20(mod, resolved.mode);

    this.rollToast.showRoll({
      title: `🎲 DM CHECK: ${member.name.toUpperCase()} (${stat})${this.dice.modeLabel(roll.mode)}`,
      expression: roll.expression,
      raw: roll.raw,
      rolls: roll.rolls,
      sides: roll.sides,
      modifier: roll.modifier,
      total: roll.total,
      mode: roll.mode,
      skipBroadcast: true,
    });
  }

  openSingleRollModal(m: PartyMember): void {
    this.rollTargetMember = m.char_id || m.name;
    this.manualRoll = null;
    this.showRollModal = true;
  }

  openInitiativeRollModal(): void {
    if (this.partyMembers.length === 0) return;
    this.rollTargetMember =
      this.partyMembers.length > 1
        ? 'ALL'
        : this.partyMembers[0].char_id || this.partyMembers[0].name;
    this.manualRoll = null;
    this.onRollTypeChange('initiative');
    this.showRollModal = true;
  }

  sendRollRequest(manualVal?: number | null): void {
    const camp = this.host.getCampaignName();
    const isAllParty = this.rollTargetMember === 'ALL';
    const pendingManual = manualVal !== undefined ? manualVal : this.manualRoll;
    const hasManual =
      pendingManual !== null && pendingManual !== undefined && `${pendingManual}`.trim() !== '';

    if (isAllParty && hasManual) {
      this.rollToast.showMessage(
        '⚠️ MANUAL ROLL NOT SENT',
        'A physical roll applies to one hero. Pick a single target or clear the manual roll.'
      );
      return;
    }

    this.showRollModal = false;
    const target = isAllParty ? undefined : this.findTarget(this.rollTargetMember);
    const targetName = isAllParty ? 'ALL' : target?.name || this.rollTargetMember;
    const charFilename = isAllParty
      ? 'all.json'
      : target?.char_id
        ? `${targetName.toLowerCase()}_${target.char_id}.json`
        : `${targetName.toLowerCase()}.json`;
    const targetLabel = isAllParty ? 'all party members' : targetName;
    const effectiveStat = this.rollType === 'initiative' ? 'Initiative' : this.rollStat;

    if (this.rollType === 'initiative') {
      const targetsToSeed = isAllParty ? this.partyMembers : target ? [target] : [];
      this.host.ensurePartyMembersInCombat(targetsToSeed);
    }

    const rollToUse = manualVal !== undefined ? manualVal : this.manualRoll;
    const payload: any = {
      char_filename: charFilename,
      char_name: targetName,
      roll_type: this.rollType,
      stat: effectiveStat,
      reason: this.rollReason,
      is_secret: this.isSecretRoll,
    };
    if (target?.char_id) {
      payload.target_char_id = target.char_id;
    }
    if (rollToUse !== null && rollToUse !== undefined && `${rollToUse}`.trim() !== '') {
      payload.manual_roll = Number(rollToUse);
    }
    this.manualRoll = null;

    this.http
      .post(campaignUrl(camp, 'roll-request'), payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: () => {
        if (this.isSecretRoll) return;
        this.rollToast.showMessage(
          '🎲 ROLL REQUEST SENT',
          `Issued ${formatRollSummary(this.rollType, effectiveStat)} to ${targetLabel}.`
        );
      },
      error: () =>
        this.rollToast.showMessage('⚠️ REQUEST NOT SENT', `Could not reach ${targetLabel}.`),
    });
  }

  sendWhisper(): void {
    const camp = this.host.getCampaignName();
    const message = this.whisperMessage.trim();
    if (!message) return;

    const target = this.whisperRecipient === 'All' ? undefined : this.findTarget(this.whisperRecipient);
    const recipientLabel = target?.name || this.whisperRecipient;
    const payload: Record<string, any> = {
      sender: 'DM',
      recipient: recipientLabel,
      message,
    };
    if (target?.char_id) {
      payload['recipient_character_id'] = target.char_id;
    }

    this.http
      .post<{ whisper: Whisper }>(campaignUrl(camp, 'whisper'), payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (res) => {
        this.showWhisperModal = false;
        this.rollToast.showMessage('💬 WHISPER SENT', `Whisper delivered to ${recipientLabel}.`);
        this.whisperMessage = '';
        if (res?.whisper) {
          this.addInboxWhisper(res.whisper, false);
        }
      },
      error: () =>
        this.rollToast.showMessage('⚠️ WHISPER NOT SENT', 'The whisper did not reach the table.'),
    });
  }

  sendInboxReply(): void {
    const camp = this.host.getCampaignName();
    const message = this.inboxReplyMessage.trim();
    if (!message || this.isSendingInboxReply) return;

    const target =
      this.inboxReplyRecipient === 'All' ? undefined : this.findTarget(this.inboxReplyRecipient);
    const payload: Record<string, any> = {
      sender: 'DM',
      recipient: target?.name || this.inboxReplyRecipient,
      message,
    };
    if (target?.char_id) {
      payload['recipient_character_id'] = target.char_id;
    }

    this.isSendingInboxReply = true;
    this.http
      .post<{ whisper: Whisper }>(campaignUrl(camp, 'whisper'), payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (res) => {
        if (camp !== this.host.getCampaignName()) return;
        this.isSendingInboxReply = false;
        this.inboxReplyMessage = '';
        if (res?.whisper) {
          this.addInboxWhisper(res.whisper, false);
        }
      },
      error: () => {
        if (camp !== this.host.getCampaignName()) return;
        this.isSendingInboxReply = false;
        this.rollToast.showMessage('⚠️ WHISPER NOT SENT', 'The whisper did not reach the table.');
      },
    });
  }

  async onReportWhisper(whisper: Whisper): Promise<void> {
    const requestedCampaign = this.host.getCampaignName();
    if (!requestedCampaign || !whisper.id) return;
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
        `${environment.apiBaseUrl}/campaigns/${encodeURIComponent(requestedCampaign)}/whispers/${encodeURIComponent(whisper.id)}/report`,
        { reason }
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (requestedCampaign !== this.host.getCampaignName()) return;
          this.inboxWhispers = this.inboxWhispers.map((w) =>
            w.id === whisper.id ? { ...w, has_open_report: true } : w
          );
          this.rollToast.showMessage('REPORT SUBMITTED', 'Whisper has been reported to moderators.');
        },
        error: (err) => {
          if (requestedCampaign !== this.host.getCampaignName()) return;
          const detail = formatApiError(err, 'Failed to submit report.');
          this.rollToast.showMessage('REPORT FAILED', detail);
        },
      });
  }

  loadCampaignMessages(campaignName: string, isCatchUp = false): void {
    this.http
      .get<CampaignMessages>(campaignUrl(campaignName, 'messages'))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (messages) => {
        if (campaignName !== this.host.getCampaignName()) return;

        if (!isCatchUp) {
          this.inboxWhispers = [...(messages.whispers || [])].sort(
            (a, b) => timestampSortValue(a.timestamp) - timestampSortValue(b.timestamp)
          );
          this.inboxRollRequests = [...(messages.roll_requests || [])].sort(
            (a, b) => timestampSortValue(a.created_at) - timestampSortValue(b.created_at)
          );
          this.inboxRollLogs = [...(messages.roll_logs || [])].sort(
            (a, b) => timestampSortValue(a.created_at) - timestampSortValue(b.created_at)
          );
          this.unreadInboxMessages = 0;
          return;
        }

        for (const whisper of messages.whispers || []) {
          this.addInboxWhisper(whisper, whisper.sender !== 'DM');
        }
        for (const request of messages.roll_requests || []) {
          this.mergeRollRequestFromHistory(request);
        }
        for (const rollLog of messages.roll_logs || []) {
          this.addInboxRollLog(rollLog, true);
        }
      },
      error: () => {
        if (isCatchUp || campaignName !== this.host.getCampaignName()) return;
        this.inboxWhispers = [];
        this.inboxRollRequests = [];
        this.inboxRollLogs = [];
        this.unreadInboxMessages = 0;
      },
    });
  }

  private mergeRollRequestFromHistory(request: RollRequest): void {
    const existing = request.id
      ? this.inboxRollRequests.find((item) => item.id === request.id)
      : undefined;
    if (existing && existing.status === request.status) return;
    this.upsertRollRequest(request, request.status === 'resolved');
  }

  addInboxWhisper(whisper: Whisper, markUnread: boolean): void {
    if (whisper.id && this.inboxWhispers.some((item) => item.id === whisper.id)) return;

    this.inboxWhispers = [...this.inboxWhispers, whisper].sort(
      (a, b) => timestampSortValue(a.timestamp) - timestampSortValue(b.timestamp)
    );

    if (markUnread && !this.showDmInbox) {
      this.unreadInboxMessages += 1;
    }
  }

  addInboxRollLog(rollLog: CampaignRollLog, markUnread: boolean): void {
    if (rollLog.id && this.inboxRollLogs.some((item) => item.id === rollLog.id)) return;

    this.inboxRollLogs = [...this.inboxRollLogs, rollLog].sort(
      (a, b) => timestampSortValue(a.created_at) - timestampSortValue(b.created_at)
    );

    if (markUnread && !this.showDmInbox) {
      this.unreadInboxMessages += 1;
    }
  }

  cancelSupersededRollRequests(request: RollRequest): void {
    this.inboxRollRequests = this.inboxRollRequests.map((item) =>
      item.id !== request.id &&
      item.char_filename === request.char_filename &&
      item.status === 'pending'
        ? { ...item, status: 'cancelled' }
        : item
    );
  }

  upsertRollRequest(request: RollRequest, markUnread: boolean): void {
    const index = request.id
      ? this.inboxRollRequests.findIndex((item) => item.id === request.id)
      : -1;

    if (index >= 0) {
      const next = [...this.inboxRollRequests];
      next[index] = request;
      this.inboxRollRequests = next;
    } else {
      this.inboxRollRequests = [...this.inboxRollRequests, request].sort(
        (a, b) => timestampSortValue(a.created_at) - timestampSortValue(b.created_at)
      );
    }

    if (markUnread && !this.showDmInbox) {
      this.unreadInboxMessages += 1;
    }
  }

  pushPartyState(member: PartyMember, changes: PartyStateChanges): void {
    const campaignName = this.host.getCampaignName();
    if (!member.char_id || !campaignName) return;

    const charId = member.char_id;
    const pending = { ...(this.pendingPartyState.get(charId) ?? {}), ...changes };
    this.pendingPartyState.set(charId, pending);

    let subject = this.partyStateSubjects.get(charId);
    if (!subject) {
      subject = new Subject<void>();
      this.partyStateSubjects.set(charId, subject);

      subject
        .pipe(
          debounceTime(PARTY_STATE_DEBOUNCE_MS),
          switchMap(() => {
            const mergedChanges = this.pendingPartyState.get(charId);
            this.pendingPartyState.delete(charId);
            if (!mergedChanges || campaignName !== this.host.getCampaignName()) return EMPTY;

            return this.http
              .patch(`${campaignUrl(campaignName, 'party')}/${encodeURIComponent(charId)}/state`, mergedChanges)
              .pipe(
                tap((res: any) => {
                  if (
                    campaignName === this.host.getCampaignName() &&
                    res &&
                    res.char_id &&
                    !this.pendingPartyState.has(charId)
                  ) {
                    this.applyPartyUpdate(res);
                  }
                }),
                catchError((err) => {
                  if (this.host.handleAuthFailure(err)) return EMPTY;
                  if (campaignName !== this.host.getCampaignName()) return EMPTY;
                  const errorMember = this.partyMembers.find((m) => m.char_id === charId);
                  this.rollToast.showMessage(
                    '⚠️ NOT SAVED',
                    `${errorMember?.name || 'That hero'}'s state stayed in this browser — the server refused it.`
                  );
                  return EMPTY;
                })
              );
          })
        )
        .subscribe();
    }

    subject.next();
  }

  flushAllPendingPartyState(targetCampaign: string | null): void {
    const pendingCharIds = Array.from(this.pendingPartyState.keys());
    if (targetCampaign) {
      for (const charId of pendingCharIds) {
        this.flushPartyState(charId, targetCampaign);
      }
    } else {
      this.pendingPartyState.clear();
    }
    for (const sub of this.partyStateSubjects.values()) {
      sub.complete();
    }
    this.partyStateSubjects.clear();
  }

  private flushPartyState(charId: string, targetCampaign: string): void {
    const changes = this.pendingPartyState.get(charId);
    this.pendingPartyState.delete(charId);
    if (!changes || !targetCampaign) return;

    this.http
      .patch(`${campaignUrl(targetCampaign, 'party')}/${encodeURIComponent(charId)}/state`, changes)
      .subscribe({
        error: (err) => {
          if (this.host.handleAuthFailure(err)) return;
          if (targetCampaign !== this.host.getCampaignName()) return;
          const member = this.partyMembers.find((m) => m.char_id === charId);
          this.rollToast.showMessage(
            '⚠️ NOT SAVED',
            `${member?.name || 'That hero'}'s state stayed in this browser — the server refused it.`
          );
        },
      });
  }

  applyPartyUpdate(payload: PartyStatePayload): void {
    if (!payload?.char_id || this.pendingPartyState.has(payload.char_id)) return;

    const member = this.partyMembers.find((m) => m.char_id === payload.char_id);
    if (!member) return;

    const updated = mergePartyUpdatePayload(member, payload);
    this.partyMembers = this.partyMembers.map((m) =>
      m.char_id === payload.char_id ? updated : m
    );
    this.host.projectMemberOntoCombatants(updated);
  }
}
