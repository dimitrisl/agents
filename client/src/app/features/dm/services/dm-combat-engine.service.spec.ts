import { TestBed, fakeAsync, tick } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { DmCombatEngineService, DmCombatEngineHost } from './dm-combat-engine.service';
import { EncounterStorageService } from '../../../core/services/encounter-storage.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { WebSocketService } from '../../../core/services/websocket.service';
import { BestiaryService } from '../../../core/services/bestiary.service';
import { DiceService } from '../../../core/services/dice.service';
import { ForgeConfirmService } from '../../../shared/ui';

describe('DmCombatEngineService', () => {
  let service: DmCombatEngineService;
  let http: HttpTestingController;
  let activeCampaign = 'Waterdeep';

  const makeHost = (): DmCombatEngineHost => ({
    getCampaignName: () => activeCampaign,
    getActiveEdition: () => '2024 Revision (5.5e)',
    getEditionShort: () => '2024',
    getPartyMembers: () => [],
    setPartyMembers: () => {},
    setPartyHp: () => {},
    pushPartyState: () => {},
  });

  beforeEach(() => {
    activeCampaign = 'Waterdeep';
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        DmCombatEngineService,
        { provide: EncounterStorageService, useValue: { save: jest.fn(), clear: jest.fn(), load: jest.fn() } },
        { provide: RollToastService, useValue: { showMessage: jest.fn(), showRoll: jest.fn() } },
        { provide: WebSocketService, useValue: { sendVttAddToken: jest.fn(), sendVttRemoveToken: jest.fn() } },
        { provide: BestiaryService, useValue: { searchMonsters: jest.fn(), getMonster: jest.fn() } },
        { provide: DiceService, useValue: { rollD20: jest.fn(), rollFormula: jest.fn() } },
        { provide: ForgeConfirmService, useValue: { ask: jest.fn().mockResolvedValue(true) } },
      ],
    });
    service = TestBed.inject(DmCombatEngineService);
    http = TestBed.inject(HttpTestingController);
    service.bindHost(makeHost());
  });

  afterEach(() => {
    http.verify();
  });

  it('posts debounced encounter state once sync pipeline is initialized', fakeAsync(() => {
    service.initSyncPipeline();
    service.combatants = [
      { id: 'g1', name: 'Goblin', initiative: 12, hp: 7, max_hp: 7, ac: 15, dex: 14, is_player: false, conditions: [] },
    ];
    service.round = 1;
    service.persistEncounter();

    tick(500);
    const req = http.expectOne((r) => r.method === 'POST' && r.url.includes('/campaigns/Waterdeep/encounter'));
    req.flush({ danger_indicator: 'Medium' });
    expect(service.encounterDangerIndicator).toBe('Medium');
  }));

  it('cancels pending encounter sync across campaign switch / generation bump', fakeAsync(() => {
    service.initSyncPipeline();
    service.combatants = [
      { id: 'g1', name: 'Goblin', initiative: 12, hp: 7, max_hp: 7, ac: 15, dex: 14, is_player: false, conditions: [] },
    ];
    service.persistEncounter();

    activeCampaign = 'BaldursGate';
    service.bumpGenerationAndCancelSync();
    tick(600);

    http.expectNone((r) => r.url.includes('/encounter'));
  }));

  it('reconciles lapsed party conditions when WS encounter_update advances rounds from popout VTT', () => {
    const pushPartyState = jest.fn();
    const setPartyMembers = jest.fn();
    const member = {
      name: 'Lyra',
      char_id: 'lyra-1',
      level: 5,
      hp_current: 30,
      hp_max: 30,
      ac: 14,
      conditions: ['Bless'],
    } as any;
    service.bindHost({
      ...makeHost(),
      getPartyMembers: () => [member],
      setPartyMembers,
      pushPartyState,
    });
    service.round = 1;

    service.handleWsEncounterUpdate({
      round: 2,
      activeCombatantId: 'hero-1',
      combatants: [
        {
          id: 'hero-1',
          char_id: 'lyra-1',
          name: 'Lyra',
          initiative: 15,
          hp: 30,
          max_hp: 30,
          ac: 14,
          dex: 14,
          is_player: true,
          conditions: [{ name: 'Bless', expiresAtRound: 2 }],
        },
      ],
    });

    expect(pushPartyState).toHaveBeenCalledWith(expect.objectContaining({ name: 'Lyra' }), { conditions: [] });
    expect(setPartyMembers).toHaveBeenCalledWith([expect.objectContaining({ conditions: [] })]);
  });
});
