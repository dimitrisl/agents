import { HttpClient } from '@angular/common/http';
import { DestroyRef, Injectable, OnDestroy, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { EMPTY, Subject, Subscription } from 'rxjs';
import { catchError, debounceTime, finalize, switchMap, takeUntil, tap } from 'rxjs/operators';
import type { BestiaryMonster } from '../../../core/models/bestiary.model';
import type { CampaignEntity } from '../../../core/models/campaign-entity.model';
import { campaignUrl } from '../../../core/models/campaign.model';
import type { EncounterResponse } from '../../../core/models/dm-tools.model';
import type { CombatantCondition, InitiativeCombatant } from '../../../core/models/initiative.model';
import type { PartyMember } from '../../../core/models/party.model';
import {
  abilityCheckModifier,
  hasConditionAdvantage,
  hasConditionDisadvantage,
  hasExhaustionDisadvantage,
  resolveRollMode,
} from '../../../core/rules';
import { BestiaryService } from '../../../core/services/bestiary.service';
import { DiceService } from '../../../core/services/dice.service';
import { EncounterStorageService } from '../../../core/services/encounter-storage.service';
import type { HomebrewItem } from '../../../core/services/homebrew.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import {
  PartyStateChanges,
  buildCombatant,
  buildCombatantFromMember,
  deduplicateBestiaryMonsterName,
  formatHomebrewStatblock,
  formatMonsterStatblock,
  isMemberCombatantMatch,
  isSameMember,
  memberAsRuleSheet,
  sortCombatants,
} from './dm-workspace.utils';

export interface DmCombatEngineHost {
  getCampaignName: () => string;
  getActiveEdition: () => string;
  getEditionShort: () => string;
  getPartyMembers: () => PartyMember[];
  setPartyMembers: (members: PartyMember[]) => void;
  setPartyHp: (member: PartyMember, hp: number) => void;
  pushPartyState: (member: PartyMember, changes: PartyStateChanges) => void;
}

@Injectable()
export class DmCombatEngineService implements OnDestroy {
  private readonly destroyRef = inject(DestroyRef);
  private readonly http = inject(HttpClient);
  private readonly dice = inject(DiceService);
  private readonly rollToast = inject(RollToastService);
  private readonly encounterStorage = inject(EncounterStorageService);
  private readonly bestiaryService = inject(BestiaryService);

  private host!: DmCombatEngineHost;

  combatants: InitiativeCombatant[] = [];
  activeCombatantId: string | null = null;
  round = 0;
  selectedStatblockCombatant: InitiativeCombatant | null = null;
  encounterDangerIndicator = '';

  newCombatantName = '';
  newCombatantInit = 10;
  newCombatantHp = 20;
  newCombatantAc = 12;

  quickAddResults: BestiaryMonster[] = [];
  isSearchingBestiary = false;
  private quickAddReqSeq = 0;

  hasLiveEncounter = false;
  private encounterSyncSubject = new Subject<{
    campaignName: string;
    generation: number;
    state: { round: number; activeCombatantId: string | null; combatants: InitiativeCombatant[] };
  } | null>();
  private readonly cancelEncounterSync$ = new Subject<void>();
  private encounterSub?: Subscription;
  private encounterGeneration = 0;
  private pendingEncounterSyncGeneration: number | null = null;
  private inFlightEncounterGeneration: number | null = null;

  bindHost(host: DmCombatEngineHost): void {
    this.host = host;
  }

  initSyncPipeline(): void {
    this.encounterSub?.unsubscribe();
    this.encounterSub = this.encounterSyncSubject
      .pipe(
        debounceTime(500),
        switchMap((job) => {
          if (
            !job ||
            job.campaignName !== this.host.getCampaignName() ||
            job.generation !== this.encounterGeneration
          ) {
            this.pendingEncounterSyncGeneration = null;
            return EMPTY;
          }
          this.pendingEncounterSyncGeneration = null;
          this.inFlightEncounterGeneration = job.generation;
          return this.http.post<any>(campaignUrl(job.campaignName, 'encounter'), job.state).pipe(
            takeUntil(this.cancelEncounterSync$),
            tap((resp) => {
              if (
                job.campaignName !== this.host.getCampaignName() ||
                job.generation !== this.encounterGeneration
              ) {
                return;
              }
              if (resp && typeof resp.danger_indicator === 'string') {
                this.encounterDangerIndicator = resp.danger_indicator;
              }
            }),
            catchError((e) => {
              console.error('Failed to sync encounter state', e);
              this.rollToast.showMessage('⚠️ ENCOUNTER SYNC FAILED', 'Encounter changes stayed in this browser.');
              return EMPTY;
            }),
            finalize(() => {
              if (this.inFlightEncounterGeneration === job.generation) {
                this.inFlightEncounterGeneration = null;
              }
            })
          );
        })
      )
      .subscribe();
  }

  ngOnDestroy(): void {
    this.destroy();
  }

  destroy(): void {
    this.encounterSub?.unsubscribe();
    this.encounterSub = undefined;
    if (!this.encounterSyncSubject.closed) {
      this.encounterSyncSubject.complete();
    }
    if (!this.cancelEncounterSync$.closed) {
      this.cancelEncounterSync$.complete();
    }
  }

  bumpGenerationAndCancelSync(): void {
    this.encounterGeneration += 1;
    this.cancelPendingEncounterSync();
  }

  cancelPendingEncounterSync(): void {
    this.pendingEncounterSyncGeneration = null;
    this.inFlightEncounterGeneration = null;
    this.cancelEncounterSync$.next();
    this.encounterSyncSubject.next(null);
  }

  reset(): void {
    this.bumpGenerationAndCancelSync();
    this.combatants = [];
    this.activeCombatantId = null;
    this.round = 0;
    this.hasLiveEncounter = false;
    this.encounterDangerIndicator = '';
    this.selectedStatblockCombatant = null;
    this.quickAddResults = [];
    this.isSearchingBestiary = false;
    this.quickAddReqSeq += 1;
  }

  get currentTurnName(): string {
    return this.combatants.find((c) => c.id === this.activeCombatantId)?.name || '—';
  }

  get roundLabel(): string {
    return this.round > 0 ? `Round ${this.round}` : 'Not started';
  }

  memberFor(combatant: InitiativeCombatant): PartyMember | null {
    if (!combatant.is_player) return null;
    return this.host.getPartyMembers().find((m) => isMemberCombatantMatch(m, combatant)) || null;
  }

  combatantsFor(member: PartyMember): InitiativeCombatant[] {
    return this.combatants.filter((c) => c.is_player && isMemberCombatantMatch(member, c));
  }

  projectMemberOntoCombatants(member: PartyMember): void {
    const linked = new Set(this.combatantsFor(member).map((c) => c.id));
    if (linked.size === 0) return;

    const conditions: CombatantCondition[] = (member.conditions || []).map((name) => ({
      name,
      expiresAtRound: null,
    }));

    this.combatants = this.combatants.map((c) =>
      linked.has(c.id)
        ? { ...c, hp: member.hp_current, max_hp: member.hp_max, ac: member.ac, conditions }
        : c
    );
    this.persistEncounter();
  }

  syncPartyMembersOntoCombatants(): void {
    const partyMembers = this.host.getPartyMembers();
    if (this.combatants.length === 0 || partyMembers.length === 0) return;
    let changed = false;
    const nextCombatants = this.combatants.map((c) => {
      if (!c.is_player) return c;
      const member = partyMembers.find((m) => isMemberCombatantMatch(m, c));
      if (!member) return c;
      if (c.max_hp !== member.hp_max) {
        changed = true;
        return { ...c, hp: member.hp_current, max_hp: member.hp_max, ac: member.ac };
      }
      if (c.ac !== member.ac) {
        changed = true;
        return { ...c, ac: member.ac };
      }
      return c;
    });
    if (changed) {
      this.combatants = nextCombatants;
    }
  }

  addConditionToCombatants(
    member: PartyMember,
    condition: string,
    expiresAtRound: number | null
  ): void {
    const linked = new Set(this.combatantsFor(member).map((c) => c.id));
    if (linked.size === 0) return;

    this.combatants = this.combatants.map((c) =>
      linked.has(c.id)
        ? {
            ...c,
            conditions: [
              ...c.conditions.filter((existing) => existing.name !== condition),
              { name: condition, expiresAtRound },
            ],
          }
        : c
    );
    this.persistEncounter();
  }

  dropConditionFromCombatants(member: PartyMember, condition: string): void {
    const linked = new Set(this.combatantsFor(member).map((c) => c.id));
    if (linked.size === 0) return;

    this.combatants = this.combatants.map((c) =>
      linked.has(c.id)
        ? { ...c, conditions: c.conditions.filter((existing) => existing.name !== condition) }
        : c
    );
    this.persistEncounter();
  }

  private reconcileLapsedConditions(): void {
    let changed = false;
    const nextMembers = this.host.getPartyMembers().map((member) => {
      const combatant = this.combatantsFor(member)[0];
      if (!combatant) return member;

      const active = combatant.conditions
        .filter((c) => c.expiresAtRound === null || c.expiresAtRound > this.round)
        .map((c) => c.name);

      const unchanged =
        active.length === member.conditions.length &&
        active.every((name) => member.conditions.includes(name));
      if (unchanged) return member;

      changed = true;
      member.conditions = active;
      const updated = { ...member, conditions: active };
      this.host.pushPartyState(updated, { conditions: active });
      return updated;
    });
    if (changed) {
      this.host.setPartyMembers(nextMembers);
    }
  }

  seedInitiativeFromParty(): void {
    if (this.hasLiveEncounter) return;
    this.importPartyToInitiative(true);
  }

  ensurePartyMembersInCombat(targets: PartyMember[], alwaysPersist = false): void {
    const additions = targets
      .filter((p) => !this.combatants.some((c) => c.is_player && isMemberCombatantMatch(p, c)))
      .map((p) => buildCombatantFromMember(p));

    if (additions.length === 0 && !alwaysPersist) return;
    this.combatants = sortCombatants([...this.combatants, ...additions]);
    this.persistEncounter();
  }

  importPartyToInitiative(silent = false): void {
    this.ensurePartyMembersInCombat(this.host.getPartyMembers(), true);
    if (!silent) {
      this.rollToast.showMessage('👥 PARTY IMPORTED', 'Imported active party members into Initiative Tracker.');
    }
  }

  addCombatant(): void {
    if (!this.newCombatantName?.trim()) return;

    let finalName = this.newCombatantName.trim();
    const sameNameCombatants = this.combatants.filter(
      (c) =>
        c.name.toLowerCase() === finalName.toLowerCase() ||
        new RegExp(`^${finalName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+\\d+$`, 'i').test(c.name)
    );
    if (sameNameCombatants.length > 0) {
      if (!/\s+\d+$/.test(finalName)) {
        finalName = `${finalName} ${sameNameCombatants.length + 1}`;
      } else if (this.combatants.some((c) => c.name.toLowerCase() === finalName.toLowerCase())) {
        finalName = `${finalName} (${sameNameCombatants.length + 1})`;
      }
    }

    const added = buildCombatant({
      name: finalName,
      initiative: this.newCombatantInit,
      hp: this.newCombatantHp,
      max_hp: this.newCombatantHp,
      ac: this.newCombatantAc,
      dex: 10,
      is_player: false,
    });

    this.combatants = sortCombatants([...this.combatants, added]);
    this.newCombatantName = '';
    this.newCombatantInit = 10;
    this.newCombatantHp = 20;
    this.newCombatantAc = 12;
    this.persistEncounter();
  }

  removeCombatant(idx: number): void {
    const removed = this.combatants[idx];
    if (!removed) return;

    this.combatants = this.combatants.filter((_, index) => index !== idx);

    if (removed.id === this.activeCombatantId) {
      this.activeCombatantId = this.combatants[idx]?.id ?? this.combatants[0]?.id ?? null;
    }

    if (this.combatants.length === 0) this.round = 0;
    this.persistEncounter();
  }

  rollAllInitiative(): void {
    const activeEdition = this.host.getActiveEdition();
    const rolled = this.combatants.map((c) => {
      const member = c.is_player ? this.memberFor(c) : null;
      if (member) {
        const sheet = memberAsRuleSheet(member, activeEdition);
        const mod = member.initiative_modifier ?? abilityCheckModifier(sheet, 'DEX');
        const resolved = resolveRollMode(
          'normal',
          hasExhaustionDisadvantage(sheet, 'initiative') || hasConditionDisadvantage(sheet, 'initiative'),
          !!member.initiative_advantage || hasConditionAdvantage(sheet, 'initiative')
        );
        return { ...c, initiative: this.dice.rollD20(mod, resolved.mode).total };
      }
      const dexMod = Math.floor((c.dex - 10) / 2);
      return { ...c, initiative: this.dice.rollD20(dexMod).total };
    });

    this.combatants = sortCombatants(rolled);
    this.persistEncounter();
    this.rollToast.showMessage('🎲 INITIATIVE ROLLED', 'Rolled initiative for all active combatants!');
  }

  rollMonstersInitiative(): void {
    const rolled = this.combatants.map((c) => {
      if (c.is_player) {
        return c;
      }
      const dexMod = Math.floor(((c.dex ?? 10) - 10) / 2);
      return { ...c, initiative: this.dice.rollD20(dexMod).total };
    });

    this.combatants = sortCombatants(rolled);
    this.persistEncounter();
    this.rollToast.showMessage(
      '🎲 MONSTERS INITIATIVE ROLLED',
      'Rolled initiative strictly for non-player combatants!'
    );
  }

  nextTurn(): void {
    if (this.combatants.length === 0) {
      this.activeCombatantId = null;
      this.round = 0;
      this.persistEncounter();
      return;
    }

    if (this.round === 0) {
      this.round = 1;
      this.activeCombatantId = this.combatants[0].id;
      this.persistEncounter();
      this.reconcileLapsedConditions();
      return;
    }

    const current = this.combatants.findIndex((c) => c.id === this.activeCombatantId);
    const next = (current + 1) % this.combatants.length;

    if (next === 0) this.round += 1;

    this.activeCombatantId = this.combatants[next].id;
    this.persistEncounter();
    this.reconcileLapsedConditions();
  }

  previousTurn(): void {
    if (this.combatants.length === 0 || this.round === 0) return;

    const current = this.combatants.findIndex((c) => c.id === this.activeCombatantId);
    if (current < 0) return;

    if (current === 0) {
      if (this.round <= 1) {
        this.activeCombatantId = null;
        this.round = 0;
        this.persistEncounter();
        this.reconcileLapsedConditions();
        return;
      }
      this.round -= 1;
    }

    const previous = (current - 1 + this.combatants.length) % this.combatants.length;
    this.activeCombatantId = this.combatants[previous].id;
    this.persistEncounter();
    this.reconcileLapsedConditions();
  }

  endCombat(): void {
    this.encounterGeneration += 1;
    this.combatants = [];
    this.activeCombatantId = null;
    this.round = 0;
    this.hasLiveEncounter = false;
    this.encounterDangerIndicator = '';
    this.persistEncounter();
    this.rollToast.showMessage('⏹️ COMBAT ENDED', 'The encounter was cleared. Initiative starts fresh.');
  }

  applyCombatantCondition(combatant: InitiativeCombatant, condition: string, rounds: number): void {
    const startRound = Math.max(1, this.round);
    const expiresAtRound = rounds > 0 ? startRound + rounds : null;

    this.updateCombatant(combatant.id, (c) => ({
      ...c,
      conditions: [
        ...c.conditions.filter((existing) => existing.name !== condition),
        { name: condition, expiresAtRound },
      ],
    }));

    const member = this.memberFor(combatant);
    if (member && !member.conditions.includes(condition)) {
      const nextConditions = [...member.conditions, condition];
      member.conditions = nextConditions;
      const updated = { ...member, conditions: nextConditions };
      this.host.setPartyMembers(
        this.host.getPartyMembers().map((m) => (isSameMember(m, member) ? updated : m))
      );
      this.host.pushPartyState(updated, { conditions: nextConditions });
    }
  }

  removeCombatantCondition(combatant: InitiativeCombatant, condition: string): void {
    this.updateCombatant(combatant.id, (c) => ({
      ...c,
      conditions: c.conditions.filter((existing) => existing.name !== condition),
    }));

    const member = this.memberFor(combatant);
    if (member && member.conditions.includes(condition)) {
      const nextConditions = member.conditions.filter((c) => c !== condition);
      member.conditions = nextConditions;
      const updated = { ...member, conditions: nextConditions };
      this.host.setPartyMembers(
        this.host.getPartyMembers().map((m) => (isSameMember(m, member) ? updated : m))
      );
      this.host.pushPartyState(updated, { conditions: nextConditions });
    }
  }

  setCombatantHp(combatant: InitiativeCombatant, hp: number): void {
    const member = this.memberFor(combatant);
    if (member) {
      this.host.setPartyHp(member, hp);
      const updated = this.memberFor(combatant) || member;
      this.clearDeathSavesIfStanding(combatant.id, updated.hp_current);
      return;
    }

    const clamped = Math.max(0, Math.min(combatant.max_hp, Math.round(hp) || 0));
    this.updateCombatant(combatant.id, (c) => ({ ...c, hp: clamped }));
    this.clearDeathSavesIfStanding(combatant.id, clamped);
  }

  onInitiativeChange(event: { combatant: InitiativeCombatant; initiative: number }): void {
    this.updateCombatant(event.combatant.id, (c) => ({ ...c, initiative: event.initiative }));
    this.combatants = sortCombatants(this.combatants);
    this.persistEncounter();
  }

  onAcChange(event: { combatant: InitiativeCombatant; ac: number }): void {
    this.updateCombatant(event.combatant.id, (c) => ({ ...c, ac: event.ac }));
  }

  private clearDeathSavesIfStanding(combatantId: string, hp: number): void {
    if (hp <= 0) return;
    this.updateCombatant(combatantId, (c) => {
      const next = { ...c };
      delete next.deathSaves;
      return next;
    });
  }

  setDeathSave(combatant: InitiativeCombatant, kind: 'successes' | 'failures', value: number): void {
    this.updateCombatant(combatant.id, (c) => {
      const saves = c.deathSaves ?? { successes: 0, failures: 0 };
      const next = saves[kind] === value ? value - 1 : value;
      return { ...c, deathSaves: { ...saves, [kind]: Math.max(0, Math.min(3, next)) } };
    });
  }

  private updateCombatant(
    id: string,
    change: (combatant: InitiativeCombatant) => InitiativeCombatant
  ): void {
    this.combatants = this.combatants.map((c) => (c.id === id ? change(c) : c));
    this.persistEncounter();
  }

  persistEncounter(): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;

    this.hasLiveEncounter = this.combatants.length > 0;
    if (!this.hasLiveEncounter) {
      this.cancelPendingEncounterSync();
      this.encounterStorage.clear(camp);
      this.http.delete(campaignUrl(camp, 'encounter')).subscribe({
        error: (e) => console.error('Failed to clear encounter state', e),
      });
      return;
    }

    const state = {
      round: this.round,
      activeCombatantId: this.activeCombatantId,
      combatants: this.combatants,
    };
    this.encounterStorage.save(camp, state);
    this.pendingEncounterSyncGeneration = this.encounterGeneration;
    this.encounterSyncSubject.next({
      campaignName: camp,
      generation: this.encounterGeneration,
      state,
    });
  }

  restoreEncounter(campaignName: string): void {
    const saved = this.encounterStorage.load(campaignName);

    if (saved && saved.combatants.length > 0) {
      this.combatants = sortCombatants(saved.combatants);
      this.syncPartyMembersOntoCombatants();
      this.activeCombatantId = saved.activeCombatantId;
      this.round = saved.round;
      this.hasLiveEncounter = true;
    } else {
      this.combatants = [];
      this.activeCombatantId = null;
      this.round = 0;
      this.hasLiveEncounter = false;
    }

    this.http
      .get<any>(`${campaignUrl(campaignName, 'encounter')}`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (serverState) => {
          if (!serverState || campaignName !== this.host.getCampaignName()) return;
          this.encounterDangerIndicator =
            typeof serverState.danger_indicator === 'string' ? serverState.danger_indicator : '';

          if (!saved || saved.combatants.length === 0 || serverState.round >= this.round) {
            this.combatants = sortCombatants(serverState.combatants || []);
            this.syncPartyMembersOntoCombatants();
            this.activeCombatantId = serverState.activeCombatantId;
            this.round = serverState.round || 0;
            this.hasLiveEncounter = this.combatants.length > 0;

            if (this.hasLiveEncounter) {
              this.encounterStorage.save(campaignName, {
                combatants: this.combatants,
                activeCombatantId: this.activeCombatantId,
                round: this.round,
              });
            }
          }
        },
        error: () => {
          /* Silently fall back to local storage */
        },
      });
  }

  handleWsEncounterUpdate(payload: any): void {
    if (
      this.pendingEncounterSyncGeneration === this.encounterGeneration ||
      this.inFlightEncounterGeneration === this.encounterGeneration
    ) {
      return;
    }
    if (payload && Array.isArray(payload.combatants)) {
      const prevRound = this.round;
      this.combatants = sortCombatants(payload.combatants);
      this.syncPartyMembersOntoCombatants();
      this.activeCombatantId = payload.activeCombatantId ?? null;
      this.round = typeof payload.round === 'number' ? payload.round : 0;
      this.hasLiveEncounter = this.combatants.length > 0;
      if (this.round !== prevRound && typeof this.host?.getPartyMembers === 'function') {
        this.reconcileLapsedConditions();
      }
      if (typeof payload.danger_indicator === 'string') {
        this.encounterDangerIndicator = payload.danger_indicator;
      }
      const camp = this.host.getCampaignName();
      if (camp) {
        if (this.hasLiveEncounter) {
          this.encounterStorage.save(camp, {
            round: this.round,
            activeCombatantId: this.activeCombatantId,
            combatants: this.combatants,
          });
        } else {
          this.encounterStorage.clear(camp);
        }
      }
    }
  }

  applyInitiativeRollResult(payload: any, total: number): void {
    const targetName = (payload.char_name || '').trim().toLowerCase();
    const match =
      (payload.target_char_id
        ? this.combatants.find((c) => c.char_id === payload.target_char_id)
        : undefined) ??
      this.combatants.find((c) => c.name.trim().toLowerCase() === targetName);
    if (match) {
      this.combatants = sortCombatants(
        this.combatants.map((c) => (c.id === match.id ? { ...c, initiative: total } : c))
      );
      this.persistEncounter();
    }
  }

  applyLoadedPresetEncounter(camp: string, res: any): void {
    this.bumpGenerationAndCancelSync();
    const enc = res.encounter;
    if (enc && Array.isArray(enc.combatants)) {
      this.combatants = sortCombatants(enc.combatants);
      this.syncPartyMembersOntoCombatants();
      this.activeCombatantId = enc.activeCombatantId ?? null;
      this.round = typeof enc.round === 'number' ? enc.round : 0;
      this.hasLiveEncounter = this.combatants.length > 0;
      this.encounterDangerIndicator = res.danger_indicator || enc.danger_indicator || '';
      this.encounterStorage.save(camp, {
        round: this.round,
        activeCombatantId: this.activeCombatantId,
        combatants: this.combatants,
      });
    }
  }

  openStatblock(c: InitiativeCombatant): void {
    this.selectedStatblockCombatant = c;
  }

  openBestiaryStatblock(monster: BestiaryMonster): void {
    const dex = Number(monster.stats?.dex ?? 10);
    const validDex = Number.isFinite(dex) ? dex : 10;
    const hp = Number(monster.hp) || 10;
    const ac = Number(monster.ac) || 10;
    const statblock = formatMonsterStatblock(monster, ac, hp, validDex);
    const syntheticCombatant = buildCombatant({
      name: monster.name,
      initiative: 10 + Math.floor((validDex - 10) / 2),
      hp,
      max_hp: hp,
      ac,
      dex: validDex,
      is_player: false,
      cr: monster.cr,
      size: monster.size || 'Medium',
      stats: monster.stats ? { ...monster.stats } : undefined,
      senses: monster.senses || undefined,
      traits: monster.traits ? [...monster.traits] : [],
      actions: monster.actions ? [...monster.actions] : [],
      statblock,
    });
    this.selectedStatblockCombatant = syntheticCombatant;
  }

  addEncounterMonstersToInitiative(encounterResult: EncounterResponse | null): void {
    if (!encounterResult || !encounterResult.monsters) return;

    const added: InitiativeCombatant[] = [];
    encounterResult.monsters.forEach((m) => {
      const qty = m.quantity || 1;
      for (let i = 0; i < qty; i++) {
        const baseName = m.name;
        const existingCount = [...this.combatants, ...added].filter(
          (c) =>
            c.name.toLowerCase() === baseName.toLowerCase() ||
            new RegExp(`^${baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+\\d+$`, 'i').test(c.name)
        ).length;
        const monsterName = qty > 1 || existingCount > 0 ? `${baseName} ${existingCount + 1}` : baseName;
        const dex = Number.isFinite(m.dex) ? m.dex : 10;
        const dexMod = Math.floor((dex - 10) / 2);
        added.push(
          buildCombatant({
            name: monsterName,
            initiative: 10 + dexMod,
            hp: m.hp,
            max_hp: m.hp,
            ac: m.ac,
            dex,
            is_player: false,
            statblock: m.statblock_summary,
          })
        );
      }
    });

    this.combatants = sortCombatants([...this.combatants, ...added]);
    this.persistEncounter();
    this.rollToast.showMessage(
      '⚔️ MONSTERS ADDED',
      `Added ${encounterResult.monsters.length} monster groups to the Initiative Tracker.`
    );
  }

  addHomebrewMonsterToInitiative(monster: HomebrewItem): void {
    const baseName = monster.name;
    const existingCount = this.combatants.filter(
      (c) =>
        c.name.toLowerCase() === baseName.toLowerCase() ||
        new RegExp(`^${baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+\\d+$`, 'i').test(c.name)
    ).length;
    const monsterName = existingCount > 0 ? `${baseName} ${existingCount + 1}` : baseName;

    const rawDex = monster['stats']?.['dex'] ?? monster['dex'];
    const numDex = Number(rawDex);
    const dex = !isNaN(numDex) && rawDex !== '' && rawDex !== null && rawDex !== undefined ? numDex : 10;
    const dexMod = Math.floor((dex - 10) / 2);
    const hp = Number(monster['hp']) || 10;
    const ac = Number(monster['ac']) || 10;
    const statblock = formatHomebrewStatblock(monster, ac, hp);

    const added = buildCombatant({
      name: monsterName,
      initiative: 10 + dexMod,
      hp,
      max_hp: hp,
      ac,
      dex,
      is_player: false,
      statblock,
      size: monster['size'] || 'Medium',
      cr: monster['cr'] ?? '1',
      stats: monster['stats'] ? { ...monster['stats'] } : undefined,
      senses: monster['senses'] || undefined,
      traits: Array.isArray(monster['traits']) ? [...monster['traits']] : [],
      actions: Array.isArray(monster['actions']) ? [...monster['actions']] : [],
      legendary_actions: Array.isArray(monster['legendary_actions'])
        ? [...monster['legendary_actions']]
        : [],
    });

    this.combatants = sortCombatants([...this.combatants, added]);
    this.persistEncounter();
    this.rollToast.showMessage('⚔️ MONSTER ADDED', `Added ${monsterName} to Initiative Tracker!`);
  }

  onQuickAddSearch(event: {
    query: string;
    includeOfficial: boolean;
    includeMine: boolean;
    includeCommunity: boolean;
  }): void {
    const seq = ++this.quickAddReqSeq;
    if (!event.query?.trim()) {
      this.quickAddResults = [];
      this.isSearchingBestiary = false;
      return;
    }
    this.isSearchingBestiary = true;
    this.bestiaryService
      .getMonsters(
        {
          search: event.query.trim(),
          edition: this.host.getEditionShort(),
          include_official: event.includeOfficial,
          include_mine: event.includeMine,
          include_community: event.includeCommunity,
        },
        false
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (monsters) => {
          if (seq !== this.quickAddReqSeq) return;
          this.quickAddResults = monsters;
          this.isSearchingBestiary = false;
        },
        error: () => {
          if (seq !== this.quickAddReqSeq) return;
          this.quickAddResults = [];
          this.isSearchingBestiary = false;
        },
      });
  }

  addMonsterToInitiative(monster: BestiaryMonster): void {
    if (!monster) return;
    const finalName = deduplicateBestiaryMonsterName(monster.name, this.combatants);
    const dex = Number(monster.stats?.dex ?? 10);
    const validDex = Number.isFinite(dex) ? dex : 10;
    const dexMod = Math.floor((validDex - 10) / 2);
    const hp = Number(monster.hp) || 10;
    const maxHp = Number(monster.max_hp ?? monster.hp) || hp;
    const ac = Number(monster.ac) || 10;
    const statblock = formatMonsterStatblock(monster, ac, hp, validDex);

    const added = buildCombatant({
      name: finalName,
      initiative: 10 + dexMod,
      hp,
      max_hp: maxHp,
      ac,
      dex: validDex,
      is_player: false,
      cr: monster.cr,
      size: monster.size || 'Medium',
      xp: monster.xp,
      stats: monster.stats ? { ...monster.stats } : undefined,
      senses: monster.senses || undefined,
      traits: monster.traits ? [...monster.traits] : [],
      actions: monster.actions ? [...monster.actions] : [],
      legendary_actions: monster.legendary_actions ? [...monster.legendary_actions] : [],
      statblock,
    });

    this.combatants = sortCombatants([...this.combatants, added]);
    this.persistEncounter();
    this.rollToast.showMessage('⚔️ MONSTER ADDED', `Added ${finalName} to Initiative Tracker.`);
  }

  addEntityToInitiative(entity: CampaignEntity): void {
    if (!entity) return;
    const baseName = (entity.name || 'Campaign Entity').trim();
    const statsObj = entity.stats || {};
    const parseNum = (val: unknown, fallback: number): number => {
      const parsed = typeof val === 'number' ? val : parseInt(String(val ?? ''), 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    };
    const acMatch = entity.content?.match(/\bAC\b\s*[:=]?\s*(\d+)/i);
    const hpMatch = entity.content?.match(/\bHP\b\s*[:=]?\s*(\d+)/i);
    const ac = parseNum(statsObj['ac'] ?? statsObj['armor_class'], acMatch ? Number(acMatch[1]) : 12);
    const hp = parseNum(statsObj['hp'] ?? statsObj['max_hp'], hpMatch ? Number(hpMatch[1]) : 20);
    const dex = parseNum(statsObj['dex'] ?? statsObj['DEX'], 10);
    const dexMod = Math.floor((dex - 10) / 2);

    const added = buildCombatant({
      name: baseName,
      initiative: 10 + dexMod,
      hp,
      max_hp: hp,
      ac,
      dex,
      is_player: false,
      cr: statsObj['cr'],
      portrait: entity.image_url,
      statblock: entity.content || `${baseName} (${entity.type})`,
    });

    this.combatants = sortCombatants([...this.combatants, added]);
    this.persistEncounter();
    this.rollToast.showMessage('⚔️ ENTITY ADDED', `Added ${baseName} to Initiative Tracker.`);
  }
}
