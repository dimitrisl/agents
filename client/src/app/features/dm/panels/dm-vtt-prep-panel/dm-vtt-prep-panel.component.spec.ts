import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { environment } from '../../../../../environments/environment';
import { ForgeConfirmService } from '../../../../shared/ui';
import { VTTScene } from '../../../../core/models/vtt.model';
import { DmVttPrepPanelComponent } from './dm-vtt-prep-panel.component';

describe('DmVttPrepPanelComponent', () => {
  let fixture: ComponentFixture<DmVttPrepPanelComponent>;
  let component: DmVttPrepPanelComponent;
  let http: HttpTestingController;
  let confirmService: ForgeConfirmService;

  const MOCK_SCENE_ACTIVE: VTTScene = {
    scene_id: 'sc-active',
    campaign_name: 'Obsidian Keep',
    name: 'Tavern',
    dm_notes: '',
    order: 0,
    is_active_scene: true,
    grid: { width: 20, height: 20, cell_size: 50 },
    tokens: [{ id: 'p1', name: 'Aelar', x: 50, y: 50, size: 1, is_enemy: false, is_hidden: false }],
    fog: { enabled: false, revealed: [] },
  };

  const MOCK_SCENE_PREP: VTTScene = {
    scene_id: 'sc-prep',
    campaign_name: 'Obsidian Keep',
    name: 'Goblin Ambush',
    dm_notes: '',
    order: 1,
    is_active_scene: false,
    grid: { width: 30, height: 30, cell_size: 50 },
    tokens: [
      { id: 'p1', name: 'Aelar', x: 50, y: 50, size: 1, is_enemy: false, is_hidden: false },
      { id: 'e1', name: 'Goblin', x: 200, y: 200, size: 1, is_enemy: true, is_hidden: true },
    ],
    fog: { enabled: false, revealed: [] },
    dynamic_lighting_enabled: true,
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [DmVttPrepPanelComponent],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    }).compileComponents();

    fixture = TestBed.createComponent(DmVttPrepPanelComponent);
    component = fixture.componentInstance;
    http = TestBed.inject(HttpTestingController);
    confirmService = TestBed.inject(ForgeConfirmService);

    component.campaignName = 'Obsidian Keep';
    component.edition = '2024 Revision (5.5e)';
    component.partyMembers = [
      {
        char_id: 'char-1',
        name: 'Seraphina',
        hp_current: 28,
        hp_max: 28,
        ac: 16,
        class: 'Cleric',
        level: 4,
      } as any,
    ];
  });

  afterEach(() => {
    http.verify();
    jest.restoreAllMocks();
  });

  it('loads pre-loaded map library and scenes on init and merges party members into prepCombatants', () => {
    fixture.detectChanges();

    const assetsReq = http.expectOne(
      `${environment.apiBaseUrl}/campaigns/Obsidian%20Keep/assets?kind=map`
    );
    assetsReq.flush([
      {
        filename: 'abc123.png',
        original_name: 'Goblin Cavern.png',
        campaign_name: 'Obsidian Keep',
        kind: 'map',
        created_at: '2026-12-19T00:00:00Z',
        url: '/api/v1/campaigns/Obsidian%20Keep/assets/abc123.png',
      },
    ]);

    const scenesReq = http.expectOne(`${environment.apiBaseUrl}/campaigns/Obsidian%20Keep/scenes`);
    scenesReq.flush([MOCK_SCENE_ACTIVE, MOCK_SCENE_PREP]);

    // Authenticated thumbnail blob fetch for the map asset
    const blobReq = http.expectOne(
      `${environment.apiBaseUrl}/campaigns/Obsidian%20Keep/assets/abc123.png`
    );
    blobReq.flush(new Blob(['png'], { type: 'image/png' }));

    expect(component.mapAssets.length).toBe(1);
    expect(component.scenes.length).toBe(2);
    expect(component.countPartyTokens(MOCK_SCENE_PREP)).toBe(1);
    expect(component.countEnemyTokens(MOCK_SCENE_PREP)).toBe(1);
    expect(component.prepCombatants.map((c) => c.name)).toContain('Seraphina');
  });

  it('creates an offline scene from a pre-loaded map and opens it in Offline Prep Mode', () => {
    fixture.detectChanges();
    http.expectOne(`${environment.apiBaseUrl}/campaigns/Obsidian%20Keep/assets?kind=map`).flush([]);
    http.expectOne(`${environment.apiBaseUrl}/campaigns/Obsidian%20Keep/scenes`).flush([MOCK_SCENE_ACTIVE]);

    component.createSceneFromMap({
      filename: 'cavern.jpg',
      original_name: 'Spider Lair.jpg',
      campaign_name: 'Obsidian Keep',
      kind: 'map',
      created_at: '2026-12-19T00:00:00Z',
      url: '/api/v1/campaigns/Obsidian%20Keep/assets/cavern.jpg',
    });

    const postReq = http.expectOne(`${environment.apiBaseUrl}/campaigns/Obsidian%20Keep/scenes`);
    expect(postReq.request.method).toBe('POST');
    expect(postReq.request.body).toMatchObject({
      name: 'Spider Lair',
      background_image_url: '/api/v1/campaigns/Obsidian%20Keep/assets/cavern.jpg',
    });

    const createdScene: VTTScene = {
      ...MOCK_SCENE_PREP,
      scene_id: 'sc-new',
      name: 'Spider Lair',
    };
    postReq.flush(createdScene);

    expect(component.activePrepSceneId).toBe('sc-new');
    expect(component.scenes.some((s) => s.scene_id === 'sc-new')).toBe(true);
  });

  it('activates a prepared scene and emits launchLiveScene', () => {
    fixture.detectChanges();
    http.expectOne(`${environment.apiBaseUrl}/campaigns/Obsidian%20Keep/assets?kind=map`).flush([]);
    http.expectOne(`${environment.apiBaseUrl}/campaigns/Obsidian%20Keep/scenes`).flush([
      MOCK_SCENE_ACTIVE,
      MOCK_SCENE_PREP,
    ]);

    const launchSpy = jest.spyOn(component.launchLiveScene, 'emit');
    component.launchSceneToLive(MOCK_SCENE_PREP);

    const actReq = http.expectOne(
      `${environment.apiBaseUrl}/campaigns/Obsidian%20Keep/scenes/sc-prep/activate`
    );
    expect(actReq.request.method).toBe('POST');
    actReq.flush({ status: 'ok' });

    // Reloads scenes after activation
    http.expectOne(`${environment.apiBaseUrl}/campaigns/Obsidian%20Keep/scenes`).flush([
      { ...MOCK_SCENE_ACTIVE, is_active_scene: false },
      { ...MOCK_SCENE_PREP, is_active_scene: true },
    ]);

    expect(launchSpy).toHaveBeenCalledWith(MOCK_SCENE_PREP);
  });

  it('deletes a map asset after DM confirmation', async () => {
    fixture.detectChanges();
    const asset = {
      filename: 'oldmap.png',
      original_name: 'Old Map.png',
      campaign_name: 'Obsidian Keep',
      kind: 'map',
      created_at: '2026-12-19T00:00:00Z',
      url: '/api/v1/campaigns/Obsidian%20Keep/assets/oldmap.png',
    };
    http.expectOne(`${environment.apiBaseUrl}/campaigns/Obsidian%20Keep/assets?kind=map`).flush([asset]);
    http.expectOne(`${environment.apiBaseUrl}/campaigns/Obsidian%20Keep/scenes`).flush([]);
    http.expectOne(`${environment.apiBaseUrl}/campaigns/Obsidian%20Keep/assets/oldmap.png`).flush(
      new Blob(['png'], { type: 'image/png' })
    );

    jest.spyOn(confirmService, 'ask').mockResolvedValueOnce(true);
    await component.deleteMapAsset(asset);

    const delReq = http.expectOne(
      `${environment.apiBaseUrl}/campaigns/Obsidian%20Keep/assets/oldmap.png`
    );
    expect(delReq.request.method).toBe('DELETE');
    delReq.flush({ status: 'deleted', filename: 'oldmap.png' });

    expect(component.mapAssets).toEqual([]);
  });
});
