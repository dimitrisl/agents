import { TestBed } from '@angular/core/testing';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideHttpClient } from '@angular/common/http';
import { ChronicleService } from './chronicle.service';

describe('ChronicleService', () => {
  let service: ChronicleService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [ChronicleService, provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(ChronicleService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
  });

  it('loads and resets chronicle signals cleanly across campaign switches', () => {
    service.loadQuests('Curse of Strahd').subscribe();
    const req = http.expectOne((r) => r.url.endsWith('/campaigns/Curse%20of%20Strahd/chronicle/quests'));
    req.flush([
      {
        quest_id: 'q1',
        campaign_name: 'Curse of Strahd',
        title: 'Escort Ireena',
        status: 'active',
        summary: 'To Vallaki',
        objectives: [],
        is_revealed: true,
      },
    ]);

    expect(service.quests().length).toBe(1);
    expect(service.activeCampaign()).toBe('Curse of Strahd');

    service.reset(null);
    expect(service.quests()).toEqual([]);
    expect(service.sessions()).toEqual([]);
    expect(service.entities()).toEqual([]);
    expect(service.notes()).toEqual([]);
    expect(service.activeCampaign()).toBeNull();
  });

  it('ignores stale in-flight responses after reset()', () => {
    service.loadNotes('Campaign A').subscribe();
    const staleReq = http.expectOne((r) => r.url.endsWith('/campaigns/Campaign%20A/chronicle/notes'));

    service.reset('Campaign B');
    staleReq.flush([
      {
        note_id: 'n1',
        campaign_name: 'Campaign A',
        title: 'Stale',
        content: 'Should be ignored',
        category: 'note',
        pinned: false,
        author_user_id: 'u1',
        author_username: 'Alice',
      },
    ]);

    expect(service.notes()).toEqual([]);
    expect(service.activeCampaign()).toBe('Campaign B');
  });

  it('encodes campaign names on entity reveal toggle', () => {
    service.loadEntities('Dark Sun').subscribe();
    http.expectOne((r) => r.url.endsWith('/campaigns/Dark%20Sun/entities')).flush([
      { id: 'e1', campaign_name: 'Dark Sun', name: 'Tyr', type: 'location', content: 'City', tags: [], is_revealed: false },
    ]);

    service.toggleEntityReveal('Dark Sun', 'e1', true).subscribe();
    const patch = http.expectOne((r) =>
      r.method === 'PATCH' && r.url.endsWith('/campaigns/Dark%20Sun/chronicle/entities/e1/reveal')
    );
    expect(patch.request.body).toEqual({ is_revealed: true });
    patch.flush({
      id: 'e1',
      campaign_name: 'Dark Sun',
      name: 'Tyr',
      type: 'location',
      content: 'City',
      tags: [],
      is_revealed: true,
    });

    expect(service.entities()[0].is_revealed).toBe(true);
  });
});
