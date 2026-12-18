import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { environment } from '../../../environments/environment';
import { CompanionService } from './companion.service';
import { CharacterSchema, Companion, CompanionCatalogResponse } from '../models/character.model';

describe('CompanionService', () => {
  let service: CompanionService;
  let httpMock: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [CompanionService, provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(CompanionService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('fetches MongoDB Sidekick & Companion catalog and updates reactive signals', () => {
    const hero = {
      char_name: 'Kaelen',
      char_class: 'Ranger',
      subclass: 'Beast Master',
      char_level: 5,
      dnd_edition: '2024 Revision (5.5e)',
      stats: { STR: 12, DEX: 16, CON: 14, INT: 10, WIS: 16, CHA: 10 },
    } as CharacterSchema;

    const mockCatalog: CompanionCatalogResponse = {
      edition: '2024 Revision (5.5e)',
      official_sidekicks: [
        {
          id: 'sidekick_warrior_2024',
          sidekick_class: 'warrior',
          edition: '2024 Revision (5.5e)',
          name: 'Warrior Sidekick',
          summary: 'Martial sidekick.',
          roles: ['attacker', 'defender'],
          default_role: 'attacker',
          asi_levels: [4, 8, 12, 14, 16, 19],
          features: [],
        },
      ],
      companion_templates: [],
    };

    let result: CompanionCatalogResponse | undefined;
    service.fetchCatalog(hero).subscribe((res) => (result = res));
    expect(service.catalogLoading()).toBe(true);

    const req = httpMock.expectOne((r) => r.url === `${environment.apiBaseUrl}/companions/catalog`);
    expect(req.request.method).toBe('GET');
    expect(req.request.params.get('edition')).toBe('2024 Revision (5.5e)');
    expect(req.request.params.get('char_class')).toBe('Ranger');
    expect(req.request.params.get('subclass')).toBe('Beast Master');
    req.flush(mockCatalog);

    expect(result?.official_sidekicks.length).toBe(1);
    expect(service.sidekickCatalog().length).toBe(1);
    expect(service.catalogLoading()).toBe(false);
  });

  it('supports CRUD endpoints on /api/v1/companions', () => {
    const sk: Companion = {
      id: 'sk-1',
      name: 'Grog',
      kind: 'sidekick',
      sidekick_class: 'warrior',
      sidekick_subclass: 'attacker',
      sidekick_level: 5,
      cr: '5',
      creature_type: 'Giant',
      ac: 14,
      hp_current: 120,
      hp_max: 120,
      speed: '40 ft.',
      stats: { STR: 21, DEX: 8, CON: 19, INT: 5, WIS: 9, CHA: 6 },
      attacks: [],
      traits: [],
      is_active: true,
    };

    service.createCompanion({ ...sk, char_id: 'c1' }).subscribe((res) => {
      expect(res.name).toBe('Grog');
    });
    const postReq = httpMock.expectOne(`${environment.apiBaseUrl}/companions`);
    expect(postReq.request.method).toBe('POST');
    postReq.flush(sk);

    service.updateCompanion('sk-1', { hp_current: 90, expected_version: 1 }).subscribe((res) => {
      expect(res.hp_current).toBe(90);
    });
    const patchReq = httpMock.expectOne(`${environment.apiBaseUrl}/companions/sk-1`);
    expect(patchReq.request.method).toBe('PATCH');
    patchReq.flush({ ...sk, hp_current: 90, version: 2 });

    service.deleteCompanion('sk-1').subscribe((res) => {
      expect(res.success).toBe(true);
    });
    const delReq = httpMock.expectOne(`${environment.apiBaseUrl}/companions/sk-1`);
    expect(delReq.request.method).toBe('DELETE');
    delReq.flush({ success: true });
  });
});
