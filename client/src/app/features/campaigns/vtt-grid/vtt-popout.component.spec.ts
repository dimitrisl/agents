import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpClientTestingModule, HttpTestingController } from '@angular/common/http/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, Subject } from 'rxjs';
import { signal } from '@angular/core';
import { VttPopoutComponent } from './vtt-popout.component';
import { WebSocketService, WsConnectionStatus } from '../../../core/services/websocket.service';
import { EncounterStorageService } from '../../../core/services/encounter-storage.service';
import { VTTState } from '../../../core/models/vtt.model';
import { environment } from '../../../../environments/environment';

describe('VttPopoutComponent', () => {
  let fixture: ComponentFixture<VttPopoutComponent>;
  let component: VttPopoutComponent;
  let httpMock: HttpTestingController;
  let paramMap$: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  let queryParamMap$: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  let wsMock: {
    vttState: ReturnType<typeof signal<VTTState | null>>;
    activeVibePreset: ReturnType<typeof signal<any>>;
    connectionStatus: ReturnType<typeof signal<WsConnectionStatus>>;
    messages$: Subject<any>;
    opened$: Subject<string>;
    connect: jest.Mock;
    disconnect: jest.Mock;
    sendVttToggle: jest.Mock;
    sendVttRequestSync: jest.Mock;
  };
  let storageMock: { load: jest.Mock; keyFor: jest.Mock; save: jest.Mock };

  beforeEach(async () => {
    paramMap$ = new BehaviorSubject(convertToParamMap({ campaign: 'Underdark Crypt' }));
    queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
    wsMock = {
      vttState: signal<VTTState | null>(null),
      activeVibePreset: signal<any>(null),
      connectionStatus: signal<WsConnectionStatus>('open'),
      messages$: new Subject(),
      opened$: new Subject<string>(),
      connect: jest.fn(),
      disconnect: jest.fn(),
      sendVttToggle: jest.fn(),
      sendVttRequestSync: jest.fn(),
    };
    storageMock = {
      keyFor: jest.fn((camp: string) => `dnd.encounter.v1.${camp}`),
      save: jest.fn(),
      load: jest.fn().mockReturnValue({
        round: 1,
        activeCombatantId: 'c1',
        combatants: [
          {
            id: 'c1',
            name: 'Aelar',
            initiative: 18,
            hp: 32,
            max_hp: 32,
            ac: 16,
            dex: 16,
            is_player: true,
            conditions: [],
          },
        ],
      }),
    };

    await TestBed.configureTestingModule({
      imports: [VttPopoutComponent, HttpClientTestingModule],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            paramMap: paramMap$.asObservable(),
            queryParamMap: queryParamMap$.asObservable(),
            snapshot: {
              paramMap: convertToParamMap({ campaign: 'Underdark Crypt' }),
              queryParamMap: convertToParamMap({}),
            },
          },
        },
        { provide: WebSocketService, useValue: wsMock },
        { provide: EncounterStorageService, useValue: storageMock },
      ],
    }).compileComponents();

    httpMock = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(VttPopoutComponent);
    component = fixture.componentInstance;
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('verifies DM role from server, applies 2024 theme, syncs & clears combat across tabs, and restores document.title on destroy', () => {
    fixture.detectChanges();

    const campReq = httpMock.expectOne(`${environment.apiBaseUrl}/campaigns/`);
    campReq.flush([
      { campaign_name: 'Underdark Crypt', role: 'dm', dnd_edition: '2024 Revision (5.5e)' },
    ]);

    const encReq = httpMock.expectOne(
      `${environment.apiBaseUrl}/campaigns/Underdark%20Crypt/encounter`
    );
    encReq.flush(null);

    fixture.detectChanges();

    expect(component.role()).toBe('dm');
    expect(document.documentElement.getAttribute('data-edition')).toBe('2024');
    expect(document.title).toContain('Underdark Crypt');
    expect(wsMock.connect).toHaveBeenCalledWith('Underdark Crypt', {});
    expect(component.combatants().length).toBe(1);
    expect(component.activeCombatantId()).toBe('c1');

    // Cross-tab storage event updates active turn & combatants live
    storageMock.load.mockReturnValue({
      round: 2,
      activeCombatantId: 'g1',
      combatants: [
        {
          id: 'g1',
          name: 'Goblin Boss',
          initiative: 14,
          hp: 21,
          max_hp: 21,
          ac: 17,
          dex: 14,
          is_player: false,
          conditions: [],
        },
      ],
    });
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'dnd.encounter.v1.Underdark Crypt' })
    );
    expect(component.activeCombatantId()).toBe('g1');
    expect(component.combatants()[0].name).toBe('Goblin Boss');

    // Clearing localStorage (DM ends combat) clears stale combatants & active turn
    storageMock.load.mockReturnValue(null);
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'dnd.encounter.v1.Underdark Crypt' })
    );
    expect(component.combatants()).toEqual([]);
    expect(component.activeCombatantId()).toBeNull();

    // DM offline empty state can launch live VTT
    component.openLiveVtt();
    expect(wsMock.sendVttToggle).toHaveBeenCalledWith(true);

    fixture.destroy();
    expect(wsMock.disconnect).toHaveBeenCalled();
    expect(document.title).toBe('Phyrexian Forge');
  });

  it('parses CharacterListResponse { characters, unreadable }, ignores spoofed ?character=, NEVER reads DM storage, and handles combat end & reconnect', () => {
    // Player passes a spoofed character name that does not belong to them
    queryParamMap$.next(convertToParamMap({ character: 'SpoofedHero' }));
    fixture.detectChanges();

    const campReq = httpMock.expectOne(`${environment.apiBaseUrl}/campaigns/`);
    campReq.flush([
      { campaign_name: 'Underdark Crypt', role: 'player', dnd_edition: '2014 Edition' },
    ]);

    // Real backend GET /api/v1/characters returns { characters: [...], unreadable: [] }
    const charsReq = httpMock.expectOne(`${environment.apiBaseUrl}/characters`);
    charsReq.flush({
      characters: [{ char_name: 'Lyra', active_campaign: 'Underdark Crypt' }],
      unreadable: [],
    });

    const encReq = httpMock.expectOne(
      `${environment.apiBaseUrl}/campaigns/Underdark%20Crypt/encounter`
    );
    encReq.flush({
      round: 1,
      activeCombatantId: 'hero-1',
      combatants: [
        {
          id: 'hero-1',
          name: 'Lyra',
          initiative: 16,
          hp: 28,
          max_hp: 28,
          ac: 15,
          dex: 14,
          is_player: true,
          conditions: [],
        },
      ],
    });

    fixture.detectChanges();

    expect(component.role()).toBe('player');
    expect(component.characterName()).toBe('Lyra'); // SpoofedHero rejected; owned Lyra resolved
    expect(document.documentElement.getAttribute('data-edition')).toBe('2014');
    expect(wsMock.connect).toHaveBeenCalledWith('Underdark Crypt', { character: 'Lyra' });

    // Anti-spoiler: player MUST NEVER read DM EncounterStorageService on init or storage events
    expect(storageMock.load).not.toHaveBeenCalled();
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'dnd.encounter.v1.Underdark Crypt' })
    );
    expect(storageMock.load).not.toHaveBeenCalled();

    // Server-redacted encounter_update updates & null payload clears combat cleanly
    wsMock.messages$.next({
      type: 'encounter_update',
      payload: {
        round: 2,
        activeCombatantId: 'hero-1',
        combatants: [
          {
            id: 'hero-1',
            name: 'Lyra',
            initiative: 16,
            hp: 20,
            max_hp: 28,
            ac: 15,
            dex: 14,
            is_player: true,
            conditions: [],
          },
        ],
      },
    });
    expect(component.combatants()[0].hp).toBe(20);

    wsMock.messages$.next({ type: 'encounter_update', payload: null });
    expect(component.combatants()).toEqual([]);
    expect(component.activeCombatantId()).toBeNull();

    // WS reconnect triggers encounter catch-up fetch
    wsMock.opened$.next('Underdark Crypt');
    const reconnectEncReq = httpMock.expectOne(
      `${environment.apiBaseUrl}/campaigns/Underdark%20Crypt/encounter`
    );
    reconnectEncReq.flush({
      round: 3,
      activeCombatantId: 'hero-1',
      combatants: [
        {
          id: 'hero-1',
          name: 'Lyra',
          initiative: 16,
          hp: 15,
          max_hp: 28,
          ac: 15,
          dex: 14,
          is_player: true,
          conditions: [],
        },
      ],
    });
    expect(component.combatants()[0].hp).toBe(15);

    // DM-only actions are strictly no-ops and DM buttons are not rendered for players
    component.openLiveVtt();
    expect(wsMock.sendVttToggle).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('[data-testid="popout-open-vtt-btn"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="popout-prep-scenes-btn"]')).toBeNull();
  });

  it('shows access error when user is not a member of the requested campaign', () => {
    fixture.detectChanges();

    const campReq = httpMock.expectOne(`${environment.apiBaseUrl}/campaigns/`);
    campReq.flush([{ campaign_name: 'Other Campaign', role: 'dm' }]);

    fixture.detectChanges();

    expect(component.errorMessage()).toContain('Underdark Crypt');
    expect(wsMock.connect).not.toHaveBeenCalled();
  });

  it('allows DM to advance and rewind encounter turns from the VTT popout bar (#320)', () => {
    fixture.detectChanges();
    httpMock.expectOne(`${environment.apiBaseUrl}/campaigns/`).flush([
      { campaign_name: 'Underdark Crypt', role: 'dm' },
    ]);
    httpMock
      .expectOne(`${environment.apiBaseUrl}/campaigns/Underdark%20Crypt/encounter`)
      .flush(null);
    wsMock.vttState.set({
      is_active: true,
      grid: { width: 20, height: 20, cell_size: 50 },
      tokens: [],
      fog: { enabled: false, revealed: [] },
    });
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-testid="popout-turn-bar"]')).toBeTruthy();
    component.stepPopoutTurn('next');
    expect(component.round()).toBe(2);
    expect(storageMock.save).not.toHaveBeenCalled();
    const postNext = httpMock.expectOne(`${environment.apiBaseUrl}/campaigns/Underdark%20Crypt/encounter`);
    expect(postNext.request.method).toBe('POST');
    postNext.flush({});
    expect(storageMock.save).toHaveBeenCalled();

    component.stepPopoutTurn('prev');
    expect(component.round()).toBe(1);
    const postPrev = httpMock.expectOne(`${environment.apiBaseUrl}/campaigns/Underdark%20Crypt/encounter`);
    expect(postPrev.request.method).toBe('POST');
    postPrev.flush({});
  });

  it('serializes rapid stepPopoutTurn POSTs and ignores stale WS echoes while syncing', () => {
    fixture.detectChanges();
    httpMock.expectOne(`${environment.apiBaseUrl}/campaigns/`).flush([
      { campaign_name: 'Underdark Crypt', role: 'dm' },
    ]);
    httpMock
      .expectOne(`${environment.apiBaseUrl}/campaigns/Underdark%20Crypt/encounter`)
      .flush(null);
    fixture.detectChanges();

    // Two rapid clicks back-to-back: only the first HTTP POST opens until flushed
    component.stepPopoutTurn('next');
    component.stepPopoutTurn('next');
    expect(component.round()).toBe(3);

    const req1 = httpMock.expectOne(`${environment.apiBaseUrl}/campaigns/Underdark%20Crypt/encounter`);
    expect(req1.request.body.round).toBe(2);

    // A stale round=2 WS echo arriving while round=3 is queued must NOT roll back the UI
    wsMock.messages$.next({
      type: 'encounter_update',
      payload: { round: 2, activeCombatantId: 'c1', combatants: component.combatants() },
    });
    expect(component.round()).toBe(3);

    req1.flush({});
    const req2 = httpMock.expectOne(`${environment.apiBaseUrl}/campaigns/Underdark%20Crypt/encounter`);
    expect(req2.request.body.round).toBe(3);
    req2.flush({});
  });

  it('rolls back phantom local round and re-syncs from server when POST /encounter fails', () => {
    fixture.detectChanges();
    httpMock.expectOne(`${environment.apiBaseUrl}/campaigns/`).flush([
      { campaign_name: 'Underdark Crypt', role: 'dm' },
    ]);
    httpMock
      .expectOne(`${environment.apiBaseUrl}/campaigns/Underdark%20Crypt/encounter`)
      .flush(null);
    fixture.detectChanges();

    component.stepPopoutTurn('next');
    expect(component.round()).toBe(2);
    const postReq = httpMock.expectOne(`${environment.apiBaseUrl}/campaigns/Underdark%20Crypt/encounter`);
    postReq.flush({ detail: 'Network error' }, { status: 500, statusText: 'Server Error' });
    expect(storageMock.save).not.toHaveBeenCalled();

    // catchError triggers GET /encounter to restore authoritative state
    const getRollback = httpMock.expectOne(`${environment.apiBaseUrl}/campaigns/Underdark%20Crypt/encounter`);
    getRollback.flush({ round: 1, activeCombatantId: 'c1', combatants: component.combatants() });
    expect(component.round()).toBe(1);
  });
});
