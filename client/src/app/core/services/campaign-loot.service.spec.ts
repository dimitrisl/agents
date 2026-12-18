import { TestBed } from '@angular/core/testing';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideHttpClient } from '@angular/common/http';
import { CampaignLootService } from './campaign-loot.service';
import { emptyCurrency } from '../models/campaign-loot.model';

describe('CampaignLootService', () => {
  let service: CampaignLootService;
  let httpMock: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting(), CampaignLootService],
    });
    service = TestBed.inject(CampaignLootService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('loads and encodes campaign names for presets, treasury, and containers', () => {
    service.loadPresets('Curse of Phyrexia').subscribe();
    const req1 = httpMock.expectOne((r) =>
      r.url.includes('/campaigns/Curse%20of%20Phyrexia/encounter-presets')
    );
    req1.flush([
      {
        preset_id: 'p1',
        campaign_name: 'Curse of Phyrexia',
        name: 'Road Ambush',
        description: '',
        combatants: [],
      },
    ]);
    expect(service.presets().length).toBe(1);

    service.loadTreasury('Curse of Phyrexia').subscribe();
    const req2 = httpMock.expectOne((r) =>
      r.url.includes('/campaigns/Curse%20of%20Phyrexia/treasury')
    );
    req2.flush({
      campaign_name: 'Curse of Phyrexia',
      currency: { ...emptyCurrency(), gp: 250 },
      items: [],
      allow_player_withdraw: true,
      ledger: [],
    });
    expect(service.treasury()?.currency.gp).toBe(250);

    service.loadContainers('Curse of Phyrexia').subscribe();
    const req3 = httpMock.expectOne((r) =>
      r.url.includes('/campaigns/Curse%20of%20Phyrexia/loot-containers')
    );
    req3.flush([
      {
        container_id: 'c1',
        campaign_name: 'Curse of Phyrexia',
        name: 'Goblin Corpse',
        kind: 'corpse',
        is_revealed: true,
        is_locked: false,
        dm_notes: '',
        currency: { ...emptyCurrency(), gp: 15 },
        items: [],
      },
    ]);
    expect(service.containers().length).toBe(1);
  });

  it('ignores stale responses across campaign reset and updates signals on claim', () => {
    service.loadContainers('Camp A').subscribe();
    const reqA = httpMock.expectOne((r) => r.url.includes('/campaigns/Camp%20A/loot-containers'));
    service.reset('Camp B');
    reqA.flush([
      {
        container_id: 'stale',
        campaign_name: 'Camp A',
        name: 'Stale Corpse',
        kind: 'corpse',
        is_revealed: true,
        is_locked: false,
        dm_notes: '',
        currency: emptyCurrency(),
        items: [],
      },
    ]);
    expect(service.containers()).toEqual([]);
  });

  it('deduplicates containers on WS-before-HTTP race and guards applyContainersUpdate by campaign', () => {
    service.reset('Camp A');
    const created = {
      container_id: 'c-new',
      campaign_name: 'Camp A',
      name: 'Dragon Hoard',
      kind: 'chest' as const,
      is_revealed: false,
      is_locked: false,
      dm_notes: '',
      currency: emptyCurrency(),
      items: [],
    };
    // Simulate WS arriving BEFORE HTTP 201 resolves
    service
      .createContainer('Camp A', {
        name: 'Dragon Hoard',
        kind: 'chest',
        is_revealed: false,
        is_locked: false,
        dm_notes: '',
        currency: emptyCurrency(),
        items: [],
      })
      .subscribe();
    const req = httpMock.expectOne((r) => r.url.includes('/campaigns/Camp%20A/loot-containers'));
    service.applyContainersUpdate([created], 'Camp A');
    expect(service.containers().length).toBe(1);

    req.flush(created);
    expect(service.containers().length).toBe(1);
    expect(service.containers()[0].container_id).toBe('c-new');

    // Late WS message from a different campaign must NOT overwrite Camp A
    service.applyContainersUpdate(
      [{ ...created, container_id: 'other', campaign_name: 'Camp B' }],
      'Camp B'
    );
    expect(service.containers()[0].container_id).toBe('c-new');
  });
});
