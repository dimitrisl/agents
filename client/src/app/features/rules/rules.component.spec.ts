import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideHttpClient } from '@angular/common/http';
import { signal } from '@angular/core';
import { RulesComponent } from './rules.component';
import { CharacterStateService } from '../../core/services/character-state.service';
import { RollToastService } from '../../core/services/roll-toast.service';
import { CharacterSchema } from '../../core/models/character.model';
import { environment } from '../../../environments/environment';

describe('RulesComponent — Build Advisor Chat', () => {
  let fixture: ComponentFixture<RulesComponent>;
  let component: RulesComponent;
  let httpMock: HttpTestingController;

  const ulad: CharacterSchema = {
    char_id: 'ulad-1',
    char_name: 'Ulad Bhor',
    char_class: 'Fighter',
    char_level: 10,
    subclass: 'Battle Master',
    race: 'Dwarf',
    background: 'Soldier',
    dnd_edition: '2014 Edition',
    active_campaign: 'Obsidian Spire',
    stats: { STR: 18, DEX: 14, CON: 16, INT: 10, WIS: 12, CHA: 10 },
  } as CharacterSchema;

  const soloHero: CharacterSchema = {
    char_id: 'solo-2',
    char_name: 'Yeezy',
    char_class: 'Fighter',
    char_level: 15,
    race: 'Human',
    background: 'Soldier',
    dnd_edition: '2024 Revision (5.5e)',
    active_campaign: null,
    stats: { STR: 12, DEX: 20, CON: 16, INT: 18, WIS: 8, CHA: 12 },
  } as CharacterSchema;

  const mockCharState = {
    characters: signal<CharacterSchema[]>([ulad, soloHero]),
    activeCharacter: signal<CharacterSchema | null>(ulad),
    dndEdition: signal<string>('2014 Edition'),
    loadCharacters: jest.fn(),
  };

  const mockToast = {
    showMessage: jest.fn(),
  };

  beforeEach(async () => {
    localStorage.clear();
    await TestBed.configureTestingModule({
      imports: [RulesComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CharacterStateService, useValue: mockCharState },
        { provide: RollToastService, useValue: mockToast },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(RulesComponent);
    component = fixture.componentInstance;
    httpMock = TestBed.inject(HttpTestingController);
    fixture.detectChanges();
  });

  afterEach(() => {
    httpMock.verify();
    localStorage.clear();
  });

  it('defaults advisor character to activeCharacter and sends include_party=true when toggle is on', () => {
    expect(component.advisorCharId).toBe('ulad-1');
    component.advisorIncludeParty = true;
    component.advisorDraft = 'Αξίζει να πάρω Great Weapon Master;';
    component.sendAdvisorMessage();

    const req = httpMock.expectOne(`${environment.apiBaseUrl}/rules/advisor-chat`);
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({
      char_id: 'ulad-1',
      include_party: true,
      edition: '2014 Edition',
      messages: [{ role: 'user', content: 'Αξίζει να πάρω Great Weapon Master;' }],
    });

    req.flush({
      reply_markdown: '**Ναι**, με Battle Master Precision Attack είναι εξαιρετικό!',
      character_used: 'Ulad Bhor',
      edition_used: '2014 Edition',
      party_included: true,
      party_allies: ['Lyra', 'Kael'],
    });

    expect(component.advisorMessages.length).toBe(2);
    expect(component.advisorMessages[1].partyIncluded).toBe(true);
    expect(component.advisorMessages[1].partyAllies).toEqual(['Lyra', 'Kael']);
  });

  it('sends include_party=false when user toggles party off or selects a solo hero', () => {
    component.advisorIncludeParty = false;
    component.advisorDraft = 'Solo evaluation please';
    component.sendAdvisorMessage();

    const req1 = httpMock.expectOne(`${environment.apiBaseUrl}/rules/advisor-chat`);
    expect(req1.request.body.include_party).toBe(false);
    req1.flush({
      reply_markdown: 'Solo reply',
      character_used: 'Ulad Bhor',
      edition_used: '2014 Edition',
      party_included: false,
      party_allies: [],
    });

    // Switch to solo hero (2024) with toggle enabled -> still sends include_party=false & uses hero's 2024 edition
    component.onAdvisorCharChange('solo-2');
    component.advisorIncludeParty = true;
    expect(component.advisorMessages.length).toBe(0);

    component.advisorDraft = 'Best 2024 feat?';
    component.sendAdvisorMessage();

    const req2 = httpMock.expectOne(`${environment.apiBaseUrl}/rules/advisor-chat`);
    expect(req2.request.body.char_id).toBe('solo-2');
    expect(req2.request.body.include_party).toBe(false);
    expect(req2.request.body.edition).toBe('2024 Revision (5.5e)');
    req2.flush({
      reply_markdown: '2024 reply',
      character_used: 'Yeezy',
      edition_used: '2024 Revision (5.5e)',
      party_included: false,
      party_allies: [],
    });
  });

  it('restores draft and previous thread cleanly when the advisor endpoint fails', () => {
    component.advisorDraft = 'Will this retry cleanly?';
    component.sendAdvisorMessage();

    const req = httpMock.expectOne(`${environment.apiBaseUrl}/rules/advisor-chat`);
    req.flush({ detail: 'Rate limit reached' }, { status: 429, statusText: 'Too Many Requests' });

    expect(component.advisorMessages.length).toBe(0);
    expect(component.advisorDraft).toBe('Will this retry cleanly?');
  });
});

describe('RulesComponent — Build Inspector', () => {
  let fixture: ComponentFixture<RulesComponent>;
  let component: RulesComponent;
  let httpMock: HttpTestingController;

  const ulad2014: CharacterSchema = {
    char_id: 'ulad-1',
    char_name: 'Ulad Bhor',
    char_class: 'Ranger',
    char_level: 11,
    race: 'Human',
    background: 'Outlander',
    dnd_edition: '2014 Edition',
    stats: { STR: 12, DEX: 18, CON: 14, INT: 10, WIS: 16, CHA: 10 },
  } as CharacterSchema;

  const hero2024: CharacterSchema = {
    char_id: 'hero-2024',
    char_name: 'Kaelen',
    char_class: 'Fighter',
    char_level: 15,
    race: 'Human',
    background: 'Soldier',
    dnd_edition: '2024 Revision (5.5e)',
    stats: { STR: 20, DEX: 14, CON: 16, INT: 10, WIS: 10, CHA: 10 },
  } as CharacterSchema;

  const activeCharSig = signal<CharacterSchema | null>(ulad2014);
  const mockCharState = {
    characters: signal<CharacterSchema[]>([ulad2014, hero2024]),
    activeCharacter: activeCharSig,
    dndEdition: signal<string>('2014 Edition'),
    loadCharacters: jest.fn(),
  };

  const mockToast = {
    showMessage: jest.fn(),
  };

  beforeEach(async () => {
    activeCharSig.set(ulad2014);
    mockToast.showMessage.mockClear();
    await TestBed.configureTestingModule({
      imports: [RulesComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CharacterStateService, useValue: mockCharState },
        { provide: RollToastService, useValue: mockToast },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(RulesComponent);
    component = fixture.componentInstance;
    component.activeTab = 'validate';
    httpMock = TestBed.inject(HttpTestingController);
    fixture.detectChanges();
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('displays Passed state when backend returns is_valid=true with no issues', () => {
    component.validateActiveHero();

    const req = httpMock.expectOne(`${environment.apiBaseUrl}/rules/validate`);
    expect(req.request.method).toBe('POST');
    req.flush({
      validation_result: {
        is_valid: true,
        issues: [],
        suggestions: [],
        corrections: {},
      },
    });

    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(component.validationResult?.is_valid).toBe(true);
    expect(text).toContain('✓ Passed');
    expect(text).toContain('Build passed all 5e / 5.5e rules audits');
    expect(text).not.toContain('Build audit discrepancies detected');
    expect(mockToast.showMessage).toHaveBeenCalledWith(
      '🛡️ BUILD AUDIT COMPLETE',
      'Audit status for Ulad Bhor: PASSED'
    );
  });

  it('lists every discrepancy and advisory suggestion when backend returns issues (2024 hero)', () => {
    activeCharSig.set(hero2024);
    fixture.detectChanges();

    component.validateActiveHero();

    const req = httpMock.expectOne(`${environment.apiBaseUrl}/rules/validate`);
    req.flush({
      validation_result: {
        is_valid: false,
        issues: [
          'STR ability score (22) exceeds the standard 20 cap without a magic item.',
          'Equipped Heavy Armor requires proficiency.',
        ],
        suggestions: ['Plate armor recommends at least 15 STR to avoid a -10 ft speed penalty.'],
        corrections: {},
      },
    });

    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(component.validationResult?.is_valid).toBe(false);
    expect(text).toContain('⚠ Discrepancies');
    expect(text).toContain('Build audit discrepancies detected');
    expect(text).toContain('(2)');
    expect(text).toContain('STR ability score (22) exceeds the standard 20 cap without a magic item.');
    expect(text).toContain('Equipped Heavy Armor requires proficiency.');
    expect(text).toContain('Advisory notes & recommendations');
    expect(text).toContain('Plate armor recommends at least 15 STR to avoid a -10 ft speed penalty.');
    expect(mockToast.showMessage).toHaveBeenCalledWith(
      '🛡️ BUILD AUDIT COMPLETE',
      'Audit status for Kaelen: DISCREPANCIES DETECTED (2)'
    );
  });

  it('renders advisory suggestions even when build passes audit cleanly', () => {
    component.validateActiveHero();

    const req = httpMock.expectOne(`${environment.apiBaseUrl}/rules/validate`);
    req.flush({
      validation_result: {
        is_valid: true,
        issues: [],
        suggestions: ['Consider raising DEX to 20 at your next ASI.'],
        corrections: {},
      },
    });

    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('✓ Passed');
    expect(text).toContain('Consider raising DEX to 20 at your next ASI.');
  });

  it('omits (0) in toast and shows fallback notice when is_valid=false with empty issues', () => {
    component.validateActiveHero();

    const req = httpMock.expectOne(`${environment.apiBaseUrl}/rules/validate`);
    req.flush({
      validation_result: {
        is_valid: false,
        issues: [],
        suggestions: [],
        corrections: {},
      },
    });

    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(component.validationResult?.is_valid).toBe(false);
    expect(text).toContain('⚠ Discrepancies');
    expect(text).toContain('no detailed messages were returned');
    expect(mockToast.showMessage).toHaveBeenCalledWith(
      '🛡️ BUILD AUDIT COMPLETE',
      'Audit status for Ulad Bhor: DISCREPANCIES DETECTED'
    );
  });

  it('drops stale validation responses and resets state when active hero switches mid-request', () => {
    component.validateActiveHero();
    const req = httpMock.expectOne(`${environment.apiBaseUrl}/rules/validate`);

    // Switch active hero while the audit is still in flight
    activeCharSig.set(hero2024);
    fixture.detectChanges();
    expect(component.auditLoading).toBe(false);
    expect(component.validationResult).toBeNull();

    req.flush({
      validation_result: {
        is_valid: true,
        issues: [],
        suggestions: [],
        corrections: {},
      },
    });
    fixture.detectChanges();

    expect(component.validationResult).toBeNull();
    expect(mockToast.showMessage).not.toHaveBeenCalled();
  });
});
