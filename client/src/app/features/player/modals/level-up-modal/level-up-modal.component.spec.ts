import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting, HttpTestingController } from '@angular/common/http/testing';
import { LevelUpModalComponent } from './level-up-modal.component';
import { CharacterSchema, LevelUpRecommendationsResponse } from '../../../../core/models/character.model';
import { DiceService } from '../../../../core/services/dice.service';
import { environment } from '../../../../../environments/environment';

describe('LevelUpModalComponent', () => {
  let component: LevelUpModalComponent;
  let fixture: ComponentFixture<LevelUpModalComponent>;
  let httpMock: HttpTestingController;

  const mockCharacter: CharacterSchema = {
    char_name: 'Thorin',
    char_class: 'Fighter',
    char_level: 3,
    race: 'Dwarf',
    background: 'Soldier',
    stats: { STR: 16, DEX: 12, CON: 16, INT: 10, WIS: 12, CHA: 8 },
    classes: [{ class_name: 'Fighter', level: 3 }],
  } as any;

  beforeEach(async () => {
    sessionStorage.clear();
    await TestBed.configureTestingModule({
      imports: [LevelUpModalComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(LevelUpModalComponent);
    component = fixture.componentInstance;
    httpMock = TestBed.inject(HttpTestingController);
    component.character = mockCharacter;
    fixture.detectChanges();
  });

  afterEach(() => {
    sessionStorage.clear();
    httpMock.verify();
    fixture.componentRef.setInput('open', false);
    fixture.detectChanges();
    document.querySelectorAll('.cdk-overlay-container').forEach((el) => el.remove());
  });

  it('should create', () => {
    expect(component).toBeTruthy();
    expect(component.levelUpClass).toBe('Fighter');
    expect(component.targetClassLevel).toBe(4);
  });

  it('toggles recommendations and fetches suggestions from API', () => {
    expect(component.showRecommendations).toBe(false);
    expect(component.buildRecommendations.length).toBe(0);

    component.toggleRecommendations();
    expect(component.showRecommendations).toBe(true);
    expect(component.isLoadingRecommendations).toBe(true);

    const req = httpMock.expectOne(`${environment.apiBaseUrl}/forge/level-up-recommendations`);
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({
      character: mockCharacter,
      target_class: 'Fighter',
      target_level: 4,
    });

    const mockResponse: LevelUpRecommendationsResponse = {
      character_name: 'Thorin',
      target_class: 'Fighter',
      target_level: 4,
      builds: [
        {
          build_name: 'The Iron Bulwark (Tank)',
          theme: 'High defense and protection',
          playstyle_summary: 'Lock down enemies and protect friends.',
          pros: ['Very durable'],
          cons: ['Low mobility'],
          recommended_subclass: 'Battle Master',
          recommended_feat_or_asi: 'Sentinel',
          recommended_spells: [],
          key_tactics: ['Hold the frontline.'],
        },
        {
          build_name: 'The Heavy Striker (DPS)',
          theme: 'Maximum damage',
          playstyle_summary: 'Hit hard and cleave foes.',
          pros: ['Massive crits'],
          cons: ['Less defense'],
          recommended_subclass: 'Champion',
          recommended_feat_or_asi: 'Great Weapon Master',
          recommended_spells: [],
          key_tactics: ['Charge priority targets.'],
        },
      ],
    };

    req.flush(mockResponse);

    expect(component.isLoadingRecommendations).toBe(false);
    expect(component.buildRecommendations.length).toBe(2);
    expect(component.buildRecommendations[0].build_name).toBe('The Iron Bulwark (Tank)');
  });

  it('handles API errors gracefully without crashing', () => {
    component.toggleRecommendations();
    const req = httpMock.expectOne(`${environment.apiBaseUrl}/forge/level-up-recommendations`);
    req.flush('Server Error', { status: 500, statusText: 'Internal Server Error' });

    expect(component.isLoadingRecommendations).toBe(false);
    expect(component.recommendationsError).toBeTruthy();
    expect(component.buildRecommendations.length).toBe(0);
  });

  it('refreshes recommendations when switching class if recommendations are visible', () => {
    component.showRecommendations = true;
    component.onClassChange('Barbarian');

    const req = httpMock.expectOne(`${environment.apiBaseUrl}/forge/level-up-recommendations`);
    expect(req.request.body.target_class).toBe('Barbarian');
    req.flush({ character_name: 'Thorin', target_class: 'Barbarian', target_level: 1, builds: [] });

    expect(component.userChoices['level_up_class']).toBe('Barbarian');
  });

  it('derives hit die from target leveling class rather than character primary class', () => {
    // Primary class is Wizard (d6), but user selects Barbarian (d12)
    component.character = {
      ...mockCharacter,
      char_class: 'Wizard',
      hit_dice: '4d6',
      classes: [{ class_name: 'Wizard', level: 4 }],
    } as any;
    component.userChoices = { level_up_class: 'Barbarian' };

    expect(component.levelUpHitDie).toBe(12);
  });

  it('rolls HP using target class hit die and CON modifier with min 1', () => {
    const diceService = TestBed.inject(DiceService);
    const rollSpy = jest.spyOn(diceService, 'roll').mockReturnValue({
      total: 8,
      rolls: [5],
      breakdown: '1d12 + 3 = 8',
    } as any);

    component.character = {
      ...mockCharacter,
      char_class: 'Wizard',
      hit_dice: '4d6',
      stats: { CON: 16 }, // +3 modifier
    } as any;
    component.userChoices = { level_up_class: 'Barbarian' };

    component.rollHp();

    expect(rollSpy).toHaveBeenCalledWith({
      numDice: 1,
      sides: 12,
      modifier: 3,
    });
    expect(component.userChoices['hp_method']).toBe('roll');
    expect(component.userChoices['custom_hp_increase']).toBe('8');
  });

  it('rollHp includes per-level feat/subclass HP bonus when rolling', () => {
    const diceService = TestBed.inject(DiceService);
    const rollSpy = jest.spyOn(diceService, 'roll').mockReturnValue({
      raw: [4],
      rolls: [4],
      sides: 10,
      modifier: 4, // CON +2 + Tough +2
      total: 8,
    } as any);

    component.character = {
      char_name: 'Borin',
      char_class: 'Fighter',
      hit_dice: '3d10',
      stats: { CON: 14 }, // +2
    } as any;
    component.levelUpAnalysis = {
      automatic_changes: [],
      hp_increase: 10, // average 6 + CON 2 + Tough 2
      hp_bonus_per_level: 2,
      new_total_hp: 38,
      choices_required: [],
    } as any;
    component.userChoices = { level_up_class: 'Fighter' };

    component.rollHp();

    expect(rollSpy).toHaveBeenCalledWith({
      numDice: 1,
      sides: 10,
      modifier: 4,
    });
    expect(component.userChoices['custom_hp_increase']).toBe('8');
  });

  it('dynamically updates New Total Max HP preview for retroactive +2 CON ASI and Tough across levels', () => {
    component.character = {
      ...mockCharacter,
      char_name: 'Vex',
      char_class: 'Rogue',
      char_level: 9,
      dnd_edition: '2024 Revision (5.5e)',
      stats: { STR: 8, DEX: 20, CON: 15, INT: 14, WIS: 12, CHA: 10 },
      hp_max: 66,
    } as any;
    component.nextLevel = 10;
    component.levelUpAnalysis = {
      automatic_changes: [],
      hp_increase: 7, // average 5 + CON 2
      hp_bonus_per_level: 0,
      new_total_hp: 73,
      choices_required: [
        {
          type: 'feat',
          label: 'Choose a Feat or Ability Score Improvement',
          options: ['+2 to one Stat', '+1 to two Stats', 'Tough', 'Charger'],
          feat_metadata: {
            Tough: { has_stat_choice: false, stat_choice_options: [], stat_bonus: {}, hp_bonus_per_level: 2 },
            Charger: { has_stat_choice: true, stat_choice_options: ['STR', 'DEX'], stat_bonus: {}, hp_bonus_per_level: 0 },
          },
        },
      ],
    };

    expect(component.previewNewTotalHp).toBe(73);

    component.onChoiceChange('feat_0', '+2 to one Stat');
    component.onChoiceChange('feat_stat1_0', 'CON');
    fixture.detectChanges();

    expect(component.previewPendingHpAdjustment).toBe(10);
    expect(component.previewNewTotalHp).toBe(83);

    // Rolled HP keeps base modifier (CON +2) while preview reflects +10 retroactive CON boost
    const diceService = TestBed.inject(DiceService);
    jest.spyOn(diceService, 'roll').mockReturnValue({
      raw: [4],
      rolls: [4],
      sides: 8,
      modifier: 2,
      total: 6,
    } as any);
    component.userChoices = { level_up_class: 'Rogue', feat_0: '+2 to one Stat', feat_stat1_0: 'CON' };
    component.rollHp();
    expect(component.previewNewTotalHp).toBe(82);

    // Selecting Tough previews +2 * 10 = +20 HP and switching resets prior CON choices cleanly
    component.onChoiceChange('feat_0', 'Tough');
    expect(component.userChoices['feat_stat1_0']).toBeUndefined();
    expect(component.previewPendingHpAdjustment).toBe(20);
  });

  it('hides half-feat stat dropdown for non-half feats like Tough and filters stat_choice_options', () => {
    const featChoice = {
      type: 'feat',
      label: 'Choose a Feat or Ability Score Improvement',
      options: ['+2 to one Stat', '+1 to two Stats', 'Tough', 'Charger'],
      feat_metadata: {
        Tough: { has_stat_choice: false, stat_choice_options: [], stat_bonus: {}, hp_bonus_per_level: 2 },
        Charger: { has_stat_choice: true, stat_choice_options: ['STR', 'DEX'], stat_bonus: {}, hp_bonus_per_level: 0 },
      },
    };
    component.levelUpAnalysis = {
      automatic_changes: [],
      hp_increase: 8,
      new_total_hp: 36,
      choices_required: [featChoice],
    };

    expect(component.showsSingleStatPicker(featChoice, 'Tough')).toBe(false);
    expect(component.showsSingleStatPicker(featChoice, 'Charger')).toBe(true);
    expect(component.allowedSingleStatsForChoice(featChoice, 'Charger').map((s) => s.code)).toEqual(['STR', 'DEX']);

    component.onChoiceChange('feat_0', '+1 to two Stats');
    component.onChoiceChange('feat_stat1_0', 'DEX');
    expect(component.secondStatsForChoice('DEX').map((s) => s.code)).not.toContain('DEX');

    // Render modal in overlay DOM with OnPush inputs: Tough must NOT render the half-feat dropdown; Charger MUST render it
    fixture.componentRef.setInput('nextLevel', 4);
    fixture.componentRef.setInput('userChoices', { level_up_class: 'Fighter', feat_0: 'Tough' });
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();
    expect(document.body.textContent).not.toContain('Select +1 Stat');
    expect(document.body.textContent).toContain('Lv 1–4');

    fixture.componentRef.setInput('userChoices', { level_up_class: 'Fighter', feat_0: 'Charger' });
    fixture.detectChanges();
    expect(document.body.textContent).toContain('Select +1 Stat (Half-Feat):');
  });

  it('disables Apply Level Up when ASI or half-feat stat picks are incomplete or invalid', () => {
    fixture.componentRef.setInput('levelUpAnalysis', {
      automatic_changes: [],
      hp_increase: 6,
      hp_bonus_per_level: 0,
      new_total_hp: 40,
      choices_required: [
        {
          type: 'feat',
          description: 'Feat or ASI',
          options: ['+2 to one Stat', '+1 to two Stats', 'Charger'],
          feat_metadata: {
            Charger: {
              has_stat_choice: true,
              stat_choice_options: ['STR', 'DEX'],
              stat_bonus: {},
              hp_bonus_per_level: 0,
            },
          },
        },
      ],
      updated_proficiency_bonus: 2,
      updated_spell_slots: {},
    });
    fixture.componentRef.setInput('open', true);

    const getApplyButton = (): HTMLButtonElement | null =>
      Array.from(document.body.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Apply Level Up')
      ) as HTMLButtonElement | null;

    // +2 to one Stat without stat1 -> disabled
    fixture.componentRef.setInput('userChoices', { level_up_class: 'Fighter', feat_0: '+2 to one Stat' });
    fixture.detectChanges();
    expect(component.hasIncompleteStatChoices).toBe(true);
    expect(getApplyButton()?.disabled).toBe(true);

    // +2 to one Stat with valid stat1 -> enabled
    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Fighter',
      feat_0: '+2 to one Stat',
      feat_stat1_0: 'STR',
    });
    fixture.detectChanges();
    expect(component.hasIncompleteStatChoices).toBe(false);
    expect(getApplyButton()?.disabled).toBe(false);

    // +1 to two Stats with missing/duplicate second stat -> disabled
    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Fighter',
      feat_0: '+1 to two Stats',
      feat_stat1_0: 'STR',
      feat_stat2_0: 'STR',
    });
    fixture.detectChanges();
    expect(component.hasIncompleteStatChoices).toBe(true);
    expect(getApplyButton()?.disabled).toBe(true);

    // +1 to two Stats with distinct stats -> enabled
    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Fighter',
      feat_0: '+1 to two Stats',
      feat_stat1_0: 'STR',
      feat_stat2_0: 'CON',
    });
    fixture.detectChanges();
    expect(component.hasIncompleteStatChoices).toBe(false);
    expect(getApplyButton()?.disabled).toBe(false);

    // Half-feat Charger without stat or with disallowed stat -> disabled; with DEX -> enabled
    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Fighter',
      feat_0: 'Charger',
      feat_stat1_0: 'INT',
    });
    fixture.detectChanges();
    expect(component.hasIncompleteStatChoices).toBe(true);
    expect(getApplyButton()?.disabled).toBe(true);

    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Fighter',
      feat_0: 'Charger',
      feat_stat1_0: 'DEX',
    });
    fixture.detectChanges();
    expect(component.hasIncompleteStatChoices).toBe(false);
    expect(getApplyButton()?.disabled).toBe(false);
  });

  it('previews +40 flat HP and stat cap 30 for Boon of Fortitude at level 19 (2024)', () => {
    component.character = {
      ...mockCharacter,
      char_level: 18,
      dnd_edition: '2024 Revision (5.5e)',
      stats: { STR: 20, DEX: 12, CON: 19, INT: 10, WIS: 12, CHA: 8 },
      classes: [{ class_name: 'Fighter', level: 18 }],
    };
    fixture.componentRef.setInput('nextLevel', 19);
    fixture.componentRef.setInput('levelUpAnalysis', {
      new_total_level: 19,
      class_upgraded: 'Fighter',
      new_class_level: 19,
      hp_increase: 10,
      new_total_hp: 190,
      automatic_features: [],
      choices_required: [
        {
          type: 'feat',
          label: 'Epic Boon Feat',
          options: ['Boon of Fortitude'],
          feat_metadata: {
            'Boon of Fortitude': {
              has_stat_choice: true,
              stat_choice_options: ['STR', 'DEX', 'CON', 'INT', 'WIS', 'CHA'],
              stat_bonus: {},
              hp_bonus_per_level: 0,
              flat_hp_bonus: 40,
            },
          },
        },
      ],
      updated_proficiency_bonus: 6,
      updated_spell_slots: {},
    });
    fixture.componentRef.setInput('open', true);
    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Fighter',
      feat_0: 'Boon of Fortitude',
      feat_stat1_0: 'CON',
    });
    fixture.detectChanges();

    // CON 19 -> 20 gives +1 CON mod across 19 levels (+19) plus +40 flat HP = +59
    expect(component.previewPendingHpAdjustment).toBe(59);

    // Also verify stat cap 30 when CON is 20 -> 21 (mod remains +5, flat HP +40)
    component.character = {
      ...component.character,
      stats: { STR: 20, DEX: 12, CON: 20, INT: 10, WIS: 12, CHA: 8 },
    };
    fixture.detectChanges();
    expect(component.previewPendingHpAdjustment).toBe(40);
  });

  it('filters sibling-selected class choices and blocks duplicate submissions', () => {
    fixture.componentRef.setInput('nextLevel', 2);
    fixture.componentRef.setInput('levelUpAnalysis', {
      new_total_level: 2,
      class_upgraded: 'Warlock',
      new_class_level: 2,
      hp_increase: 6,
      new_total_hp: 16,
      automatic_features: [],
      choices_required: [
        {
          type: 'eldritch_invocation',
          label: 'Choose Eldritch Invocation #1',
          options: ['Agonizing Blast', "Devil's Sight", 'Repelling Blast'],
        },
        {
          type: 'eldritch_invocation',
          label: 'Choose Eldritch Invocation #2',
          options: ['Agonizing Blast', "Devil's Sight", 'Repelling Blast'],
        },
      ],
      updated_proficiency_bonus: 2,
      updated_spell_slots: {},
    });
    fixture.componentRef.setInput('open', true);

    const choices = component.levelUpAnalysis!.choices_required!;
    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Warlock',
      eldritch_invocation_0: 'Agonizing Blast',
    });
    fixture.detectChanges();

    expect(component.availableOptionsFor(choices[1], 1)).not.toContain('Agonizing Blast');
    expect(component.availableOptionsFor(choices[0], 0)).toContain('Agonizing Blast');
    expect(component.hasDuplicateSiblingChoices).toBe(false);

    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Warlock',
      eldritch_invocation_0: 'Agonizing Blast',
      eldritch_invocation_1: 'Agonizing Blast',
    });
    fixture.detectChanges();
    expect(component.hasDuplicateSiblingChoices).toBe(true);
    const applyBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Apply Level Up')
    ) as HTMLButtonElement | null;
    expect(applyBtn?.disabled).toBe(true);
  });

  it('treats numbered sibling choice types like spell_secret_1 and spell_secret_2 as one group', () => {
    fixture.componentRef.setInput('nextLevel', 10);
    fixture.componentRef.setInput('levelUpAnalysis', {
      new_total_level: 10,
      class_upgraded: 'Bard',
      new_class_level: 10,
      hp_increase: 7,
      new_total_hp: 70,
      automatic_features: [],
      choices_required: [
        {
          type: 'spell_secret_1',
          label: 'Magical Secrets Spell #1',
          options: ['Counterspell', 'Fireball', 'Find Greater Steed'],
        },
        {
          type: 'spell_secret_2',
          label: 'Magical Secrets Spell #2',
          options: ['Counterspell', 'Fireball', 'Find Greater Steed'],
        },
      ],
      updated_proficiency_bonus: 4,
      updated_spell_slots: {},
    });
    fixture.componentRef.setInput('open', true);

    const choices = component.levelUpAnalysis!.choices_required!;
    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Bard',
      spell_secret_1_0: 'Counterspell',
      spell_secret_2_1: 'Fireball',
    });
    fixture.detectChanges();

    expect(component.availableOptionsFor(choices[1], 1)).not.toContain('Counterspell');
    expect(component.hasDuplicateSiblingChoices).toBe(false);

    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Bard',
      spell_secret_1_0: 'Counterspell',
      spell_secret_2_1: 'Counterspell',
    });
    fixture.detectChanges();
    expect(component.hasDuplicateSiblingChoices).toBe(true);
  });

  it('supports optional Spell Swap while enforcing pair completeness and preventing duplicates with learned spells', () => {
    fixture.componentRef.setInput('nextLevel', 12);
    fixture.componentRef.setInput('character', {
      ...mockCharacter,
      char_class: 'Ranger',
      char_level: 11,
      classes: [{ class_name: 'Ranger', level: 11, subclass: 'Horizon Walker' }],
    });
    const spellChoice = {
      type: 'spell',
      label: 'Learn/Prepare a Ranger Spell',
      options: ['Revivify', 'Conjure Barrage', 'Pass without Trace'],
    };
    fixture.componentRef.setInput('levelUpAnalysis', {
      hp_increase: 8,
      new_total_hp: 100,
      automatic_changes: [],
      choices_required: [spellChoice],
      replaceable_spells: ['Speak with Animals', 'Silence'],
      spell_swap_options: ['Revivify', 'Conjure Barrage', 'Pass without Trace'],
    });
    fixture.componentRef.setInput('open', true);

    // Optional by default: leaving both empty is valid
    fixture.componentRef.setInput('userChoices', { level_up_class: 'Ranger', spell_0: 'Conjure Barrage' });
    fixture.detectChanges();
    expect(component.hasSpellSwapAvailable).toBe(true);
    expect(component.hasIncompleteSpellSwap).toBe(false);
    expect(component.filteredSwapInOptions).not.toContain('Conjure Barrage');
    expect(component.filteredSwapInOptions).toContain('Revivify');

    // Picking only spell_swap_out marks swap incomplete & disables Apply
    component.onChoiceChange('spell_swap_out', 'Silence');
    fixture.detectChanges();
    expect(component.hasIncompleteSpellSwap).toBe(true);
    let applyBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Apply Level Up')
    ) as HTMLButtonElement | null;
    expect(applyBtn?.disabled).toBe(true);

    // Picking spell_swap_in completes swap and excludes it from spell_0 choice
    component.onChoiceChange('spell_swap_in', 'Revivify');
    fixture.detectChanges();
    expect(component.hasIncompleteSpellSwap).toBe(false);
    expect(component.availableOptionsFor(spellChoice, 0)).not.toContain('Revivify');
    applyBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Apply Level Up')
    ) as HTMLButtonElement | null;
    expect(applyBtn?.disabled).toBe(false);

    // Clearing spell_swap_out back to None resets both swap keys
    component.onChoiceChange('spell_swap_out', '');
    fixture.detectChanges();
    expect(component.userChoices['spell_swap_out']).toBeUndefined();
    expect(component.userChoices['spell_swap_in']).toBeUndefined();
    expect(component.hasIncompleteSpellSwap).toBe(false);
  });

  it('clears stale spell swap and spell choices when changing subclass and blocks Magical Secrets swap duplicates', () => {
    fixture.componentRef.setInput('nextLevel', 3);
    fixture.componentRef.setInput('character', {
      ...mockCharacter,
      char_class: 'Fighter',
      char_level: 2,
      classes: [{ class_name: 'Fighter', level: 2 }],
    });
    fixture.componentRef.setInput('levelUpAnalysis', {
      hp_increase: 8,
      new_total_hp: 28,
      automatic_changes: [],
      choices_required: [
        { type: 'subclass', label: 'Subclass', options: ['Eldritch Knight', 'Champion'] },
        { type: 'spell', label: 'Learn Spell', options: ['Shield', 'Magic Missile'] },
      ],
      replaceable_spells: ['Grease'],
      spell_swap_options: ['Shield', 'Magic Missile'],
    });
    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Fighter',
      subclass_0: 'Eldritch Knight',
      spell_1: 'Shield',
      spell_swap_out: 'Grease',
      spell_swap_in: 'Magic Missile',
    });
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();

    component.onChoiceChange('subclass_0', 'Champion');
    fixture.detectChanges();
    expect(component.userChoices['spell_swap_out']).toBeUndefined();
    expect(component.userChoices['spell_swap_in']).toBeUndefined();
    expect(component.userChoices['spell_1']).toBeUndefined();

    // Bard Magical Secrets overlap with Spell Swap
    const secretChoice = {
      type: 'spell_secret_1',
      label: 'Magical Secrets',
      options: ['Counterspell', 'Fireball'],
    };
    fixture.componentRef.setInput('levelUpAnalysis', {
      hp_increase: 7,
      new_total_hp: 70,
      automatic_changes: [],
      choices_required: [secretChoice],
      replaceable_spells: ['Bane'],
      spell_swap_options: ['Counterspell', 'Hypnotic Pattern'],
    });
    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Bard',
      spell_secret_1_0: 'Counterspell',
      spell_swap_out: 'Bane',
      spell_swap_in: 'Hypnotic Pattern',
    });
    fixture.detectChanges();

    expect(component.filteredSwapInOptions).not.toContain('Counterspell');
    expect(component.availableOptionsFor(secretChoice, 0)).not.toContain('Hypnotic Pattern');
    expect(component.hasDuplicateSiblingChoices).toBe(false);

    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Bard',
      spell_secret_1_0: 'Counterspell',
      spell_swap_out: 'Bane',
      spell_swap_in: 'Counterspell',
    });
    fixture.detectChanges();
    expect(component.hasDuplicateSiblingChoices).toBe(true);
  });

  it('locks ineligible multiclass options, prevents switching to locked classes, and renders Level 1 summary & 13-class matrix', () => {
    // Thorin: Fighter 3, STR 16, DEX 12, CON 16, INT 10, WIS 12, CHA 8
    // Meets STR 13 -> Barbarian (STR 13) is eligible; Rogue (DEX 13), Wizard (INT 13), Paladin (STR 13 & CHA 13) are locked
    fixture.componentRef.setInput('character', {
      ...mockCharacter,
      classes: [{ class_name: 'Fighter', level: 3 }],
      saving_throws: ['STR', 'CON'],
    });
    fixture.componentRef.setInput('nextLevel', 4);
    fixture.componentRef.setInput('userChoices', { level_up_class: 'Fighter' });
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();

    const options = Array.from(
      document.body.querySelectorAll('select option')
    ) as HTMLOptionElement[];
    const wizardOpt = options.find((o) => o.value === 'Wizard');
    const barbOpt = options.find((o) => o.value === 'Barbarian');
    const paladinOpt = options.find((o) => o.value === 'Paladin');

    expect(wizardOpt?.disabled).toBe(true);
    expect(wizardOpt?.textContent).toContain('🔒 Wizard');
    expect(wizardOpt?.textContent).toContain('INT 13');
    expect(paladinOpt?.disabled).toBe(true);
    expect(barbOpt?.disabled).toBe(false);
    expect(barbOpt?.textContent).toContain('✓ Barbarian');

    // Guard blocks switching directly to an ineligible class
    const emitSpy = jest.spyOn(component.userChoicesChange, 'emit');
    component.onClassChange('Wizard');
    expect(emitSpy).not.toHaveBeenCalled();

    // Expand 13-Class Matrix
    const matrixToggle = document.body.querySelector(
      '[data-testid="toggle-multiclass-matrix"]'
    ) as HTMLButtonElement | null;
    expect(matrixToggle).not.toBeNull();
    matrixToggle!.click();
    fixture.detectChanges();

    const matrix = document.body.querySelector('[data-testid="multiclass-eligibility-matrix"]');
    expect(matrix?.textContent).toContain('Multiclass Eligibility Overview (13 Classes)');
    expect(matrix?.textContent).toContain('INT 13');

    // Select eligible Barbarian from matrix -> switches level_up_class and shows Level 1 summary card
    const matrixButtons = Array.from(
      matrix!.querySelectorAll('button')
    ) as HTMLButtonElement[];
    const barbMatrixBtn = matrixButtons.find((b) => b.textContent?.includes('Barbarian'));
    expect(barbMatrixBtn?.disabled).toBe(false);
    barbMatrixBtn!.click();
    fixture.detectChanges();

    expect(emitSpy).toHaveBeenCalledWith({ level_up_class: 'Barbarian' });
    const summaryCard = document.body.querySelector('[data-testid="multiclass-summary-card"]');
    expect(summaryCard?.textContent).toContain('Multiclassing into Barbarian (Level 1)');
    expect(summaryCard?.textContent).toContain('Hit Die d12');
    expect(summaryCard?.textContent).toContain('Shields');
    expect(summaryCard?.textContent).toContain('Simple Weapons');
    expect(summaryCard?.textContent).toContain('Martial Weapons');
    expect(summaryCard?.textContent).toContain('STR, CON');
  });

  it('requires PHB multiclass bonus skill selection before enabling Apply Level Up and warns when current class lacks 13+', () => {
    fixture.componentRef.setInput('character', {
      ...mockCharacter,
      stats: { STR: 10, DEX: 10, CON: 14, INT: 16, WIS: 14, CHA: 14 },
      classes: [{ class_name: 'Fighter', level: 3 }],
    });
    fixture.componentRef.setInput('nextLevel', 4);
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();

    const warning = document.body.querySelector('[data-testid="multiclass-current-warning"]');
    expect(warning?.textContent).toContain('Fighter requires STR 13 or DEX 13');

    // Now test eligible Fighter -> Rogue L1 requiring a bonus skill pick
    fixture.componentRef.setInput('character', {
      ...mockCharacter,
      stats: { STR: 16, DEX: 14, CON: 14, INT: 10, WIS: 12, CHA: 8 },
      classes: [{ class_name: 'Fighter', level: 4 }],
    });
    fixture.componentRef.setInput('nextLevel', 5);
    fixture.componentRef.setInput('levelUpAnalysis', {
      hp_increase: 7,
      new_total_hp: 45,
      automatic_changes: [
        { name: 'Multiclass Proficiencies (Rogue)', description: "Light Armor, Thieves' Tools" },
      ],
      choices_required: [
        { type: 'skill', label: 'Multiclass Bonus Skill (Rogue)', options: ['Acrobatics', 'Stealth'] },
      ],
    });
    fixture.componentRef.setInput('userChoices', { level_up_class: 'Rogue' });
    fixture.detectChanges();

    let applyBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Apply Level Up')
    ) as HTMLButtonElement | null;
    expect(component.hasIncompleteMulticlassSkillChoice).toBe(true);
    expect(applyBtn?.disabled).toBe(true);

    fixture.componentRef.setInput('userChoices', { level_up_class: 'Rogue', skill_0: 'Acrobatics' });
    fixture.detectChanges();

    applyBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Apply Level Up')
    ) as HTMLButtonElement | null;
    expect(component.hasIncompleteMulticlassSkillChoice).toBe(false);
    expect(applyBtn?.disabled).toBe(false);
  });

  it('resets transient UI state across modal close/hero switch and preserves custom classes & lowercase matching', () => {
    fixture.componentRef.setInput('character', {
      ...mockCharacter,
      char_id: 'hero-a',
      char_class: 'fighter',
      classes: [
        { class_name: 'fighter', level: 3 },
        { class_name: 'Blood Hunter', level: 1 },
      ],
    });
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();

    // Canonical lowercase matching + non-canonical custom class preservation
    expect(component.levelUpClass).toBe('Fighter');
    expect(component.existingClassOptions.map((o) => o.class_name)).toContain('Blood Hunter');

    component.showMulticlassMatrix = true;
    component.showRecommendations = true;
    component.planningLevel = 7;

    // Closing modal resets transient state
    fixture.componentRef.setInput('open', false);
    fixture.detectChanges();
    expect(component.showMulticlassMatrix).toBe(false);
    expect(component.showRecommendations).toBe(false);
    expect(component.planningLevel).toBeNull();

    // Switching hero while open also resets transient state
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();
    component.showMulticlassMatrix = true;
    component.showRecommendations = true;
    fixture.componentRef.setInput('character', {
      ...mockCharacter,
      char_id: 'hero-b',
      char_name: 'Lyra',
      char_class: 'Wizard',
      classes: [{ class_name: 'Wizard', level: 4 }],
    });
    fixture.detectChanges();
    expect(component.showMulticlassMatrix).toBe(false);
    expect(component.showRecommendations).toBe(false);
  });

  it('disables Apply during isAnalyzing/isApplying, cancels in-flight recommendations, and requires Bard instrument tool pick', () => {
    fixture.componentRef.setInput('character', {
      ...mockCharacter,
      stats: { STR: 16, DEX: 14, CON: 14, INT: 10, WIS: 12, CHA: 14 },
      classes: [{ class_name: 'Fighter', level: 4 }],
    });
    fixture.componentRef.setInput('nextLevel', 5);
    fixture.componentRef.setInput('levelUpAnalysis', {
      hp_increase: 7,
      new_total_hp: 45,
      automatic_changes: [],
      choices_required: [
        { type: 'skill', label: 'Multiclass Bard: Choose 1 Bonus Skill Proficiency', options: ['Arcana'] },
        { type: 'tool', label: 'Multiclass Bard: Choose 1 Musical Instrument', options: ['Lute', 'Flute'] },
      ],
    });
    fixture.componentRef.setInput('userChoices', { level_up_class: 'Bard', skill_0: 'Arcana' });
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();

    // Missing tool_1 keeps Apply disabled even with skill_0 filled
    let applyBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Apply Level Up')
    ) as HTMLButtonElement | null;
    expect(component.hasIncompleteMulticlassChoices).toBe(true);
    expect(applyBtn?.disabled).toBe(true);

    // Selecting tool_1 enables Apply
    fixture.componentRef.setInput('userChoices', { level_up_class: 'Bard', skill_0: 'Arcana', tool_1: 'Lute' });
    fixture.detectChanges();
    expect(component.hasIncompleteMulticlassChoices).toBe(false);
    expect(applyBtn?.disabled).toBe(false);

    // isAnalyzing shows spinner indicator and locks Apply
    fixture.componentRef.setInput('isAnalyzing', true);
    fixture.detectChanges();
    expect(document.body.querySelector('[data-testid="level-up-analyzing-indicator"]')).not.toBeNull();
    expect(applyBtn?.disabled).toBe(true);

    // isApplying sets aria-busy & disables both Cancel and Apply
    fixture.componentRef.setInput('isAnalyzing', false);
    fixture.componentRef.setInput('isApplying', true);
    fixture.detectChanges();
    expect(applyBtn?.disabled).toBe(true);
    expect(applyBtn?.getAttribute('aria-busy')).toBe('true');

    // Resetting isApplying re-enables; in-flight recommendations cancel on modal close
    fixture.componentRef.setInput('isApplying', false);
    component.fetchRecommendations();
    expect(component.isLoadingRecommendations).toBe(true);
    const recReq = httpMock.expectOne((r) => r.url.includes('/forge/level-up-recommendations'));

    fixture.componentRef.setInput('open', false);
    fixture.detectChanges();
    expect(component.isLoadingRecommendations).toBe(false);
    expect(recReq.cancelled).toBe(true);
  });

  it('caches recommendations per character/goal/level and supports explicit force_refresh', () => {
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();

    // 1st open hits API (default body keeps player_goal & force_refresh absent)
    component.toggleRecommendations();
    const req1 = httpMock.expectOne(`${environment.apiBaseUrl}/forge/level-up-recommendations`);
    expect(req1.request.body).toEqual({
      character: mockCharacter,
      target_class: 'Fighter',
      target_level: 4,
    });
    req1.flush({
      character_name: 'Thorin',
      target_class: 'Fighter',
      target_level: 4,
      cached: false,
      builds: [
        {
          build_name: 'Thorin the Unyielding',
          theme: 'Defensive frontline',
          playstyle_summary: 'Anchor the line',
          personal_rationale: 'Leverages dwarven CON 16 and heavy armor.',
          synergy_tags: ['CON 16', 'Frontline'],
          pros: ['Durable'],
          cons: ['Slow'],
          recommended_subclass: 'Battle Master',
          recommended_feat_or_asi: 'Sentinel',
          recommended_spells: [],
          key_tactics: ['Hold chokepoints'],
        },
      ],
    });
    fixture.detectChanges();
    expect(component.recommendationsFromCache).toBe(false);
    expect(document.body.querySelector('[data-testid="personal-rationale"]')?.textContent).toContain('dwarven CON 16');

    // Close & reopen modal -> instant client cache hit with ZERO duplicate HTTP call
    fixture.componentRef.setInput('open', false);
    fixture.detectChanges();
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();

    component.toggleRecommendations();
    httpMock.expectNone(`${environment.apiBaseUrl}/forge/level-up-recommendations`);
    expect(component.recommendationsFromCache).toBe(true);
    expect(component.buildRecommendations[0].build_name).toBe('Thorin the Unyielding');

    // Entering a custom playerGoal misses cache cleanly and sends player_goal
    component.playerGoal = 'Boss single-target burst';
    component.fetchRecommendations(false);
    const goalReq = httpMock.expectOne(`${environment.apiBaseUrl}/forge/level-up-recommendations`);
    expect(goalReq.request.body['player_goal']).toBe('Boss single-target burst');
    expect(goalReq.request.body['force_refresh']).toBeUndefined();
    goalReq.flush({
      character_name: 'Thorin',
      target_class: 'Fighter',
      target_level: 4,
      cached: false,
      builds: [
        {
          build_name: 'Thorin the Boss Slayer',
          theme: 'Pure burst',
          playstyle_summary: 'Melt priority bosses',
          pros: ['High burst'],
          cons: ['Lower AC'],
          recommended_subclass: 'Champion',
          recommended_feat_or_asi: 'Great Weapon Master',
          recommended_spells: [],
          key_tactics: ['Action Surge round 1'],
        },
      ],
    });

    // Explicit Refresh sends force_refresh: true
    component.fetchRecommendations(true);
    const refreshReq = httpMock.expectOne(`${environment.apiBaseUrl}/forge/level-up-recommendations`);
    expect(refreshReq.request.body['force_refresh']).toBe(true);
    expect(refreshReq.request.body['player_goal']).toBe('Boss single-target burst');
    refreshReq.flush({
      character_name: 'Thorin',
      target_class: 'Fighter',
      target_level: 4,
      cached: false,
      builds: [],
    });

    // Switching hero clears playerGoal cleanly
    fixture.componentRef.setInput('character', {
      ...mockCharacter,
      char_id: 'hero-2',
      char_name: 'Lyra',
      char_class: 'Wizard',
      classes: [{ class_name: 'Wizard', level: 3 }],
    });
    fixture.detectChanges();
    expect(component.playerGoal).toBe('');
  });

  it('quick-applies recommended subclass and feat picks into userChoices without substring collision', () => {
    fixture.componentRef.setInput('levelUpAnalysis', {
      hp_increase: 9,
      new_total_hp: 37,
      automatic_changes: [],
      choices_required: [
        { type: 'subclass', label: 'Choose Martial Archetype', options: ['Battle Master', 'Champion'] },
        {
          type: 'feat',
          label: 'Choose Feat / ASI',
          options: ['Sentinel', 'Dragonmark of Sentinel', 'War Caster', '+2 to one Stat'],
        },
      ],
    });
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();

    const emitSpy = jest.spyOn(component.userChoicesChange, 'emit');
    const build = {
      build_name: 'Test Build',
      theme: 'Tactical',
      playstyle_summary: 'Control',
      pros: ['Smart'],
      cons: ['Complex'],
      recommended_subclass: 'Battle Master',
      recommended_feat_or_asi: 'Dragonmark of Sentinel (+1 DEX)',
      recommended_spells: [],
      key_tactics: ['Lock foes down'],
    };

    expect(component.canQuickApplyBuild(build)).toBe(true);
    // Quick apply is disabled when previewing a future planning level (e.g. Level 6 on a 3->4 level up)
    component.planningLevel = 6;
    expect(component.canQuickApplyBuild(build)).toBe(false);
    component.planningLevel = null;
    expect(component.canQuickApplyBuild(build)).toBe(true);

    component.applyBuildPicks(build);

    expect(component.userChoices['subclass_0']).toBe('Battle Master');
    expect(component.userChoices['feat_1']).toBe('Dragonmark of Sentinel');
    expect(emitSpy).toHaveBeenCalled();

    // Cache hit cancels any slower in-flight HTTP request for another goal/level
    component.playerGoal = '';
    component.fetchRecommendations(false);
    const cachedSeedReq = httpMock.expectOne(`${environment.apiBaseUrl}/forge/level-up-recommendations`);
    cachedSeedReq.flush({
      character_name: 'Thorin',
      target_class: 'Fighter',
      target_level: 4,
      builds: [{ ...build, build_name: 'Cached Lvl 4 Build' }],
    });
    // Start an uncached goal fetch (leaves HTTP in flight)
    component.playerGoal = 'Uncached slow goal';
    component.fetchRecommendations(false);
    const inFlightReq = httpMock.expectOne(`${environment.apiBaseUrl}/forge/level-up-recommendations`);
    // Switch back to cached empty goal before slow request finishes -> cancels inFlightReq
    component.playerGoal = '';
    component.fetchRecommendations(false);
    expect(inFlightReq.cancelled).toBe(true);
    expect(component.recommendationsFromCache).toBe(true);
    expect(component.buildRecommendations[0].build_name).toBe('Cached Lvl 4 Build');

    // Also verifies invalidation when local weapon changes (even at same version)
    component.character = { ...mockCharacter, weapons: [{ name: 'Greataxe' } as any] };
    component.fetchRecommendations(false);
    const invReq = httpMock.expectOne(`${environment.apiBaseUrl}/forge/level-up-recommendations`);
    expect(invReq.request.body.character.weapons[0].name).toBe('Greataxe');
    invReq.flush({ character_name: 'Thorin', target_class: 'Fighter', target_level: 4, builds: [] });
  });

  it('orders primary level-up steps before collapsed Build Advisor, shows inline blocked reasons, roll lock hint, and labels ASI pickers', () => {
    fixture.componentRef.setInput('nextLevel', 4);
    fixture.componentRef.setInput('levelUpAnalysis', {
      hp_increase: 9,
      new_total_hp: 37,
      automatic_changes: [{ name: 'Ability Score Improvement', description: 'Improve your stats or take a feat.' }],
      choices_required: [
        {
          type: 'feat',
          label: 'Choose a Feat or Ability Score Improvement',
          options: ['+2 to one Stat', '+1 to two Stats', 'Charger'],
          feat_metadata: {
            Charger: {
              has_stat_choice: true,
              stat_choice_options: ['STR', 'DEX'],
              stat_bonus: {},
              hp_bonus_per_level: 0,
            },
          },
        },
      ],
    });
    fixture.componentRef.setInput('userChoices', { level_up_class: 'Fighter', feat_0: '+1 to two Stats' });
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();

    // Primary steps come BEFORE Build Advisor in DOM order
    const primarySteps = document.body.querySelector('[data-testid="level-up-primary-steps"]');
    const buildAdvisor = document.body.querySelector('[data-testid="level-up-build-advisor"]');
    expect(primarySteps).not.toBeNull();
    expect(buildAdvisor).not.toBeNull();
    expect(
      Boolean(primarySteps!.compareDocumentPosition(buildAdvisor!) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true);

    // Explicit label[for] -> select[id] wiring for +1 to two Stats pickers
    const stat1Select = document.body.querySelector('#choice-stat1-0');
    const stat2Select = document.body.querySelector('#choice-stat2-0');
    expect(stat1Select).not.toBeNull();
    expect(stat2Select).not.toBeNull();
    expect(document.body.querySelector('label[for="choice-stat1-0"]')).not.toBeNull();
    expect(document.body.querySelector('label[for="choice-stat2-0"]')).not.toBeNull();

    // Inline blocked reason for incomplete ASI stat selection
    expect(component.applyBlockedReason).toContain('Ability Score');
    expect(document.body.querySelector('[data-testid="level-up-blocked-reason"]')?.textContent).toContain('Ability Score');

    // Completing both distinct stats clears the inline blocked reason
    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Fighter',
      feat_0: '+1 to two Stats',
      feat_stat1_0: 'STR',
      feat_stat2_0: 'CON',
    });
    fixture.detectChanges();
    expect(component.applyBlockedReason).toBeNull();
    expect(document.body.querySelector('[data-testid="level-up-blocked-reason"]')).toBeNull();

    // Analyzing shows analysis blocking reason
    fixture.componentRef.setInput('isAnalyzing', true);
    fixture.detectChanges();
    expect(component.applyBlockedReason).toBe('Updating class analysis...');
    fixture.componentRef.setInput('isAnalyzing', false);
    fixture.detectChanges();

    // Rolling HP reveals explicit roll lock hint
    const diceService = TestBed.inject(DiceService);
    jest.spyOn(diceService, 'roll').mockReturnValue({ total: 8, rolls: [5], sides: 10, modifier: 3 } as any);
    expect(document.body.querySelector('[data-testid="hp-roll-locked-hint"]')).toBeNull();
    component.rollHp();
    fixture.detectChanges();
    expect(document.body.querySelector('[data-testid="hp-roll-locked-hint"]')?.textContent).toContain('Locked after rolling');
  });

  it('blocks selecting a stat already at 20 for generic ASI and renders persistent applyError banner', () => {
    fixture.componentRef.setInput('character', {
      ...component.character!,
      char_level: 18,
      dnd_edition: '2024 Revision (5.5e)',
      stats: { ...component.character!.stats, STR: 20, CON: 14 },
    });
    fixture.componentRef.setInput('nextLevel', 19);
    fixture.componentRef.setInput('levelUpAnalysis', {
      hp_increase: 8,
      hit_die: 'd10',
      automatic_changes: [],
      choices_required: [
        {
          type: 'feat',
          label: 'Choose a Feat or Ability Score Improvement',
          options: ['+2 to one Stat', '+1 to two Stats'],
        },
      ],
    });
    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Fighter',
      feat_0: '+2 to one Stat',
      feat_stat1_0: 'STR',
    });
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();

    expect(component.isStatAtCap('STR', '+2 to one Stat')).toBe(true);
    expect(component.isStatAtCap('CON', '+2 to one Stat')).toBe(false);
    expect(component.hasIncompleteStatChoices).toBe(true);
    expect(component.applyBlockedReason).toContain('cap (20)');

    const strOpt = document.body.querySelector('#choice-stat1-0 option[value="STR"]') as HTMLOptionElement | null;
    expect(strOpt?.disabled).toBe(true);

    // Persistent applyError banner renders with role="alert"
    expect(document.body.querySelector('[data-testid="level-up-apply-error"]')).toBeNull();
    fixture.componentRef.setInput('applyError', 'STR is already at the Ability Score Improvement cap (20).');
    fixture.detectChanges();
    const errEl = document.body.querySelector('[data-testid="level-up-apply-error"]');
    expect(errEl?.getAttribute('role')).toBe('alert');
    expect(errEl?.textContent).toContain('cap (20)');
  });

  it('keeps half-feat stat pickers selectable when allowed stats are already at 20 (no deadlock)', () => {
    fixture.componentRef.setInput('character', {
      ...component.character!,
      char_level: 11,
      dnd_edition: '2024 Revision (5.5e)',
      stats: { ...component.character!.stats, STR: 20, CON: 20 },
    });
    fixture.componentRef.setInput('nextLevel', 12);
    fixture.componentRef.setInput('levelUpAnalysis', {
      hp_increase: 9,
      hit_die: 'd10',
      automatic_changes: [],
      choices_required: [
        {
          type: 'feat',
          label: 'Choose a Feat or Ability Score Improvement',
          options: ['+2 to one Stat', 'Crusher', 'Resilient'],
          feat_metadata: {
            Crusher: {
              has_stat_choice: true,
              stat_choice_options: ['STR', 'CON'],
              stat_bonus: {},
              hp_bonus_per_level: 0,
            },
            Resilient: {
              has_stat_choice: true,
              stat_choice_options: ['STR', 'DEX', 'CON', 'INT', 'WIS', 'CHA'],
              stat_bonus: {},
              hp_bonus_per_level: 0,
            },
          },
        },
      ],
    });
    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Fighter',
      feat_0: 'Crusher',
      feat_stat1_0: 'CON',
    });
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();

    expect(component.isStatDisabledForChoice('STR', 'Crusher')).toBe(false);
    expect(component.isStatDisabledForChoice('CON', 'Crusher')).toBe(false);
    expect(component.isStatDisabledForChoice('STR', '+2 to one Stat')).toBe(true);
    expect(component.hasIncompleteStatChoices).toBe(false);

    const strOpt = document.body.querySelector('#choice-stat1-0 option[value="STR"]') as HTMLOptionElement | null;
    expect(strOpt?.disabled).toBe(false);
    expect(strOpt?.textContent).toContain('at cap');
  });

  it('uses innate base_stats for ASI cap checks, keeps 2024 Epic Boons enabled at 20, handles 2014 parity, and clears order picks on subclass change', () => {
    // 1. Hero wearing Belt of Hill Giant Strength (base 16, effective 21) can still choose +2 STR
    fixture.componentRef.setInput('character', {
      ...component.character!,
      char_level: 3,
      dnd_edition: '2014 Edition',
      base_stats: { ...component.character!.stats, STR: 16, CON: 14 },
      stats: { ...component.character!.stats, STR: 21, CON: 14 },
    });
    fixture.componentRef.setInput('nextLevel', 4);
    expect(component.statValue('STR')).toBe(16);
    expect(component.isStatDisabledForChoice('STR', '+2 to one Stat')).toBe(false);

    // 2. 2014 hero with innate STR 20 is blocked on generic ASI
    fixture.componentRef.setInput('character', {
      ...component.character!,
      char_level: 7,
      dnd_edition: '2014 Edition',
      base_stats: { ...component.character!.stats, STR: 20, CON: 14 },
      stats: { ...component.character!.stats, STR: 20, CON: 14 },
    });
    fixture.componentRef.setInput('nextLevel', 8);
    expect(component.isStatDisabledForChoice('STR', '+2 to one Stat')).toBe(true);

    // 3. 2024 Lv 19 Epic Boon (by category metadata, even without 'Boon of ' prefix) allows STR 20+
    const epicChoice = {
      type: 'feat',
      label: 'Choose a Feat',
      options: ['Custom Epic Gift'],
      feat_metadata: {
        'Custom Epic Gift': {
          has_stat_choice: true,
          stat_choice_options: ['STR'],
          stat_bonus: {},
          hp_bonus_per_level: 0,
          category: 'Epic Boon',
        },
      },
    };
    fixture.componentRef.setInput('character', {
      ...component.character!,
      char_level: 18,
      dnd_edition: '2024 Revision (5.5e)',
      base_stats: { ...component.character!.stats, STR: 20 },
      stats: { ...component.character!.stats, STR: 20 },
    });
    fixture.componentRef.setInput('nextLevel', 19);
    expect(component.isEpicBoonFeat('Custom Epic Gift', epicChoice)).toBe(true);
    expect(component.isStatAtCap('STR', 'Custom Epic Gift', epicChoice)).toBe(false);
    expect(component.isStatDisabledForChoice('STR', 'Custom Epic Gift', epicChoice)).toBe(false);

    // 4. Changing subclass preserves subclass-independent base-class picks (blessed_strikes / elemental_fury)
    const emitted: Record<string, any>[] = [];
    const sub = component.userChoicesChange.subscribe((v) => emitted.push(v));
    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Cleric',
      subclass_0: 'Life Domain',
      blessed_strikes_0: 'Blessed Strikes: Divine Strike',
      elemental_fury_0: 'Elemental Fury: Primal Strike',
    });
    component.onChoiceChange('subclass_0', 'War Domain');
    expect(emitted[emitted.length - 1]['blessed_strikes_0']).toBe('Blessed Strikes: Divine Strike');
    expect(emitted[emitted.length - 1]['elemental_fury_0']).toBe('Elemental Fury: Primal Strike');
    sub.unsubscribe();

    // 5. Amulet of Health CON preview uses innate base_stats.CON (14+2=16 <= 19 -> 0 ghost HP delta)
    fixture.componentRef.setInput('character', {
      ...component.character!,
      char_level: 3,
      dnd_edition: '2024 Revision (5.5e)',
      base_stats: { ...component.character!.stats, CON: 14 },
      stats: { ...component.character!.stats, CON: 19 },
    });
    fixture.componentRef.setInput('nextLevel', 4);
    fixture.componentRef.setInput('levelUpAnalysis', {
      hp_increase: 10,
      new_total_hp: 40,
      automatic_changes: [],
      choices_required: [{ type: 'feat', label: 'ASI', options: ['+2 to one Stat'] }],
    });
    fixture.componentRef.setInput('userChoices', {
      level_up_class: 'Fighter',
      feat_0: '+2 to one Stat',
      feat_stat1_0: 'CON',
    });
    expect(component.previewPendingHpAdjustment).toBe(0);
  });
});
