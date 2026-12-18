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
    conditions: [],
    equipment: [{ name: 'Longsword', equipped: true }],
    currency: { gp: 25, sp: 0, cp: 0 },
    version: 3,
  };

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('currentUser', JSON.stringify({ id: 'user-1', username: 'Alice' }));
    localStorage.setItem('phyrexian_forge_active_edition', '2024 Revision (5.5e)');
    TestBed.configureTestingModule({
      providers: [CharacterStateService, provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(CharacterStateService);
    http = TestBed.inject(HttpTestingController);
    service.upsertCharacter(HERO_V1);
    service.activeCharacter.set(HERO_V1);
  });

  afterEach(() => {
    http.verify();
    localStorage.clear();
  });

  it('queues only changed safe player fields scoped to ownerId and clears on reset()', () => {
    const edited: any = {
      ...HERO_V1,
      hp_current: 18,
      hp_temp: 5,
      char_level: 20, // DM/level-controlled field must NOT be queued
      dm_level_up_unlocked: true,
    };

    expect(service.queueOfflineMutation(edited, 3)).toBe('queued');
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

  it('preserves another account\'s pending outbox entries when this owner writes', () => {
    const other = {
      char_id: 'other-hero',
      char_name: 'Other',
      ownerId: 'user-2',
      baseVersion: 1,
      queuedAt: new Date().toISOString(),
      patch: { hp_current: 3 },
    };
    localStorage.setItem('phyrexian_forge_offline_outbox', JSON.stringify([other]));

    expect(service.queueOfflineMutation({ ...HERO_V1, hp_current: 11 }, 3)).toBe('queued');
    expect(service.pendingOfflineCount()).toBe(1);

    const stored = JSON.parse(localStorage.getItem('phyrexian_forge_offline_outbox') || '[]');
    expect(stored.length).toBe(2);
    expect(stored.some((e: any) => e.ownerId === 'user-2' && e.char_id === 'other-hero')).toBe(true);
    expect(stored.some((e: any) => e.ownerId === 'user-1' && e.char_id === 'hero-1')).toBe(true);
  });

  it('returns unsupported without queuing when only non-allowlisted fields change offline', () => {
    const equipmentEdited: any = {
      ...HERO_V1,
      conditions: ['Poisoned'],
      currency: { gp: 999, sp: 0, cp: 0 },
    };
    service.activeCharacter.set(equipmentEdited);

    expect(service.queueOfflineMutation(equipmentEdited, 3)).toBe('unsupported');
    expect(service.pendingOfflineCount()).toBe(0);
    // Restores the cached activeCharacter instead of leaving an unsaved ghost edit
    expect(service.activeCharacter()?.conditions).toEqual([]);
    expect((service.activeCharacter()?.currency as any)?.gp).toBe(25);
  });

  it('replays queued mutations cleanly on flushOfflineOutbox() and deduplicates concurrent calls', () => {
    expect(service.queueOfflineMutation({ ...HERO_V1, hp_current: 24 }, 3)).toBe('queued');

    let r1: any;
    let r2: any;
    service.flushOfflineOutbox().subscribe((r) => (r1 = r));
    service.flushOfflineOutbox().subscribe((r) => (r2 = r));

    const put = http.expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'));
    expect(put.request.body.hp_current).toBe(24);
    expect(put.request.body.version).toBe(3);
    put.flush({ ...HERO_V1, hp_current: 24, version: 4 });

    expect(r1).toEqual({ flushed: 1, conflict: null, failed: 0, discarded: 0 });
    expect(r2).toEqual({ flushed: 1, conflict: null, failed: 0, discarded: 0 });
    expect(service.pendingOfflineCount()).toBe(0);
    expect(service.activeCharacter()?.version).toBe(4);
  });

  it('cold-start ensureLoaded() replays pending outbox before GET /characters', () => {
    service.queueOfflineMutation({ ...HERO_V1, hp_current: 19 }, 3);
    // Simulate cold start after F5 reload (empty in-memory signals, snapshot + outbox in localStorage)
    service.characters.set([]);
    service.activeCharacter.set(null);
    service.vaultStatus.set('idle');

    let loadedChars: any;
    service.ensureLoaded().subscribe((c) => (loadedChars = c));

    const put = http.expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'));
    expect(put.request.body.hp_current).toBe(19);
    put.flush({ ...HERO_V1, hp_current: 19, version: 4 });

    const getVault = http.expectOne((r) => r.method === 'GET' && r.url.endsWith('/characters'));
    getVault.flush({ characters: [{ ...HERO_V1, hp_current: 19, version: 4 }], unreadable: [] });

    expect(service.pendingOfflineCount()).toBe(0);
    expect(service.vaultStatus()).toBe('loaded');
    expect(loadedChars?.characters?.[0]?.hp_current ?? service.activeCharacter()?.hp_current).toBe(
      19
    );
  });

  it('cold-start ensureLoaded() hydrates from snapshot on 409 Conflict instead of trapping in idle skeleton', () => {
    service.queueOfflineMutation({ ...HERO_V1, hp_current: 22 }, 3);
    service.characters.set([]);
    service.activeCharacter.set(null);
    service.vaultStatus.set('idle');

    service.ensureLoaded().subscribe();

    http
      .expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'))
      .flush({ detail: 'Version conflict' }, { status: 409, statusText: 'Conflict' });

    const serverHero = { ...HERO_V1, hp_current: 10, version: 5 };
    http
      .expectOne((r) => r.method === 'GET' && r.url.endsWith('/characters/hero-1'))
      .flush(serverHero);

    // Must NOT call GET /characters (which would overwrite queued edits) and must NOT stay in 'idle'
    http.expectNone((r) => r.method === 'GET' && r.url.endsWith('/characters'));
    expect(service.vaultStatus()).toBe('loaded');
    expect(service.isOfflineCached()).toBe(true);
    expect(service.activeCharacter()?.char_id).toBe('hero-1');
    expect(service.activeSyncConflict()?.serverChar.hp_current).toBe(10);
  });

  it('cold-start ensureLoaded() preserves queued edits and hydrates snapshot when flush hits 500', () => {
    service.queueOfflineMutation({ ...HERO_V1, hp_current: 17 }, 3);
    service.characters.set([]);
    service.activeCharacter.set(null);
    service.vaultStatus.set('idle');

    service.ensureLoaded().subscribe();

    http
      .expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'))
      .flush({ detail: 'Server error' }, { status: 500, statusText: 'Server Error' });

    // Must NOT overwrite queued local edits with GET /characters
    http.expectNone((r) => r.method === 'GET' && r.url.endsWith('/characters'));
    expect(service.pendingOfflineCount()).toBe(1);
    expect(service.vaultStatus()).toBe('loaded');
    expect(service.activeCharacter()?.hp_current).toBe(17);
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

  it('handles 409 Conflict, refreshes server state on secondary 409, and supports Keep Local', () => {
    service.queueOfflineMutation({ ...HERO_V1, hp_current: 22 }, 3);

    let flushRes: any;
    service.flushOfflineOutbox().subscribe((r) => (flushRes = r));

    http
      .expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'))
      .flush({ detail: 'Version conflict' }, { status: 409, statusText: 'Conflict' });

    const serverHeroV5 = { ...HERO_V1, hp_current: 10, version: 5 };
    http
      .expectOne((r) => r.method === 'GET' && r.url.endsWith('/characters/hero-1'))
      .flush(serverHeroV5);

    expect(flushRes.conflict).toBeTruthy();
    expect(service.activeSyncConflict()?.serverChar.version).toBe(5);

    // Secondary 409 while resolving -> refetches v6 so user isn't deadlocked
    let errStatus: number | null = null;
    service.resolveSyncConflict('local').subscribe({
      error: (err) => (errStatus = err.status),
    });
    const firstRetry = http.expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'));
    expect(firstRetry.request.body.version).toBe(5);
    firstRetry.flush({ detail: 'Conflict again' }, { status: 409, statusText: 'Conflict' });

    const serverHeroV6 = { ...HERO_V1, hp_current: 8, version: 6 };
    http
      .expectOne((r) => r.method === 'GET' && r.url.endsWith('/characters/hero-1'))
      .flush(serverHeroV6);

    expect(errStatus).toBe(409);
    expect(service.activeSyncConflict()?.serverChar.version).toBe(6);
    expect(service.activeSyncConflict()?.serverChar.hp_current).toBe(8);

    // Retry Keep Local with refreshed v6 -> succeeds cleanly
    let resolved: any;
    service.resolveSyncConflict('local').subscribe((r) => (resolved = r));
    const secondRetry = http.expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'));
    expect(secondRetry.request.body.hp_current).toBe(22);
    expect(secondRetry.request.body.version).toBe(6);
    secondRetry.flush({ ...serverHeroV6, hp_current: 22, version: 7 });

    expect(resolved.version).toBe(7);
    expect(service.activeSyncConflict()).toBeNull();
    expect(service.pendingOfflineCount()).toBe(0);
  });

  it('supports Accept Server (resolveSyncConflict("server")) and clears outbox', () => {
    service.queueOfflineMutation({ ...HERO_V1, hp_current: 22 }, 3);
    service.flushOfflineOutbox().subscribe();

    http
      .expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'))
      .flush({ detail: 'Version conflict' }, { status: 409, statusText: 'Conflict' });

    const serverHero = { ...HERO_V1, hp_current: 9, version: 5 };
    http
      .expectOne((r) => r.method === 'GET' && r.url.endsWith('/characters/hero-1'))
      .flush(serverHero);

    let resolved: any;
    service.resolveSyncConflict('server').subscribe((r) => (resolved = r));

    expect(resolved.hp_current).toBe(9);
    expect(resolved.version).toBe(5);
    expect(service.activeCharacter()?.hp_current).toBe(9);
    expect(service.activeSyncConflict()).toBeNull();
    expect(service.pendingOfflineCount()).toBe(0);
  });

  it('clears outbox on 401 auth failure during flush', () => {
    service.queueOfflineMutation({ ...HERO_V1, hp_current: 20 }, 3);
    service.flushOfflineOutbox().subscribe();

    http
      .expectOne((r) => r.method === 'PUT' && r.url.endsWith('/characters/hero-1'))
      .flush({ detail: 'Unauthorized' }, { status: 401, statusText: 'Unauthorized' });

    expect(service.pendingOfflineCount()).toBe(0);
  });
});
