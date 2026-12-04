import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpClientTestingModule, HttpTestingController } from '@angular/common/http/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, Subject } from 'rxjs';
import { signal } from '@angular/core';
import { VttPopoutComponent } from './vtt-popout.component';
import { WebSocketService } from '../../../core/services/websocket.service';
import { EncounterStorageService } from '../../../core/services/encounter-storage.service';
import { VTTState } from '../../../core/models/vtt.model';
import { environment } from '../../../../environments/environment';

describe('VttPopoutComponent', () => {
  let fixture: ComponentFixture<VttPopoutComponent>;
  let component: VttPopoutComponent;
  let httpMock: HttpTestingController;
  let paramMap$: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  let wsMock: {
    vttState: ReturnType<typeof signal<VTTState | null>>;
    activeVibePreset: ReturnType<typeof signal<any>>;
    messages$: Subject<any>;
    connect: jest.Mock;
    disconnect: jest.Mock;
    sendVttToggle: jest.Mock;
    sendVttRequestSync: jest.Mock;
  };
  let storageMock: { load: jest.Mock };

  beforeEach(async () => {
    paramMap$ = new BehaviorSubject(convertToParamMap({ campaign: 'Underdark Crypt' }));
    wsMock = {
      vttState: signal<VTTState | null>(null),
      activeVibePreset: signal<any>(null),
      messages$: new Subject(),
      connect: jest.fn(),
      disconnect: jest.fn(),
      sendVttToggle: jest.fn(),
      sendVttRequestSync: jest.fn(),
    };
    storageMock = {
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

  it('verifies DM role from server, applies 2024 theme, connects WS, and syncs encounter combatants across tabs', () => {
    fixture.detectChanges();

    const campReq = httpMock.expectOne(`${environment.apiBaseUrl}/campaigns/`);
    campReq.flush([
      { campaign_name: 'Underdark Crypt', role: 'dm', dnd_edition: '2024 Edition' },
    ]);

    const encReq = httpMock.expectOne(
      `${environment.apiBaseUrl}/campaigns/Underdark%20Crypt/encounter`
    );
    encReq.flush(null);

    fixture.detectChanges();

    expect(component.role()).toBe('dm');
    expect(document.documentElement.getAttribute('data-edition')).toBe('2024');
    expect(wsMock.connect).toHaveBeenCalledWith('Underdark Crypt', { character: undefined });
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

    // DM offline empty state can launch live VTT
    component.openLiveVtt();
    expect(wsMock.sendVttToggle).toHaveBeenCalledWith(true);

    fixture.destroy();
    expect(wsMock.disconnect).toHaveBeenCalled();
  });

  it('auto-resolves player character, NEVER reads DM localStorage, and only accepts server-redacted encounter updates', () => {
    fixture.detectChanges();

    const campReq = httpMock.expectOne(`${environment.apiBaseUrl}/campaigns/`);
    campReq.flush([
      { campaign_name: 'Underdark Crypt', role: 'player', dnd_edition: '2014 Edition' },
    ]);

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

    const charsReq = httpMock.expectOne(`${environment.apiBaseUrl}/characters`);
    charsReq.flush([{ char_name: 'Lyra', active_campaign: 'Underdark Crypt' }]);

    fixture.detectChanges();

    expect(component.role()).toBe('player');
    expect(component.characterName()).toBe('Lyra');
    expect(document.documentElement.getAttribute('data-edition')).toBe('2014');
    expect(wsMock.connect).toHaveBeenCalledWith('Underdark Crypt', { character: 'Lyra' });

    // Anti-spoiler: player MUST NEVER read DM EncounterStorageService on init or storage events
    expect(storageMock.load).not.toHaveBeenCalled();
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'dnd.encounter.v1.Underdark Crypt' })
    );
    expect(storageMock.load).not.toHaveBeenCalled();

    // Player receives server-redacted encounter_update via WebSocket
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
});
