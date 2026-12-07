import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import type { CharacterSchema } from '../../../core/models/character.model';
import { CharacterStateService } from '../../../core/services/character-state.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { ForgeConfirmService } from '../../../shared/ui';
import { PlayerSaveCoordinatorService } from './player-save-coordinator.service';

describe('PlayerSaveCoordinatorService', () => {
  let service: PlayerSaveCoordinatorService;
  let http: HttpTestingController;
  let activeCharacter: ReturnType<typeof signal<CharacterSchema | null>>;
  let queueOfflineMutation: jest.Mock;
  let upsertCharacter: jest.Mock;
  let toastSpy: { showMessage: jest.Mock };

  beforeEach(() => {
    activeCharacter = signal<CharacterSchema | null>({
      char_id: 'hero-99',
      char_name: 'Lyra',
      char_class: 'Wizard',
      char_level: 5,
      armor_class: 15,
      hp_max: 32,
      hp_current: 30,
      speed: 30,
      proficiency_bonus: 3,
      race: 'Elf',
      background: 'Sage',
      version: 2,
      stats: { STR: 8, DEX: 14, CON: 14, INT: 18, WIS: 12, CHA: 10 },
    });
    queueOfflineMutation = jest.fn().mockReturnValue('queued');
    upsertCharacter = jest.fn();
    toastSpy = { showMessage: jest.fn() };

    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        PlayerSaveCoordinatorService,
        {
          provide: CharacterStateService,
          useValue: {
            activeCharacter,
            isOnline: signal(true),
            upsertCharacter,
            queueOfflineMutation,
          },
        },
        { provide: RollToastService, useValue: toastSpy },
        { provide: ForgeConfirmService, useValue: { ask: jest.fn() } },
      ],
    });
    service = TestBed.inject(PlayerSaveCoordinatorService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
  });

  it('persists immediate character saves and remembers returned server version', () => {
    service.saveCurrentChar(true);
    const req = http.expectOne((r) => r.method === 'PUT' && r.url.includes('/characters/hero-99'));
    expect(req.request.body.version).toBe(2);

    req.flush({ ...activeCharacter()!, version: 3 });
    expect(service.knownVersion(activeCharacter()!)).toBe(3);
    expect(upsertCharacter).toHaveBeenCalled();
    expect(toastSpy.showMessage).toHaveBeenCalledWith('💾 SHEET SAVED', 'Saved changes for Lyra.');
  });

  it('queues offline mutation when PUT fails with network error status 0', () => {
    service.saveCurrentChar(false);
    const req = http.expectOne((r) => r.method === 'PUT' && r.url.includes('/characters/hero-99'));
    req.error(new ProgressEvent('error'), { status: 0, statusText: 'Unknown Error' });

    expect(queueOfflineMutation).toHaveBeenCalled();
    expect(toastSpy.showMessage).toHaveBeenCalledWith(
      '📡 SAVED OFFLINE',
      expect.stringContaining('Queued changes for Lyra')
    );
  });

  it('tracks pending local saves across immediate and debounced writes until settled', () => {
    expect(service.hasPendingSave('hero-99')).toBe(false);

    service.saveCurrentChar(false);
    expect(service.hasPendingSave('hero-99')).toBe(true);

    // Enqueue a newer debounced edit while immediate PUT is still in flight
    service.enqueueDebouncedSave({ ...activeCharacter()!, hp_current: 25 });
    const req1 = http.expectOne((r) => r.method === 'PUT' && r.url.includes('/characters/hero-99'));
    req1.flush({ ...activeCharacter()!, version: 3 });

    // Newer debounced edit is still pending until its own save finishes or is cleared on hero switch
    expect(service.hasPendingSave('hero-99')).toBe(true);
    service.bumpLocalSaveVersion();
    expect(service.hasPendingSave('hero-99')).toBe(false);
  });
});
