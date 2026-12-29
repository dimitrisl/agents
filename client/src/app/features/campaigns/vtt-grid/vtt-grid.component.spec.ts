import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Subject } from 'rxjs';
import { VttGridComponent } from './vtt-grid.component';
import { AssetService } from '../../../core/services/asset.service';
import { AuthService } from '../../../core/services/auth.service';
import { WebSocketService } from '../../../core/services/websocket.service';
import { ForgeConfirmService } from '../../../shared/ui';
import { VTTScene, VTTSceneHistory } from '../../../core/models/vtt.model';
import { environment } from '../../../../environments/environment';

describe('VttGridComponent', () => {
  let component: VttGridComponent;
  let http: HttpTestingController;
  let wsService: WebSocketService;

  const MOCK_SCENE: VTTScene = {
    scene_id: 'sc_1',
    campaign_name: 'TestCampaign',
    name: 'Dungeon Level 1',
    dm_notes: 'Secret door behind altar',
    grid: { width: 30, height: 30, cell_size: 50 },
    tokens: [],
    fog: { enabled: true, revealed: [0, 1, 2] },
    order: 0,
    is_active_scene: true,
  };

  const MOCK_HISTORY: VTTSceneHistory = {
    campaign_name: 'TestCampaign',
    scene_id: 'sc_1',
    scene_name: 'Dungeon Level 1',
    activated_at: '2026-10-24T12:00:00Z',
    activated_by_user_id: 'dm_user_1',
  };

  let mockCtx: any;

  beforeEach(() => {
    mockCtx = {
      clearRect: jest.fn(),
      fillRect: jest.fn(),
      strokeRect: jest.fn(),
      save: jest.fn(),
      restore: jest.fn(),
      setLineDash: jest.fn(),
    };
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx);

    TestBed.configureTestingModule({
      imports: [VttGridComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        WebSocketService,
      ],
    });

    http = TestBed.inject(HttpTestingController);
    wsService = TestBed.inject(WebSocketService);
    const fixture = TestBed.createComponent(VttGridComponent);
    component = fixture.componentInstance;
    component.campaignName = 'TestCampaign';
    component.role = 'dm';
  });

  afterEach(() => {
    http.verify();
    jest.restoreAllMocks();
  });

  it('initializes with default scene modal tab as scenes', () => {
    expect(component.sceneModalTab).toBe('scenes');
  });

  it('switches to history tab and loads scene history', () => {
    component.setSceneModalTab('history');
    expect(component.sceneModalTab).toBe('history');

    const req = http.expectOne(`${environment.apiBaseUrl}/campaigns/TestCampaign/scenes/history`);
    expect(req.request.method).toBe('GET');
    req.flush([MOCK_HISTORY]);

    expect(component.sceneHistory.length).toBe(1);
    expect(component.sceneHistory[0].scene_name).toBe('Dungeon Level 1');
  });

  it('toggles scene notes editor and saves scene notes', () => {
    component.toggleSceneNotes(MOCK_SCENE);
    expect(component.expandedSceneNotesId).toBe('sc_1');

    MOCK_SCENE.dm_notes = 'Updated trap location';
    component.saveSceneNotes(MOCK_SCENE);

    const putReq = http.expectOne(`${environment.apiBaseUrl}/campaigns/TestCampaign/scenes/sc_1`);
    expect(putReq.request.method).toBe('PUT');
    expect(putReq.request.body).toEqual({
      name: 'Dungeon Level 1',
      dm_notes: 'Updated trap location',
    });
    putReq.flush({ ...MOCK_SCENE, dm_notes: 'Updated trap location' });

    // Expect scenes list to be reloaded after save
    const getReq = http.expectOne(`${environment.apiBaseUrl}/campaigns/TestCampaign/scenes`);
    getReq.flush([MOCK_SCENE]);

    expect(component.expandedSceneNotesId).toBeNull();
  });

  it('supports rectangle fog selection modes and sends rect payload', () => {
    jest.spyOn(wsService, 'sendVttFogReveal').mockImplementation();
    jest.spyOn(wsService, 'sendVttFogHide').mockImplementation();

    component.setFogBrush('rect_reveal');
    expect(component.fogBrushMode).toBe('rect_reveal');

    // Simulate mouse drag rectangle: from (2, 3) to (5, 7)
    component.rectStartCol = 2;
    component.rectStartRow = 3;
    component.rectCurrentCol = 5;
    component.rectCurrentRow = 7;
    (component as any).isPaintingFog = true;

    component.onFogMouseUp();

    expect(wsService.sendVttFogReveal).toHaveBeenCalledWith(undefined, {
      x: 2,
      y: 3,
      w: 4,
      h: 5,
    });
    expect(component.rectStartCol).toBeNull();

    // Box hide mode
    component.setFogBrush('rect_hide');
    component.rectStartCol = 4;
    component.rectStartRow = 4;
    component.rectCurrentCol = 1;
    component.rectCurrentRow = 2;
    (component as any).isPaintingFog = true;

    component.onFogMouseUp();

    expect(wsService.sendVttFogHide).toHaveBeenCalledWith(undefined, {
      x: 1,
      y: 2,
      w: 4,
      h: 3,
    });
  });

  it('optimistically updates vttState on mouseup for brush reveal and hide', () => {
    jest.spyOn(wsService, 'sendVttFogReveal').mockImplementation();
    jest.spyOn(wsService, 'sendVttFogHide').mockImplementation();

    // Initial state: 10x10 grid with fog enabled and cell 0 revealed
    wsService.vttState.set({
      is_active: true,
      grid: { width: 10, height: 10, cell_size: 50 },
      tokens: [],
      fog: { enabled: true, revealed: [0] },
    });

    // 1. Paint reveal cell (1, 2) -> index 21
    component.fogBrushMode = 'reveal';
    (component as any).isPaintingFog = true;
    (component as any).paintedFogCells.add('1,2');

    component.onFogMouseUp();

    expect(wsService.vttState()?.fog?.revealed).toContain(21);
    expect(wsService.vttState()?.fog?.revealed).toContain(0);
    expect(wsService.sendVttFogReveal).toHaveBeenCalledWith([[1, 2]]);

    // 2. Paint hide cell (0, 0) -> index 0
    component.fogBrushMode = 'hide';
    (component as any).isPaintingFog = true;
    (component as any).paintedFogCells.add('0,0');

    component.onFogMouseUp();

    expect(wsService.vttState()?.fog?.revealed).not.toContain(0);
    expect(wsService.vttState()?.fog?.revealed).toContain(21);
    expect(wsService.sendVttFogHide).toHaveBeenCalledWith([[0, 0]]);
  });

  it('caches canvas.getBoundingClientRect on mousedown and clears on mouseup', () => {
    const mockCanvas = document.createElement('canvas');
    const mockRect = { left: 10, top: 20, width: 500, height: 500 } as DOMRect;
    jest.spyOn(mockCanvas, 'getBoundingClientRect').mockReturnValue(mockRect);
    component.fogCanvasRef = { nativeElement: mockCanvas };

    component.fogBrushMode = 'reveal';
    const fakeEvent = new MouseEvent('mousedown', { clientX: 60, clientY: 70 });
    jest.spyOn(fakeEvent, 'preventDefault');

    component.onFogMouseDown(fakeEvent);

    expect((component as any).cachedCanvasRect).toEqual(mockRect);
    expect((component as any).isPaintingFog).toBe(true);

    component.onFogMouseUp();
    expect((component as any).cachedCanvasRect).toBeNull();
    expect((component as any).isPaintingFog).toBe(false);
  });

  it('renders punch-out fog canvas filling once and punching out holes with clearRect', () => {
    const mockCanvas = document.createElement('canvas');
    component.fogCanvasRef = { nativeElement: mockCanvas };

    wsService.vttState.set({
      is_active: true,
      grid: { width: 10, height: 10, cell_size: 50 },
      tokens: [],
      fog: { enabled: true, revealed: [5, 12] },
    });

    component.renderFogCanvas();

    // 1. Initial clear of whole canvas (500x500)
    expect(mockCtx.clearRect).toHaveBeenCalledWith(0, 0, 500, 500);
    // 2. Full canvas fill with DM fog color
    expect(mockCtx.fillRect).toHaveBeenCalledWith(0, 0, 500, 500);
    // 3. Holes punched out with clearRect for revealed cells:
    // Cell 5 -> x=5, y=0 -> px=(250, 0)
    expect(mockCtx.clearRect).toHaveBeenCalledWith(250, 0, 50, 50);
    // Cell 12 -> x=2, y=1 -> px=(100, 50)
    expect(mockCtx.clearRect).toHaveBeenCalledWith(100, 50, 50, 50);
    // Redundant strokeRect should NOT be called for individual cells
    expect(mockCtx.strokeRect).not.toHaveBeenCalled();
  });

  it('guards effect against redrawing fog canvas when tokens move or HP changes', () => {
    const renderSpy = jest.spyOn(component, 'renderFogCanvas');

    // Initial state
    wsService.vttState.set({
      is_active: true,
      grid: { width: 10, height: 10, cell_size: 50 },
      tokens: [{ id: 't1', name: 'Fighter', x: 0, y: 0, hp: 10, max_hp: 10, size: 1, is_enemy: false, is_hidden: false }],
      fog: { enabled: true, revealed: [5, 12] },
    });
    TestBed.flushEffects();
    renderSpy.mockClear();

    // Token moves - new object and new array instances with identical values
    wsService.vttState.set({
      is_active: true,
      grid: { width: 10, height: 10, cell_size: 50 },
      tokens: [{ id: 't1', name: 'Fighter', x: 50, y: 50, hp: 8, max_hp: 10, size: 1, is_enemy: false, is_hidden: false }],
      fog: { enabled: true, revealed: [5, 12] },
    });
    TestBed.flushEffects();

    expect(renderSpy).not.toHaveBeenCalled();
  });

  it('avoids redundant canvas redraws when mouse moves within the same grid cell during brush drag', () => {
    const mockCanvas = document.createElement('canvas');
    component.fogCanvasRef = { nativeElement: mockCanvas };
    const mockRect = { left: 0, top: 0, width: 500, height: 500 } as DOMRect;
    jest.spyOn(mockCanvas, 'getBoundingClientRect').mockReturnValue(mockRect);

    wsService.vttState.set({
      is_active: true,
      grid: { width: 10, height: 10, cell_size: 50 },
      tokens: [],
      fog: { enabled: true, revealed: [] },
    });

    component.fogBrushMode = 'reveal';
    component.onFogMouseDown(new MouseEvent('mousedown', { clientX: 25, clientY: 25 }));
    const renderSpy = jest.spyOn(component, 'renderFogCanvas');

    // Move slightly within cell (0, 0): clientX=30, clientY=30 -> same cell (0, 0)
    component.onFogMouseMove(new MouseEvent('mousemove', { clientX: 30, clientY: 30 }));
    expect(renderSpy).not.toHaveBeenCalled();

    // Move to adjacent cell (1, 0): clientX=75, clientY=25 -> new cell (1, 0)
    component.onFogMouseMove(new MouseEvent('mousemove', { clientX: 75, clientY: 25 }));
    expect(renderSpy).toHaveBeenCalledTimes(1);
  });

  it('handles pointerdown, pointermove, and pointerup events with pointer capture', () => {
    const mockCanvas = document.createElement('canvas');
    component.fogCanvasRef = { nativeElement: mockCanvas };
    const mockRect = { left: 0, top: 0, width: 500, height: 500 } as DOMRect;
    jest.spyOn(mockCanvas, 'getBoundingClientRect').mockReturnValue(mockRect);

    const setPointerCaptureSpy = jest.fn();
    const releasePointerCaptureSpy = jest.fn();
    (mockCanvas as any).setPointerCapture = setPointerCaptureSpy;
    (mockCanvas as any).releasePointerCapture = releasePointerCaptureSpy;

    wsService.vttState.set({
      is_active: true,
      grid: { width: 10, height: 10, cell_size: 50 },
      tokens: [],
      fog: { enabled: true, revealed: [] },
    });

    component.fogBrushMode = 'reveal';

    const pointerDownEvent = {
      pointerId: 42,
      clientX: 25,
      clientY: 25,
      target: mockCanvas,
      preventDefault: jest.fn(),
    } as unknown as PointerEvent;

    component.onFogPointerDown(pointerDownEvent);
    expect(pointerDownEvent.preventDefault).toHaveBeenCalled();
    expect(setPointerCaptureSpy).toHaveBeenCalledWith(42);
    expect((component as any).isPaintingFog).toBe(true);

    const renderSpy = jest.spyOn(component, 'renderFogCanvas');

    const pointerMoveEvent = {
      pointerId: 42,
      clientX: 75,
      clientY: 25,
      target: mockCanvas,
    } as unknown as PointerEvent;

    component.onFogPointerMove(pointerMoveEvent);
    expect(renderSpy).toHaveBeenCalled();

    const pointerUpEvent = {
      pointerId: 42,
      clientX: 75,
      clientY: 25,
      target: mockCanvas,
    } as unknown as PointerEvent;

    component.onFogPointerUp(pointerUpEvent);
    expect(releasePointerCaptureSpy).toHaveBeenCalledWith(42);
    expect((component as any).isPaintingFog).toBe(false);
  });

  it('toggles token hidden state as DM and broadcasts updated token (#200)', () => {
    jest.spyOn(wsService, 'sendVttAddToken').mockImplementation();
    const token = {
      id: 'goblin_1',
      name: 'Goblin',
      x: 50,
      y: 50,
      size: 1,
      is_enemy: true,
      is_hidden: false,
      hp: 7,
      max_hp: 7,
    };
    wsService.vttState.set({
      is_active: true,
      grid: { width: 10, height: 10, cell_size: 50 },
      tokens: [token],
    });
    component.role = 'dm';

    component.toggleTokenHidden(token, new MouseEvent('click'));

    expect(wsService.vttState()?.tokens[0].is_hidden).toBe(true);
    expect(wsService.sendVttAddToken).toHaveBeenCalledWith({
      ...token,
      is_hidden: true,
    });
  });

  it('merges live combatant HP and detects active combatant turn (#200)', () => {
    const token = {
      id: 'hero_1',
      name: 'Elesh',
      x: 0,
      y: 0,
      size: 1,
      is_enemy: false,
      is_hidden: false,
      hp: 40,
      max_hp: 40,
    };
    component.combatants = [
      {
        id: 'hero_1',
        name: 'Elesh',
        initiative: 18,
        hp: 22,
        max_hp: 40,
        ac: 18,
        dex: 14,
        is_player: true,
        conditions: [],
      },
    ];
    component.activeCombatantId = 'hero_1';

    expect(component.getTokenHp(token)).toEqual({ hp: 22, max_hp: 40 });
    expect(component.getHpPercent({ hp: 22, max_hp: 40 })).toBeCloseTo(55);
    expect(component.isTokenActiveTurn(token)).toBe(true);
    component.activeCombatantId = 'other';
    expect(component.isTokenActiveTurn(token)).toBe(false);
  });

  it('spawns combatant tokens snapped to grid cell boundaries (#200)', () => {
    jest.spyOn(wsService, 'sendVttAddToken').mockImplementation();
    wsService.vttState.set({
      is_active: true,
      grid: { width: 20, height: 20, cell_size: 50 },
      tokens: [],
    });
    component.combatants = [
      {
        id: 'orc_1',
        name: 'Orc',
        initiative: 12,
        hp: 15,
        max_hp: 15,
        ac: 13,
        dex: 12,
        is_player: false,
        conditions: [],
      },
    ];

    component.addCombatantToken('orc_1');

    const placed = wsService.vttState()?.tokens[0];
    expect(placed).toBeDefined();
    expect(placed!.x % 50).toBe(0);
    expect(placed!.y % 50).toBe(0);
  });

  it('calculates 5e Chebyshev grid distance in 5ft squares and clamps zoom level (#200)', () => {
    expect(component.calculateGridDistanceFeet(1, 2, 4, 4)).toEqual({ cells: 3, feet: 15 });
    expect(component.calculateGridDistanceFeet(5, 5, 5, 5)).toEqual({ cells: 0, feet: 0 });

    component.setZoom(10);
    expect(component.zoomLevel).toBe(2.5);
    component.setZoom(0.1);
    expect(component.zoomLevel).toBe(0.5);
    expect(component.zoomPercent).toBe(50);

    component.toggleRuler();
    expect(component.rulerMode).toBe(true);
    expect(component.fogBrushMode).toBeNull();
    component.toggleRuler();
    expect(component.rulerMode).toBe(false);
    expect(component.rulerResult).toBeNull();
  });

  it('loads protected campaign asset maps via HttpClient blob and revokes object URLs cleanly', () => {
    const fixture = TestBed.createComponent(VttGridComponent);
    component = fixture.componentInstance;
    component.campaignName = 'TestCampaign';

    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    (URL as any).createObjectURL = jest.fn(() => 'blob:http://localhost/fake-map-1');
    (URL as any).revokeObjectURL = jest.fn();

    try {
      wsService.vttState.set({
        is_active: true,
        grid: {
          width: 20,
          height: 20,
          cell_size: 50,
          background_image_url: '/api/v1/campaigns/TestCampaign/assets/dungeon.png',
        },
        tokens: [],
      });
      fixture.detectChanges();

      const req = http.expectOne(
        `${environment.apiBaseUrl}/campaigns/TestCampaign/assets/dungeon.png`
      );
      expect(req.request.responseType).toBe('blob');
      req.flush(new Blob(['png'], { type: 'image/png' }));

      const bgStyle = component.getBackgroundImageStyle();
      expect(String((bgStyle as any).changingThisBreaksApplicationSecurity || bgStyle)).toContain(
        'blob:http://localhost/fake-map-1'
      );

      // Clearing protected map revokes the previous blob URL
      wsService.vttState.set({
        is_active: true,
        grid: { width: 20, height: 20, cell_size: 50, background_image_url: '' },
        tokens: [],
      });
      fixture.detectChanges();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:http://localhost/fake-map-1');
    } finally {
      (URL as any).createObjectURL = originalCreate;
      (URL as any).revokeObjectURL = originalRevoke;
      fixture.destroy();
    }
  });

  it('clears rulerResult when switching to fog brush and redraws fog canvas after expand', () => {
    jest.useFakeTimers();
    const fixture = TestBed.createComponent(VttGridComponent);
    component = fixture.componentInstance;
    component.campaignName = 'TestCampaign';
    component.role = 'dm';
    wsService.vttState.set({
      is_active: true,
      grid: { width: 10, height: 10, cell_size: 50 },
      tokens: [],
      fog: { enabled: true, revealed: [0, 1] },
    });
    fixture.detectChanges();

    component.rulerResult = { cells: 3, feet: 15, x1: 0, y1: 0, x2: 150, y2: 100 };
    component.setFogBrush('reveal');
    expect(component.rulerMode).toBe(false);
    expect(component.rulerResult).toBeNull();

    // Minimize hides canvas; expanding remounts ViewChild setter and schedules fog redraw
    component.isMinimized = true;
    fixture.detectChanges();
    mockCtx.fillRect.mockClear();

    component.isMinimized = false;
    fixture.detectChanges();
    jest.runAllTimers();
    expect(mockCtx.clearRect).toHaveBeenCalled();
    expect(mockCtx.fillRect).toHaveBeenCalled();

    fixture.destroy();
    jest.useRealTimers();
  });

  it('highlights tokens intersecting persisted AoE templates and forwards AoE/annotation/vibe WS actions (#265)', () => {
    jest.useFakeTimers();
    const aoeClearSpy = jest.spyOn(wsService, 'sendVttAoeClear').mockReturnValue(true);
    const undoSpy = jest.spyOn(wsService, 'sendVttAnnotationUndo').mockReturnValue(true);
    const vibeSpy = jest.spyOn(wsService, 'sendVibeShift').mockReturnValue(true);

    const goblin = {
      id: 'gob_1',
      name: 'Goblin',
      x: 100,
      y: 100,
      size: 1,
      is_enemy: true,
      is_hidden: false,
    };
    const farOrc = {
      id: 'orc_far',
      name: 'Far Orc',
      x: 600,
      y: 600,
      size: 1,
      is_enemy: true,
      is_hidden: false,
    };
    wsService.vttState.set({
      is_active: true,
      grid: { width: 20, height: 20, cell_size: 50 },
      tokens: [goblin, farOrc],
      aoe_templates: [
        {
          id: 'aoe-1',
          shape: 'sphere',
          size_ft: 20,
          origin_x: 125,
          origin_y: 125,
          angle_deg: 0,
          color: '#f97316',
        },
      ],
      annotations: [],
      vibe_preset: 'boss_lair',
    });
    wsService.activeVibePreset.set('boss_lair');

    expect(component.isTokenAffectedByAoe(goblin)).toBe(true);
    expect(component.isTokenAffectedByAoe(farOrc)).toBe(false);
    expect(component.activeVibeMeta?.label).toBe('Boss Lair');

    // Receive live Map Ping and verify auto-expiry after 3s
    wsService.messages$.next({
      type: 'vtt_ping',
      payload: { id: 'p-1', x: 120, y: 140, color: '#f59e0b', sender: 'DM' },
    });
    expect(component.activePings.length).toBe(1);
    jest.advanceTimersByTime(3000);
    expect(component.activePings.length).toBe(0);

    // Clear AoE, undo annotation & DM-only Vibe Shift
    component.clearAoeTemplates();
    component.undoAnnotation();
    component.role = 'player';
    component.onVibeShift('tavern');
    expect(vibeSpy).not.toHaveBeenCalled();

    component.role = 'dm';
    component.onVibeShift('tavern');
    expect(aoeClearSpy).toHaveBeenCalled();
    expect(undoSpy).toHaveBeenCalled();
    expect(vibeSpy).toHaveBeenCalledWith('tavern');

    jest.useRealTimers();
  });

  it('supports offline Scene Prep Mode without emitting live WebSocket broadcasts (#279)', () => {
    const addTokenSpy = jest.spyOn(wsService, 'sendVttAddToken').mockReturnValue(true);
    const addWallSpy = jest.spyOn(wsService, 'sendVttWallAdd').mockReturnValue(true);

    const offlineScene: VTTScene = {
      ...MOCK_SCENE,
      scene_id: 'sc_offline_prep',
      name: 'Hidden Crypt',
      is_active_scene: false,
      tokens: [],
      walls: [],
      lights: [],
      dynamic_lighting_enabled: false,
      global_darkness: false,
    };

    component.openPrepMode(offlineScene);
    expect(component.prepScene()?.scene_id).toBe('sc_offline_prep');
    expect(component.displayState()?.is_active).toBe(true);

    // Spawn an enemy -> default hidden, stays strictly inside prepScene (zero WS broadcasts)
    component.combatants = [
      {
        id: 'ambush_1',
        name: 'Mind Flayer',
        initiative: 15,
        hp: 71,
        max_hp: 71,
        ac: 15,
        dex: 12,
        is_player: false,
        conditions: [],
      },
    ];
    component.addCombatantToken('ambush_1');
    component.addWallSegment({
      id: 'w-prep',
      x1: 50,
      y1: 50,
      x2: 200,
      y2: 50,
      blocks_light: true,
      is_door: true,
      is_open: false,
    });
    component.toggleDoor('w-prep');
    component.toggleDynamicLighting();

    expect(addTokenSpy).not.toHaveBeenCalled();
    expect(addWallSpy).not.toHaveBeenCalled();
    expect(component.prepScene()?.tokens[0].is_hidden).toBe(true);
    expect(component.prepScene()?.walls?.[0].is_open).toBe(true);
    expect(component.prepScene()?.dynamic_lighting_enabled).toBe(true);

    // Save Prep calls PUT /vtt/scenes/{id}/prep
    component.savePrepScene(false);
    const prepReq = http.expectOne(
      `${environment.apiBaseUrl}/campaigns/TestCampaign/vtt/scenes/sc_offline_prep/prep`
    );
    expect(prepReq.request.method).toBe('PUT');
    expect(prepReq.request.body.tokens[0].is_hidden).toBe(true);
    prepReq.flush({ ...offlineScene, tokens: component.prepScene()?.tokens || [] });

    const reloadReq = http.expectOne(`${environment.apiBaseUrl}/campaigns/TestCampaign/scenes`);
    reloadReq.flush([MOCK_SCENE, offlineScene]);

    component.exitPrepMode();
    expect(component.prepScene()).toBeNull();
  });

  it('hides enemy tokens behind walls for players under Dynamic Lighting (#279)', () => {
    const hero = {
      id: 'h1',
      name: 'Aelar',
      x: 50,
      y: 100,
      size: 1,
      is_enemy: false,
      is_hidden: false,
      vision_ft: 60,
      darkvision_ft: 60,
    };
    const blockedEnemy = {
      id: 'e1',
      name: 'Orc',
      x: 250,
      y: 100,
      size: 1,
      is_enemy: true,
      is_hidden: false,
    };
    wsService.vttState.set({
      is_active: true,
      grid: { width: 20, height: 20, cell_size: 50 },
      tokens: [hero, blockedEnemy],
      walls: [
        {
          id: 'wall-1',
          x1: 200,
          y1: 0,
          x2: 200,
          y2: 400,
          blocks_light: true,
          is_door: false,
          is_open: false,
        },
      ],
      lights: [],
      dynamic_lighting_enabled: true,
      global_darkness: true,
    });

    component.role = 'player';
    expect(component.isTokenVisibleByLighting(hero)).toBe(true);
    expect(component.isTokenVisibleByLighting(blockedEnemy)).toBe(false);

    // DM always sees all tokens
    component.role = 'dm';
    expect(component.isTokenVisibleByLighting(blockedEnemy)).toBe(true);
  });

  it('isolates Fog, Map Background, AoE, Annotations, and Vibe Shift in Scene Prep Mode without broadcasting (#279)', () => {
    component.role = 'dm';
    component.campaignName = 'Underdark';
    const sendFogToggleSpy = jest.spyOn(wsService, 'sendVttFogToggle').mockImplementation(() => {});
    const sendFogRevealAllSpy = jest.spyOn(wsService, 'sendVttFogRevealAll').mockImplementation(() => {});
    const sendFogHideAllSpy = jest.spyOn(wsService, 'sendVttFogHideAll').mockImplementation(() => {});
    const sendUpdateGridSpy = jest.spyOn(wsService, 'sendVttUpdateGrid').mockImplementation(() => {});
    const sendAoeClearSpy = jest.spyOn(wsService, 'sendVttAoeClear').mockImplementation(() => {});
    const sendAnnClearSpy = jest.spyOn(wsService, 'sendVttAnnotationClear').mockImplementation(() => {});
    const sendVibeSpy = jest.spyOn(wsService, 'sendVibeShift').mockImplementation(() => {});

    component.openPrepMode({
      scene_id: 'prep-offline-2',
      campaign_name: 'Underdark',
      name: 'Secret Lair',
      grid: { width: 10, height: 10, cell_size: 50 },
      tokens: [],
      fog: { enabled: false, revealed: [] },
      aoe_templates: [
        { id: 'a1', shape: 'sphere', size_ft: 20, origin_x: 50, origin_y: 50, angle_deg: 0, color: '#f97316' },
      ],
      annotations: [{ id: 'n1', points: [{ x: 0, y: 0 }, { x: 20, y: 20 }], color: '#38bdf8', stroke_width: 3 }],
      walls: [],
      lights: [],
      dynamic_lighting_enabled: false,
      global_darkness: false,
    });

    component.toggleFog();
    expect(component.prepScene()?.fog?.enabled).toBe(true);
    component.revealAllFog();
    expect(component.prepScene()?.fog?.revealed.length).toBe(100);
    component.hideAllFog();
    expect(component.prepScene()?.fog?.revealed.length).toBe(0);

    component.mapUrlInput = 'https://example.com/secret-map.png';
    component.gridSizeInput = 70;
    component.applyMapBackground();
    expect(component.prepScene()?.grid.background_image_url).toBe('https://example.com/secret-map.png');
    expect(component.prepScene()?.grid.cell_size).toBe(70);

    component.clearAoeTemplates();
    expect(component.prepScene()?.aoe_templates).toEqual([]);
    component.clearAnnotations();
    expect(component.prepScene()?.annotations).toEqual([]);
    component.onVibeShift('dungeon');

    expect(sendFogToggleSpy).not.toHaveBeenCalled();
    expect(sendFogRevealAllSpy).not.toHaveBeenCalled();
    expect(sendFogHideAllSpy).not.toHaveBeenCalled();
    expect(sendUpdateGridSpy).not.toHaveBeenCalled();
    expect(sendAoeClearSpy).not.toHaveBeenCalled();
    expect(sendAnnClearSpy).not.toHaveBeenCalled();
    expect(sendVibeSpy).not.toHaveBeenCalled();

    // Switching campaign exits prep mode cleanly
    component.ngOnChanges({
      campaignName: {
        previousValue: 'Underdark',
        currentValue: 'Waterdeep',
        firstChange: false,
        isFirstChange: () => false,
      },
    });
    expect(component.prepScene()).toBeNull();
  });

  it('allows DM to select any token (2nd+ hero or enemy) for light & darkvision presets (#279)', () => {
    component.role = 'dm';
    const sendVisionSpy = jest.spyOn(wsService, 'sendVttTokenVision').mockImplementation(() => {});
    wsService.vttState.set({
      is_active: true,
      grid: { width: 20, height: 20, cell_size: 50 },
      tokens: [
        { id: 'h1', name: 'Hero One', x: 0, y: 0, size: 1, is_enemy: false, is_hidden: false },
        { id: 'h2', name: 'Hero Two', x: 50, y: 0, size: 1, is_enemy: false, is_hidden: false },
        { id: 'e1', name: 'Goblin Scout', x: 100, y: 0, size: 1, is_enemy: true, is_hidden: false },
      ],
      walls: [],
      lights: [],
      dynamic_lighting_enabled: true,
      global_darkness: true,
    });

    // Default targets first non-enemy hero
    expect(component.getControlledLightToken()?.id).toBe('h1');

    // Selecting 2nd hero or enemy updates target for both light and darkvision presets
    component.selectToken('h2');
    component.applyDarkvisionPreset(120);
    expect(sendVisionSpy).toHaveBeenCalledWith('h2', { darkvision_ft: 120 });

    component.selectToken('e1');
    component.applyLightPreset({ id: 'torch', label: 'Torch (20/40ft)', bright_ft: 20, dim_ft: 40 });
    expect(sendVisionSpy).toHaveBeenCalledWith('e1', { light_bright_ft: 20, light_dim_ft: 40 });
  });

  it('blocks players from opening DM-only Map & Scene modals (role guard)', () => {
    component.role = 'player';
    component.changeBackground();
    expect(component.showMapModal).toBe(false);
    component.openSceneModal();
    expect(component.showSceneModal).toBe(false);

    component.role = 'dm';
    component.changeBackground();
    expect(component.showMapModal).toBe(true);
    const mapLibReq = http.expectOne(
      `${environment.apiBaseUrl}/campaigns/TestCampaign/assets?kind=map`
    );
    mapLibReq.flush([]);
  });

  it('opens the battlemap in a dedicated fullscreen browser tab with encoded campaign & player character', () => {
    const openSpy = jest.spyOn(window, 'open').mockReturnValue(null);
    component.campaignName = 'Underdark Crypt';
    component.role = 'dm';
    component.openInNewTab();
    expect(openSpy).toHaveBeenCalledWith('/vtt/Underdark%20Crypt', '_blank', 'noopener');

    component.role = 'player';
    component.characterName = 'Aelar Windrunner';
    component.openInNewTab();
    expect(openSpy).toHaveBeenCalledWith(
      '/vtt/Underdark%20Crypt?character=Aelar%20Windrunner',
      '_blank',
      'noopener'
    );
    openSpy.mockRestore();
  });

  it('resets scene, fog, map, tactical, and ruler state and cancels in-flight async work on campaign change', async () => {
    const confirmService = TestBed.inject(ForgeConfirmService);
    const assetService = TestBed.inject(AssetService);
    const sendWallsClearSpy = jest.spyOn(wsService, 'sendVttWallsClear').mockReturnValue(true);

    let resolveDeleteConfirm!: (val: boolean) => void;
    let resolveWallsConfirm!: (val: boolean) => void;
    const askSpy = jest
      .spyOn(confirmService, 'ask')
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveDeleteConfirm = resolve; }))
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveWallsConfirm = resolve; }));

    const uploadSubject = new Subject<{ url: string; filename: string }>();
    jest.spyOn(assetService, 'uploadAsset').mockReturnValue(uploadSubject.asObservable());

    component.campaignName = 'Campaign A';
    component.role = 'dm';
    component.scenePrep.scenes = [
      {
        scene_id: 's1',
        campaign_name: 'Campaign A',
        name: 'Old Scene',
        dm_notes: '',
        order: 0,
        is_active_scene: true,
        grid: { width: 20, height: 20, cell_size: 50 },
        tokens: [],
        fog: { enabled: false, revealed: [] },
      },
    ];
    component.scenePrep.sceneHistory = [
      {
        campaign_name: 'Campaign A',
        scene_id: 's1',
        scene_name: 'Old Scene',
        activated_at: '2026-12-06T00:00:00Z',
        activated_by_user_id: 'dm1',
      },
    ];
    component.scenePrep.showSceneModal = true;
    component.scenePrep.selectedTokenId = 'tok-1';
    component.scenePrep.newSceneName = 'Draft Crypt';
    component.scenePrep.newSceneMapUrl = 'https://example.com/draft.png';
    component.scenePrep.newSceneCellSize = 75;
    component.scenePrep.newSceneWidth = 40;
    component.scenePrep.newSceneHeight = 40;
    component.mapAssets.showMapModal = true;
    component.mapAssets.mapUrlInput = 'https://example.com/old-map.png';
    component.mapAssets.gridSizeInput = 80;
    component.fog.fogBrushMode = 'reveal';
    component.tactical.tacticalTool = 'ping';
    component.rulerMode = true;
    component.rulerResult = { startPx: { x: 0, y: 0 }, endPx: { x: 50, y: 0 }, cells: 1, feet: 5 };

    // Launch in-flight HTTP, map blob fetch, map upload, and confirm-gated mutations for Campaign A
    component.loadScenes();
    const scenesReq = http.expectOne(`${environment.apiBaseUrl}/campaigns/Campaign%20A/scenes`);

    component.mapAssets.syncMapBackgroundUrl('/api/v1/campaigns/Campaign%20A/assets/camp-a.png', jest.fn());
    const blobReq = http.expectOne(`${environment.apiBaseUrl}/campaigns/Campaign%20A/assets/camp-a.png`);

    const fakeFile = new File(['img'], 'map.png', { type: 'image/png' });
    const fakeInput = { files: [fakeFile], value: 'C:\\fakepath\\map.png' };
    component.onMapFileSelected({ target: fakeInput } as unknown as Event);
    expect(uploadSubject.observed).toBe(true);

    const inactiveScene: VTTScene = {
      scene_id: 's2',
      campaign_name: 'Campaign A',
      name: 'Inactive Room',
      dm_notes: '',
      order: 1,
      is_active_scene: false,
      grid: { width: 20, height: 20, cell_size: 50 },
      tokens: [],
      fog: { enabled: false, revealed: [] },
    };
    const deletePromise = component.deleteScene(inactiveScene);
    const clearWallsPromise = component.clearWalls();
    expect(askSpy).toHaveBeenCalledTimes(2);

    // Switch campaign while requests & confirm modals are still pending
    component.campaignName = 'Campaign B';
    component.ngOnChanges({
      campaignName: {
        previousValue: 'Campaign A',
        currentValue: 'Campaign B',
        firstChange: false,
        isFirstChange: () => false,
      },
    });

    expect(scenesReq.cancelled).toBe(true);
    expect(blobReq.cancelled).toBe(true);
    expect(uploadSubject.observed).toBe(false);
    expect(fakeInput.value).toBe('');

    expect(component.scenePrep.scenes).toEqual([]);
    expect(component.scenePrep.sceneHistory).toEqual([]);
    expect(component.scenePrep.showSceneModal).toBe(false);
    expect(component.scenePrep.selectedTokenId).toBeNull();
    expect(component.scenePrep.newSceneName).toBe('');
    expect(component.scenePrep.newSceneMapUrl).toBe('');
    expect(component.scenePrep.newSceneCellSize).toBe(50);
    expect(component.scenePrep.newSceneWidth).toBe(30);
    expect(component.scenePrep.newSceneHeight).toBe(30);
    expect(component.mapAssets.showMapModal).toBe(false);
    expect(component.mapAssets.mapUrlInput).toBe('');
    expect(component.mapAssets.gridSizeInput).toBe(50);
    expect(component.fog.fogBrushMode).toBeNull();
    expect(component.tactical.tacticalTool).toBe('none');
    expect(component.rulerMode).toBe(false);
    expect(component.rulerResult).toBeNull();

    // Resolving stale Campaign A confirm dialogs after context switch must be a no-op
    resolveDeleteConfirm(true);
    resolveWallsConfirm(true);
    await Promise.all([deletePromise, clearWallsPromise]);

    http.expectNone(`${environment.apiBaseUrl}/campaigns/Campaign%20A/scenes/s2`);
    expect(component.scenePrep.isMutatingScene).toBe(false);
    expect(sendWallsClearSpy).not.toHaveBeenCalled();
  });

  it('clears fog diff cache, redraws fog canvas, and re-syncs protected battlemap when role changes from dm to player', () => {
    wsService.vttState.set({
      is_active: true,
      grid: {
        width: 10,
        height: 10,
        cell_size: 50,
        background_image_url: '/api/v1/campaigns/TestCampaign/assets/live-map.png',
      },
      tokens: [],
      fog: { enabled: true, revealed: [0, 1] },
    });

    const canvas = document.createElement('canvas');
    const rafSpy = jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    component.fogCanvasRef = { nativeElement: canvas };

    // Populate diff cache as if effect had rendered under DM role
    component.fog.lastFogEnabled = true;
    component.fog.lastFogRevealed = [0, 1];
    component.fog.lastFogRevealedSet = new Set([0, 1]);
    component.fog.lastGridWidth = 10;
    component.fog.lastGridHeight = 10;
    component.fog.lastGridCellSize = 50;

    const renderSpy = jest.spyOn(component, 'renderFogCanvas');
    mockCtx.fillRect.mockClear();

    component.role = 'player';
    component.ngOnChanges({
      role: {
        previousValue: 'dm',
        currentValue: 'player',
        firstChange: false,
        isFirstChange: () => false,
      },
    });

    // Role-only switch must re-fetch the protected live battlemap blob for the same campaign
    const resyncedBlobReq = http.expectOne(
      `${environment.apiBaseUrl}/campaigns/TestCampaign/assets/live-map.png`
    );
    resyncedBlobReq.flush(new Blob(['png'], { type: 'image/png' }));

    expect(component.fog.lastFogEnabled).toBeUndefined();
    expect(component.fog.lastFogRevealed).toBeUndefined();
    expect(component.fog.lastFogRevealedSet).toBeUndefined();
    expect(component.fog.lastGridWidth).toBeUndefined();
    expect(component.fog.lastGridHeight).toBeUndefined();
    expect(component.fog.lastGridCellSize).toBeUndefined();
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(mockCtx.fillRect).toHaveBeenCalledWith(0, 0, 500, 500);
    // Player fog uses opaque --bg-deep fallback (#09090c), not translucent DM rgba(...)
    expect(mockCtx.fillStyle).toBe('#09090c');
    rafSpy.mockRestore();
  });

  it('guards deleteScene against active scenes, re-entrancy, confirm cancel/rejection, and HTTP errors', async () => {
    const confirmService = TestBed.inject(ForgeConfirmService);
    const askSpy = jest.spyOn(confirmService, 'ask');
    const onDone = jest.fn();
    const onClearPrep = jest.fn();
    const activeScene: VTTScene = {
      scene_id: 'active-1',
      campaign_name: 'TestCamp',
      name: 'Active Room',
      dm_notes: '',
      order: 0,
      is_active_scene: true,
      grid: { width: 20, height: 20, cell_size: 50 },
      tokens: [],
      fog: { enabled: false, revealed: [] },
    };
    const inactiveScene: VTTScene = {
      ...activeScene,
      scene_id: 'inactive-1',
      name: 'Inactive Room',
      is_active_scene: false,
    };

    // 1. Active scene rejected without prompting confirm dialog
    await component.scenePrep.deleteScene(activeScene, 'TestCamp', onDone, onClearPrep);
    expect(component.scenePrep.sceneError).toContain('Cannot delete active scene');
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(askSpy).not.toHaveBeenCalled();

    // 2. Re-entrant call while a mutation is in flight returns immediately without prompting
    component.scenePrep.isMutatingScene = true;
    component.scenePrep.sceneError = null;
    await component.scenePrep.deleteScene(inactiveScene, 'TestCamp', onDone, onClearPrep);
    expect(askSpy).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(component.scenePrep.sceneError).toBeNull();
    component.scenePrep.isMutatingScene = false;

    // 3. Confirm cancel resets isMutatingScene and skips DELETE request
    askSpy.mockResolvedValueOnce(false);
    await component.scenePrep.deleteScene(inactiveScene, 'TestCamp', onDone, onClearPrep);
    expect(askSpy).toHaveBeenCalledTimes(1);
    expect(component.scenePrep.isMutatingScene).toBe(false);
    http.expectNone(`${environment.apiBaseUrl}/campaigns/TestCamp/scenes/inactive-1`);

    // 4. Confirm rejection resets isMutatingScene safely
    askSpy.mockRejectedValueOnce(new Error('dialog dismissed'));
    await component.scenePrep.deleteScene(inactiveScene, 'TestCamp', onDone, onClearPrep);
    expect(component.scenePrep.isMutatingScene).toBe(false);

    // 5. Confirmed DELETE error resets isMutatingScene and reports error via onDone
    askSpy.mockResolvedValueOnce(true);
    await component.scenePrep.deleteScene(inactiveScene, 'TestCamp', onDone, onClearPrep);
    expect(component.scenePrep.isMutatingScene).toBe(true);
    const delReq = http.expectOne(`${environment.apiBaseUrl}/campaigns/TestCamp/scenes/inactive-1`);
    expect(delReq.request.method).toBe('DELETE');
    delReq.flush({ detail: 'Scene locked' }, { status: 409, statusText: 'Conflict' });
    expect(component.scenePrep.isMutatingScene).toBe(false);
    expect(component.scenePrep.sceneError).toBe('Scene locked');
    expect(onDone).toHaveBeenCalledTimes(2);
  });

  it('places all unplaced combatants visibly in live combat and guards hover token deletion with 2-tap safety (#320)', () => {
    const addTokenSpy = jest.spyOn(wsService, 'sendVttAddToken').mockImplementation(() => {});
    const removeTokenSpy = jest.spyOn(wsService, 'sendVttRemoveToken').mockImplementation(() => {});

    wsService.vttState.set({
      is_active: true,
      grid: { width: 20, height: 20, cell_size: 50 },
      tokens: [{ id: 'p1', name: 'Hero', x: 50, y: 50, size: 1, is_enemy: false, is_hidden: false }],
      fog: { enabled: false, revealed: [] },
    });
    component.combatants = [
      { id: 'p1', name: 'Hero', initiative: 18, hp: 30, max_hp: 30, ac: 16, dex: 14, is_player: true, conditions: [] },
      { id: 'g1', name: 'Goblin', initiative: 12, hp: 7, max_hp: 7, ac: 15, dex: 14, is_player: false, conditions: [] },
    ];

    expect(component.unplacedCombatants.map((c) => c.id)).toEqual(['g1']);
    component.placeAllUnplacedCombatants();

    expect(addTokenSpy).toHaveBeenCalledTimes(1);
    const placedGoblin = wsService.vttState()?.tokens.find((t) => t.id === 'g1');
    expect(placedGoblin).toBeDefined();
    expect(placedGoblin?.is_hidden).toBe(false); // Live combat ignores prep-only spawnEnemiesHidden

    // Direct hover click arms first, removes on second click
    component.removeToken('g1', new MouseEvent('click'));
    expect(component.armedRemoveTokenId).toBe('g1');
    expect(removeTokenSpy).not.toHaveBeenCalled();

    component.removeToken('g1', new MouseEvent('click'));
    expect(component.armedRemoveTokenId).toBeNull();
    expect(removeTokenSpy).toHaveBeenCalledWith('g1');
  });

  it('erases individual freehand drawings by click or drag across Live VTT and Offline Prep with RBAC', () => {
    const authService = TestBed.inject(AuthService);
    const removeAnnSpy = jest.spyOn(wsService, 'sendVttAnnotationRemove').mockReturnValue(true);

    wsService.vttState.set({
      is_active: true,
      grid: { width: 20, height: 20, cell_size: 50 },
      tokens: [],
      fog: { enabled: false, revealed: [] },
      annotations: [
        {
          id: 'ann-dm',
          author_id: 'dm-1',
          color: '#ef4444',
          stroke_width: 3,
          points: [
            { x: 20, y: 20 },
            { x: 80, y: 20 },
          ],
        },
        {
          id: 'ann-p1',
          author_id: 'player-1',
          color: '#38bdf8',
          stroke_width: 3,
          points: [
            { x: 20, y: 100 },
            { x: 80, y: 100 },
          ],
        },
      ],
    });

    const stageEl = document.createElement('div');
    jest.spyOn(stageEl, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 1000,
      height: 1000,
      right: 1000,
      bottom: 1000,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    component.vttStageRef = { nativeElement: stageEl } as any;

    const makePointerEvent = (x: number, y: number): PointerEvent =>
      ({
        button: 0,
        clientX: x,
        clientY: y,
        altKey: false,
        pointerId: 1,
        target: stageEl,
        currentTarget: stageEl,
        preventDefault: jest.fn(),
      }) as unknown as PointerEvent;

    // 1. DM activates erase tool and drags across both strokes -> sends one remove per stroke
    component.role = 'dm';
    component.setTacticalTool('erase');
    component.onStagePointerDown(makePointerEvent(50, 20));
    component.onStagePointerMove(makePointerEvent(50, 22)); // Same stroke -> deduplicated
    component.onStagePointerMove(makePointerEvent(50, 100)); // Second stroke -> erased
    component.onStagePointerUp();

    // Trailing synthetic click right after pointerup must not double-send
    component.removeAnnotation('ann-dm');

    expect(removeAnnSpy).toHaveBeenCalledTimes(2);
    expect(removeAnnSpy).toHaveBeenNthCalledWith(1, 'ann-dm');
    expect(removeAnnSpy).toHaveBeenNthCalledWith(2, 'ann-p1');

    // 2. Player can drag-erase own stroke but cannot erase DM's stroke
    removeAnnSpy.mockClear();
    component.role = 'player';
    authService.currentUser.set({ id: 'player-1', username: 'Hero', role: 'player' } as any);
    component.onStagePointerDown(makePointerEvent(50, 20)); // DM stroke -> ignored
    component.onStagePointerMove(makePointerEvent(50, 100)); // Own stroke -> erased
    component.onStagePointerUp();

    expect(removeAnnSpy).toHaveBeenCalledTimes(1);
    expect(removeAnnSpy).toHaveBeenCalledWith('ann-p1');

    // 3. Offline Scene Prep Mode removes only the targeted annotation locally without WS call
    removeAnnSpy.mockClear();
    component.role = 'dm';
    component.scenePrep.prepScene.set({
      ...MOCK_SCENE,
      annotations: [
        {
          id: 'prep-1',
          color: '#ef4444',
          stroke_width: 3,
          points: [
            { x: 10, y: 10 },
            { x: 60, y: 10 },
          ],
        },
        {
          id: 'prep-2',
          color: '#38bdf8',
          stroke_width: 3,
          points: [
            { x: 10, y: 80 },
            { x: 60, y: 80 },
          ],
        },
      ],
    });
    component.tactical.clearDrafts();
    component.removeAnnotation('prep-1');

    expect(removeAnnSpy).not.toHaveBeenCalled();
    expect(component.scenePrep.prepScene()?.annotations?.map((a) => a.id)).toEqual(['prep-2']);
  });

  it('supports DM Select Party, Shift+Click multi-select, group drag, and Gather Party formation moves', () => {
    const moveBatchSpy = jest.spyOn(wsService, 'sendVttMoveBatch');
    const moveSingleSpy = jest.spyOn(wsService, 'sendVttMove');
    component.role = 'dm';

    wsService.vttState.set({
      is_active: true,
      grid: { width: 20, height: 20, cell_size: 50 },
      fog: { enabled: false, revealed: [] },
      tokens: [
        { id: 'h1', name: 'Kaelen', x: 100, y: 100, size: 1, is_enemy: false },
        { id: 'h2', name: 'Seraphina', x: 150, y: 100, size: 1, is_enemy: false },
        { id: 'h3', name: 'Faelan', x: 100, y: 150, size: 1, is_enemy: false },
        { id: 'e1', name: 'Goblin', x: 500, y: 500, size: 1, is_enemy: true },
      ],
    });

    // 1. Select Party selects all 3 non-enemy tokens and toggles off on second click
    component.toggleSelectParty();
    expect(component.selectedTokens.map((t) => t.id)).toEqual(['h1', 'h2', 'h3']);
    expect(component.areAllPartyTokensSelected).toBe(true);

    // 2. Group drag of h1 by (+100, +50) moves all 3 selected tokens via ONE sendVttMoveBatch call
    const setPosSpy = jest.fn();
    const h1 = wsService.vttState()!.tokens[0];
    component.onDragEnded(
      {
        source: {
          getFreeDragPosition: () => ({ x: 200, y: 150 }),
          setFreeDragPosition: setPosSpy,
        },
      } as any,
      h1
    );

    expect(moveSingleSpy).not.toHaveBeenCalled();
    expect(moveBatchSpy).toHaveBeenCalledTimes(1);
    expect(moveBatchSpy).toHaveBeenCalledWith([
      { token_id: 'h1', x: 200, y: 150 },
      { token_id: 'h2', x: 250, y: 150 },
      { token_id: 'h3', x: 200, y: 200 },
    ]);
    const updatedTokens = wsService.vttState()!.tokens;
    expect(updatedTokens.find((t) => t.id === 'e1')).toMatchObject({ x: 500, y: 500 });

    // 3. Toggle Select Party again clears selection; Shift+Click builds a custom subset
    component.toggleSelectParty();
    expect(component.selectedTokens).toEqual([]);
    component.onTokenClick('h1', { stopPropagation: jest.fn(), shiftKey: false } as any);
    component.onTokenClick('e1', { stopPropagation: jest.fn(), shiftKey: true } as any);
    expect(component.selectedTokens.map((t) => t.id)).toEqual(['h1', 'e1']);

    // 4. Gather Party Mode places selected tokens (or full party when < 2 selected) in formation
    moveBatchSpy.mockClear();
    component.clearTokenSelection();
    component.toggleGatherPartyMode();
    expect(component.gatherPartyMode).toBe(true);
    component.gatherTokensAtCell(10, 10);

    expect(component.gatherPartyMode).toBe(false);
    expect(moveBatchSpy).toHaveBeenCalledTimes(1);
    const batchArg = moveBatchSpy.mock.calls[0][0];
    expect(batchArg.map((m) => m.token_id)).toEqual(['h1', 'h2', 'h3']);
    // 3 tokens in 2x2 formation centered around cell (10, 10) -> cells (10,10), (11,10), (10,11)
    expect(batchArg).toEqual([
      { token_id: 'h1', x: 500, y: 500 },
      { token_id: 'h2', x: 550, y: 500 },
      { token_id: 'h3', x: 500, y: 550 },
    ]);

    // 5. Escape key cancels gatherPartyMode cleanly
    component.toggleGatherPartyMode();
    expect(component.gatherPartyMode).toBe(true);
    component.onEscapeKey();
    expect(component.gatherPartyMode).toBe(false);
  });

  it('shows Fog + Dynamic Lighting conflict warning only to DM when Fog is ON with 0 revealed cells', () => {
    component.role = 'dm';
    wsService.vttState.set({
      is_active: true,
      grid: { width: 20, height: 20, cell_size: 50 },
      dynamic_lighting_enabled: true,
      fog: { enabled: true, revealed: [] },
      tokens: [],
    });
    expect(component.showFogLightingConflictWarning).toBe(true);

    // Hidden for players
    component.role = 'player';
    expect(component.showFogLightingConflictWarning).toBe(false);

    // Hidden for DM once at least one cell is revealed
    component.role = 'dm';
    wsService.vttState.update((s) => (s ? { ...s, fog: { enabled: true, revealed: [0] } } : s));
    expect(component.showFogLightingConflictWarning).toBe(false);

    // Hidden for DM once manual fog is disabled
    wsService.vttState.update((s) => (s ? { ...s, fog: { enabled: false, revealed: [] } } : s));
    expect(component.showFogLightingConflictWarning).toBe(false);
  });

  it('spawns Bestiary monsters (with 2024 edition parity) and Encounter Presets onto Offline Prep without live WS broadcasts', () => {
    const addTokenSpy = jest.spyOn(wsService, 'sendVttAddToken');
    component.role = 'dm';
    component.edition = '2024 Revision (5.5e)';
    component.scenePrep.prepScene.set({
      ...MOCK_SCENE,
      tokens: [],
    });

    component.openMonsterSpawnerModal();
    const searchReq = http.expectOne(
      (r) => r.url === `${environment.apiBaseUrl}/bestiary` && r.params.get('edition') === '2024'
    );
    searchReq.flush([
      {
        id: 'mon-gob',
        name: 'Goblin Boss',
        edition: '2024',
        origin: 'official',
        is_public: true,
        size: 'Small',
        type: 'humanoid',
        alignment: 'NE',
        cr: '1',
        cr_numeric: 1,
        ac: 17,
        hp: 21,
        max_hp: 21,
        speed: '30 ft.',
        senses: 'Darkvision 60 ft.',
        stats: { str: 10, dex: 14, con: 10, int: 10, wis: 8, cha: 10 },
        traits: [],
        actions: [],
      },
    ]);

    component.monsterSpawnQty = 2;
    component.monsterSpawnHidden = true;
    component.spawnBestiaryMonster(component.monsterResults[0]);

    expect(addTokenSpy).not.toHaveBeenCalled();
    const prepTokens = component.scenePrep.prepScene()?.tokens || [];
    expect(prepTokens.length).toBe(2);
    expect(prepTokens[0]).toMatchObject({
      name: 'Goblin Boss',
      is_enemy: true,
      is_hidden: true,
      darkvision_ft: 60,
    });
    expect(prepTokens[1].name).toBe('Goblin Boss #2');

    // Dropping an Encounter Preset spawns its monsters offline too
    component.spawnEncounterPresetTokens({
      preset_id: 'pr-1',
      campaign_name: 'TestCamp',
      name: 'Ambush',
      description: '',
      combatants: [
        { name: 'Dire Wolf', hp: 37, max_hp: 37, ac: 14, dex: 15, initiative: 0, size: 'Large' },
      ],
    });

    expect(addTokenSpy).not.toHaveBeenCalled();
    const afterPreset = component.scenePrep.prepScene()?.tokens || [];
    expect(afterPreset.length).toBe(3);
    expect(afterPreset[2]).toMatchObject({ name: 'Dire Wolf', size: 2, is_enemy: true, is_hidden: true });
    expect(component.showMonsterSpawnerModal).toBe(false);
  });

  it('re-queries Bestiary with 2014 edition parity when switching campaign edition', () => {
    component.role = 'dm';
    component.edition = '2014 Edition (5e)';
    component.scenePrep.prepScene.set({ ...MOCK_SCENE, tokens: [] });

    component.openMonsterSpawnerModal();
    const req2014 = http.expectOne(
      (r) => r.url === `${environment.apiBaseUrl}/bestiary` && r.params.get('edition') === '2014'
    );
    req2014.flush([]);

    component.edition = '2024 Revision (5.5e)';
    component.ngOnChanges({
      edition: {
        currentValue: '2024 Revision (5.5e)',
        previousValue: '2014 Edition (5e)',
        firstChange: false,
        isFirstChange: () => false,
      },
    });
    const req2024 = http.expectOne(
      (r) => r.url === `${environment.apiBaseUrl}/bestiary` && r.params.get('edition') === '2024'
    );
    req2024.flush([]);
    expect(component.showMonsterSpawnerModal).toBe(true);
  });

  it('resets selectedCombatantId after adding a token, removing the combatant, or switching campaigns', () => {
    component.role = 'dm';
    component.combatants = [
      { id: 'c1', name: 'Goblin', hp: 7, max_hp: 7, ac: 15, dex: 14, initiative: 12, conditions: [] },
    ];
    component.scenePrep.prepScene.set({ ...MOCK_SCENE, tokens: [] });

    component.selectedCombatantId = 'c1';
    component.addCombatantToken('c1');
    expect(component.selectedCombatantId).toBe('');
    expect(component.scenePrep.prepScene()?.tokens.length).toBe(1);

    component.selectedCombatantId = 'c1';
    component.combatants = [
      { id: 'c1', name: 'Goblin', hp: 7, max_hp: 7, ac: 15, dex: 14, initiative: 12, conditions: [] },
      { id: 'c2', name: 'Orc', hp: 15, max_hp: 15, ac: 13, dex: 12, initiative: 10, conditions: [] },
    ];
    component.ngOnChanges({
      combatants: {
        currentValue: component.combatants,
        previousValue: [component.combatants[0]],
        firstChange: false,
        isFirstChange: () => false,
      },
    });
    expect(component.selectedCombatantId).toBe('c1');

    component.combatants = [];
    component.ngOnChanges({
      combatants: {
        currentValue: [],
        previousValue: [{ id: 'c1' }],
        firstChange: false,
        isFirstChange: () => false,
      },
    });
    expect(component.selectedCombatantId).toBe('');

    component.selectedCombatantId = 'c1';
    component.campaignName = 'Other Campaign';
    component.ngOnChanges({
      campaignName: {
        currentValue: 'Other Campaign',
        previousValue: 'TestCamp',
        firstChange: false,
        isFirstChange: () => false,
      },
    });
    expect(component.selectedCombatantId).toBe('');

    const fx = TestBed.createComponent(VttGridComponent);
    fx.componentInstance.role = 'dm';
    fx.componentInstance.combatants = [
      { id: 'c1', name: 'Goblin', hp: 7, max_hp: 7, ac: 15, dex: 14, initiative: 12, conditions: [] },
    ];
    fx.componentInstance.scenePrep.prepScene.set({ ...MOCK_SCENE, tokens: [] });
    fx.detectChanges();
    const host = fx.nativeElement as HTMLElement;
    const addTokenBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => (b.textContent || '').trim() === '+ Token'
    ) as HTMLButtonElement | undefined;
    expect(addTokenBtn?.disabled).toBe(true);
    fx.destroy();
  });

  it('collapses DM lighting & walls controls in live play behind a toggle, while keeping them open in prep mode and for players', () => {
    wsService.vttState.set({
      is_active: true,
      grid: { width: 20, height: 20, cell_size: 50 },
      tokens: [{ id: 'p1', name: 'Hero', x: 50, y: 50, size: 1, is_enemy: false, is_hidden: false }],
      fog: { enabled: false, revealed: [] },
      dynamic_lighting_enabled: false,
      walls: [],
    });

    const fx = TestBed.createComponent(VttGridComponent);
    fx.componentInstance.role = 'dm';
    fx.componentInstance.campaignName = 'TestCamp';
    fx.detectChanges();

    const host = fx.nativeElement as HTMLElement;
    expect(fx.componentInstance.lightingControlsExpanded).toBe(false);
    expect(host.querySelector('app-vtt-lighting-toolbar')).toBeNull();

    const toggleBtn = host.querySelector('[data-testid="vtt-lighting-panel-toggle"]') as HTMLButtonElement;
    expect(toggleBtn).not.toBeNull();
    toggleBtn.click();
    fx.detectChanges();

    expect(fx.componentInstance.lightingControlsExpanded).toBe(true);
    expect(host.querySelector('app-vtt-lighting-toolbar')).not.toBeNull();

    // Collapsing while a wall/door lighting tool is active clears the tool and closes the panel
    fx.componentInstance.setLightingTool('wall');
    fx.detectChanges();
    toggleBtn.click();
    fx.detectChanges();
    expect(fx.componentInstance.tactical.lightingTool).toBe('none');
    expect(fx.componentInstance.lightingControlsExpanded).toBe(false);
    expect(host.querySelector('app-vtt-lighting-toolbar')).toBeNull();

    // Prep mode keeps lighting toolbar open without needing the live toggle
    fx.componentInstance.showLightingControls = false;
    fx.componentInstance.scenePrep.prepScene.set({ ...MOCK_SCENE, tokens: [] });
    fx.detectChanges();
    expect(fx.componentInstance.lightingControlsExpanded).toBe(true);
    expect(host.querySelector('[data-testid="vtt-lighting-panel-toggle"]')).toBeNull();
    expect(host.querySelector('app-vtt-lighting-toolbar')).not.toBeNull();

    // Player role keeps carry-light preset visible without the DM lighting toggle
    fx.componentInstance.scenePrep.prepScene.set(null);
    fx.componentInstance.role = 'player';
    fx.componentInstance.characterName = 'Hero';
    fx.detectChanges();
    expect(fx.componentInstance.lightingControlsExpanded).toBe(true);
    expect(host.querySelector('app-vtt-lighting-toolbar')).not.toBeNull();
    fx.destroy();
  });

  it('requires 2-tap confirmation on the selected-token bar delete button before removing a token', () => {
    const removeSpy = jest.spyOn(wsService, 'sendVttRemoveToken').mockImplementation(() => {});
    wsService.vttState.set({
      is_active: true,
      grid: { width: 20, height: 20, cell_size: 50 },
      tokens: [{ id: 'g1', name: 'Goblin', x: 50, y: 50, size: 1, is_enemy: true, is_hidden: false }],
      fog: { enabled: false, revealed: [] },
    });

    const fx = TestBed.createComponent(VttGridComponent);
    fx.componentInstance.role = 'dm';
    fx.componentInstance.campaignName = 'TestCamp';
    fx.componentInstance.selectToken('g1');
    fx.detectChanges();

    const host = fx.nativeElement as HTMLElement;
    const delBtn = host.querySelector('[data-testid="vtt-selected-token-delete-btn"]') as HTMLButtonElement;
    expect(delBtn).not.toBeNull();
    expect(delBtn.textContent).toContain('Remove');

    delBtn.click();
    fx.detectChanges();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(delBtn.textContent).toContain('Confirm Remove');

    delBtn.click();
    fx.detectChanges();
    expect(removeSpy).toHaveBeenCalledWith('g1');
    fx.destroy();
  });
});
