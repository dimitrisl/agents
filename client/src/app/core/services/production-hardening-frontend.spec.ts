jest.mock('three', () => ({}), { virtual: true });
jest.mock('three/examples/jsm/environments/RoomEnvironment.js', () => ({ RoomEnvironment: class {} }), { virtual: true });
jest.mock('cannon-es', () => ({}), { virtual: true });
jest.mock('../../shared/components/dice-3d/dice-shapes', () => ({}));

import { ApplicationRef, Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { AppComponent } from '../../app.component';
import { AuthService } from './auth.service';
import { CharacterStateService } from './character-state.service';
import { DiceService } from './dice.service';
import { RollToastService } from './roll-toast.service';
import { WebSocketService } from './websocket.service';
import {
  computeSidekickState,
  convertSlotToPoints,
  hasRemarkableAthlete,
  spendSpellSlot,
  warlockPactDetails,
} from '../rules';
import { getBackgroundOriginFeat, getBackgroundSkills } from '../rules/recommendations';
import { calculateWeaponBreakdown, getArcheryBonus, resolveWeaponStat } from '../rules/weapon-calc';
import { Dice3dComponent } from '../../shared/components/dice-3d/dice-3d.component';
import { PlayerCombatRollService } from '../../features/player/services/player-combat-roll.service';
import { PlayerRestLevelService } from '../../features/player/services/player-rest-level.service';
import { PlayerSaveCoordinatorService } from '../../features/player/services/player-save-coordinator.service';
import { ForgeConfirmService } from '../../shared/ui';

class StaleGuardMockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: StaleGuardMockWebSocket[] = [];

  readyState = StaleGuardMockWebSocket.CONNECTING;
  onopen: ((ev?: any) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: ((ev?: any) => void) | null = null;
  sent: string[] = [];

  constructor(public url: string) {
    StaleGuardMockWebSocket.instances.push(this);
  }

  send(msg: string): void {
    this.sent.push(msg);
  }

  close(code = 1000): void {
    this.readyState = StaleGuardMockWebSocket.CLOSED;
    this.onclose?.({ code });
  }
}

describe('Frontend Production Hardening Regression Suite', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('dice-3d faceLabels handles non-standard dice (d3 on 6-face mesh) without infinite loop', () => {
    const labels: string[] = (Dice3dComponent.prototype as any).faceLabels.call({}, 6, 3, 2, 0);
    expect(labels).toHaveLength(6);
    expect(labels[0]).toBe('2');
    for (const label of labels) {
      const num = Number(label);
      expect(num).toBeGreaterThanOrEqual(1);
      expect(num).toBeLessThanOrEqual(3);
    }
  });

  it('clearOfflineOutbox removes only the targeted user entries on logout while preserving other accounts', () => {
    localStorage.setItem(
      'phyrexian_forge_offline_outbox',
      JSON.stringify([
        { char_id: 'c1', char_name: 'AliceHero', ownerId: 'u-alice', baseVersion: 1, queuedAt: '2026-01-01', patch: { hp_current: 5 } },
        { char_id: 'c2', char_name: 'BobHero', ownerId: 'u-bob', baseVersion: 2, queuedAt: '2026-01-01', patch: { hp_current: 9 } },
      ])
    );
    localStorage.setItem('currentUser', JSON.stringify({ id: 'u-alice', username: 'alice' }));

    TestBed.configureTestingModule({
      providers: [
        AuthService,
        CharacterStateService,
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: Router, useValue: { navigate: jest.fn() } },
      ],
    });

    const auth = TestBed.inject(AuthService);
    auth.currentUser.set({ id: 'u-alice', username: 'alice' } as any);
    auth.logout();

    const remaining = JSON.parse(localStorage.getItem('phyrexian_forge_offline_outbox') || '[]');
    expect(remaining).toHaveLength(1);
    expect(remaining[0].ownerId).toBe('u-bob');
    expect(remaining[0].char_id).toBe('c2');
  });

  it('DiceService only flags isNat20/isNat1 on single-die d20 rolls and clamps invalid sides', () => {
    const dice = new DiceService();
    const spy = jest.spyOn(dice, 'rollDie').mockReturnValue(10);
    const twoD20 = dice.roll({ numDice: 2, sides: 20, modifier: 0 });
    expect(twoD20.raw).toBe(20);
    expect(twoD20.isNat20).toBe(false);

    spy.mockReturnValue(20);
    const singleD20 = dice.roll({ numDice: 1, sides: 20, modifier: 2 });
    expect(singleD20.isNat20).toBe(true);
    spy.mockRestore();

    expect(dice.rollDie(0)).toBe(1);
  });

  it('WebSocketService ignores stale socket frames and disconnects cleanly when token becomes null', () => {
    const origWs = globalThis.WebSocket;
    const tokenSig = signal<string | null>('jwt-123');
    StaleGuardMockWebSocket.instances = [];
    (globalThis as any).WebSocket = StaleGuardMockWebSocket;

    try {
      TestBed.configureTestingModule({
        providers: [
          WebSocketService,
          RollToastService,
          {
            provide: AuthService,
            useValue: {
              token: tokenSig,
              fetchCurrentUser: jest.fn(),
              logout: jest.fn(),
            },
          },
        ],
      });

      const ws = TestBed.inject(WebSocketService);
      const received: any[] = [];
      ws.messages$.subscribe((m) => received.push(m));

      ws.connect('CampA', { character: 'Lyra' });
      const firstSock = StaleGuardMockWebSocket.instances[0];
      ws.connect('CampB', { character: 'Lyra' });
      const secondSock = StaleGuardMockWebSocket.instances[1];

      firstSock.onmessage?.({ data: JSON.stringify({ type: 'whisper', message: 'stale' }) });
      expect(received).toHaveLength(0);

      secondSock.onmessage?.({ data: JSON.stringify({ type: 'whisper', message: 'fresh' }) });
      expect(received).toHaveLength(1);
      expect(received[0].message).toBe('fresh');

      tokenSig.set(null);
      TestBed.flushEffects();
      expect(ws.connectionStatus()).toBe('disconnected');
    } finally {
      globalThis.WebSocket = origWs;
    }
  });

  it('weapon-calc excludes Thrown melee from Archery, uses DEX for Dart, respects is_custom, and scales Monk Martial Arts', () => {
    const rangerMonk: any = {
      char_name: 'Kensai',
      char_class: 'Monk',
      char_level: 5,
      proficiency_bonus: 3,
      dnd_edition: '2024 Revision (5.5e)',
      stats: { STR: 10, DEX: 18, CON: 14, INT: 10, WIS: 16, CHA: 10 },
      features_traits: [{ name: 'Fighting Style: Archery' }],
      equipment: [],
    };

    const dagger: any = { name: 'Dagger', range: '20/60', properties: 'Finesse, Light, Thrown', damage_dice: '1d4 piercing' };
    expect(getArcheryBonus(dagger, rangerMonk)).toBe(0);

    const dart: any = { name: 'Dart', range: '20/60', properties: 'Finesse, Thrown', damage_dice: '1d4 piercing' };
    expect(resolveWeaponStat(dart, { ...rangerMonk, stats: { STR: 20, DEX: 14, CON: 12, INT: 10, WIS: 12, CHA: 10 } })).toBe('DEX');
    expect(getArcheryBonus(dart, rangerMonk)).toBe(2);

    const quarterstaff: any = { name: 'Quarterstaff', damage_dice: '1d6 bludgeoning' };
    const qsBd = calculateWeaponBreakdown(quarterstaff, rangerMonk);
    expect(qsBd.attack.statName).toBe('DEX');
    expect(qsBd.damage.dice).toBe('1d8');

    const customStaff: any = {
      name: 'Runestaff',
      is_custom: true,
      attack_bonus: '+11',
      damage_dice: '2d6 force',
      damage_bonus: '+7',
    };
    const customBd = calculateWeaponBreakdown(customStaff, rangerMonk);
    expect(customBd.attack.total).toBe(11);
    expect(customBd.damage.totalBonus).toBe(7);
  });

  it('spell-slots & flexible-casting guard maxed slots and keep negative created slots isolated from pact_used', () => {
    const startSlots: any = {
      level_1: { max: 2, used: 2, pact_max: 2, pact_used: 2 },
      level_2: { max: 2, used: -1, pact_max: 2, pact_used: 0 },
    };
    expect(spendSpellSlot(startSlots, 1)['level_1']).toEqual(startSlots.level_1);

    const afterFlexUse = spendSpellSlot(startSlots, 2);
    expect(afterFlexUse['level_2'].used).toBe(0);
    expect(afterFlexUse['level_2'].pact_used).toBe(0);

    const lockSorcerer: any = {
      char_name: 'SorcLock',
      class_resources: [{ name: 'Sorcery Points', current: 2, max: 5, recharge: 'long' }],
      spell_slots: {
        level_1: { max: 4, used: 1, pact_max: 2, pact_used: 0 },
        pact: { level: 1, max: 2, used: 0 },
      },
    };
    const converted = convertSlotToPoints(lockSorcerer, 1);
    expect(converted?.spell_slots['level_1'].pact_used).toBe(1);
    expect(converted?.spell_slots['pact'].used).toBe(1);
  });

  it('2014/2024 rules parity: Sailor skills, Merchant Origin Feat, Champion Remarkable Athlete, Warlock classes authority, and L20 Expert', () => {
    expect(getBackgroundSkills('Sailor', true)).toEqual(['Acrobatics', 'Perception']);
    expect(getBackgroundSkills('Sailor', false)).toEqual(['Athletics', 'Perception']);
    expect(getBackgroundOriginFeat('Merchant', true)).toBe('Lucky');
    expect(
      hasRemarkableAthlete({
        char_class: 'Fighter',
        char_level: 3,
        subclass: 'Champion (2024)',
        dnd_edition: '2024 Revision (5.5e)',
      } as any)
    ).toBe(true);
    expect(
      warlockPactDetails({
        char_class: 'Warlock',
        char_level: 5,
        classes: [{ class_name: 'Wizard', level: 5 }],
      })
    ).toBeNull();

    const expert20 = computeSidekickState(
      {
        id: 'sk-1',
        name: 'Pip',
        kind: 'sidekick',
        sidekick_class: 'expert',
        sidekick_level: 20,
        hp: 40,
        max_hp: 40,
        ac: 15,
        base_hp_max: 18,
        base_ac: 13,
        base_stats: { STR: 10, DEX: 16, CON: 12, INT: 12, WIS: 14, CHA: 12 },
      } as any,
      { char_level: 20, dnd_edition: '2024 Revision (5.5e)' } as any
    );
    const aid = expert20.attacks?.find((a) => a.name.includes('Helpful Aid'));
    expect(aid?.damage).toBe('2d6');
  });

  it('PlayerCombatRollService breaks concentration on 0 HP and PlayerRestLevelService clears state on hero switch', () => {
    TestBed.configureTestingModule({
      providers: [
        PlayerCombatRollService,
        PlayerRestLevelService,
        CharacterStateService,
        RollToastService,
        DiceService,
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: PlayerSaveCoordinatorService, useValue: { enqueueDebouncedSave: jest.fn(), saveCurrentChar: jest.fn(), rememberVersion: jest.fn() } },
        { provide: ForgeConfirmService, useValue: { ask: jest.fn().mockResolvedValue(true) } },
      ],
    });

    const charState = TestBed.inject(CharacterStateService);
    const combatRoll = TestBed.inject(PlayerCombatRollService);
    const restLevel = TestBed.inject(PlayerRestLevelService);

    charState.activeCharacter.set({
      char_id: 'mage-1',
      char_name: 'Kael',
      char_class: 'Wizard',
      char_level: 5,
      hp_max: 28,
      hp_current: 10,
      hp_temp: 0,
      concentrating_on: 'Haste',
      dnd_edition: '2024 Revision (5.5e)',
      stats: { STR: 8, DEX: 14, CON: 14, INT: 18, WIS: 12, CHA: 10 },
    } as any);

    combatRoll.applyDamage(12);
    expect(charState.activeCharacter()?.hp_current).toBe(0);
    expect(charState.activeCharacter()?.concentrating_on).toBeUndefined();
    expect(combatRoll.showConcentrationPrompt()).toBe(false);

    restLevel.showLevelUpModal.set(true);
    restLevel.showValidationModal.set(true);
    restLevel.strategyGuideText = 'Old strategy';
    restLevel.pdfPreviewUrl = 'blob:old';
    restLevel.resetForHeroSwitch();

    expect(restLevel.showLevelUpModal()).toBe(false);
    expect(restLevel.showValidationModal()).toBe(false);
    expect(restLevel.strategyGuideText).toBeNull();
    expect(restLevel.pdfPreviewUrl).toBeNull();
    expect(restLevel.isResting()).toBe(false);
  });

  it('AppComponent checks Default routed children when async callbacks mutate plain fields', async () => {
    @Component({
      standalone: true,
      template: '<span data-testid="routed-status">{{ status }}</span>',
    })
    class DefaultRoutedStubComponent {
      status = 'loading';
    }

    await TestBed.configureTestingModule({
      imports: [AppComponent, DefaultRoutedStubComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([{ path: '', component: DefaultRoutedStubComponent }]),
        {
          provide: AuthService,
          useValue: {
            isAuthenticated: signal(false),
            currentUser: signal(null),
            token: signal(null),
          },
        },
      ],
    }).compileComponents();

    const router = TestBed.inject(Router);
    const appRef = TestBed.inject(ApplicationRef);
    const fixture = TestBed.createComponent(AppComponent);
    appRef.attachView(fixture.componentRef.hostView);
    await router.initialNavigation();
    appRef.tick();

    const routedDebugEl = fixture.debugElement.query(
      (de) => de.componentInstance instanceof DefaultRoutedStubComponent
    );
    expect(routedDebugEl).toBeTruthy();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('loading');

    routedDebugEl.componentInstance.status = 'ready';
    appRef.tick();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('ready');
    appRef.detachView(fixture.componentRef.hostView);
  });
});
