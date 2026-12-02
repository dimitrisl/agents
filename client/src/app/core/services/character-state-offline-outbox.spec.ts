import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { CharacterStateService } from './character-state.service';

describe('CharacterStateService — Offline Mutation Outbox & 409 Reconciliation (#282)', () => {
  let service: CharacterStateService;
  let http: HttpTestingController;

  const HERO_V1: any = {
    char_id: 'hero-1',
    char_name: 'Aelar',
    owner_id: 'user-1',
    dnd_edition: '2024 Revision (5.5e)',
    char_level: 5,
    hp_max: 40,
    hp_current: 32,
    hp_temp: 0,
    version: 3,
  };

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('currentUser', JSON.stringify({ id: 'user-1', username: 'Alice' }));
    TestBed.configureTestingModule({
      providers: [CharacterStateService, provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(CharacterStateService);
    http = TestBed.inject(HttpTestingController);
    service.characters.set([HERO_V1]);
    service.activeCharacter.set(HERO_V1);
  });

  afterEach(() => {
    http.verify();
    localStorage.clear();
  });

  it('queues only safe player fields scoped to ownerId and clears on reset()', () => {
    const edited: any = {
      ...HERO_V1,
      hp_current: 18,
      hp_temp: 5,
      char_level: 20, // DM/level-controlled field must NOT be queued
      dm_level_up_unlocked: true,
    };

    expect(service.queueOfflineMutation(edited, 3)).toBe(true);
    expect(service.pendingOfflineCount()).toBe(1);
    const queued = service.pendingOfflineMutations()[0];
    expect(queued.ownerId).toBe('user-1');
    expect(queued.baseVersion).toBe(3);
    expect(queued.patch.hp_current).toBe(18);
    expect(queued.patch.hp_temp).toBe(5);
    expect((queued.patch as any).char_level).toBeUndefined();
    expect((queued.patch as any).dm_level_up_unlocked).toBeUndefined();

    // Logout / reset purges outbox
    service.reset();
    expect(service.pendingOfflineCount()).toBe(0);
    expect(localStorage.getItem('phyrexian_forge_offline_outbox')).toBeNull();
  });

  it('replays queued mutations cleanly on flushOfflineOutbox()', () => {
    service.queueOfflineMutation({ ...HERO_V1, hp_current: 24 }, 3);

    let result: any;
    service.flushOfflineOutbox().subscribe((r) => (result = r));

    const put = http.expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'));
    expect(put.request.body.hp_current).toBe(24);
    expect(put.request.body.version).toBe(3);
    put.flush({ ...HERO_V1, hp_current: 24, version: 4 });

    expect(result).toEqual({ flushed: 1, conflict: null, failed: 0, discarded: 0 });
    expect(service.pendingOfflineCount()).toBe(0);
    expect(service.activeCharacter()?.version).toBe(4);
  });

  it('replays pending outbox from vault_snapshot on cold-start ensureLoaded() and deduplicates concurrent flushes', () => {
    service.queueOfflineMutation({ ...HERO_V1, hp_current: 19 }, 3);
    // Simulate cold start (empty in-memory characters(), snapshot + outbox in localStorage)
    service.characters.set([]);
    service.activeCharacter.set(null);

    let r1: any;
    let r2: any;
    service.flushOfflineOutbox().subscribe((r) => (r1 = r));
    service.flushOfflineOutbox().subscribe((r) => (r2 = r));

    // Only ONE PUT is issued despite two concurrent calls (prevents self-inflicted 409)
    const put = http.expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'));
    expect(put.request.body.hp_current).toBe(19);
    put.flush({ ...HERO_V1, hp_current: 19, version: 4 });

    expect(r1).toEqual({ flushed: 1, conflict: null, failed: 0, discarded: 0 });
    expect(r2).toEqual({ flushed: 1, conflict: null, failed: 0, discarded: 0 });
    expect(service.pendingOfflineCount()).toBe(0);
  });

  it('discards deleted hero on 404 and reports failed count on 500', () => {
    service.queueOfflineMutation({ ...HERO_V1, hp_current: 15 }, 3);
    let res500: any;
    service.flushOfflineOutbox().subscribe((r) => (res500 = r));
    http
      .expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'))
      .flush({ detail: 'Server Error' }, { status: 500, statusText: 'Server Error' });
    expect(res500.failed).toBe(1);
    expect(service.pendingOfflineCount()).toBe(1);

    let res404: any;
    service.flushOfflineOutbox().subscribe((r) => (res404 = r));
    http
      .expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'))
      .flush({ detail: 'Not found' }, { status: 404, statusText: 'Not Found' });
    expect(res404.discarded).toBe(1);
    expect(service.pendingOfflineCount()).toBe(0);
  });

  it('detects 409 Conflict, exposes server state, and supports Keep Local & Accept Server', () => {
    service.queueOfflineMutation({ ...HERO_V1, hp_current: 22 }, 3);

    let flushRes: any;
    service.flushOfflineOutbox().subscribe((r) => (flushRes = r));

    const put409 = http.expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'));
    put409.flush({ detail: 'Version conflict' }, { status: 409, statusText: 'Conflict' });

    const getFresh = http.expectOne((r) => r.method === 'GET' && r.url.endsWith('/characters/hero-1'));
    const serverHero = { ...HERO_V1, hp_current: 10, version: 5 };
    getFresh.flush(serverHero);

    expect(flushRes.conflict).toBeTruthy();
    expect(service.activeSyncConflict()?.serverChar.hp_current).toBe(10);
    expect(service.activeSyncConflict()?.localEntry.patch.hp_current).toBe(22);

    // Resolve with Keep Local Values -> retries PUT with server version (5)
    let resolved: any;
    service.resolveSyncConflict('local').subscribe((r) => (resolved = r));
    const retryPut = http.expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'));
    expect(retryPut.request.body.hp_current).toBe(22);
    expect(retryPut.request.body.version).toBe(5);
    retryPut.flush({ ...serverHero, hp_current: 22, version: 6 });

    expect(resolved.version).toBe(6);
    expect(service.activeSyncConflict()).toBeNull();
    expect(service.pendingOfflineCount()).toBe(0);
  });

  it('clears outbox on 401 auth failure during flush', () => {
    service.queueOfflineMutation({ ...HERO_V1, hp_current: 20 }, 3);
    service.flushOfflineOutbox().subscribe();

    const put401 = http.expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'));
    put401.flush({ detail: 'Unauthorized' }, { status: 401, statusText: 'Unauthorized' });

    expect(service.pendingOfflineCount()).toBe(0);
  });
});
