import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import type { CharacterSchema } from '../../../core/models/character.model';
import { CharacterImportService } from '../../../core/services/character-import.service';
import { CharacterStateService } from '../../../core/services/character-state.service';
import { CompanionService } from '../../../core/services/companion.service';
import { DiceService } from '../../../core/services/dice.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { ForgeConfirmService } from '../../../shared/ui';
import { environment } from '../../../../environments/environment';
import { PlayerRestLevelService } from './player-rest-level.service';
import { PlayerSaveCoordinatorService } from './player-save-coordinator.service';

describe('PlayerRestLevelService — Validation Race & Normalization', () => {
  let service: PlayerRestLevelService;
  let http: HttpTestingController;
  let activeCharacter: ReturnType<typeof signal<CharacterSchema | null>>;
  let toastSpy: { showMessage: jest.Mock };

  const heroA = {
    char_id: 'hero-a',
    char_name: 'Ulad Bhor',
    char_class: 'Ranger',
    char_level: 11,
    dnd_edition: '2014 Edition',
    stats: { STR: 12, DEX: 18, CON: 14, INT: 10, WIS: 16, CHA: 10 },
  } as CharacterSchema;

  const heroB = {
    char_id: 'hero-b',
    char_name: 'Kaelen',
    char_class: 'Fighter',
    char_level: 15,
    dnd_edition: '2024 Revision (5.5e)',
    stats: { STR: 20, DEX: 14, CON: 16, INT: 10, WIS: 10, CHA: 10 },
  } as CharacterSchema;

  beforeEach(() => {
    activeCharacter = signal<CharacterSchema | null>(heroA);
    toastSpy = { showMessage: jest.fn() };

    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        PlayerRestLevelService,
        {
          provide: CharacterStateService,
          useValue: {
            activeCharacter,
            dndEdition: signal('2014 Edition'),
            isOnline: signal(true),
            upsertCharacter: jest.fn(),
          },
        },
        { provide: DiceService, useValue: { roll: jest.fn() } },
        { provide: RollToastService, useValue: toastSpy },
        { provide: ForgeConfirmService, useValue: { ask: jest.fn() } },
        { provide: CharacterImportService, useValue: {} },
        { provide: PlayerSaveCoordinatorService, useValue: {} },
        { provide: CompanionService, useValue: {} },
      ],
    });

    service = TestBed.inject(PlayerRestLevelService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
  });

  it('ignores stale Hero A response without clearing Hero B spinner after hero switch', () => {
    service.onValidateCharacter();
    const reqA = http.expectOne(`${environment.apiBaseUrl}/rules/validate`);
    expect(service.isValidating).toBe(true);

    // Switch to Hero B and start Hero B validation while Hero A is still in flight
    activeCharacter.set(heroB);
    service.resetForHeroSwitch();
    service.onValidateCharacter();
    const reqB = http.expectOne(`${environment.apiBaseUrl}/rules/validate`);
    expect(service.isValidating).toBe(true);

    // Hero A settles first -> MUST be ignored completely without clearing Hero B's spinner
    reqA.flush({
      validation_result: {
        is_valid: true,
        issues: [],
        suggestions: [],
        corrections: {},
      },
    });
    expect(service.isValidating).toBe(true);
    expect(service.validationResult).toBeNull();

    // Hero B settles -> normalizes and populates Hero B result
    reqB.flush({
      validation_result: {
        is_valid: true,
        issues: ['Equipped Heavy Armor requires proficiency.'],
        suggestions: [],
        corrections: {},
      },
    });
    expect(service.isValidating).toBe(false);
    expect(service.validationResult?.is_valid).toBe(false);
    expect(service.validationResult?.issues).toEqual([
      'Equipped Heavy Armor requires proficiency.',
    ]);
  });

  it('closes validation modal on error and suppresses duplicate toast when globally reported', () => {
    // 400 Bad Request -> not globally reported -> closes modal and shows local toast
    service.onValidateCharacter();
    const req400 = http.expectOne(`${environment.apiBaseUrl}/rules/validate`);
    expect(service.showValidationModal()).toBe(true);

    req400.flush({ detail: 'Invalid build payload' }, { status: 400, statusText: 'Bad Request' });
    expect(service.isValidating).toBe(false);
    expect(service.showValidationModal()).toBe(false);
    expect(toastSpy.showMessage).toHaveBeenCalledWith(
      '⚠️ VALIDATION FAILED',
      'Failed to validate character build.'
    );

    // 500 Internal Server Error -> globally reported by error interceptor -> closes modal without duplicate toast
    toastSpy.showMessage.mockClear();
    service.onValidateCharacter();
    const req500 = http.expectOne(`${environment.apiBaseUrl}/rules/validate`);
    req500.flush({ detail: 'Server error' }, { status: 500, statusText: 'Internal Server Error' });
    expect(service.isValidating).toBe(false);
    expect(service.showValidationModal()).toBe(false);
    expect(toastSpy.showMessage).not.toHaveBeenCalled();
  });
});
