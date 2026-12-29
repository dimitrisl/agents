import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { environment } from '../../../environments/environment';
import { MapStudioComponent } from './map-studio.component';

describe('MapStudioComponent', () => {
  let fixture: ComponentFixture<MapStudioComponent>;
  let component: MapStudioComponent;
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [MapStudioComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([])],
    }).compileComponents();

    fixture = TestBed.createComponent(MapStudioComponent);
    component = fixture.componentInstance;
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
    jest.restoreAllMocks();
  });

  it('loads personal maps on init and selects the first map', () => {
    fixture.detectChanges();
    const req = http.expectOne(`${environment.apiBaseUrl}/maps`);
    req.flush([
      {
        map_id: 'map_1',
        owner_id: 'u1',
        name: 'Obsidian Crypt',
        width: 20,
        height: 16,
        cell_size: 50,
        theme: 'dungeon',
        base_image_url: '',
        tiles: { '1,1': 'stone' },
        walls: [],
        lights: [],
        props: [],
        notes: '',
      },
    ]);

    expect(component.maps.length).toBe(1);
    expect(component.activeMap?.name).toBe('Obsidian Crypt');
  });

  it('generates an AI/procedural map layout onto the active canvas and supports undo/redo', () => {
    fixture.detectChanges();
    http.expectOne(`${environment.apiBaseUrl}/maps`).flush([
      {
        map_id: 'map_1',
        owner_id: 'u1',
        name: 'Blank',
        width: 20,
        height: 16,
        cell_size: 50,
        theme: 'dungeon',
        base_image_url: '',
        tiles: {},
        walls: [],
        lights: [],
        props: [],
        notes: '',
      },
    ]);

    component.aiPrompt = 'Underground tavern';
    component.aiTheme = 'tavern';
    component.runAiGenerate();

    const aiReq = http.expectOne(`${environment.apiBaseUrl}/maps/ai-generate`);
    expect(aiReq.request.method).toBe('POST');
    aiReq.flush({
      name: 'Underground Tavern',
      theme: 'tavern',
      width: 20,
      height: 16,
      cell_size: 50,
      tiles: { '2,2': 'wood', '3,2': 'wood' },
      walls: [{ id: 'w1', x1: 100, y1: 100, x2: 200, y2: 100, blocks_light: true, is_door: false, is_open: false }],
      lights: [{ id: 'l1', x: 150, y: 150, bright_ft: 20, dim_ft: 40 }],
      props: [{ id: 'p1', type: 'table', x: 150, y: 150, scale: 1 }],
      source: 'procedural',
      description: 'Multi-room tavern',
    });

    expect(component.activeMap?.name).toBe('Underground Tavern');
    expect(Object.keys(component.activeMap?.tiles || {}).length).toBe(2);
    expect(component.dirty).toBe(true);
    expect(component.canUndo).toBe(true);

    component.undo();
    expect(Object.keys(component.activeMap?.tiles || {}).length).toBe(0);
    expect(component.canRedo).toBe(true);

    component.redo();
    expect(Object.keys(component.activeMap?.tiles || {}).length).toBe(2);
  });

  it('saves edits back to /api/v1/maps/{map_id}', () => {
    fixture.detectChanges();
    http.expectOne(`${environment.apiBaseUrl}/maps`).flush([
      {
        map_id: 'map_1',
        owner_id: 'u1',
        name: 'Keep',
        width: 20,
        height: 16,
        cell_size: 50,
        theme: 'dungeon',
        base_image_url: '',
        tiles: { '0,0': 'stone' },
        walls: [],
        lights: [],
        props: [],
        notes: '',
      },
    ]);

    component.activeMap!.name = 'Keep v2';
    component.dirty = true;
    component.saveActiveMap();

    const putReq = http.expectOne(`${environment.apiBaseUrl}/maps/map_1`);
    expect(putReq.request.method).toBe('PUT');
    expect(putReq.request.body.name).toBe('Keep v2');
    putReq.flush({ ...component.activeMap!, updated_at: '2026-12-19T01:00:00Z' });

    expect(component.dirty).toBe(false);
    expect(component.maps[0].name).toBe('Keep v2');
  });

  it('duplicates a map and selects the copy so it can be renamed and edited immediately', () => {
    fixture.detectChanges();
    const original = {
      map_id: 'map_1',
      owner_id: 'u1',
      name: 'Goblin Sanctum',
      width: 24,
      height: 18,
      cell_size: 50,
      theme: 'dungeon' as const,
      base_image_url: '',
      tiles: { '2,2': 'stone' },
      walls: [],
      lights: [],
      props: [],
      notes: '',
    };
    http.expectOne(`${environment.apiBaseUrl}/maps`).flush([original]);

    component.duplicateMap(original);
    const dupReq = http.expectOne(`${environment.apiBaseUrl}/maps/map_1/duplicate`);
    expect(dupReq.request.method).toBe('POST');
    dupReq.flush({ ...original, map_id: 'map_copy', name: 'Goblin Sanctum (Copy)' });

    expect(component.maps.length).toBe(2);
    expect(component.activeMap?.map_id).toBe('map_copy');
    expect(component.activeMap?.name).toBe('Goblin Sanctum (Copy)');
  });

  it('resets sendingToCampaign when pre-send save fails and preserves dirty flag on in-flight edit', () => {
    fixture.detectChanges();
    http.expectOne(`${environment.apiBaseUrl}/maps`).flush([
      {
        map_id: 'map_1',
        owner_id: 'u1',
        name: 'Keep',
        width: 20,
        height: 16,
        cell_size: 50,
        theme: 'dungeon',
        base_image_url: '',
        tiles: { '0,0': 'stone' },
        walls: [],
        lights: [],
        props: [],
        notes: '',
      },
    ]);

    component.markDirty();
    component.targetCampaignName = 'Studio';
    component.confirmSendToCampaign();
    expect(component.sendingToCampaign).toBe(true);

    const putReq = http.expectOne(`${environment.apiBaseUrl}/maps/map_1`);
    putReq.flush({ detail: 'boom' }, { status: 500, statusText: 'Server Error' });
    expect(component.sendingToCampaign).toBe(false);
    expect(component.dirty).toBe(true);
  });
});
