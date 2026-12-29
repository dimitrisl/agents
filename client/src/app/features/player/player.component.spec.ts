import { signal } from '@angular/core';
import { TestBed, fakeAsync, tick } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { Subject, of } from 'rxjs';
import { PlayerComponent } from './player.component';
import { CharacterStateService } from '../../core/services/character-state.service';
import { DiceService } from '../../core/services/dice.service';
import { RollToastService } from '../../core/services/roll-toast.service';
import { ForgeConfirmService } from '../../shared/ui';
import { SpellRulesService } from '../../core/services/spell-rules.service';
import { analyzeSpell } from '../../core/rules';
import { WebSocketService, WsMessage } from '../../core/services/websocket.service';
import { CharacterSchema } from '../../core/models/character.model';
import { RollRequest } from '../../core/models/campaign.model';
import { ROLL_PROMPT_TIMEOUT_SECONDS } from '../../core/models/roll-prompt';

/**
 * #26: the client used to throw the dice the moment a request arrived, so the one
 * roll where advantage matters most was the one roll the player could not shape.
 * These tests are about what the player is *asked* before anything is rolled.
 *
 * The fixture is never change-detected, which keeps the constructor's `effect` —
 * and the socket connect it performs — out of the way.
 */
const HERO: CharacterSchema = {
  char_id: 'lyra1',
  char_name: 'Lyra Meadowlark',
  char_class: 'Ranger',
  char_level: 5,
  race: 'Half-Elf',
  background: 'Outlander',
  armor_class: 15,
  hp_max: 44,
  speed: 30,
  proficiency_bonus: 3,
  stats: { STR: 10, DEX: 18, CON: 14, INT: 12, WIS: 16, CHA: 8 },
  saving_throws: ['DEX'],
  skill_proficiencies: ['Perception'],
  active_campaign: 'Curse of Strahd',
};

function request(overrides: Partial<RollRequest> = {}): RollRequest {
  return {
    id: 'req-1',
    char_filename: 'lyra_lyra1.json',
    char_name: 'Lyra Meadowlark',
    roll_type: 'skill',
    stat: 'Perception',
    reason: 'Did you hear that?',
    status: 'pending',
    created_at: '2026-08-20 19:04:11',
    ...overrides,
  };
}

describe('PlayerComponent — DM roll requests', () => {
  let component: PlayerComponent;
  let http: HttpTestingController;
  let messages$: Subject<WsMessage>;
  let opened$: Subject<string>;

  beforeEach(() => {
    jest.useFakeTimers();
    messages$ = new Subject<WsMessage>();
    opened$ = new Subject<string>();

    const wsStub: Partial<WebSocketService> = {
      messages$,
      opened$,
      connect: () => undefined,
      disconnect: () => undefined,
      sendMessage: () => true,
    };

    TestBed.configureTestingModule({
      imports: [PlayerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: WebSocketService, useValue: wsStub },
      ],
    });

    http = TestBed.inject(HttpTestingController);
    TestBed.inject(CharacterStateService).activeCharacter.set({ ...HERO });
    component = TestBed.createComponent(PlayerComponent).componentInstance;
  });

  afterEach(() => {
    jest.useRealTimers();
    http.verify();
  });

  /** Delivers a roll request down the socket, the way the DM's screen sends one. */
  function sendRequest(req: RollRequest): void {
    component.ngOnInit();
    // `ngOnInit` loads the vault; that fetch is not what these tests are about.
    http.expectOne((r) => r.url.endsWith('/characters')).flush({ characters: [HERO], unreadable: [] });
    messages$.next({ type: 'roll_request', payload: req } as WsMessage);
  }

  describe('the prompt', () => {
    it('asks instead of rolling', () => {
      sendRequest(request());

      expect(component.activeRollPrompt?.id).toBe('req-1');
      // The regression this guards: no result may reach the DM until the player
      // has said how they want to roll.
      http.expectNone((r) => r.url.includes('/roll-request/'));
    });

    it('reads the modifier off the sheet', () => {
      sendRequest(request());

      // WIS 16 (+3) with Perception proficiency (+3).
      expect(component.activeRollPromptModifier).toBe(6);
      expect(component.activeRollPromptLabel).toBe('Perception check');
    });

    it('opens every prompt on a clean slate', () => {
      // Advantage chosen for the sheet's own buttons says nothing about what the
      // DM is asking for now.
      component.rollMode = 'advantage';

      sendRequest(request());

      expect(component.promptRollMode).toBe('normal');
      expect(component.promptSituationalBonus).toBe(0);
    });
  });

  describe('answering', () => {
    it('sends the mode and the situational bonus the player picked', () => {
      sendRequest(request());
      jest.spyOn(TestBed.inject(DiceService), 'rollDie').mockReturnValue(11);

      component.promptRollMode = 'advantage';
      component.promptSituationalBonus = 2;
      component.confirmRollPrompt();

      const posted = http.expectOne((r) => r.url.includes('/roll-request/req-1/result'));
      expect(posted.request.body).toMatchObject({
        mode: 'advantage',
        situational_bonus: 2,
        // 11 on both d20s, +6 from the sheet, +2 by hand.
        total: 19,
        modifier: 8,
      });
      posted.flush({ success: true });

      expect(component.activeRollPrompt).toBeNull();
    });

    it('throws two d20s when the player takes advantage', () => {
      sendRequest(request());
      const rollDie = jest.spyOn(TestBed.inject(DiceService), 'rollDie');
      rollDie.mockReturnValueOnce(4).mockReturnValueOnce(17);

      component.promptRollMode = 'advantage';
      component.confirmRollPrompt();

      const posted = http.expectOne((r) => r.url.includes('/roll-request/req-1/result'));
      expect(posted.request.body).toMatchObject({ rolls: [4, 17], raw: 17, total: 23 });
      posted.flush({ success: true });
    });

    it('never answers the same request twice', () => {
      sendRequest(request());
      component.confirmRollPrompt();
      http.expectOne((r) => r.url.includes('/roll-request/req-1/result')).flush({ success: true });

      // The socket echoes the request back on a reconnect.
      messages$.next({ type: 'roll_request', payload: request() } as WsMessage);

      expect(component.activeRollPrompt).toBeNull();
      http.expectNone((r) => r.url.includes('/roll-request/'));
    });
  });

  describe('the queue', () => {
    it('asks one at a time rather than stacking prompts', () => {
      sendRequest(request());
      messages$.next({ type: 'roll_request', payload: request({ id: 'req-2', stat: 'Stealth' }) } as WsMessage);

      expect(component.activeRollPrompt?.id).toBe('req-1');
      expect(component.queuedRollPromptCount).toBe(1);
    });

    it('opens the next one as soon as the first is answered', () => {
      sendRequest(request());
      messages$.next({ type: 'roll_request', payload: request({ id: 'req-2', stat: 'Stealth' }) } as WsMessage);

      component.confirmRollPrompt();
      http.expectOne((r) => r.url.includes('/roll-request/req-1/result')).flush({ success: true });

      expect(component.activeRollPrompt?.id).toBe('req-2');
      expect(component.queuedRollPromptCount).toBe(0);
    });
  });

  describe('catching up after being offline', () => {
    /**
     * The bug the ticket calls out by name: `mergeRollRequestFromHistory` used to
     * roll every request the player missed, silently, the instant the socket came
     * back — several rolls at once, none of them the player's choice.
     */
    it('queues what was missed instead of rolling it', () => {
      component.ngOnInit();
      http.expectOne((r) => r.url.endsWith('/characters')).flush({ characters: [HERO], unreadable: [] });

      opened$.next('Curse of Strahd');
      http.expectOne((r) => r.url.includes('/encounter')).flush({ is_active: false });
      http.expectOne((r) => r.url.includes('/messages')).flush({
        campaign_name: 'Curse of Strahd',
        whispers: [],
        roll_requests: [
          request({ id: 'old-1' }),
          request({ id: 'old-2', stat: 'Stealth' }),
        ],
      });

      expect(component.activeRollPrompt?.id).toBe('old-1');
      expect(component.queuedRollPromptCount).toBe(1);
      http.expectNone((r) => r.url.includes('/roll-request/'));
    });

    it('does not re-ask a request that was already answered', () => {
      component.ngOnInit();
      http.expectOne((r) => r.url.endsWith('/characters')).flush({ characters: [HERO], unreadable: [] });

      opened$.next('Curse of Strahd');
      http.expectOne((r) => r.url.includes('/encounter')).flush({ is_active: false });
      http.expectOne((r) => r.url.includes('/messages')).flush({
        campaign_name: 'Curse of Strahd',
        whispers: [],
        roll_requests: [
          request({
            id: 'old-1',
            status: 'resolved',
            result: { total: 18, expression: '1d20 (12) +6', raw: 12, rolls: [12], modifier: 6 },
          }),
        ],
      });

      expect(component.activeRollPrompt).toBeNull();
    });
  });

  describe('no answer', () => {
    it('reports the roll as missed once the clock runs out', () => {
      sendRequest(request());

      jest.advanceTimersByTime(ROLL_PROMPT_TIMEOUT_SECONDS * 1000);

      expect(component.activeRollPrompt).toBeNull();
      const missed = http.expectOne((r) => r.url.includes('/roll-request/req-1/miss'));
      missed.flush({ success: true });
      http.expectNone((r) => r.url.includes('/result'));
    });

    it('lets the player roll it from the inbox afterwards', () => {
      sendRequest(request());
      jest.advanceTimersByTime(ROLL_PROMPT_TIMEOUT_SECONDS * 1000);
      http.expectOne((r) => r.url.includes('/miss')).flush({ success: true });

      // A slip is not a locked door: the inbox entry still opens the prompt.
      const missedRequest = component.rollRequestHistory[0];
      expect(missedRequest.status).toBe('missed');

      component.openRollPrompt(missedRequest);
      expect(component.activeRollPrompt?.id).toBe('req-1');

      component.confirmRollPrompt();
      http.expectOne((r) => r.url.includes('/roll-request/req-1/result')).flush({ success: true });
    });

    it('skipping deliberately reports the same thing', () => {
      sendRequest(request());

      component.dismissRollPrompt();

      expect(component.activeRollPrompt).toBeNull();
      http.expectOne((r) => r.url.includes('/roll-request/req-1/miss')).flush({ success: true });
    });

    /**
     * `forge-modal` emits `openChange(false)` when a prompt is closed programmatically
     * too. Without a guard, confirming a roll would mark the request it just
     * answered as missed a tick later.
     */
    it('does not mark an answered request as missed when the dialog closes', () => {
      sendRequest(request());

      component.confirmRollPrompt();
      http.expectOne((r) => r.url.includes('/roll-request/req-1/result')).flush({ success: true });

      component.onRollPromptOpenChange(false);

      http.expectNone((r) => r.url.includes('/miss'));
    });
  });

  describe('party_update and Warlock short rest', () => {
    it('replaces activeCharacter with a new object reference on party_update for OnPush children', () => {
      component.ngOnInit();
      http.expectOne((r) => r.url.endsWith('/characters')).flush({ characters: [HERO], unreadable: [] });

      const charState = TestBed.inject(CharacterStateService);
      const beforeRef = charState.activeCharacter();

      messages$.next({
        type: 'party_update',
        payload: { char_id: 'lyra1', hp_current: 19, conditions: ['Blessed'], version: 4 },
      } as WsMessage);

      const afterRef = charState.activeCharacter();
      expect(afterRef).not.toBe(beforeRef);
      expect(afterRef?.hp_current).toBe(19);
      expect(afterRef?.conditions).toEqual(['Blessed']);
      expect(afterRef?.version).toBe(4);
    });

    it('restores Warlock Pact Magic slots on a 0-dice short rest without rolling hit dice', () => {
      const charState = TestBed.inject(CharacterStateService);
      charState.activeCharacter.set({
        ...HERO,
        active_campaign: undefined,
        char_class: 'Warlock',
        char_level: 3,
        hit_dice_used: 3,
        spell_slots: { level_2: { max: 2, used: 2 } },
      });

      const rollDieSpy = jest.spyOn(TestBed.inject(DiceService), 'rollDie');
      component.shortRestDiceToSpend = 0;
      component.executeShortRest();

      const putReq = http.expectOne((r) => r.method === 'PUT' && r.url.includes('/characters/'));
      putReq.flush(putReq.request.body);

      expect(rollDieSpy).not.toHaveBeenCalled();
      expect(charState.activeCharacter()?.spell_slots?.['level_2'].used).toBe(0);
    });
  });

  describe('Character Import & Whisper Reporting (#151, #153, #155)', () => {
    it('opens import modal and handles D&D Beyond import flow', () => {
      component.openImportModal();
      expect(component.showImportModal()).toBe(true);

      component.onImportDndBeyond('https://www.dndbeyond.com/characters/99999999');

      expect(component.isImporting()).toBe(true);
      const req = http.expectOne((r) => r.method === 'POST' && r.url.endsWith('/characters/import-dndbeyond'));
      expect(req.request.body).toEqual({ url_or_id: 'https://www.dndbeyond.com/characters/99999999' });

      req.flush({
        ...HERO,
        char_id: 'imported_ddb_hero',
        char_name: 'DDB Hero',
        warnings: [],
      });

      // CharacterStateService loadCharacters
      const loadReq = http.expectOne((r) => r.url.endsWith('/characters'));
      loadReq.flush({ characters: [{ ...HERO, char_id: 'imported_ddb_hero', char_name: 'DDB Hero' }], unreadable: [] });

      expect(component.isImporting()).toBe(false);
      expect(component.showImportModal()).toBe(false);
      const charState = TestBed.inject(CharacterStateService);
      expect(charState.activeCharacter()?.char_name).toBe('DDB Hero');
    });

    it('submits whisper moderation report to campaign endpoint', async () => {
      const charState = TestBed.inject(CharacterStateService);
      charState.activeCharacter.set({
        ...HERO,
        active_campaign: 'CurseOfStrahd',
      });

      const confirmDialog = TestBed.inject(ForgeConfirmService);
      jest.spyOn(confirmDialog, 'askPrompt').mockResolvedValue('Harassment in secret whisper');

      const whisper: Whisper = {
        id: 'whisp-123',
        sender: 'DM',
        recipient: 'Lyra',
        message: 'Toxic content',
        timestamp: '12:00',
        has_open_report: false,
      };
      component.whisperHistory = [whisper];

      await component.reportWhisper(whisper);

      const req = http.expectOne((r) =>
        r.method === 'POST' && r.url.endsWith('/campaigns/CurseOfStrahd/whispers/whisp-123/report')
      );
      expect(req.request.body).toEqual({ reason: 'Harassment in secret whisper' });
      req.flush({ success: true, message: 'Report submitted.' });

      expect(component.whisperHistory[0].has_open_report).toBe(true);
    });
  });

  describe('Mobile Player Companion Fixes (#170-#175)', () => {
    it('triggers concentration check even when damage is fully absorbed by Temp HP', () => {
      const charState = TestBed.inject(CharacterStateService);
      charState.activeCharacter.set({
        ...HERO,
        hp_current: 20,
        hp_max: 20,
        hp_temp: 15,
        concentrating_on: 'Bless',
      });

      component.applyDamage(10);

      expect(charState.activeCharacter()?.hp_temp).toBe(5);
      expect(charState.activeCharacter()?.hp_current).toBe(20);
      expect(component.showConcentrationPrompt()).toBe(true);
      expect(component.concentrationDc()).toBe(10);
    });

    it('uses CON saving throw bonus (including proficiency) and rollMode in rollConcentrationSave', () => {
      const charState = TestBed.inject(CharacterStateService);
      const dice = TestBed.inject(DiceService);
      const rollSpy = jest.spyOn(dice, 'rollD20').mockReturnValue({
        total: 18,
        raw: 13,
        rolls: [13, 8],
        sides: 20,
        modifier: 5,
        expression: '1d20+5 (ADVANTAGE)',
        mode: 'advantage',
      });

      charState.activeCharacter.set({
        ...HERO,
        stats: { ...HERO.stats, CON: 16 }, // +3 mod
        saving_throws: ['CON'], // +2 prof = +5 total
        proficiency_bonus: 2,
        concentrating_on: 'Haste',
      });
      component.rollMode = 'advantage';
      component.concentrationDc.set(15);
      component.showConcentrationPrompt.set(true);

      component.rollConcentrationSave();

      expect(rollSpy).toHaveBeenCalledWith(5, 'advantage');
      expect(component.showConcentrationPrompt()).toBe(false);

      const rollReq = http.expectOne(
        (r) => r.method === 'POST' && r.url.endsWith('/campaigns/Curse%20of%20Strahd/rolls')
      );
      expect(rollReq.request.body.roll_type).toBe('concentration');
      expect(rollReq.request.body.visibility).toBe('public');
      rollReq.flush({ roll: { id: 'r-conc', ...rollReq.request.body, campaign_name: 'Curse of Strahd', sender_user_id: 'u1', created_at: '2026-11-12T10:00:00Z' } });
    });

    it('removes one condition or ends concentration from the chip ✕, leaving the rest', () => {
      const charState = TestBed.inject(CharacterStateService);
      charState.activeCharacter.set({
        ...HERO,
        conditions: ['Paralyzed', 'Stunned'],
        concentrating_on: 'Haste',
      });

      component.removeCondition('Paralyzed');
      expect(charState.activeCharacter()!.conditions).toEqual(['Stunned']);
      expect(charState.activeCharacter()!.concentrating_on).toBe('Haste');

      component.endConcentration();
      expect(charState.activeCharacter()!.concentrating_on).toBe('');
      expect(charState.activeCharacter()!.conditions).toEqual(['Stunned']);
    });

    it('cancels Advantage with Poisoned condition via resolveRollMode, grants 2024 Invisible Initiative ADV, and skips Concentration check on 0 immune damage', () => {
      const charState = TestBed.inject(CharacterStateService);
      const dice = TestBed.inject(DiceService);
      const rollSpy = jest.spyOn(dice, 'rollD20');

      charState.activeCharacter.set({
        ...HERO,
        active_campaign: undefined,
        dnd_edition: '2024 Revision (5.5e)',
        conditions: ['Poisoned'],
        base_speed: 30,
        speed: 30,
        concentrating_on: 'Bless',
      });
      component.rollMode = 'advantage';
      component.rollAbilityCheck('STR');
      expect(rollSpy).toHaveBeenLastCalledWith(0, 'normal', undefined);

      // 2024 Invisible grants Initiative Advantage when rolling normally (DEX +4)
      component.rollMode = 'normal';
      charState.activeCharacter.set({
        ...HERO,
        active_campaign: undefined,
        dnd_edition: '2024 Revision (5.5e)',
        conditions: ['Invisible'],
      });
      component.rollInitiative();
      expect(rollSpy).toHaveBeenLastCalledWith(4, 'advantage', undefined);

      // 2014 Invisible does NOT grant Initiative Advantage
      charState.activeCharacter.set({
        ...HERO,
        active_campaign: undefined,
        dnd_edition: '2014 Edition',
        conditions: ['Invisible'],
      });
      component.rollInitiative();
      expect(rollSpy).toHaveBeenLastCalledWith(4, 'normal', undefined);

      // 0 Immune damage keeps Concentration undisturbed
      component.showConcentrationPrompt.set(false);
      component.onDamageImmuneApplied({ raw: 32, label: 'Fire', mode: 'immune' });
      component.onDamageImmuneApplied({ raw: 1, label: 'Fire', mode: 'resist' });
      expect(component.showConcentrationPrompt()).toBe(false);

      // Mobile sticky Initiative indicator reflects 2024 Invisible Advantage
      expect(
        component.hasHeroInitiativeAdvantage({
          ...HERO,
          dnd_edition: '2024 Revision (5.5e)',
          conditions: ['Invisible'],
        })
      ).toBe(true);

      // saveConditions initializes base_speed if absent before zeroing derived speed
      charState.activeCharacter.set({
        ...HERO,
        active_campaign: undefined,
        speed: 35,
        base_speed: undefined,
        conditions: [],
      });
      component.saveConditions({ conditions: ['Grappled'], concentratingOn: '' });
      expect(charState.activeCharacter()!.base_speed).toBe(35);
      expect(charState.activeCharacter()!.speed).toBe(0);

      // AUTO-FAIL STR saving throw while Paralyzed short-circuits with showMessage (no 3D d20 [1])
      rollSpy.mockClear();
      const toastSvc = TestBed.inject(RollToastService);
      const msgSpy = jest.spyOn(toastSvc, 'showMessage');
      const showRollSpy = jest.spyOn(toastSvc, 'showRoll');
      charState.activeCharacter.set({
        ...HERO,
        active_campaign: undefined,
        conditions: ['Paralyzed'],
      });
      const autoFail = component.rollSavingThrow('STR');
      expect(autoFail?.total).toBe(0);
      expect(autoFail?.expression).toBe('AUTO-FAIL (Condition)');
      expect(rollSpy).not.toHaveBeenCalled();
      expect(showRollSpy).not.toHaveBeenCalled();
      expect(msgSpy).toHaveBeenCalledWith(
        expect.stringContaining('AUTO-FAIL CONDITION'),
        expect.stringContaining('Paralyzed')
      );

      // Poisoned + 2024 Invisible cancel Initiative ADV vs DIS to normal
      charState.activeCharacter.set({
        ...HERO,
        active_campaign: undefined,
        dnd_edition: '2024 Revision (5.5e)',
        conditions: ['Invisible', 'Poisoned'],
      });
      component.rollInitiative();
      expect(rollSpy).toHaveBeenLastCalledWith(4, 'normal', undefined);

      // onMobileHeroPatch preserves 2024 Exhaustion speed reduction optimistically on base_speed edits
      charState.activeCharacter.set({
        ...HERO,
        active_campaign: undefined,
        dnd_edition: '2024 Revision (5.5e)',
        exhaustion_level: 2,
        speed: 20,
        base_speed: 30,
      });
      component.onMobileHeroPatch({ speed: 40 });
      expect(charState.activeCharacter()!.base_speed).toBe(40);
      expect(charState.activeCharacter()!.speed).toBe(30); // 40 - 2*5
    });

    it('casting Fireball at 4th level rolls 9d6 with a "passed the save" button', () => {
      const charState = TestBed.inject(CharacterStateService);
      charState.activeCharacter.set({ ...HERO, char_level: 8, spell_save_dc: 15 });
      jest.spyOn(TestBed.inject(SpellRulesService), 'profile').mockReturnValue(
        of(
          analyzeSpell({
            name: 'Fireball',
            level: 3,
            duration: 'Instantaneous',
            description:
              'Each creature must make a Dexterity saving throw. A target takes 8d6 fire damage on a failed save, or half as much damage on a successful one.',
            higherLevelSlot: 'the damage increases by 1d6 for each slot level above 3rd.',
          })
        )
      );

      component.onCastSpell({ spellName: 'Fireball', level: 4, isRitual: false });

      const shown = TestBed.inject(RollToastService).activeRoll()!;
      expect(shown.title).toContain('FIREBALL · LEVEL 4');
      expect(shown.rolls?.length).toBe(9);
      expect(shown.damageParts?.[0]).toEqual(
        expect.objectContaining({ label: 'Fireball · fire', saveHalf: { dc: 'DC 15 DEX' } })
      );

      const rollReq = http.expectOne(
        (r) => r.method === 'POST' && r.url.endsWith('/campaigns/Curse%20of%20Strahd/rolls')
      );
      expect(rollReq.request.body.roll_type).toBe('spell');
      rollReq.flush({ roll: { id: 'r-fb', ...rollReq.request.body, campaign_name: 'Curse of Strahd', sender_user_id: 'u1', created_at: '2026-11-12T10:01:00Z' } });
    });

    it('a spell attack that rolls a natural 20 crits and doubles its damage dice', () => {
      const charState = TestBed.inject(CharacterStateService);
      charState.activeCharacter.set({ ...HERO, char_level: 8, spell_attack_bonus: '+7' });
      jest.spyOn(TestBed.inject(SpellRulesService), 'profile').mockReturnValue(
        of(
          analyzeSpell({
            name: 'Fire Bolt',
            level: 0,
            duration: 'Instantaneous',
            description: 'Make a ranged spell attack against the target. On a hit, the target takes 1d10 fire damage.',
          })
        )
      );
      const dice = TestBed.inject(DiceService);
      jest.spyOn(dice, 'rollD20').mockReturnValue({
        expression: '1d20+7', numDice: 1, sides: 20, modifier: 7, rolls: [20], raw: 20, total: 27, mode: 'normal',
      } as any);

      component.onCastSpell({ spellName: 'Fire Bolt', level: 0, isRitual: false });

      const shown = TestBed.inject(RollToastService).activeRoll()!;
      expect(shown.title).toContain('NAT 20');
      expect(shown.isCritHit).toBe(true);
      expect(shown.rolls?.length).toBe(4); // 2d10 at level 8, doubled

      const rollReq = http.expectOne(
        (r) => r.method === 'POST' && r.url.endsWith('/campaigns/Curse%20of%20Strahd/rolls')
      );
      expect(rollReq.request.body.is_crit).toBe(true);
      rollReq.flush({ roll: { id: 'r-bolt', ...rollReq.request.body, campaign_name: 'Curse of Strahd', sender_user_id: 'u1', created_at: '2026-11-12T10:02:00Z' } });
    });

    it('a save spell never crits', () => {
      const charState = TestBed.inject(CharacterStateService);
      charState.activeCharacter.set({ ...HERO, char_level: 8, spell_save_dc: 15 });
      jest.spyOn(TestBed.inject(SpellRulesService), 'profile').mockReturnValue(
        of(
          analyzeSpell({
            name: 'Shatter',
            level: 2,
            duration: 'Instantaneous',
            description: 'Each creature must make a Constitution saving throw. A creature takes 3d8 thunder damage on a failed save, or half as much damage on a successful one.',
          })
        )
      );
      component.onCastSpell({ spellName: 'Shatter', level: 2, isRitual: false });
      const shown = TestBed.inject(RollToastService).activeRoll()!;
      expect(shown.isCritHit).toBe(false);
      expect(shown.rolls?.length).toBe(3);

      const rollReq = http.expectOne(
        (r) => r.method === 'POST' && r.url.endsWith('/campaigns/Curse%20of%20Strahd/rolls')
      );
      expect(rollReq.request.body.is_crit).toBe(false);
      rollReq.flush({ roll: { id: 'r-shatter', ...rollReq.request.body, campaign_name: 'Curse of Strahd', sender_user_id: 'u1', created_at: '2026-11-12T10:03:00Z' } });
    });

    it('casting Haste puts it on Status and ends the previous concentration', () => {
      const charState = TestBed.inject(CharacterStateService);
      charState.activeCharacter.set({ ...HERO, concentrating_on: 'Bless', conditions: ['Prone'] });
      jest.spyOn(TestBed.inject(SpellRulesService), 'profile').mockReturnValue(
        of(
          analyzeSpell({
            name: 'Haste',
            level: 3,
            concentration: 'True',
            duration: 'Concentration, up to 1 minute',
            description: 'Choose a willing creature that you can see within range. Until the spell ends, the speed of the target is doubled.',
          })
        )
      );

      component.onCastSpell({ spellName: 'Haste', level: 3, isRitual: false });

      expect(charState.activeCharacter()!.concentrating_on).toBe('Haste');
      expect(charState.activeCharacter()!.conditions).toEqual(['Prone']);
      expect(TestBed.inject(RollToastService).activeRoll()?.message).toContain('Bless ended');
    });

    it('a spell without concentration leaves the current one alone', () => {
      const charState = TestBed.inject(CharacterStateService);
      charState.activeCharacter.set({ ...HERO, char_level: 8, concentrating_on: 'Haste' });
      jest.spyOn(TestBed.inject(SpellRulesService), 'profile').mockReturnValue(
        of(
          analyzeSpell({
            name: 'Fireball',
            level: 3,
            concentration: 'False',
            duration: 'Instantaneous',
            description: 'Each creature must make a Dexterity saving throw. A target takes 8d6 fire damage on a failed save, or half as much damage on a successful one.',
          })
        )
      );
      component.onCastSpell({ spellName: 'Fireball', level: 3, isRitual: false });
      expect(charState.activeCharacter()!.concentrating_on).toBe('Haste');

      const rollReq = http.expectOne(
        (r) => r.method === 'POST' && r.url.endsWith('/campaigns/Curse%20of%20Strahd/rolls')
      );
      rollReq.flush({ roll: { id: 'r-fb2', ...rollReq.request.body, campaign_name: 'Curse of Strahd', sender_user_id: 'u1', created_at: '2026-11-12T10:04:00Z' } });
    });

    it('casting a non-concentration ritual ends active concentration per longer-casting-time rules', () => {
      const charState = TestBed.inject(CharacterStateService);
      charState.activeCharacter.set({ ...HERO, char_level: 8, concentrating_on: 'Haste' });
      jest.spyOn(TestBed.inject(SpellRulesService), 'profile').mockReturnValue(
        of(
          analyzeSpell({
            name: 'Identify',
            level: 1,
            concentration: 'False',
            ritual: 'True',
            casting_time: '1 minute',
            duration: 'Instantaneous',
            description: 'You choose one object that you must touch throughout the casting of the spell.',
          })
        )
      );
      component.onCastSpell({ spellName: 'Identify', level: 1, isRitual: true });
      expect(charState.activeCharacter()!.concentrating_on).toBe('');
      expect(TestBed.inject(RollToastService).activeRoll()?.message).toContain('Haste ended');

      // Hero switch while async spell profile resolves must not mutate or toast the new hero
      const delayed$ = new Subject<any>();
      jest.spyOn(TestBed.inject(SpellRulesService), 'profile').mockReturnValueOnce(delayed$);
      charState.activeCharacter.set({ ...HERO, char_id: 'h1', concentrating_on: 'Bless' });
      component.onCastSpell({ spellName: 'Identify', level: 1, isRitual: true });
      charState.activeCharacter.set({ ...HERO, char_id: 'h2', concentrating_on: 'Hex' });
      delayed$.next(analyzeSpell({ name: 'Identify', level: 1, concentration: 'False', ritual: 'True', duration: 'Instantaneous', description: 'Identify.' }));
      expect(charState.activeCharacter()!.concentrating_on).toBe('Hex');
    });

    it('casting a concentration spell saves slot and concentration together, without the chip flickering', () => {
      const charState = TestBed.inject(CharacterStateService);
      charState.activeCharacter.set({
        ...HERO,
        char_level: 8,
        spell_save_dc: 15,
        concentrating_on: undefined,
        spell_slots: { level_4: { max: 2, used: 0 } },
      });
      jest.spyOn(TestBed.inject(SpellRulesService), 'profile').mockReturnValue(
        of(
          analyzeSpell({
            name: 'Wall of Fire',
            level: 4,
            concentration: 'True',
            duration: 'Concentration, up to 1 minute',
            description:
              'Each creature within its area must make a Dexterity saving throw. On a failed save, a creature takes 5d8 fire damage, or half as much damage on a successful save.',
          })
        )
      );

      // What the Cast button sends: spend the slot, then cast
      component.useSpellSlot(4);
      component.onCastSpell({ spellName: 'Wall of Fire', level: 4, isRitual: false });

      const rollReq = http.expectOne(
        (r) => r.method === 'POST' && r.url.endsWith('/campaigns/Curse%20of%20Strahd/rolls')
      );
      rollReq.flush({ roll: { id: 'r-wof', ...rollReq.request.body, campaign_name: 'Curse of Strahd', sender_user_id: 'u1', created_at: '2026-11-12T10:05:00Z' } });

      // Nothing is sent straight away: no early save that could answer with the pre-cast sheet
      http.expectNone((r) => r.method === 'PUT');
      expect(charState.activeCharacter()!.concentrating_on).toBe('Wall of Fire');

      jest.advanceTimersByTime(1000); // the sheet's save debounce
      const put = http.expectOne((r) => r.method === 'PUT' && r.url.includes('/characters/'));
      expect(put.request.body.concentrating_on).toBe('Wall of Fire');
      expect(put.request.body.spell_slots.level_4.used).toBe(1);
      put.flush({ ...put.request.body, version: (put.request.body.version ?? 0) + 1 });

      expect(charState.activeCharacter()!.concentrating_on).toBe('Wall of Fire');
    });

    it('a spell with nothing to roll on casting just reports the cast', () => {
      const charState = TestBed.inject(CharacterStateService);
      charState.activeCharacter.set({ ...HERO });
      jest.spyOn(TestBed.inject(SpellRulesService), 'profile').mockReturnValue(of(null));

      component.onCastSpell({ spellName: 'Misty Step', level: 2, isRitual: false });
      expect(TestBed.inject(RollToastService).activeRoll()?.message).toContain('Misty Step (Level 2)');
    });

    it('previews and rolls duration/retaliation spells with dice (Fire Shield) and 2024 save wording (Wall of Fire)', () => {
      const charState = TestBed.inject(CharacterStateService);
      charState.activeCharacter.set({
        ...HERO,
        char_level: 9,
        dnd_edition: '2024 Revision (5.5e)',
        spell_save_dc: 15,
      });
      const spellRules = TestBed.inject(SpellRulesService);
      const fireShield = analyzeSpell({
        name: 'Fire Shield',
        level: 4,
        duration: '10 minutes',
        description: 'The attacker takes 2d8 Fire damage from a warm shield or 2d8 Cold damage from a chill shield.',
      });
      const wall2024 = analyzeSpell({
        name: 'Wall of Fire',
        level: 4,
        concentration: true,
        duration: 'up to 1 minute',
        description:
          'Each creature within its area makes a Dexterity saving throw, taking 5d8 Fire damage on a failed save or half as much damage on a successful one.',
        higherLevelSlot: 'The damage increases by 1d8 for each spell slot level above 4.',
      });
      jest.spyOn(spellRules, 'profileNow').mockImplementation((name) =>
        name === 'Fire Shield' ? fireShield : wall2024
      );
      jest.spyOn(spellRules, 'profile').mockImplementation((name) =>
        of(name === 'Fire Shield' ? fireShield : wall2024)
      );

      expect(component.spellCastPreview('Fire Shield', 4)).toBe('2d8');
      expect(component.spellCastPreview('Wall of Fire', 5)).toBe('6d8');

      component.onCastSpell({ spellName: 'Fire Shield', level: 4, isRitual: false });
      const shieldRoll = TestBed.inject(RollToastService).activeRoll()!;
      expect(shieldRoll.title).toContain('FIRE SHIELD · LEVEL 4');
      expect(shieldRoll.rolls?.length).toBe(2);

      const shieldReq = http.expectOne(
        (r) => r.method === 'POST' && r.url.endsWith('/campaigns/Curse%20of%20Strahd/rolls')
      );
      shieldReq.flush({ roll: { id: 'r-fs', ...shieldReq.request.body, campaign_name: 'Curse of Strahd', sender_user_id: 'u1', created_at: '2026-11-12T10:06:00Z' } });

      component.onCastSpell({ spellName: 'Wall of Fire', level: 5, isRitual: false });
      const wallRoll = TestBed.inject(RollToastService).activeRoll()!;
      expect(wallRoll.rolls?.length).toBe(6);
      expect(wallRoll.damageParts?.[0]).toEqual(
        expect.objectContaining({ label: 'Wall of Fire · fire', saveHalf: { dc: 'DC 15 DEX' } })
      );

      const wallReq = http.expectOne(
        (r) => r.method === 'POST' && r.url.endsWith('/campaigns/Curse%20of%20Strahd/rolls')
      );
      wallReq.flush({ roll: { id: 'r-wof24', ...wallReq.request.body, campaign_name: 'Curse of Strahd', sender_user_id: 'u1', created_at: '2026-11-12T10:07:00Z' } });
    });

    it('previews and rolls 2014 Absorb Elements and Fire Shield on cast/upcast', () => {
      const charState = TestBed.inject(CharacterStateService);
      charState.activeCharacter.set({
        ...HERO,
        char_level: 8,
        dnd_edition: '2014 Edition',
      });
      const spellRules = TestBed.inject(SpellRulesService);
      const absorb2014 = analyzeSpell({
        name: 'Absorb Elements',
        level: '1',
        duration: '1 round',
        description:
          'Also, the first time you hit with a melee attack on your next turn, the target takes an extra 1d6 damage of the triggering type.',
        higherLevelSlot:
          'When you cast this spell using a spell slot of 2nd level or higher, the extra damage increases by 1d6 for each slot level above 1st.',
      });
      const shield2014 = analyzeSpell({
        name: 'Fire Shield',
        level: '4',
        duration: '10 minutes',
        description: 'The attacker takes 2d8 fire damage from a warm shield, or 2d8 cold damage from a chill shield.',
      });
      jest.spyOn(spellRules, 'profileNow').mockImplementation((name) =>
        name === 'Absorb Elements' ? absorb2014 : shield2014
      );
      jest.spyOn(spellRules, 'profile').mockImplementation((name) =>
        of(name === 'Absorb Elements' ? absorb2014 : shield2014)
      );

      expect(component.spellCastPreview('Absorb Elements', 2)).toBe('2d6');
      expect(component.spellCastPreview('Fire Shield', 4)).toBe('2d8');

      component.onCastSpell({ spellName: 'Absorb Elements', level: 3, isRitual: false });
      const absorbRoll = TestBed.inject(RollToastService).activeRoll()!;
      expect(absorbRoll.title).toContain('ABSORB ELEMENTS · LEVEL 3');
      expect(absorbRoll.rolls?.length).toBe(3);

      const absorbReq = http.expectOne(
        (r) => r.method === 'POST' && r.url.endsWith('/campaigns/Curse%20of%20Strahd/rolls')
      );
      absorbReq.flush({ roll: { id: 'r-ae14', ...absorbReq.request.body, campaign_name: 'Curse of Strahd', sender_user_id: 'u1', created_at: '2026-11-12T10:08:00Z' } });
    });

    it('updates HP and equipment immutably in a single save on onConsumePotion', () => {
      const charState = TestBed.inject(CharacterStateService);
      const potion = { name: 'Potion of Healing', quantity: 2, equipped: false };
      charState.activeCharacter.set({
        ...HERO,
        hp_current: 10,
        hp_max: 30,
        equipment: [potion],
      });

      component.onConsumePotion({
        item: potion,
        dice: '2d4',
        bonus: 2,
        name: 'Potion of Healing',
      });

      const putReq = http.expectOne((r) => r.method === 'PUT' && r.url.includes('/characters/'));
      putReq.flush(putReq.request.body);

      const rollReq = http.expectOne(
        (r) => r.method === 'POST' && r.url.endsWith('/campaigns/Curse%20of%20Strahd/rolls')
      );
      expect(rollReq.request.body.roll_type).toBe('healing');
      rollReq.flush({ roll: { id: 'r-pot', ...rollReq.request.body, campaign_name: 'Curse of Strahd', sender_user_id: 'u1', created_at: '2026-11-12T10:06:00Z' } });

      const updated = charState.activeCharacter();
      expect(updated?.hp_current).toBeGreaterThan(10);
      expect(updated?.equipment?.[0]?.quantity).toBe(1);

      // Drinking opens the 3D dice tray like any other roll, with the potion's dice.
      const shown = TestBed.inject(RollToastService).activeRoll();
      expect(shown?.sides).toBe(4);
      expect(shown?.rolls?.length).toBe(2);
      expect(shown?.modifier).toBe(2);
      expect(shown?.total).toBe((updated?.hp_current ?? 0) - 10);
    });

    it('broadcasts custom roll to campaign roll log endpoint when broadcast is true (#197)', () => {
      const charState = TestBed.inject(CharacterStateService);
      charState.activeCharacter.set({
        ...HERO,
        active_campaign: 'DragonHeist',
      });

      component.onCustomRoll({
        title: '🎲 1d20',
        expression: '1d20+3',
        total: 17,
        rolls: [14],
        modifier: 3,
        broadcast: true,
      });

      const req = http.expectOne(
        (r) => r.method === 'POST' && r.url.endsWith('/campaigns/DragonHeist/rolls')
      );
      expect(req.request.body.char_name).toBe(HERO.char_name);
      expect(req.request.body.roll_type).toBe('custom');
      expect(req.request.body.formula).toBe('1d20+3');
      expect(req.request.body.total).toBe(17);
      expect(req.request.body.visibility).toBe('public');
      req.flush({
        roll: {
          id: 'roll-99',
          campaign_name: 'DragonHeist',
          sender_user_id: 'user-1',
          char_name: HERO.char_name,
          roll_label: '🎲 1d20',
          roll_type: 'custom',
          formula: '1d20+3',
          natural_roll: 14,
          rolls: [14],
          modifier: 3,
          total: 17,
          mode: 'normal',
          is_crit: false,
          is_fumble: false,
          visibility: 'public',
          created_at: '2026-11-12T12:00:00Z',
        },
      });
      expect(component.inboxFeed.some((e) => e.kind === 'campaign_roll' && e.roll.id === 'roll-99')).toBe(true);
    });

    it('respects Whisper DM visibility toggle and sends sheet rolls privately to DM (#197)', () => {
      component.setRollVisibility('dm');
      component.rollAbilityCheck('DEX');

      const req = http.expectOne(
        (r) => r.method === 'POST' && r.url.endsWith('/campaigns/Curse%20of%20Strahd/rolls')
      );
      expect(req.request.body.roll_type).toBe('ability');
      expect(req.request.body.visibility).toBe('dm');
      req.flush({
        roll: {
          id: 'roll-dm-1',
          campaign_name: 'Curse of Strahd',
          sender_user_id: 'user-1',
          char_name: HERO.char_name,
          roll_label: req.request.body.roll_label,
          roll_type: 'ability',
          formula: req.request.body.formula,
          rolls: req.request.body.rolls,
          modifier: req.request.body.modifier,
          total: req.request.body.total,
          mode: 'normal',
          is_crit: false,
          is_fumble: false,
          visibility: 'dm',
          created_at: '2026-11-12T12:05:00Z',
        },
      });
      expect(
        component.inboxFeed.some(
          (entry) => entry.kind === 'campaign_roll' && entry.roll.id === 'roll-dm-1' && entry.roll.visibility === 'dm'
        )
      ).toBe(true);
    });

    it('appends and deduplicates incoming campaign_roll WebSocket events (#197)', () => {
      component.ngOnInit();
      http.expectOne((r) => r.url.endsWith('/characters')).flush({ characters: [HERO], unreadable: [] });

      const wsRoll = {
        id: 'ws-roll-1',
        campaign_name: 'Curse of Strahd',
        sender_user_id: 'user-2',
        char_name: 'Borin',
        roll_label: '🎲 STEALTH CHECK',
        roll_type: 'skill',
        formula: '1d20+5',
        natural_roll: 16,
        rolls: [16],
        modifier: 5,
        total: 21,
        mode: 'normal',
        is_crit: false,
        is_fumble: false,
        visibility: 'public',
        created_at: '2026-11-12T12:10:00Z',
      };

      messages$.next({ type: 'campaign_roll', payload: wsRoll } as WsMessage);
      messages$.next({ type: 'campaign_roll', payload: wsRoll } as WsMessage);

      const matches = component.inboxFeed.filter(
        (entry) => entry.kind === 'campaign_roll' && entry.roll.id === 'ws-roll-1'
      );
      expect(matches.length).toBe(1);
    });

    it('loads campaign roll_logs alongside whispers and roll_requests on reconnect (#197)', () => {
      component.ngOnInit();
      http.expectOne((r) => r.url.endsWith('/characters')).flush({ characters: [HERO], unreadable: [] });

      opened$.next('Curse of Strahd');
      http.expectOne((r) => r.url.includes('/encounter')).flush(null);
      const msgReq = http.expectOne((r) => r.url.endsWith('/campaigns/Curse%20of%20Strahd/messages'));
      msgReq.flush({
        campaign_name: 'Curse of Strahd',
        whispers: [],
        roll_requests: [],
        roll_logs: [
          {
            id: 'hist-roll-1',
            campaign_name: 'Curse of Strahd',
            sender_user_id: 'user-1',
            char_name: HERO.char_name,
            roll_label: '⚔️ LONGSWORD ATTACK',
            roll_type: 'attack',
            formula: '1d20+6',
            natural_roll: 18,
            rolls: [18],
            modifier: 6,
            total: 24,
            mode: 'normal',
            is_crit: false,
            is_fumble: false,
            visibility: 'public',
            created_at: '2026-11-12T09:00:00Z',
          },
        ],
      });

      expect(
        component.inboxFeed.some((e) => e.kind === 'campaign_roll' && e.roll.id === 'hist-roll-1')
      ).toBe(true);
    });

    it('forwards Quick Dice advantage metadata and surfaces non-blocking warning on HTTP sync failure (#197)', () => {
      component.onCustomRoll({
        title: '🎲 Quick d20 (ADVANTAGE)',
        expression: '1d20+4 (ADVANTAGE)',
        total: 24,
        rolls: [7, 20],
        modifier: 4,
        broadcast: true,
        mode: 'advantage',
        naturalRoll: 20,
        isCrit: true,
        isFumble: false,
      });

      const advReq = http.expectOne(
        (r) => r.method === 'POST' && r.url.endsWith('/campaigns/Curse%20of%20Strahd/rolls')
      );
      expect(advReq.request.body.mode).toBe('advantage');
      expect(advReq.request.body.natural_roll).toBe(20);
      expect(advReq.request.body.is_crit).toBe(true);
      advReq.flush('error', { status: 429, statusText: 'Too Many Requests' });

      expect(component.rollSyncWarning()).toContain('failed to sync');
      component.dismissRollSyncWarning();
      expect(component.rollSyncWarning()).toBeNull();
    });

    it('collapses hero management header in companion mode and toggles mobile actions drawer (#209)', () => {
      component.companionModeOverride.set(true);
      expect(component.isCompanionMode()).toBe(true);
      expect(component.showMobileHeaderActions()).toBe(false);

      component.showMobileHeaderActions.set(true);
      expect(component.showMobileHeaderActions()).toBe(true);

      component.showMobileHeaderActions.set(false);
      expect(component.showMobileHeaderActions()).toBe(false);
    });

    it('switches to table tab in companion mode and manages whisper reply state (#211)', () => {
      component.companionModeOverride.set(true);
      component.selectMobileTab('table');
      expect(component.mobileActiveTab()).toBe('table');

      component.whisperReply = 'Secret message';
      expect(component.whisperReply).toBe('Secret message');
    });

    it('rolls initiative and publishes roll_type="initiative" via campaign rolls API', () => {
      const roll = component.rollInitiative();
      expect(roll).toBeDefined();
      expect(roll?.modifier).toBe(4); // DEX 18 (+4)
      const req = http.expectOne((r) => r.method === 'POST' && r.url.includes('/campaigns/Curse%20of%20Strahd/rolls'));
      expect(req.request.body.roll_type).toBe('initiative');
      expect(req.request.body.total).toBe(roll!.total);
      req.flush({ success: true, roll: { id: 'r-init-1', ...req.request.body } });
    });

    it('allows combat action for healthy hero even if hp_current is undefined (DEF-CR-01)', () => {
      const charState = TestBed.inject(CharacterStateService);
      const toastService = TestBed.inject(RollToastService);
      charState.activeCharacter.set({
        ...HERO,
        hp_max: 30,
        hp_current: undefined,
        conditions: [],
      });

      component.onCombatAction('Dodge');
      expect(toastService.activeRoll()?.title).toBe('⚔️ ACTION: DODGE');
    });

    it('blocks combat action when hero is incapacitated or at 0 HP', () => {
      const charState = TestBed.inject(CharacterStateService);
      const toastService = TestBed.inject(RollToastService);
      charState.activeCharacter.set({
        ...HERO,
        hp_max: 30,
        hp_current: 0,
        conditions: [],
      });

      component.onCombatAction('Dash');
      expect(toastService.activeRoll()?.title).toBe('⚠️ INCAPACITATED');

      charState.activeCharacter.set({
        ...HERO,
        hp_max: 30,
        hp_current: 25,
        conditions: ['Unconscious'],
      });

      component.onCombatAction('Disengage');
      expect(toastService.activeRoll()?.title).toBe('⚠️ INCAPACITATED');
    });

    it('includes char_id in POST /rolls and isolates homonym whispers/requests by char_id', () => {
      const charState = TestBed.inject(CharacterStateService);
      const toastService = TestBed.inject(RollToastService);

      const altHero: CharacterSchema = {
        ...HERO,
        char_id: 'lyra2',
        char_name: 'Lyra Meadowlark',
      };
      component.ngOnInit();
      http.expectOne((r) => r.url.endsWith('/characters')).flush({ characters: [HERO, altHero], unreadable: [] });
      charState.activeCharacter.set(HERO);

      component.onCustomRoll({
        title: '🎲 Quick d20',
        expression: '1d20+2',
        total: 14,
        rolls: [12],
        modifier: 2,
        broadcast: true,
      });

      const rollReq = http.expectOne(
        (r) => r.method === 'POST' && r.url.endsWith('/campaigns/Curse%20of%20Strahd/rolls')
      );
      expect(rollReq.request.body.char_id).toBe('lyra1');
      expect(rollReq.request.body.char_name).toBe('Lyra Meadowlark');
      rollReq.flush({ success: true, roll: { id: 'r-id', ...rollReq.request.body, campaign_name: 'Curse of Strahd', sender_user_id: 'u1', created_at: '2026-11-13T00:00:00Z' } });

      // Incoming WS whisper for player's 2nd character (with identical char_name)
      messages$.next({
        type: 'whisper',
        payload: {
          id: 'w-alt',
          sender: 'DM',
          recipient: 'Lyra Meadowlark',
          recipient_character_id: 'lyra2',
          recipient_character_name: 'Lyra Meadowlark',
          message: 'Hidden clue for alt hero',
          timestamp: '2026-11-13 00:01:00',
        },
      } as any);

      // Must NOT pollute lyra1's feed, and must surface toast pointing to lyra2
      expect(component.whisperHistory.length).toBe(0);
      expect(toastService.activeRoll()?.title).toBe('💬 WHISPER → Lyra Meadowlark');

      // Incoming WS roll_request targeting altHero (lyra2) via target_char_id must toast, not prompt lyra1
      messages$.next({
        type: 'roll_request',
        payload: {
          id: 'req-alt',
          char_filename: 'lyra_meadowlark_lyra2.json',
          char_name: 'Lyra Meadowlark',
          target_char_id: 'lyra2',
          roll_type: 'saving_throw',
          stat: 'WIS',
          reason: 'Illusion',
          status: 'pending',
        },
      } as any);

      expect(component.activeRollPrompt).toBeNull();
      expect(toastService.activeRoll()?.title).toBe('🎲 ROLL REQUEST → Lyra Meadowlark');
    });
  });
});

describe('PlayerComponent — WebSocket stability (#235)', () => {
  it('does not reconnect WebSocket when HP or version updates for the same active hero and campaign', () => {
    jest.useFakeTimers();
    const messages$ = new Subject<WsMessage>();
    const opened$ = new Subject<string>();
    const connect = jest.fn();
    const disconnect = jest.fn();

    TestBed.configureTestingModule({
      imports: [PlayerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: WebSocketService,
          useValue: {
            messages$,
            opened$,
            vttState: signal(null),
            connect,
            disconnect,
            sendMessage: () => true,
          },
        },
      ],
    });

    const http = TestBed.inject(HttpTestingController);
    const charState = TestBed.inject(CharacterStateService);
    charState.activeCharacter.set({ ...HERO });

    const fixture = TestBed.createComponent(PlayerComponent);
    fixture.detectChanges();
    TestBed.flushEffects();

    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledWith('Curse of Strahd', { character: 'Lyra Meadowlark' });
    expect(disconnect).not.toHaveBeenCalled();

    // Editing HP or bumping version on the same hero/campaign must not tear down the socket.
    charState.activeCharacter.set({ ...HERO, hp_current: 21, version: 3 } as CharacterSchema);
    fixture.detectChanges();
    TestBed.flushEffects();

    expect(connect).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();

    // Switching desktop tabs or mobile Table sub-tabs must never tear down or reconnect the live socket.
    fixture.componentInstance.selectSheetSubTab('combat');
    fixture.detectChanges();
    TestBed.flushEffects();
    fixture.componentInstance.selectSheetSubTab('chronicle');
    fixture.detectChanges();
    TestBed.flushEffects();
    fixture.componentInstance.selectMobileTableSubTab('lore');
    fixture.detectChanges();
    TestBed.flushEffects();

    expect(connect).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();

    // Switching to another owned character sharing the same char_name MUST update wsConnectionKey.
    charState.activeCharacter.set({ ...HERO, char_id: 'lyra_homonym_2' } as CharacterSchema);
    fixture.detectChanges();
    TestBed.flushEffects();

    expect(connect).toHaveBeenCalledTimes(2);
    expect(disconnect).toHaveBeenCalled();

    http.match(() => true).forEach((req) => {
      if (!req.cancelled) req.flush({});
    });
    fixture.destroy();
    jest.useRealTimers();
  });
});

describe('PlayerComponent — DM party_update long_rest & Exhaustion sync QA Fixes', () => {
  it('rehydrates full party_update long_rest payload and applies 2024 exhaustion immutably', () => {
    jest.useFakeTimers();
    const messages$ = new Subject<WsMessage>();
    const opened$ = new Subject<string>();

    TestBed.configureTestingModule({
      imports: [PlayerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: WebSocketService,
          useValue: {
            messages$,
            opened$,
            vttState: signal(null),
            connect: jest.fn(),
            disconnect: jest.fn(),
            sendMessage: () => true,
          },
        },
      ],
    });

    const http = TestBed.inject(HttpTestingController);
    const charState = TestBed.inject(CharacterStateService);
    charState.activeCharacter.set({
      ...HERO,
      dnd_edition: '2024 Revision (5.5e)',
      speed: 30,
      hp_current: 12,
      hp_temp: 5,
      hit_dice_used: 4,
      exhaustion_level: 3,
      spell_slots: {
        level_1: { max: 4, used: 3 },
        pact: { max: 2, used: 2, level: 3 },
      },
      class_resources: [{ name: 'Favored Enemy', current: 0, max: 3, recharge: 'long' }],
      version: 2,
    } as CharacterSchema);

    const fixture = TestBed.createComponent(PlayerComponent);
    fixture.detectChanges();
    TestBed.flushEffects();

    // 1) Simulate DM broadcasting full long_rest payload
    messages$.next({
      type: 'party_update',
      payload: {
        char_id: HERO.char_id,
        action: 'long_rest',
        hp_current: 44,
        hp_max: 44,
        hp_temp: 0,
        hit_dice_used: 0,
        exhaustion_level: 2,
        speed: 20,
        death_saves: { successes: 0, failures: 0 },
        spell_slots: {
          level_1: { max: 4, used: 0 },
          pact: { max: 2, used: 0, level: 3 },
        },
        class_resources: [{ name: 'Favored Enemy', current: 3, max: 3, recharge: 'long' }],
        version: 3,
      },
    } as any);

    const afterRest = charState.activeCharacter()!;
    expect(afterRest.hp_current).toBe(44);
    expect(afterRest.hp_temp).toBe(0);
    expect(afterRest.hit_dice_used).toBe(0);
    expect(afterRest.exhaustion_level).toBe(2);
    expect(afterRest.speed).toBe(20);
    expect(afterRest.spell_slots?.['pact']?.used).toBe(0);
    expect(afterRest.class_resources?.[0]?.current).toBe(3);
    expect(afterRest.version).toBe(3);

    // 2) Inside a campaign, player cannot modify exhaustion directly; DM party_update restores 20 -> 30 immutably
    fixture.componentInstance.onUpdateHeroStatus({ exhaustion_level: 0 });
    expect(charState.activeCharacter()!.exhaustion_level).toBe(2);
    expect(charState.activeCharacter()!.speed).toBe(20);

    messages$.next({
      type: 'party_update',
      payload: {
        char_id: HERO.char_id,
        exhaustion_level: 0,
        speed: 30,
        version: 4,
      },
    } as any);
    expect(afterRest.speed).toBe(20);
    expect(charState.activeCharacter()!.exhaustion_level).toBe(0);
    expect(charState.activeCharacter()!.speed).toBe(30);

    // 3) Solo (outside campaign) player updates exhaustion locally 0 -> 1: speed drops 30 -> 25 immutably
    const beforeSolo = charState.activeCharacter()!;
    charState.activeCharacter.set({ ...beforeSolo, active_campaign: undefined });
    fixture.componentInstance.onUpdateHeroStatus({ exhaustion_level: 1 });
    expect(charState.activeCharacter()!.exhaustion_level).toBe(1);
    expect(charState.activeCharacter()!.speed).toBe(25);

    http.match(() => true).forEach((req) => {
      if (!req.cancelled) req.flush({});
    });
    fixture.destroy();
    jest.useRealTimers();
  });

  it('recomputes char.skills on Quick Edit toggle and clears stale caches on saveEditModal', () => {
    const messages$ = new Subject<WsMessage>();
    const opened$ = new Subject<string>();

    TestBed.configureTestingModule({
      imports: [PlayerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: WebSocketService,
          useValue: {
            messages$,
            opened$,
            vttState: signal(null),
            connect: jest.fn(),
            disconnect: jest.fn(),
            sendMessage: () => true,
          },
        },
      ],
    });

    const http = TestBed.inject(HttpTestingController);
    const charState = TestBed.inject(CharacterStateService);
    charState.activeCharacter.set({
      ...HERO,
      // Server-synced cached skills (WIS 16 (+3) + PB 3 = 6 for Perception)
      skill_proficiencies: ['Perception'],
      skill_expertise: [],
      skills: { Perception: 6, Stealth: 4 },
      saving_throw_values: { WIS: 3 },
      version: 1,
    } as CharacterSchema);

    const fixture = TestBed.createComponent(PlayerComponent);
    const comp = fixture.componentInstance;

    // Adding Expertise raises Perception 6 -> 9 (must not short-circuit on stale 6!)
    comp.toggleSkillExpertise('Perception');
    expect(charState.activeCharacter()!.skills!['Perception']).toBe(9);
    http.match(() => true).forEach((req) => req.flush({ ...charState.activeCharacter(), version: 2 }));

    // Removing Proficiency drops Perception 9 -> 3
    comp.toggleSkillProficiency('Perception');
    expect(charState.activeCharacter()!.skills!['Perception']).toBe(3);
    http.match(() => true).forEach((req) => req.flush({ ...charState.activeCharacter(), version: 3 }));

    // Opening Edit modal, changing WIS 16 -> 20 (+5), saving -> clears stale cached skills/saves
    comp.openEditModal();
    comp.editDraftChar!.stats!.WIS = 20;
    comp.saveEditModal();
    expect(charState.activeCharacter()!.skills).toBeUndefined();
    expect(charState.activeCharacter()!.saving_throw_values).toBeUndefined();
    expect(comp.getSkillModifier({ name: 'Perception', ability: 'WIS', label: 'Perception' } as any)).toBe(5);

    http.match(() => true).forEach((req) => req.flush({ ...charState.activeCharacter(), version: 4 }));
    fixture.destroy();
  });

  it('cancels superseded /forge/level-up-analysis calls via switchMap and updates rolled HP when subclass adds hp_bonus_per_level', () => {
    const messages$ = new Subject<WsMessage>();
    const opened$ = new Subject<string>();

    TestBed.configureTestingModule({
      imports: [PlayerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: WebSocketService,
          useValue: {
            messages$,
            opened$,
            vttState: signal(null),
            connect: jest.fn(),
            disconnect: jest.fn(),
            sendMessage: () => true,
          },
        },
      ],
    });

    const http = TestBed.inject(HttpTestingController);
    const charState = TestBed.inject(CharacterStateService);
    charState.activeCharacter.set({
      ...HERO,
      char_id: 'sorc_l2',
      char_name: 'Lyra Emberveil',
      char_class: 'Sorcerer',
      char_level: 2,
      dnd_edition: '2024 Revision (5.5e)',
      dm_level_up_unlocked: true,
    } as CharacterSchema);

    const fixture = TestBed.createComponent(PlayerComponent);
    const comp = fixture.componentInstance;

    comp.onLevelUp();
    const initialReq = http.expectOne((r) => r.url.endsWith('/forge/level-up-analysis'));
    initialReq.flush({
      automatic_changes: [],
      hp_increase: 6,
      hp_bonus_per_level: 0,
      new_total_hp: 20,
      choices_required: [],
      updated_proficiency_bonus: 2,
      updated_spell_slots: { level_1: 4, level_2: 2 },
    });

    // Player rolls 6 (1d6+2) BEFORE picking Draconic Sorcery
    comp.levelUpUserChoices = {
      level_up_class: 'Sorcerer',
      hp_method: 'roll',
      hp_bonus_included: '0',
      custom_hp_increase: '6',
    };

    // Rapid subclass switches cancel the first in-flight request via switchMap
    comp.onLevelUpChoicesChange({ ...comp.levelUpUserChoices, subclass_0: 'Wild Magic Sorcery' });
    const req1 = http.expectOne((r) => r.url.endsWith('/forge/level-up-analysis'));
    comp.onLevelUpChoicesChange({ ...comp.levelUpUserChoices, subclass_0: 'Draconic Sorcery' });
    expect(req1.cancelled).toBe(true);

    const req2 = http.expectOne((r) => r.url.endsWith('/forge/level-up-analysis'));
    req2.flush({
      automatic_changes: [],
      hp_increase: 7,
      hp_bonus_per_level: 1,
      new_total_hp: 23,
      choices_required: [],
      updated_proficiency_bonus: 2,
      updated_spell_slots: { level_1: 4, level_2: 2 },
    });

    expect(comp.levelUpUserChoices['custom_hp_increase']).toBe('7');
    expect(comp.levelUpUserChoices['hp_bonus_included']).toBe('1');

    http.verify();
    fixture.destroy();
  });

  it('excludes feat_* and _stat* keys when refreshing level-up-analysis on subclass change', () => {
    const messages$ = new Subject<WsMessage>();
    const opened$ = new Subject<string>();

    TestBed.configureTestingModule({
      imports: [PlayerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: WebSocketService,
          useValue: {
            messages$,
            opened$,
            vttState: signal(null),
            connect: jest.fn(),
            disconnect: jest.fn(),
            sendMessage: () => true,
          },
        },
      ],
    });

    const http = TestBed.inject(HttpTestingController);
    const charState = TestBed.inject(CharacterStateService);
    charState.activeCharacter.set({
      ...HERO,
      char_id: 'fighter_l3_sub',
      char_name: 'Valerius',
      char_class: 'Fighter',
      char_level: 2,
      dnd_edition: '2024 Revision (5.5e)',
      dm_level_up_unlocked: true,
    } as CharacterSchema);

    const fixture = TestBed.createComponent(PlayerComponent);
    const comp = fixture.componentInstance;

    comp.onLevelUp();
    const initialReq = http.expectOne((r) => r.url.endsWith('/forge/level-up-analysis'));
    initialReq.flush({
      automatic_changes: [],
      hp_increase: 6,
      hp_bonus_per_level: 0,
      new_total_hp: 20,
      choices_required: [],
      updated_proficiency_bonus: 2,
      updated_spell_slots: {},
    });

    comp.onLevelUpChoicesChange({
      level_up_class: 'Fighter',
      subclass_0: 'Champion',
      hp_method: 'roll',
      custom_hp_increase: '8',
      hp_bonus_included: '0',
      feat_0: 'Tough',
      feat_stat1_0: 'CON',
      feat_stat2_0: 'STR',
    });

    const req = http.expectOne((r) => r.url.endsWith('/forge/level-up-analysis'));
    expect(req.request.body.user_choices).toEqual({
      level_up_class: 'Fighter',
      subclass: 'Champion',
      hp_method: 'roll',
      custom_hp_increase: '8',
      hp_bonus_included: '0',
    });
    expect(req.request.body.user_choices['feat_0']).toBeUndefined();
    expect(req.request.body.user_choices['feat_stat1_0']).toBeUndefined();
    expect(req.request.body.user_choices['feat_stat2_0']).toBeUndefined();

    req.flush({
      automatic_changes: [],
      hp_increase: 6,
      hp_bonus_per_level: 0,
      new_total_hp: 20,
      choices_required: [],
      updated_proficiency_bonus: 2,
      updated_spell_slots: {},
    });

    http.verify();
    fixture.destroy();
  });

  it('toggles 2024 Divine Order / Primal Order cleanly, re-keys shifted order indices, and drops stale cantrip picks', () => {
    const messages$ = new Subject<WsMessage>();
    const opened$ = new Subject<string>();

    TestBed.configureTestingModule({
      imports: [PlayerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: WebSocketService,
          useValue: {
            messages$,
            opened$,
            vttState: signal(null),
            connect: jest.fn(),
            disconnect: jest.fn(),
            sendMessage: () => true,
          },
        },
      ],
    });

    const http = TestBed.inject(HttpTestingController);
    const charState = TestBed.inject(CharacterStateService);
    charState.activeCharacter.set({
      ...HERO,
      char_id: 'mc_cleric_l1',
      char_name: 'Aelric',
      char_class: 'Fighter',
      char_level: 1,
      classes: [{ class_name: 'Fighter', level: 1 }],
      dnd_edition: '2024 Revision (5.5e)',
      dm_level_up_unlocked: true,
    } as CharacterSchema);

    const fixture = TestBed.createComponent(PlayerComponent);
    const comp = fixture.componentInstance;

    comp.onLevelUp();
    http.expectOne((r) => r.url.endsWith('/forge/level-up-analysis')).flush({
      automatic_changes: [],
      hp_increase: 7,
      hp_bonus_per_level: 0,
      new_total_hp: 19,
      choices_required: [],
      updated_proficiency_bonus: 2,
      updated_spell_slots: {},
    });

    // Multiclass into Cleric L1 (divine_order at index 0 before 3 cantrips)
    comp.onLevelUpChoicesChange({ level_up_class: 'Cleric' });
    http.expectOne((r) => r.url.endsWith('/forge/level-up-analysis')).flush({
      automatic_changes: [],
      hp_increase: 6,
      hp_bonus_per_level: 0,
      new_total_hp: 18,
      choices_required: [
        { type: 'divine_order', label: 'Choose your Divine Order', options: ['Divine Order: Protector', 'Divine Order: Thaumaturge'] },
        { type: 'spell', label: 'Learn Cleric Cantrip #1', options: ['Guidance', 'Sacred Flame', 'Thaumaturgy', 'Toll the Dead'] },
        { type: 'spell', label: 'Learn Cleric Cantrip #2', options: ['Guidance', 'Sacred Flame', 'Thaumaturgy', 'Toll the Dead'] },
        { type: 'spell', label: 'Learn Cleric Cantrip #3', options: ['Guidance', 'Sacred Flame', 'Thaumaturgy', 'Toll the Dead'] },
      ],
      updated_proficiency_bonus: 2,
      updated_spell_slots: { level_1: 2 },
    });

    // Pick Thaumaturge + stale cantrips: must drop stale spell_* keys and re-query with divine_order_0
    comp.onLevelUpChoicesChange({
      level_up_class: 'Cleric',
      divine_order_0: 'Divine Order: Thaumaturge',
      spell_1: 'Guidance',
      spell_2: 'Sacred Flame',
    });
    expect(comp.levelUpUserChoices['spell_1']).toBeUndefined();
    expect(comp.levelUpUserChoices['spell_2']).toBeUndefined();

    const thaumReq = http.expectOne((r) => r.url.endsWith('/forge/level-up-analysis'));
    expect(thaumReq.request.body.user_choices).toEqual({
      level_up_class: 'Cleric',
      divine_order_0: 'Divine Order: Thaumaturge',
    });
    // Even if a server response placed divine_order at a shifted index (e.g. 4), tap() re-keys cleanly
    thaumReq.flush({
      automatic_changes: [],
      hp_increase: 6,
      hp_bonus_per_level: 0,
      new_total_hp: 18,
      choices_required: [
        { type: 'spell', label: 'Learn Cleric Cantrip #1', options: ['Guidance', 'Sacred Flame'] },
        { type: 'spell', label: 'Learn Cleric Cantrip #2', options: ['Guidance', 'Sacred Flame'] },
        { type: 'spell', label: 'Learn Cleric Cantrip #3', options: ['Guidance', 'Sacred Flame'] },
        { type: 'spell', label: 'Learn Cleric Cantrip #4', options: ['Guidance', 'Sacred Flame'] },
        { type: 'divine_order', label: 'Choose your Divine Order', options: ['Divine Order: Protector', 'Divine Order: Thaumaturge'] },
      ],
      updated_proficiency_bonus: 2,
      updated_spell_slots: { level_1: 2 },
    });
    expect(comp.levelUpUserChoices['divine_order_0']).toBeUndefined();
    expect(comp.levelUpUserChoices['divine_order_4']).toBe('Divine Order: Thaumaturge');

    // Switch back to Protector: only one divine_order key remains and new index is aligned cleanly
    comp.onLevelUpChoicesChange({
      ...comp.levelUpUserChoices,
      divine_order_4: 'Divine Order: Protector',
      spell_3: 'Toll the Dead',
    });
    expect(comp.levelUpUserChoices['spell_3']).toBeUndefined();
    const protReq = http.expectOne((r) => r.url.endsWith('/forge/level-up-analysis'));
    expect(protReq.request.body.user_choices).toEqual({
      level_up_class: 'Cleric',
      divine_order_4: 'Divine Order: Protector',
    });
    protReq.flush({
      automatic_changes: [],
      hp_increase: 6,
      hp_bonus_per_level: 0,
      new_total_hp: 18,
      choices_required: [
        { type: 'divine_order', label: 'Choose your Divine Order', options: ['Divine Order: Protector', 'Divine Order: Thaumaturge'] },
        { type: 'spell', label: 'Learn Cleric Cantrip #1', options: ['Guidance', 'Sacred Flame'] },
      ],
      updated_proficiency_bonus: 2,
      updated_spell_slots: { level_1: 2 },
    });
    expect(comp.levelUpUserChoices['divine_order_4']).toBeUndefined();
    expect(comp.levelUpUserChoices['divine_order_0']).toBe('Divine Order: Protector');
    expect(
      Object.keys(comp.levelUpUserChoices).filter((k) => k.startsWith('divine_order'))
    ).toEqual(['divine_order_0']);

    http.verify();
    fixture.destroy();
  });

  it('prunes stale subclass-dependent structured choices (Battle Master -> Champion, Hunter -> Gloom Stalker) so Apply Level Up never deadlocks', () => {
    const messages$ = new Subject<WsMessage>();
    const opened$ = new Subject<string>();

    TestBed.configureTestingModule({
      imports: [PlayerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: WebSocketService,
          useValue: {
            messages$,
            opened$,
            vttState: signal(null),
            connect: jest.fn(),
            disconnect: jest.fn(),
            sendMessage: () => true,
          },
        },
      ],
    });

    const http = TestBed.inject(HttpTestingController);
    const charState = TestBed.inject(CharacterStateService);
    charState.activeCharacter.set({
      ...HERO,
      char_id: 'fighter_l2_bm',
      char_name: 'Marcus',
      char_class: 'Fighter',
      char_level: 2,
      classes: [{ class_name: 'Fighter', level: 2 }],
      dnd_edition: '2024 Revision (5.5e)',
      dm_level_up_unlocked: true,
    } as CharacterSchema);

    const fixture = TestBed.createComponent(PlayerComponent);
    const comp = fixture.componentInstance;

    comp.onLevelUp();
    http.expectOne((r) => r.url.endsWith('/forge/level-up-analysis')).flush({
      automatic_changes: [],
      hp_increase: 7,
      hp_bonus_per_level: 0,
      new_total_hp: 25,
      choices_required: [
        { type: 'subclass', label: 'Choose your Fighter Subclass', options: ['Battle Master', 'Champion'] },
      ],
      updated_proficiency_bonus: 2,
      updated_spell_slots: {},
    });

    // Pick Battle Master -> server returns 3 maneuver pickers
    comp.onLevelUpChoicesChange({ level_up_class: 'Fighter', subclass_0: 'Battle Master', hp_method: 'average' });
    http.expectOne((r) => r.url.endsWith('/forge/level-up-analysis')).flush({
      automatic_changes: [],
      hp_increase: 7,
      hp_bonus_per_level: 0,
      new_total_hp: 25,
      choices_required: [
        { type: 'subclass', label: 'Choose your Fighter Subclass', options: ['Battle Master', 'Champion'] },
        { type: 'maneuver', label: 'Battle Master: Choose Maneuver #1', options: ['Maneuver: Precision Attack', 'Maneuver: Trip Attack', 'Maneuver: Riposte'] },
        { type: 'maneuver', label: 'Battle Master: Choose Maneuver #2', options: ['Maneuver: Precision Attack', 'Maneuver: Trip Attack', 'Maneuver: Riposte'] },
        { type: 'maneuver', label: 'Battle Master: Choose Maneuver #3', options: ['Maneuver: Precision Attack', 'Maneuver: Trip Attack', 'Maneuver: Riposte'] },
      ],
      updated_proficiency_bonus: 2,
      updated_spell_slots: {},
    });

    // User selects maneuvers, then switches to Champion
    comp.onLevelUpChoicesChange({
      ...comp.levelUpUserChoices,
      maneuver_1: 'Maneuver: Precision Attack',
      maneuver_2: 'Maneuver: Trip Attack',
      maneuver_3: 'Maneuver: Riposte',
    });
    expect(comp.levelUpUserChoices['maneuver_1']).toBe('Maneuver: Precision Attack');

    comp.onLevelUpChoicesChange({
      ...comp.levelUpUserChoices,
      subclass_0: 'Champion',
    });
    // Immediate cleanup in onLevelUpChoicesChange + reconciliation on response flush
    expect(comp.levelUpUserChoices['maneuver_1']).toBeUndefined();
    expect(comp.levelUpUserChoices['maneuver_2']).toBeUndefined();
    expect(comp.levelUpUserChoices['maneuver_3']).toBeUndefined();

    // Even if a stale hunter_choice_1 somehow lingered, tap() prunes any indexed key absent from choices_required
    comp.levelUpUserChoices = { ...comp.levelUpUserChoices, hunter_choice_1: "Hunter's Prey: Colossus Slayer" };
    http.expectOne((r) => r.url.endsWith('/forge/level-up-analysis')).flush({
      automatic_changes: [],
      hp_increase: 7,
      hp_bonus_per_level: 0,
      new_total_hp: 25,
      choices_required: [
        { type: 'subclass', label: 'Choose your Fighter Subclass', options: ['Battle Master', 'Champion'] },
      ],
      updated_proficiency_bonus: 2,
      updated_spell_slots: {},
    });

    expect(comp.levelUpUserChoices['subclass_0']).toBe('Champion');
    expect(comp.levelUpUserChoices['hp_method']).toBe('average');
    expect(comp.levelUpUserChoices['hunter_choice_1']).toBeUndefined();
    expect(comp.levelUpUserChoices['maneuver_1']).toBeUndefined();

    http.verify();
    fixture.destroy();
  });

  it('locks Apply Level Up while class-switch analysis is in flight and guards against double submit (#264)', () => {
    const messages$ = new Subject<WsMessage>();
    const opened$ = new Subject<string>();
    TestBed.configureTestingModule({
      imports: [PlayerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: WebSocketService,
          useValue: {
            messages$,
            opened$,
            vttState: signal(null),
            connect: jest.fn(),
            disconnect: jest.fn(),
            sendMessage: () => true,
          },
        },
      ],
    });

    const http = TestBed.inject(HttpTestingController);
    const charState = TestBed.inject(CharacterStateService);
    charState.activeCharacter.set({
      ...HERO,
      char_id: 'thorin_race_264',
      char_name: 'Thorin',
      char_class: 'Fighter',
      char_level: 4,
      classes: [{ class_name: 'Fighter', level: 4, subclass: 'Champion' }],
      stats: { STR: 16, DEX: 14, CON: 14, INT: 10, WIS: 12, CHA: 8 },
      dnd_edition: '2014 Edition',
      dm_level_up_unlocked: true,
    } as CharacterSchema);

    const fixture = TestBed.createComponent(PlayerComponent);
    const comp = fixture.componentInstance;

    // 1. Open Level Up modal -> initial Fighter L5 analysis resolves
    comp.onLevelUp();
    expect(comp.levelUpLoading()).toBe(true);
    http.expectOne((r) => r.url.endsWith('/forge/level-up-analysis')).flush({
      automatic_changes: [],
      hp_increase: 8,
      hp_bonus_per_level: 0,
      new_total_hp: 44,
      choices_required: [],
      updated_proficiency_bonus: 3,
      updated_spell_slots: {},
    });
    expect(comp.levelUpLoading()).toBe(false);

    // 2. Switch class Fighter -> Rogue: levelUpLoading MUST flip true synchronously and block stale applyLevelUp()
    comp.onLevelUpChoicesChange({ level_up_class: 'Rogue' });
    expect(comp.levelUpLoading()).toBe(true);
    comp.applyLevelUp();
    http.expectNone((r) => r.url.endsWith('/forge/level-up-apply'));

    // 3. Flush Rogue analysis -> loading clears, valid applyLevelUp() sends Rogue analysis and guards double clicks
    const rogueAnalysisReq = http.expectOne((r) => r.url.endsWith('/forge/level-up-analysis'));
    const rogueAnalysis = {
      automatic_changes: [{ name: 'Multiclass Proficiencies (Rogue)', description: "Light Armor, Thieves' Tools" }],
      hp_increase: 7,
      hp_bonus_per_level: 0,
      new_total_hp: 43,
      choices_required: [{ type: 'skill', label: 'Multiclass Rogue: Choose 1 Bonus Skill Proficiency', options: ['Acrobatics'] }],
      updated_proficiency_bonus: 3,
      updated_spell_slots: {},
    };
    rogueAnalysisReq.flush(rogueAnalysis);
    expect(comp.levelUpLoading()).toBe(false);

    comp.levelUpUserChoices = { level_up_class: 'Rogue', skill_0: 'Acrobatics' };
    comp.applyLevelUp();
    comp.applyLevelUp(); // second rapid click ignored while isApplyingLevelUp() is true
    expect(comp.isApplyingLevelUp()).toBe(true);

    const applyReqs = http.match((r) => r.url.endsWith('/forge/level-up-apply'));
    expect(applyReqs).toHaveLength(1);
    expect(applyReqs[0].request.body.analysis.hp_increase).toBe(7);
    applyReqs[0].flush({
      ...charState.activeCharacter()!,
      char_level: 5,
      classes: [
        { class_name: 'Fighter', level: 4, subclass: 'Champion' },
        { class_name: 'Rogue', level: 1 },
      ],
    });
    expect(comp.isApplyingLevelUp()).toBe(false);

    http.match((r) => r.url.includes('/characters')).forEach((r) => r.flush({ characters: [] }));
    http.verify();
    fixture.destroy();
  });
});

describe('PlayerComponent — Campaign Locks, Rests, Exhaustion 6 Death & Athas Sync', () => {
  const setupPlayer = (charOverrides: Partial<CharacterSchema> = {}) => {
    const messages$ = new Subject<WsMessage>();
    const opened$ = new Subject<string>();
    TestBed.configureTestingModule({
      imports: [PlayerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: WebSocketService,
          useValue: {
            messages$,
            opened$,
            vttState: signal(null),
            connect: jest.fn(),
            disconnect: jest.fn(),
            sendMessage: () => true,
          },
        },
      ],
    });
    const http = TestBed.inject(HttpTestingController);
    const charState = TestBed.inject(CharacterStateService);
    charState.dndEdition.set(charOverrides.dnd_edition || '2014 Edition');
    charState.activeCharacter.set({
      ...HERO,
      dnd_edition: '2014 Edition',
      hp_max: 44,
      hp_current: 20,
      speed: 30,
      base_speed: 30,
      version: 2,
      ...charOverrides,
    });
    const fixture = TestBed.createComponent(PlayerComponent);
    fixture.detectChanges();
    TestBed.flushEffects();
    http.match((r) => r.method === 'GET').forEach((r) => {
      if (r.request.url.endsWith('/characters')) {
        r.flush({ characters: [charState.activeCharacter()] });
      } else {
        r.flush({ whispers: [], roll_requests: [], roll_logs: [] });
      }
    });
    return { fixture, comp: fixture.componentInstance, http, charState, messages$ };
  };

  it('blocks locked campaign rests & level-up, allows 1-shot DM unlocks via server rest endpoints, and auto-relocks', async () => {
    const { comp, http, charState, fixture } = setupPlayer({
      dm_short_rest_unlocked: false,
      dm_long_rest_unlocked: false,
      dm_level_up_unlocked: false,
    });
    const confirmSpy = jest.spyOn(TestBed.inject(ForgeConfirmService), 'ask').mockResolvedValue(true);

    // All three locked in campaign
    comp.openShortRestModal();
    expect(comp.showShortRestModal()).toBe(false);
    await comp.triggerLongRest();
    comp.onLevelUp();
    http.expectNone(() => true);

    // DM unlocks short rest & long rest -> calls dedicated backend routes and updates signal
    charState.activeCharacter.set({
      ...charState.activeCharacter()!,
      dm_short_rest_unlocked: true,
      dm_long_rest_unlocked: true,
    });

    comp.openShortRestModal();
    expect(comp.showShortRestModal()).toBe(true);
    comp.shortRestDiceToSpend = 1;
    comp.executeShortRest();
    const srReq = http.expectOne((r) => r.method === 'POST' && r.url.endsWith(`/characters/${HERO.char_id}/short-rest`));
    srReq.flush({ ...charState.activeCharacter()!, hp_current: 28, dm_short_rest_unlocked: false, version: 3 });
    expect(charState.activeCharacter()!.dm_short_rest_unlocked).toBe(false);
    expect(charState.activeCharacter()!.hp_current).toBe(28);

    // Canceling Long Rest confirmation aborts without calling backend
    confirmSpy.mockResolvedValueOnce(false);
    await comp.triggerLongRest();
    http.expectNone((r) => r.method === 'POST' && r.url.endsWith(`/characters/${HERO.char_id}/long-rest`));

    confirmSpy.mockResolvedValueOnce(true);
    await comp.triggerLongRest();
    const lrReq = http.expectOne((r) => r.method === 'POST' && r.url.endsWith(`/characters/${HERO.char_id}/long-rest`));
    lrReq.flush({ ...charState.activeCharacter()!, hp_current: 44, dm_long_rest_unlocked: false, version: 4 });
    expect(charState.activeCharacter()!.dm_long_rest_unlocked).toBe(false);
    expect(charState.activeCharacter()!.hp_current).toBe(44);

    fixture.destroy();
  });

  it('blocks Exhaustion 6 deceased characters from healing, resting, and leveling, and rehydrates full Athas/modifier party_update payloads', () => {
    const { comp, http, charState, messages$, fixture } = setupPlayer({
      exhaustion_level: 6,
      exhaustion_bypass: false,
      hp_current: 0,
      dm_long_rest_unlocked: true,
      dm_level_up_unlocked: true,
    });

    comp.applyHeal(10);
    comp.adjustHp(5);
    comp.triggerLongRest();
    comp.onLevelUp();
    http.expectNone(() => true);
    expect(charState.activeCharacter()!.hp_current).toBe(0);

    // DM sends party_update waiving exhaustion, suppressing magic items (Athas), and adding signed modifiers
    messages$.next({
      type: 'party_update',
      payload: {
        char_id: HERO.char_id,
        exhaustion_level: 6,
        exhaustion_bypass: true,
        magic_items_suppressed: true,
        dm_modifiers: { ac_bonus: -2, attack_bonus: -1, note: 'Athas Heat' },
        ac: 13,
        hp_current: 1,
        hp_max: 44,
        speed: 30,
        inspiration: true,
        version: 5,
      },
    } as any);

    const updated = charState.activeCharacter()!;
    expect(updated.exhaustion_bypass).toBe(true);
    expect(updated.magic_items_suppressed).toBe(true);
    expect(updated.dm_modifiers?.ac_bonus).toBe(-2);
    expect(updated.armor_class).toBe(13);
    expect(updated.inspiration).toBe(true);

    // Waived hero CAN now heal!
    comp.applyHeal(9);
    expect(charState.activeCharacter()!.hp_current).toBe(10);
    http.match(() => true).forEach((r) => r.flush({ ...updated, hp_current: 10, version: 6 }));

    fixture.destroy();
  });

  it('lets Solo heroes freely adjust 2014 exhaustion with L2 speed halve, L4 HP halve, and L6 death', () => {
    const { comp, http, charState, fixture } = setupPlayer({
      active_campaign: undefined,
      dnd_edition: '2014 Edition',
      hp_max: 44,
      hp_current: 44,
      speed: 30,
      base_speed: 30,
      exhaustion_level: 0,
    });

    comp.onUpdateHeroStatus({ exhaustion_level: 2 });
    expect(charState.activeCharacter()!.speed).toBe(15);

    comp.onUpdateHeroStatus({ exhaustion_level: 4 });
    expect(charState.activeCharacter()!.hp_max).toBe(22);
    expect(charState.activeCharacter()!.base_hp_max).toBe(44);
    expect(charState.activeCharacter()!.hp_current).toBe(22);

    comp.onUpdateHeroStatus({ exhaustion_level: 3 });
    expect(charState.activeCharacter()!.hp_max).toBe(44);

    comp.onUpdateHeroStatus({ exhaustion_level: 6 });
    expect(charState.activeCharacter()!.speed).toBe(0);
    expect(charState.activeCharacter()!.hp_current).toBe(0);

    http.match(() => true).forEach((r) => r.flush(r.request.body));
    fixture.destroy();
  });

  it('syncs multi-tab player party_update locks/rest/level_up state, supports death_save/concentration roll targets, and blocks L6 potion consumption', () => {
    const { comp, http, charState, messages$, fixture } = setupPlayer({
      dnd_edition: '2024 Revision (5.5e)',
      exhaustion_level: 2, // -4 penalty in 2024
      dm_short_rest_unlocked: true,
      dm_level_up_unlocked: true,
      dm_modifiers: { saving_throws_bonus: 1 },
      stats: { STR: 10, DEX: 14, CON: 16, INT: 10, WIS: 12, CHA: 8 },
      saving_throws: ['CON'],
      proficiency_bonus: 3,
      hp_current: 20,
      hp_max: 44,
      version: 2,
    });

    // Adequate #3: Multi-tab `source: 'player'` level_up consumes lock & triggers reload
    messages$.next({
      type: 'party_update',
      payload: {
        char_id: HERO.char_id,
        source: 'player',
        action: 'level_up',
        level: 6,
        hp_max: 52,
        hp_current: 52,
        dm_level_up_unlocked: false,
        dm_short_rest_unlocked: false,
        spell_slots: { level_1: { max: 4, used: 0 } },
        passive_perception: 13,
        skills: { Perception: 3 },
        magic_items_suppressed: true,
        dm_modifiers: { saving_throws_bonus: 1, initiative_bonus: 2 },
        version: 3,
      },
    } as any);
    const updated = charState.activeCharacter()!;
    expect(updated.char_level).toBe(6);
    expect(updated.hp_max).toBe(52);
    expect(updated.dm_level_up_unlocked).toBe(false);
    expect(updated.dm_short_rest_unlocked).toBe(false);
    expect(updated.passive_perception).toBe(13);
    expect(updated.magic_items_suppressed).toBe(true);
    expect(updated.dm_modifiers?.initiative_bonus).toBe(2);
    const reloadReqs = http.match((r) => r.method === 'GET' && r.url.endsWith('/characters'));
    expect(reloadReqs.length).toBe(1);
    reloadReqs[0].flush({ characters: [updated] });

    // Minor #1: DM roll requests for death_save & concentration match backend modifiers
    messages$.next({
      type: 'roll_request',
      payload: request({ id: 'req-death', roll_type: 'death_save', stat: 'Death' }),
    } as WsMessage);
    // 2024 L2 (-4) + DM save (+1) = -3
    expect(comp.activeRollPromptModifier).toBe(-3);
    comp.dismissRollPrompt();
    http.expectOne((r) => r.url.includes('/roll-request/req-death/miss')).flush({ success: true });

    messages$.next({
      type: 'roll_request',
      payload: request({ id: 'req-conc', roll_type: 'concentration', stat: 'Concentration' }),
    } as WsMessage);
    // CON +3 + Prof +3 - 4 (Exh 2) + 1 (DM Save) = +3
    expect(comp.activeRollPromptModifier).toBe(3);
    comp.dismissRollPrompt();
    http.expectOne((r) => r.url.includes('/roll-request/req-conc/miss')).flush({ success: true });

    // attack_roll prompt uses STR + dm_modifiers.attack_bonus - 2024 Exhaustion penalty (never ability_checks_bonus)
    charState.activeCharacter.set({
      ...charState.activeCharacter()!,
      dnd_edition: '2024 Revision (5.5e)',
      exhaustion_level: 2,
      dm_modifiers: { attack_bonus: 3, ability_checks_bonus: -5 },
      stats: { STR: 16, DEX: 14, CON: 16, INT: 10, WIS: 12, CHA: 8 },
    });
    messages$.next({
      type: 'roll_request',
      payload: request({ id: 'req-atk', roll_type: 'attack_roll', stat: 'STR' }),
    } as WsMessage);
    // STR (+3) + DM Atk (+3) - 2024 Exh L2 (-4) = +2
    expect(comp.activeRollPromptModifier).toBe(2);
    comp.dismissRollPrompt();
    http.expectOne((r) => r.url.includes('/roll-request/req-atk/miss')).flush({ success: true });

    // addWeapon() initializes separated base damage_dice + damage_bonus with is_custom=true
    comp.addWeapon();
    const added = charState.activeCharacter()!.weapons!.slice(-1)[0];
    expect(added.damage_dice).toBe('1d8');
    expect(added.damage_bonus).toBe('+3');
    expect(added.is_custom).toBe(true);
    http.match((r) => r.method === 'PUT').forEach((r) => r.flush(charState.activeCharacter()));

    // Minor #2 & Minor #6: Exhaustion L6 deceased blocks onConsumePotion, setTempHp & adjustTempHp
    charState.activeCharacter.set({
      ...charState.activeCharacter()!,
      exhaustion_level: 6,
      exhaustion_bypass: false,
      hp_current: 0,
      hp_temp: 0,
      equipment: [{ name: 'Potion of Healing', quantity: 2 }],
    });
    comp.onConsumePotion({
      item: charState.activeCharacter()!.equipment![0],
      dice: '2d4',
      bonus: 2,
      name: 'Potion of Healing',
    });
    comp.setTempHp(10);
    comp.adjustTempHp(5);
    expect(charState.activeCharacter()!.hp_current).toBe(0);
    expect(charState.activeCharacter()!.hp_temp).toBe(0);
    expect(charState.activeCharacter()!.equipment![0].quantity).toBe(2);
    http.expectNone(() => true);

    fixture.destroy();
  });

  it('applies 2014 Rogue Reliable Talent floor on proficient skill checks and Bard Song of Rest / Sorcerous Restoration on short rest', () => {
    const { comp, http, charState, fixture } = setupPlayer({
      dnd_edition: '2014 Edition',
      active_campaign: undefined,
      char_class: 'Rogue',
      char_level: 11,
      proficiency_bonus: 4,
      stats: { STR: 10, DEX: 18, CON: 14, INT: 12, WIS: 12, CHA: 10 },
      skill_proficiencies: ['Stealth'],
      hp_current: 20,
      hp_max: 80,
      hit_dice: '11d8',
      hit_dice_used: 0,
    });
    const dice = TestBed.inject(DiceService);
    jest.spyOn(dice, 'rollDie').mockReturnValue(2);

    // Proficient skill gets floored d20 = 10 (+4 DEX +4 PB = 18)
    const stealthRoll = comp.rollSkillCheck({ name: 'Stealth', ability: 'DEX' });
    expect(stealthRoll.raw).toBe(10);
    expect(stealthRoll.total).toBe(18);

    // Untrained skill is NOT floored by Reliable Talent (2 + 0 = 2)
    const athleticsRoll = comp.rollSkillCheck({ name: 'Athletics', ability: 'STR' });
    expect(athleticsRoll.raw).toBe(2);
    expect(athleticsRoll.total).toBe(2);

    // 2014 Bard L5 Song of Rest (+1d6) + Hit Die roll during offline short rest
    charState.activeCharacter.set({
      ...charState.activeCharacter()!,
      char_class: 'Bard',
      char_level: 5,
      dnd_edition: '2014 Edition',
      stats: { STR: 8, DEX: 14, CON: 14, INT: 10, WIS: 12, CHA: 18 },
      hp_current: 15,
      hp_max: 38,
      hit_dice_used: 0,
      class_resources: [{ name: 'Sorcery Points', current: 2, max: 20, recharge: 'long' }],
    });
    jest.spyOn(dice, 'rollDie').mockReturnValue(4);
    comp.shortRestDiceToSpend = 1;
    comp.shortRestDieSize = 8;
    comp.shortRestManualHp = null;
    comp.executeShortRest();
    // 1d8 (4) + CON (+2) + Song of Rest 1d6 (4) = +10 HP (15 -> 25)
    expect(charState.activeCharacter()!.hp_current).toBe(25);
    http.match((r) => r.method === 'PUT').forEach((r) => r.flush(charState.activeCharacter()));

    fixture.destroy();
  });

  it('supports D&D Beyond mobile companion sticky header actions, global sheets, and passive helpers', () => {
    const { comp, http, charState, fixture } = setupPlayer({
      dnd_edition: '2024 Revision (5.5e)',
      active_campaign: 'Curse of Strahd',
      char_level: 5,
      proficiency_bonus: 3,
      stats: { STR: 10, DEX: 16, CON: 14, INT: 14, WIS: 16, CHA: 8 },
      skill_proficiencies: ['Perception', 'Investigation', 'Insight'],
      initiative_modifier: 3,
      dm_short_rest_unlocked: true,
      dm_long_rest_unlocked: false,
      dm_level_up_unlocked: false,
    });

    comp.companionModeOverride.set(true);
    comp.selectMobileTab('combat');
    expect(comp.mobileActiveTab()).toBe('combat');

    // Global HP sheet opens without leaving the Combat tab
    comp.showMobileHpSheet.set(true);
    expect(comp.showMobileHpSheet()).toBe(true);
    expect(comp.mobileActiveTab()).toBe('combat');

    // Sticky toolbar controls
    comp.setRollMode('advantage');
    expect(comp.rollMode).toBe('advantage');

    comp.toggleMobileInspiration();
    expect(charState.activeCharacter()?.inspiration).toBe(true);

    // Sticky Init & Passive helpers
    const activeChar = charState.activeCharacter()!;
    expect(comp.getInitiativeModString(activeChar)).toBe('+3');
    expect(comp.getPassiveInvestigation(activeChar)).toBe(15); // 10 + 2 (INT) + 3 (PB)
    expect(comp.getPassiveInsight(activeChar)).toBe(16); // 10 + 3 (WIS) + 3 (PB)

    // Rest & Level Up DM unlock checks in mobile Rest sheet
    expect(comp.canMobileShortRest(activeChar)).toBe(true);
    expect(comp.canMobileLongRest(activeChar)).toBe(false);
    expect(comp.canMobileLevelUp(activeChar)).toBe(false);

    // Table tab Messenger sub-tabs, chat filtering, and sender initials
    comp.selectMobileTab('table');
    expect(comp.mobileTableSubTab()).toBe('chat');
    expect(comp.senderInitials('DM')).toBe('DM');
    expect(comp.senderInitials('Valen Stormblade')).toBe('VS');

    comp.whisperHistory = [
      { id: 'w1', sender: 'DM', recipient: activeChar.char_name, message: 'Secret clue', timestamp: '2026-11-20 20:00:00' },
    ];
    comp.rollLogHistory = [
      {
        id: 'r1',
        campaign_name: 'Curse of Strahd',
        char_id: activeChar.char_id!,
        char_name: activeChar.char_name,
        sender_user_id: 'u1',
        roll_type: 'skill',
        roll_label: 'Perception',
        formula: '1d20+6',
        rolls: [12],
        modifier: 6,
        total: 18,
        visibility: 'public',
        created_at: '2026-11-20 20:01:00',
      },
    ];
    (comp as any).rebuildInboxFeed();
    comp.mobileTableFeedFilter.set('whispers');
    expect(comp.filteredMobileInboxFeed.length).toBe(1);
    expect(comp.filteredMobileInboxFeed.every((e) => e.kind === 'whisper')).toBe(true);
    comp.mobileTableFeedFilter.set('rolls');
    expect(comp.filteredMobileInboxFeed.length).toBe(1);
    expect(comp.filteredMobileInboxFeed.every((e) => e.kind !== 'whisper')).toBe(true);

    // Persistent DM whisper notification when on another tab -> tapping switches straight to Table Chat
    comp.selectMobileTab('hero');
    expect(comp.mobileActiveTab()).toBe('hero');
    (comp as any).addWhisper(
      { id: 'w-live', sender: 'DM', recipient: activeChar.char_name, message: 'A hidden door clicks open.', timestamp: '2026-11-20 20:05:00' },
      true
    );
    expect(comp.unreadMessages).toBe(1);
    expect(comp.latestUnreadWhisper()?.message).toBe('A hidden door clicks open.');

    comp.openMobileWhisperChat();
    expect(comp.mobileActiveTab()).toBe('table');
    expect(comp.mobileTableSubTab()).toBe('chat');
    expect(comp.mobileTableFeedFilter()).toBe('all');
    expect(comp.unreadMessages).toBe(0);
    expect(comp.latestUnreadWhisper()).toBeNull();

    // Arriving while already viewing Mobile Chat does NOT create unread badge or banner
    (comp as any).addWhisper(
      { id: 'w-live-2', sender: 'DM', recipient: activeChar.char_name, message: 'Roll Stealth!', timestamp: '2026-11-20 20:06:00' },
      true
    );
    expect(comp.unreadMessages).toBe(0);
    expect(comp.unreadWhisperCount()).toBe(0);
    expect(comp.latestUnreadWhisper()).toBeNull();

    // Unread roll requests must not inflate unreadWhisperCount (+N badge on whisper banner)
    comp.selectMobileTab('combat');
    (comp as any).addRollRequest({
      id: 'req-unread',
      char_filename: 'valen.json',
      char_name: activeChar.char_name,
      roll_type: 'skill',
      stat: 'Perception',
      status: 'pending',
      created_at: '2026-11-20 20:07:00',
    }, true);
    (comp as any).addWhisper(
      { id: 'w-live-3', sender: 'DM', recipient: activeChar.char_name, message: 'One secret whisper', timestamp: '2026-11-20 20:08:00' },
      true
    );
    expect(comp.unreadMessages).toBe(2);
    expect(comp.unreadWhisperCount()).toBe(1);

    // Desktop inbox toggle also clears mobile whisper banner state
    comp.toggleWhisperInbox();
    expect(comp.latestUnreadWhisper()).toBeNull();
    expect(comp.unreadWhisperCount()).toBe(0);

    http.match(() => true).forEach((r) => r.flush(charState.activeCharacter()));
    fixture.destroy();
  });

  it('resets mobile sheets, drawers, editMode, and concentration prompt on solo-to-solo hero switch', () => {
    const { comp, http, charState, fixture } = setupPlayer({
      char_id: 'solo-1',
      char_name: 'Solo One',
      active_campaign: undefined,
    });

    comp.showMobileHpSheet.set(true);
    comp.showMobileAcSheet.set(true);
    comp.showMobileRestSheet.set(true);
    comp.showMobileQuickWhispers.set(true);
    comp.showQuickDiceDrawer.set(true);
    comp.showMobileHeaderActions.set(true);
    comp.showConcentrationPrompt.set(true);
    comp.editMode.set(true);
    comp.mobileTableSubTab.set('chat');

    charState.activeCharacter.set({
      ...HERO,
      char_id: 'solo-2',
      char_name: 'Solo Two',
      active_campaign: undefined,
    });
    fixture.detectChanges();
    TestBed.flushEffects();

    expect(comp.showMobileHpSheet()).toBe(false);
    expect(comp.showMobileAcSheet()).toBe(false);
    expect(comp.showMobileRestSheet()).toBe(false);
    expect(comp.showMobileQuickWhispers()).toBe(false);
    expect(comp.showQuickDiceDrawer()).toBe(false);
    expect(comp.showMobileHeaderActions()).toBe(false);
    expect(comp.showConcentrationPrompt()).toBe(false);
    expect(comp.editMode()).toBe(false);
    expect(comp.mobileTableSubTab()).toBe('lore');

    http.match(() => true).forEach((r) => r.flush(charState.activeCharacter()));
    fixture.destroy();
  });

  it('drops superseded debounced hpSave$ writes when saveCurrentChar saves immediately', fakeAsync(() => {
    HTMLElement.prototype.scrollIntoView ??= jest.fn();
    const { comp, http, charState, fixture } = setupPlayer({
      char_id: 'race-1',
      hp_current: 40,
      background: 'Sage',
      version: 2,
      active_campaign: undefined,
    });

    // Trigger a debounced save (adjustHp -> hpSave$) then an immediate save with newer edit
    comp.adjustHp(-5);
    expect(charState.activeCharacter()?.hp_current).toBe(35);

    tick(200);
    comp.onMobileHeroPatch({ background: 'Soldier' });
    comp.saveCurrentChar(true);

    const immediatePut = http.expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/race-1'));
    expect(immediatePut.request.body.hp_current).toBe(35);
    expect(immediatePut.request.body.background).toBe('Soldier');
    expect(immediatePut.request.body.version).toBe(2);
    immediatePut.flush({ ...immediatePut.request.body, version: 3 });

    // Advance past the 1000ms debounce window — the older queued emission must NOT fire
    tick(1200);
    http.expectNone((r) => r.method === 'PUT' && r.url.endsWith('/characters/race-1'));
    expect(charState.activeCharacter()?.background).toBe('Soldier');
    expect(charState.activeCharacter()?.version).toBe(3);

    http.match(() => true).forEach((r) => r.flush({}));
    fixture.destroy();
  }));

  it('invalidates derived equipment caches on toggleEquipped and deleteEquipment', () => {
    const luckstone = { name: 'Stone of Good Luck (Luckstone)', equipped: true, attuned: true } as any;
    const { comp, http, charState, fixture } = setupPlayer({
      char_id: 'equip-cache-1',
      skills: { Perception: 6, Arcana: 8 },
      passive_perception: 16,
      initiative_advantage: true,
      saving_throw_values: { CON: 4 },
      equipment: [luckstone],
      active_campaign: undefined,
    });

    comp.toggleEquipped(luckstone);
    expect(charState.activeCharacter()?.skills).toBeUndefined();
    expect(charState.activeCharacter()?.passive_perception).toBeUndefined();
    expect(charState.activeCharacter()?.initiative_advantage).toBeUndefined();
    expect(charState.activeCharacter()?.saving_throw_values).toBeUndefined();

    // Repopulate stale caches and verify deleteEquipment also clears all derived caches
    charState.activeCharacter.update((c) =>
      c
        ? {
            ...c,
            skills: { Perception: 6 },
            passive_perception: 16,
            initiative_advantage: true,
            saving_throw_values: { CON: 4 },
          }
        : null,
    );
    comp.deleteEquipment(0);
    expect(charState.activeCharacter()?.skills).toBeUndefined();
    expect(charState.activeCharacter()?.passive_perception).toBeUndefined();
    expect(charState.activeCharacter()?.initiative_advantage).toBeUndefined();
    expect(charState.activeCharacter()?.saving_throw_values).toBeUndefined();

    http.match(() => true).forEach((r) => r.flush(charState.activeCharacter()));
    fixture.destroy();
  });

  it('derives healing spell modifier from spell_ability rather than spell_save_dc so DC items do not inflate Cure Wounds', () => {
    const { comp, http, charState, fixture } = setupPlayer({
      char_id: 'cleric-heal-1',
      char_class: 'Cleric',
      char_level: 5,
      proficiency_bonus: 3,
      spell_ability: 'WIS',
      stats: { STR: 14, DEX: 10, CON: 14, INT: 10, WIS: 18, CHA: 10 },
      spell_save_dc: 17, // Base 15 (8 + 3 PB + 4 WIS) + 2 Amulet of the Devout +2
      spell_slots: { level_1: { max: 4, used: 0 } },
      active_campaign: undefined,
    });
    const toastService = TestBed.inject(RollToastService);
    jest.spyOn(TestBed.inject(SpellRulesService), 'profile').mockReturnValue(
      of(
        analyzeSpell({
          name: 'Cure Wounds',
          level: 1,
          concentration: 'False',
          duration: 'Instantaneous',
          description: 'A creature you touch regains a number of hit points equal to 1d8 + your spellcasting ability modifier.',
        }),
      ),
    );

    comp.onCastSpell({ spellName: 'Cure Wounds', level: 1, isRitual: false });
    const roll = toastService.activeRoll();
    expect(roll).toBeTruthy();
    // True WIS modifier is +4, NOT saveDc(17) - 8 - PB(3) = +6
    expect(roll?.modifier).toBe(4);
    expect(roll?.damageParts?.[1]?.label).toBe('Spellcasting modifier');
    expect(roll?.damageParts?.[1]?.total).toBe(4);

    http.match(() => true).forEach((r) => r.flush(charState.activeCharacter()));
    fixture.destroy();
  });

  it('recovers Arcane Recovery slots in Solo mode while ignoring manualHp when 0 Hit Dice are spent (#261)', () => {
    const { comp, http, charState, fixture } = setupPlayer({
      char_id: 'wiz-solo-261',
      char_class: 'Wizard',
      char_level: 5,
      classes: [{ class_name: 'Wizard', level: 5 }],
      hp_max: 30,
      hp_current: 15,
      hit_dice: '5d6',
      hit_dice_used: 0,
      spell_slots: {
        level_1: { max: 4, used: 2 },
        level_2: { max: 3, used: 2 },
      },
      class_resources: [{ name: 'Arcane Recovery', current: 1, max: 1, recharge: 'long' }],
      active_campaign: undefined,
    });

    comp.openShortRestModal();
    comp.shortRestDiceToSpend = 0;
    comp.shortRestManualHp = 99;
    comp.shortRestArcaneRecovery = { 2: 1 };
    comp.executeShortRest();

    const updated = charState.activeCharacter()!;
    expect(updated.hp_current).toBe(15); // 0 Hit Dice spent -> manualHp ignored
    expect(updated.spell_slots?.['level_2']?.used).toBe(1);
    expect(updated.class_resources?.find((r) => r.name === 'Arcane Recovery')?.current).toBe(0);

    http.match(() => true).forEach((r) => r.flush(charState.activeCharacter()));
    fixture.destroy();
  });

  it('submits Harness Divine Power on campaign short rest and resets short-rest modal state on hero switch (#261)', () => {
    const { comp, http, charState, fixture } = setupPlayer({
      char_id: 'cleric-camp-261',
      char_class: 'Cleric',
      char_level: 5,
      proficiency_bonus: 3,
      hp_max: 38,
      hp_current: 28,
      hit_dice: '5d8',
      spell_slots: { level_2: { max: 3, used: 2 } },
      class_resources: [{ name: 'Channel Divinity', current: 1, max: 2, recharge: 'short' }],
      active_campaign: 'Frostmarch',
      dm_short_rest_unlocked: true,
      version: 4,
    });

    comp.openShortRestModal();
    expect(comp.showShortRestModal()).toBe(true);
    comp.shortRestDiceToSpend = 0;
    comp.shortRestHarnessSlot = 2;
    comp.executeShortRest();

    const restReq = http.expectOne((r) => r.url.includes('/characters/cleric-camp-261/short-rest'));
    expect(restReq.request.method).toBe('POST');
    expect(restReq.request.body).toEqual(
      expect.objectContaining({
        dice_to_spend: 0,
        harness_divine_power_slot: 2,
        expected_version: 4,
      })
    );
    restReq.flush({ ...charState.activeCharacter()!, dm_short_rest_unlocked: false, version: 5 });
    expect(comp.showShortRestModal()).toBe(false);

    // Switching hero closes & resets pending short rest state
    comp.openShortRestModal();
    comp.shortRestHarnessSlot = 1;
    comp.shortRestManualHp = 12;
    fixture.detectChanges();
    charState.activeCharacter.set({
      ...HERO,
      char_id: 'other-hero-261',
      char_name: 'Kaelen',
      active_campaign: undefined,
    });
    fixture.detectChanges();
    expect(comp.showShortRestModal()).toBe(false);
    expect(comp.shortRestHarnessSlot).toBeNull();
    expect(comp.shortRestManualHp).toBeNull();

    http.match(() => true).forEach((r) => r.flush(charState.activeCharacter()));
    fixture.destroy();
  });

  it('displays offline cached vault banner and triggers vault resync on button click (#267)', () => {
    const { http, charState, fixture } = setupPlayer({
      char_id: 'offline-hero-267',
      char_name: 'Kaelen',
      active_campaign: undefined,
    });

    charState.isOfflineCached.set(true);
    charState.isOnline.set(false);
    fixture.detectChanges();

    const banner: HTMLElement | null = fixture.nativeElement.querySelector(
      '[data-testid="offline-cache-banner"]'
    );
    expect(banner).toBeTruthy();
    expect(banner?.textContent).toContain('Offline Read/Dice Mode');

    const syncBtn: HTMLButtonElement | null = fixture.nativeElement.querySelector(
      '[data-testid="sync-offline-vault-btn"]'
    );
    expect(syncBtn).toBeTruthy();

    charState.isOnline.set(true);
    syncBtn!.click();
    fixture.detectChanges();

    expect(syncBtn!.disabled).toBe(true);
    expect(syncBtn!.getAttribute('aria-busy')).toBe('true');

    // Second click while in-flight is ignored
    syncBtn!.click();
    fixture.detectChanges();

    const resyncReq = http.expectOne((r) => r.method === 'GET' && r.url.endsWith('/characters'));
    resyncReq.flush({ characters: [charState.activeCharacter()], unreadable: [] });
    fixture.detectChanges();

    expect(charState.isOfflineCached()).toBe(false);
    expect(
      fixture.nativeElement.querySelector('[data-testid="offline-cache-banner"]')
    ).toBeNull();

    // Cold offline with zero cached heroes renders neutral waiting copy
    charState.characters.set([]);
    charState.activeCharacter.set(null);
    charState.isOnline.set(false);
    fixture.detectChanges();
    expect(
      fixture.nativeElement.querySelector('[data-testid="offline-cache-banner"]')?.textContent
    ).toContain('Waiting for network connection');

    // Sync failure due to 401 does not emit a misleading STILL OFFLINE toast
    const rollToast = TestBed.inject(RollToastService);
    const toastSpy = jest.spyOn(rollToast, 'showMessage');
    fixture.nativeElement.querySelector('[data-testid="sync-offline-vault-btn"]').click();
    fixture.detectChanges();
    http
      .expectOne((r) => r.method === 'GET' && r.url.endsWith('/characters'))
      .flush({ detail: 'Expired' }, { status: 401, statusText: 'Unauthorized' });
    expect(toastSpy).not.toHaveBeenCalledWith('📡 STILL OFFLINE', expect.anything());

    http.match(() => true).forEach((r) => r.flush({}));
    fixture.destroy();
  });

  it('consumes utility consumables (Potion of Heroism non-stacking Temp HP & Healer Kit multi-use rollover) (#262)', () => {
    const heroism = { name: 'Potion of Heroism', quantity: 1 };
    const kit = { name: "Healer's Kit", quantity: 2, uses_current: 1, uses_max: 10 };
    const { comp, http, charState, fixture } = setupPlayer({
      char_id: 'consumable-262',
      char_name: 'Kaelen',
      hp_temp: 4,
      exhaustion_level: 0,
      equipment: [heroism as any, kit as any],
      active_campaign: undefined,
    });

    const heroismAction = {
      kind: 'temp_hp' as const,
      label: 'Drink',
      icon: '🛡️',
      toastTitle: '🛡️ POTION OF HEROISM',
      effectNote: '10 Temp HP',
      tempHp: 10,
    };
    comp.onUseConsumable({ item: heroism as any, action: heroismAction });

    let updated = charState.activeCharacter()!;
    expect(updated.hp_temp).toBe(10); // max(4, 10) non-stacking Temp HP
    expect(updated.equipment?.some((e) => e.name === 'Potion of Heroism')).toBe(false);

    const kitItem = updated.equipment![0];
    comp.onUseConsumable({
      item: kitItem,
      action: {
        kind: 'charges',
        label: 'Use',
        icon: '🩹',
        toastTitle: "🩹 HEALER'S KIT",
        effectNote: 'Stabilized',
        maxUses: 10,
      },
    });
    updated = charState.activeCharacter()!;
    expect(updated.equipment![0].quantity).toBe(1);
    expect(updated.equipment![0].uses_current).toBe(10); // rolled over from 2 kits (1 use left) -> 1 kit (10 uses)

    // L6 exhaustion blocks utility consumables & preserves kit uses / 0 temp HP
    const rollToast = TestBed.inject(RollToastService);
    const toastSpy = jest.spyOn(rollToast, 'showMessage');
    charState.activeCharacter.set({ ...updated, hp_temp: 0, exhaustion_level: 6 });
    comp.onUseConsumable({ item: charState.activeCharacter()!.equipment![0], action: heroismAction });
    expect(charState.activeCharacter()!.hp_temp).toBe(0);
    expect(charState.activeCharacter()!.equipment![0].uses_current).toBe(10);
    expect(toastSpy).toHaveBeenCalledWith('💀 DECEASED', expect.any(String));

    http.match(() => true).forEach((r) => r.flush(charState.activeCharacter()));
    fixture.destroy();
  });

  it('displays ephemeral story popup on WS event, replaces immediately, handles targeted vs dismiss, and clears on hero swap (#288)', () => {
    const { comp, messages$, charState, http, fixture } = setupPlayer({
      char_id: 'lyra-288',
      char_name: 'Lyra',
      active_campaign: 'Obsidian Vault',
    });

    // 1. Party-wide broadcast opens popup
    messages$.next({
      type: 'scene_popup',
      payload: {
        scene_id: 'sc-1',
        scene_title: 'Entrance',
        card_id: 'c-1',
        title: 'Ancient Gate',
        image_url: 'https://example.com/gate.png',
        caption: 'Runes glow across the basalt doors.',
        target_mode: 'all',
        target_char_ids: [],
      },
    } as any);
    expect(comp.activeScenePopup()?.title).toBe('Ancient Gate');

    // 2. Targeted broadcast for another char leaves current unaffected; targeted for Lyra replaces immediately
    messages$.next({
      type: 'scene_popup',
      payload: {
        scene_id: 'sc-1',
        scene_title: 'Entrance',
        card_id: 'c-2',
        title: 'Secret Note',
        image_url: 'https://example.com/note.png',
        caption: 'You recognize the wax seal.',
        target_mode: 'selected',
        target_char_ids: ['someone-else'],
      },
    } as any);
    expect(comp.activeScenePopup()?.card_id).toBe('c-1');

    messages$.next({
      type: 'scene_popup',
      payload: {
        scene_id: 'sc-1',
        scene_title: 'Entrance',
        card_id: 'c-3',
        title: 'Hidden Assassin',
        image_url: 'https://example.com/assassin.png',
        caption: 'Eyes gleam from the rafters.',
        target_mode: 'selected',
        target_char_ids: ['lyra-288'],
      },
    } as any);
    expect(comp.activeScenePopup()?.card_id).toBe('c-3');

    // 3. Remote dismiss closes active popup
    messages$.next({
      type: 'scene_popup_dismiss',
      payload: { target_mode: 'all', target_char_ids: [] },
    } as any);
    expect(comp.activeScenePopup()).toBeNull();

    // 4. Switching active hero clears any open ephemeral popup
    messages$.next({
      type: 'scene_popup',
      payload: {
        scene_id: 'sc-2',
        scene_title: 'Vault',
        card_id: 'c-4',
        title: 'Iron Chest',
        image_url: 'https://example.com/chest.png',
        caption: '',
        target_mode: 'all',
        target_char_ids: [],
      },
    } as any);
    expect(comp.activeScenePopup()?.card_id).toBe('c-4');
    charState.activeCharacter.set({ ...HERO, char_id: 'other-hero', char_name: 'Kael' } as CharacterSchema);
    fixture.detectChanges();
    TestBed.flushEffects();
    expect(comp.activeScenePopup()).toBeNull();

    // 5. loot_distributed uses per_character breakdown so a player only sees their own coins/items
    const toastSpy = jest.spyOn(TestBed.inject(RollToastService), 'showMessage');
    charState.activeCharacter.set({
      ...HERO,
      char_id: 'lyra-288',
      char_name: 'Lyra',
      active_campaign: 'Obsidian Vault',
    } as CharacterSchema);
    fixture.detectChanges();
    TestBed.flushEffects();

    messages$.next({
      type: 'loot_distributed',
      payload: {
        character_ids: ['lyra-288', 'bram-288'],
        currency: { pp: 0, gp: 50, ep: 0, sp: 0, cp: 0 },
        items: ['Sunfire Blade'],
        per_character: {
          'lyra-288': { currency: { pp: 0, gp: 50, ep: 0, sp: 0, cp: 0 }, items: [] },
          'bram-288': { currency: { pp: 0, gp: 50, ep: 0, sp: 0, cp: 0 }, items: ['Sunfire Blade'] },
        },
      },
    } as any);
    expect(toastSpy).toHaveBeenCalledWith('💰 LOOT RECEIVED', 'The DM awarded loot: 50gp!');

    // 6. Sibling-hero loot_distributed refreshes vault and notifies with sibling's exact award
    charState.characters.set([
      { ...HERO, char_id: 'lyra-288', char_name: 'Lyra', active_campaign: 'Obsidian Vault' } as CharacterSchema,
      { ...HERO, char_id: 'bram-288', char_name: 'Bram', active_campaign: 'Obsidian Vault' } as CharacterSchema,
    ]);
    messages$.next({
      type: 'loot_distributed',
      payload: {
        character_ids: ['bram-288'],
        currency: { pp: 0, gp: 0, ep: 0, sp: 0, cp: 0 },
        items: ['Sunfire Blade'],
        per_character: {
          'bram-288': { currency: { pp: 0, gp: 0, ep: 0, sp: 0, cp: 0 }, items: ['Sunfire Blade'] },
        },
      },
    } as any);
    expect(toastSpy).toHaveBeenCalledWith(
      '💰 LOOT → Bram',
      'The DM awarded loot to Bram: Sunfire Blade!'
    );

    http.match(() => true).forEach((r) => r.flush({ whispers: [], roll_requests: [], roll_logs: [] }));
    fixture.destroy();
  });

  it('persists companion patches via activeCharacter, confirms companion deletion, and syncs DM Long Rest wild_shape/companions over WS (#263)', async () => {
    const messages$ = new Subject<WsMessage>();
    const opened$ = new Subject<string>();

    TestBed.configureTestingModule({
      imports: [PlayerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: WebSocketService,
          useValue: {
            messages$,
            opened$,
            vttState: signal(null),
            connect: jest.fn(),
            disconnect: jest.fn(),
            sendMessage: () => true,
          },
        },
      ],
    });

    const http = TestBed.inject(HttpTestingController);
    const charState = TestBed.inject(CharacterStateService);
    const confirmDialog = TestBed.inject(ForgeConfirmService);

    const druidHero: CharacterSchema = {
      ...HERO,
      char_id: 'druid-263',
      char_name: 'Sylvanus',
      char_class: 'Druid',
      subclass: 'Circle of the Moon',
      char_level: 6,
      classes: [{ class_name: 'Druid', level: 6, subclass: 'Circle of the Moon' }],
      dnd_edition: '2024 Revision (5.5e)',
      active_campaign: 'Obsidian Vault',
      companions: [],
      wild_shape: null,
    } as CharacterSchema;

    charState.activeCharacter.set(druidHero);
    charState.characters.set([druidHero]);

    const fixture = TestBed.createComponent(PlayerComponent);
    const comp = fixture.componentInstance;
    fixture.detectChanges();
    TestBed.flushEffects();
    http.match((r) => r.url.includes('/messages')).forEach((r) =>
      r.flush({ whispers: [], roll_requests: [], roll_logs: [] })
    );

    // 1. onCompanionCharPatch updates activeCharacter BEFORE PUT /characters/{id}
    const owl = {
      id: 'owl-263',
      name: 'Archimedes',
      kind: 'familiar' as const,
      creature_type: 'Fey',
      ac: 11,
      hp_current: 1,
      hp_max: 1,
      speed: '5 ft., fly 60 ft.',
      stats: { STR: 3, DEX: 13, CON: 8, INT: 2, WIS: 12, CHA: 7 },
      attacks: [{ name: 'Claws', kind: 'attack' as const, attack_bonus: 0, damage: '1', damage_type: 'slashing' }],
      traits: [],
      is_active: true,
    };
    comp.onCompanionCharPatch({ companions: [owl] });
    expect(charState.activeCharacter()?.companions?.length).toBe(1);
    const putReq = http.expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/druid-263'));
    expect(putReq.request.body.companions?.[0]?.name).toBe('Archimedes');
    putReq.flush({ ...putReq.request.body, version: 2 });

    // 2. onDeleteCompanion asks ForgeConfirmService before deleting
    const askSpy = jest.spyOn(confirmDialog, 'ask').mockResolvedValueOnce(false);
    await comp.onDeleteCompanion(owl);
    expect(askSpy).toHaveBeenCalledTimes(1);
    expect(charState.activeCharacter()?.companions?.length).toBe(1);

    askSpy.mockResolvedValueOnce(true);
    await comp.onDeleteCompanion(owl);
    expect(charState.activeCharacter()?.companions?.length).toBe(0);
    const delPut = http.expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/druid-263'));
    expect(delPut.request.body.companions).toEqual([]);
    delPut.flush({ ...delPut.request.body, version: 3 });

    // 3. DM Long Rest party_update merges wild_shape & companions cleanly
    messages$.next({
      type: 'party_update',
      payload: {
        char_id: 'druid-263',
        source: 'dm',
        action: 'long_rest',
        hp_current: 45,
        hp_max: 45,
        wild_shape: { active: false, beast_name: 'Brown Bear', beast_ac: 16, beast_hp_current: 34, beast_hp_max: 34, beast_speed: '40 ft.', beast_stats: { STR: 19, DEX: 10, CON: 16, INT: 2, WIS: 13, CHA: 7 }, attacks: [], traits: [], edition_mode: '2024' },
        companions: [{ ...owl, hp_current: 1 }],
        version: 4,
      },
    } as any);
    expect(charState.activeCharacter()?.wild_shape?.active).toBe(false);
    expect(charState.activeCharacter()?.companions?.[0]?.hp_current).toBe(1);

    // 4. Switching heroes during async delete confirmation never overwrites the new hero's companions
    let resolveConfirm!: (ok: boolean) => void;
    askSpy.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { resolveConfirm = resolve; })
    );
    const otherCompanion = { ...owl, id: 'other-comp', name: 'Fang' };
    const otherHero = { ...HERO, char_id: 'other-263', char_name: 'Kael', companions: [otherCompanion] } as CharacterSchema;
    const pendingDelete = comp.onDeleteCompanion(owl);
    charState.activeCharacter.set(otherHero);
    fixture.detectChanges();
    TestBed.flushEffects();
    resolveConfirm(true);
    await pendingDelete;
    expect(charState.activeCharacter()?.char_id).toBe('other-263');
    expect(charState.activeCharacter()?.companions?.map((c) => c.id)).toEqual(['other-comp']);

    // 5. In-flight Wild Shape beast response from previous hero is ignored after hero switch
    charState.activeCharacter.set(druidHero);
    fixture.detectChanges();
    TestBed.flushEffects();
    comp.loadWildShapeBeasts();
    const staleBeastReq = http.expectOne((r) => r.url.includes('/rules/wild-shape/beasts'));
    charState.activeCharacter.set(otherHero);
    fixture.detectChanges();
    TestBed.flushEffects();
    staleBeastReq.flush([{ id: 'srd_wolf_2024', name: 'Wolf', cr: '1/4', cr_numeric: 0.25, ac: 13, hp: 11 }]);
    expect(comp.wildShapeBeasts()).toEqual([]);

    // 6. 2014 Wild Shape exact lethal beast hit (0 excess) displays intact-hero revert copy
    const toastSpy = jest.spyOn(TestBed.inject(RollToastService), 'showMessage');
    charState.activeCharacter.set({
      ...druidHero,
      dnd_edition: '2014 Edition',
      hp_current: 30,
      hp_max: 30,
      wild_shape: {
        active: true,
        beast_name: 'Wolf',
        beast_ac: 13,
        beast_hp_current: 11,
        beast_hp_max: 11,
        beast_speed: '40 ft.',
        beast_stats: { STR: 12, DEX: 15, CON: 12, INT: 3, WIS: 12, CHA: 6 },
        attacks: [],
        traits: [],
        edition_mode: '2014',
      },
    } as CharacterSchema);
    comp.applyDamage(11);
    expect(toastSpy).toHaveBeenCalledWith(
      '🐻 WILD SHAPE REVERTED',
      'Beast form dropped to 0 HP — reverted to normal form.',
      expect.objectContaining({ label: 'Undo', callback: expect.any(Function) })
    );

    fixture.destroy();
  });

  it('rolls dice to heal via DiceService, resets death saves from 0 HP, clamps at max HP, and publishes healing RollToast with diceSides', () => {
    const { comp, http, charState, fixture } = setupPlayer({
      hp_current: 0,
      hp_max: 20,
      death_saves: { successes: 2, failures: 1 },
      exhaustion_level: 0,
    });

    const diceService = TestBed.inject(DiceService);
    const toastSpy = jest.spyOn(TestBed.inject(RollToastService), 'showRoll');
    const rollSpy = jest
      .spyOn(diceService, 'roll')
      .mockReturnValueOnce({
        expression: '1d8 (6) +0',
        numDice: 1,
        sides: 8,
        modifier: 0,
        rolls: [6],
        raw: 6,
        total: 6,
        mode: 'normal',
        isNat20: false,
        isNat1: false,
      })
      .mockReturnValueOnce({
        expression: '2d4 (5) +0',
        numDice: 2,
        sides: 4,
        modifier: 0,
        rolls: [2, 3],
        raw: 5,
        total: 5,
        mode: 'normal',
        isNat20: false,
        isNat1: false,
      });

    comp.rollAndApplyHeal({
      dice: [
        { sides: 8, count: 1 },
        { sides: 4, count: 2 },
      ],
      modifier: 3,
      expression: '1d8 + 2d4 + 3',
      label: 'Cure Wounds',
    });

    expect(rollSpy).toHaveBeenCalledTimes(2);
    const healed = charState.activeCharacter()!;
    expect(healed.hp_current).toBe(14);
    expect(healed.death_saves).toEqual({ successes: 0, failures: 0 });
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '💚 CURE WOUNDS · HEALED',
        expression: '1d8 (6) + 2d4 (2+3) +3',
        raw: 11,
        rolls: [6, 2, 3],
        sides: 8,
        diceSides: [8, 4, 4],
        modifier: 3,
        total: 14,
        rollType: 'healing',
      })
    );

    // Overheal clamps cleanly at hp_max (20)
    rollSpy.mockReturnValueOnce({
      expression: '2d8 (15) +0',
      numDice: 2,
      sides: 8,
      modifier: 0,
      rolls: [8, 7],
      raw: 15,
      total: 15,
      mode: 'normal',
      isNat20: false,
      isNat1: false,
    });
    comp.rollAndApplyHeal({
      dice: [{ sides: 8, count: 2 }],
      modifier: 0,
      expression: '2d8',
    });
    expect(charState.activeCharacter()!.hp_current).toBe(20);

    // Exhaustion L6 deceased character is blocked from rolled healing
    toastSpy.mockClear();
    charState.activeCharacter.set({
      ...charState.activeCharacter()!,
      hp_current: 0,
      exhaustion_level: 6,
      exhaustion_bypass: false,
    });
    comp.rollAndApplyHeal({
      dice: [{ sides: 4, count: 2 }],
      modifier: 2,
      expression: '2d4 + 2',
      label: 'Potion',
    });
    expect(charState.activeCharacter()!.hp_current).toBe(0);
    expect(toastSpy).not.toHaveBeenCalled();

    // Flat-only request (no dice) is ignored so no phantom 3D die or fabricated roll is created
    charState.activeCharacter.set({
      ...charState.activeCharacter()!,
      hp_current: 0,
      death_saves: { successes: 1, failures: 1 },
      exhaustion_level: 0,
    });
    comp.rollAndApplyHeal({ dice: [], modifier: 5, expression: '+5' });
    expect(charState.activeCharacter()!.hp_current).toBe(0);
    expect(toastSpy).not.toHaveBeenCalled();

    // Negative net heal (1d4 - 5 rolling 1) clamps total to 0 without healing or resetting death saves
    rollSpy.mockReturnValueOnce({
      expression: '1d4 (1) +0',
      numDice: 1,
      sides: 4,
      modifier: 0,
      rolls: [1],
      raw: 1,
      total: 1,
      mode: 'normal',
      isNat20: false,
      isNat1: false,
    });
    comp.rollAndApplyHeal({ dice: [{ sides: 4, count: 1 }], modifier: -5, expression: '1d4 - 5' });
    expect(charState.activeCharacter()!.hp_current).toBe(0);
    expect(charState.activeCharacter()!.death_saves).toEqual({ successes: 1, failures: 1 });
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        total: 0,
        raw: 1,
        modifier: -5,
        rollType: 'healing',
      })
    );

    // Large cumulative pool caps at 50 dice and compacts formula <= 120 chars for campaign roll log
    rollSpy.mockRestore();
    const compactRollSpy = jest.spyOn(diceService, 'roll').mockImplementation(({ numDice = 1, sides }) => {
      const rolls = Array.from({ length: numDice }, () => sides);
      const raw = rolls.reduce((a, b) => a + b, 0);
      return {
        expression: `${numDice}d${sides}`,
        numDice,
        sides,
        modifier: 0,
        rolls,
        raw,
        total: raw,
        mode: 'normal',
        isNat20: false,
        isNat1: false,
      };
    });
    comp.rollAndApplyHeal({
      dice: [
        { sides: 12, count: 30 },
        { sides: 10, count: 30 },
      ],
      modifier: 5,
      expression: '30d12 + 30d10 + 5',
    });
    expect(compactRollSpy).toHaveBeenCalledWith({ numDice: 30, sides: 12 });
    expect(compactRollSpy).toHaveBeenCalledWith({ numDice: 20, sides: 10 });

    const rollPosts = http.match((r) => r.method === 'POST' && r.url.includes('/rolls'));
    expect(rollPosts.length).toBeGreaterThan(0);
    const lastRollPost = rollPosts[rollPosts.length - 1];
    expect(lastRollPost.request.body.roll_type).toBe('healing');
    expect(lastRollPost.request.body.formula).toBe('30d12 + 20d10 +5');
    expect(lastRollPost.request.body.formula.length).toBeLessThanOrEqual(120);
    expect(lastRollPost.request.body.rolls.length).toBe(50);

    rollPosts.forEach((r) => r.flush({}));
    http.match(() => true).forEach((r) => r.flush(charState.activeCharacter()!));
    fixture.destroy();
  });

  it('preserves optimistic debounced companion spell-slot edits when own party_update WS echo arrives mid-save', () => {
    const messages$ = new Subject<WsMessage>();
    const opened$ = new Subject<string>();

    TestBed.configureTestingModule({
      imports: [PlayerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: WebSocketService,
          useValue: {
            messages$,
            opened$,
            vttState: signal(null),
            connect: jest.fn(),
            disconnect: jest.fn(),
            sendMessage: () => true,
          },
        },
      ],
    });

    const http = TestBed.inject(HttpTestingController);
    const charState = TestBed.inject(CharacterStateService);
    const initialSidekick = {
      id: 'sk-race',
      name: 'Hill Giant',
      kind: 'sidekick',
      is_active: true,
      hp_current: 40,
      hp_max: 40,
      ac: 14,
      speed: '40 ft.',
      spell_slots: { '1': { max: 2, used: 0 } },
    } as any;
    const rangerHero = {
      ...HERO,
      char_id: 'ranger-sk',
      active_campaign: 'Barovia',
      version: 1,
      companions: [],
    } as CharacterSchema;
    charState.activeCharacter.set(rangerHero);
    charState.characters.set([rangerHero]);

    const fixture = TestBed.createComponent(PlayerComponent);
    const comp = fixture.componentInstance;
    fixture.detectChanges();
    TestBed.flushEffects();
    http.match((r) => r.url.includes('/messages')).forEach((r) =>
      r.flush({ whispers: [], roll_requests: [], roll_logs: [] })
    );

    // 1. Immediate save adds Sidekick (PUT in flight)
    comp.onCompanionCharPatch({ companions: [initialSidekick] });
    const immediatePut = http.expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/ranger-sk'));

    // 2. User immediately spends a 1st-level Sidekick spell slot (debounced save queued)
    comp.onCompanionCharPatchDebounced({
      companions: [{ ...initialSidekick, spell_slots: { '1': { max: 2, used: 1 } } }],
    });

    // 3. Server broadcasts source='player' WS echo from PUT #1 BEFORE HTTP response arrives
    messages$.next({
      type: 'party_update',
      payload: {
        char_id: 'ranger-sk',
        source: 'player',
        version: 2,
        companions: [initialSidekick],
      },
    } as any);

    // Optimistic used=1 MUST NOT revert back to used=0!
    expect(charState.activeCharacter()?.companions?.[0]?.spell_slots?.['1']?.used).toBe(1);

    immediatePut.flush({ ...immediatePut.request.body, version: 2 });
    expect(charState.activeCharacter()?.companions?.[0]?.spell_slots?.['1']?.used).toBe(1);
    http.match(() => true).forEach((r) => r.flush(charState.activeCharacter()!));
    fixture.destroy();
  });

  it('provides 1-tap HP Undo in RollToastService that restores HP, Temp HP, and Concentration', () => {
    const messages$ = new Subject<WsMessage>();
    const opened$ = new Subject<string>();
    TestBed.configureTestingModule({
      imports: [PlayerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: WebSocketService,
          useValue: {
            messages$,
            opened$,
            vttState: signal(null),
            connect: jest.fn(),
            disconnect: jest.fn(),
            sendMessage: () => true,
          },
        },
      ],
    });
    const http = TestBed.inject(HttpTestingController);
    const charState = TestBed.inject(CharacterStateService);
    const toast = TestBed.inject(RollToastService);
    charState.dndEdition.set('2024 Revision (5.5e)');
    charState.activeCharacter.set({
      ...HERO,
      dnd_edition: '2024 Revision (5.5e)',
      hp_current: 15,
      hp_max: 30,
      hp_temp: 5,
      concentrating_on: 'Bless',
    });

    const fixture = TestBed.createComponent(PlayerComponent);
    const comp = fixture.componentInstance;
    fixture.detectChanges();
    TestBed.flushEffects();
    http.match((r) => r.method === 'GET').forEach((r) =>
      r.flush({ characters: [charState.activeCharacter()], whispers: [], roll_requests: [], roll_logs: [] })
    );

    // Lethal hit drops HP to 0 and breaks Bless
    comp.applyDamage(25);
    expect(charState.activeCharacter()?.hp_current).toBe(0);
    expect(charState.activeCharacter()?.hp_temp).toBe(0);
    expect(charState.activeCharacter()?.concentrating_on).toBeUndefined();
    expect(toast.activeRoll()?.action?.label).toBe('Undo');

    // Clicking Undo restores HP, Temp HP, and Bless
    toast.runAction();
    expect(charState.activeCharacter()?.hp_current).toBe(15);
    expect(charState.activeCharacter()?.hp_temp).toBe(5);
    expect(charState.activeCharacter()?.concentrating_on).toBe('Bless');

    http.match(() => true).forEach((r) => r.flush(charState.activeCharacter()!));
    fixture.destroy();
  });

  it('shows sticky desktop edit banner, filters desktop whisper feed, and submits whisper on Enter (#320)', () => {
    const { comp, http, fixture } = setupPlayer({ active_campaign: 'CurseOfStrahd' });

    comp.companionModeOverride.set(false);
    comp.editMode.set(true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="desktop-edit-banner"]')).toBeTruthy();

    comp.whisperHistory = [
      { id: 'w1', sender: 'DM', recipient: 'All', message: 'Hear footsteps', timestamp: '2026-12-14T10:00:00Z' },
    ];
    comp.rollRequestHistory = [
      {
        id: 'rr1',
        char_filename: 'hero.json',
        char_name: HERO.char_name,
        roll_type: 'skill_check',
        stat: 'Perception',
        status: 'pending',
        created_at: '2026-12-14T10:01:00Z',
      },
    ];
    (comp as any).rebuildInboxFeed();
    comp.desktopFeedFilter.set('whispers');
    expect(comp.filteredDesktopInboxFeed.length).toBe(1);
    expect(comp.filteredDesktopInboxFeed[0].kind).toBe('whisper');
    comp.desktopFeedFilter.set('rolls');
    expect(comp.filteredDesktopInboxFeed.length).toBe(1);
    expect(comp.filteredDesktopInboxFeed[0].kind).toBe('roll');

    const sendSpy = jest.spyOn(comp, 'sendWhisperReply').mockImplementation(() => {});
    const preventDefault = jest.fn();
    comp.whisperReply = 'Ready!';
    comp.onDesktopWhisperKeydown({ key: 'Enter', shiftKey: false, preventDefault } as unknown as KeyboardEvent);
    expect(preventDefault).toHaveBeenCalled();
    expect(sendSpy).toHaveBeenCalledTimes(1);

    comp.onDesktopWhisperKeydown({ key: 'Enter', shiftKey: true, preventDefault } as unknown as KeyboardEvent);
    comp.onDesktopWhisperKeydown({ key: 'Enter', altKey: true, preventDefault } as unknown as KeyboardEvent);
    comp.onDesktopWhisperKeydown({ key: 'Enter', isComposing: true, preventDefault } as unknown as KeyboardEvent);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    comp.whisperReply = '   ';
    const blankPrevent = jest.fn();
    comp.onDesktopWhisperKeydown({ key: 'Enter', shiftKey: false, preventDefault: blankPrevent } as unknown as KeyboardEvent);
    expect(blankPrevent).toHaveBeenCalled();
    expect(sendSpy).toHaveBeenCalledTimes(1);

    http.match(() => true).forEach((r) => r.flush({}));
    fixture.destroy();
  });
});
