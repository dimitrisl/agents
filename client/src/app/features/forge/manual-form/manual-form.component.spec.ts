import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpClientTestingModule } from '@angular/common/http/testing';
import { RouterTestingModule } from '@angular/router/testing';
import { NO_ERRORS_SCHEMA } from '@angular/core';
import { ManualFormComponent } from './manual-form.component';

describe('ManualFormComponent', () => {
  let component: ManualFormComponent;
  let fixture: ComponentFixture<ManualFormComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [HttpClientTestingModule, RouterTestingModule, ManualFormComponent],
      schemas: [NO_ERRORS_SCHEMA],
    }).compileComponents();

    fixture = TestBed.createComponent(ManualFormComponent);
    component = fixture.componentInstance;
    component.is2024 = true;
    component.manualRace = 'Human';
    component.manualClass = 'Wizard';
    component.manualLevel = 3;
    component.availableFeats = [
      { name: 'Alert', category: 'Origin Feats', description: 'Initiative proficiency', prerequisites: { min_level: 0 } },
      { name: 'Tough', category: 'Origin Feats', description: 'Extra hit points', prerequisites: { min_level: 0 } },
      { name: 'Lucky', category: 'Origin Feats', description: 'Rerolls', prerequisites: { min_level: 0 } },
      { name: 'War Caster', category: 'General Feats', description: 'Concentration advantage', prerequisites: { min_level: 4 } },
    ];
    component.availableSpells = [
      { name: 'Fire Bolt', level: 0, school: 'evocation', castingTime: '1 action', description: 'Fire damage' },
      { name: 'Ray of Frost', level: 0, school: 'evocation', castingTime: '1 action', description: 'Cold damage' },
      { name: 'Light', level: 0, school: 'evocation', castingTime: '1 action', description: 'Light' },
      { name: 'Mage Hand', level: 0, school: 'conjuration', castingTime: '1 action', description: 'Spectral hand' },
      { name: 'Shield', level: 1, school: 'abjuration', castingTime: '1 reaction', description: '+5 AC' },
      { name: 'Misty Step', level: 2, school: 'conjuration', castingTime: '1 bonus action', description: 'Teleport 30ft' },
    ];
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('should toggle skill selection', () => {
    expect(component.isSkillSelected('Arcana')).toBe(false);
    component.toggleSkill('Arcana');
    expect(component.isSkillSelected('Arcana')).toBe(true);
    component.toggleSkill('Arcana');
    expect(component.isSkillSelected('Arcana')).toBe(false);
  });

  it('should load skill suggestions for class (including 2024 Human Skillful +1 bonus)', () => {
    component.manualClass = 'Wizard';
    component.manualBackground = 'Sage'; // Sage grants Arcana & History
    component.loadSkillSuggestions();
    // 2024 Human gets 1 Skillful bonus skill + 2 Wizard class skills = 3
    expect(component.manualSkills.length).toBe(3);

    // 2014 Elf has fixed Perception, so class skills remain 2
    component.is2024 = false;
    component.manualRace = 'High Elf';
    component.loadSkillSuggestions();
    expect(component.manualSkills.length).toBe(2);
  });

  it('should identify background skills and prioritize non-background skills in suggestions', () => {
    component.manualBackground = 'Soldier'; // grants Athletics & Intimidation
    expect(component.isBackgroundSkill('Athletics')).toBe(true);
    expect(component.isBackgroundSkill('Intimidation')).toBe(true);
    expect(component.isBackgroundSkill('Arcana')).toBe(false);

    component.manualRace = 'Dwarf'; // no bonus skill picks
    component.manualClass = 'Fighter'; // standard recommended is Athletics & Perception
    component.loadSkillSuggestions();
    // Since Athletics is already granted by Soldier, it should pick Perception and another allowed skill
    expect(component.manualSkills).not.toContain('Athletics');
    expect(component.manualSkills).toContain('Perception');
    expect(component.manualSkills.length).toBe(2);
  });

  it('should cap unlockedSpellLevels by maxCastableLevel', () => {
    component.manualClass = 'Wizard';
    component.manualLevel = 1;
    // Level 1 Wizard can only cast cantrips (0) and 1st-level spells (1)
    expect(component.maxCastableLevel).toBe(1);
    expect(component.unlockedSpellLevels).toEqual([0, 1]);

    component.manualLevel = 3;
    // Level 3 Wizard can cast up to 2nd-level spells
    expect(component.maxCastableLevel).toBe(2);
    expect(component.unlockedSpellLevels).toEqual([0, 1, 2]);
  });

  it('should toggle feat selection', () => {
    expect(component.isFeatSelected('Alert')).toBe(false);
    component.toggleFeat('Alert');
    expect(component.isFeatSelected('Alert')).toBe(true);
    component.toggleFeat('Alert');
    expect(component.isFeatSelected('Alert')).toBe(false);
  });

  it('should enforce origin and general feat capacity limits', () => {
    // 2024 Human has max 2 origin feats, and at level 3 Wizard has 0 general feats
    expect(component.maxOriginFeats).toBe(2);
    expect(component.maxGeneralFeats).toBe(0);

    component.toggleFeat('Alert');
    component.toggleFeat('Tough');
    expect(component.manualFeats.length).toBe(2);
    expect(component.featLimitWarning).toBeNull();

    // Trying to add a 3rd origin feat should be rejected
    component.toggleFeat('Lucky');
    expect(component.manualFeats.length).toBe(2);
    expect(component.manualFeats).not.toContain('Lucky');
    expect(component.featLimitWarning).toContain('Origin Feat limit reached');

    // General feat selection should be rejected at level 3 (requires level 4 ASI)
    component.toggleFeat('War Caster');
    expect(component.manualFeats).not.toContain('War Caster');
    expect(component.featLimitWarning).toContain('General Feats unlock at Level 4');
  });

  it('should calculate canAddFeat correctly', () => {
    const originFeat = { name: 'Alert', category: 'Origin Feats' };
    const generalFeat = { name: 'War Caster', category: 'General Feats' };

    expect(component.canAddFeat(originFeat)).toBe(true);
    expect(component.canAddFeat(generalFeat)).toBe(false); // level 3 wizard has 0 general feats

    component.manualFeats = ['Alert', 'Tough'];
    expect(component.canAddFeat(originFeat)).toBe(false); // limit 2 reached
  });

  it('gates 2024 Epic Boons to Level 19+ and max 1 selection', () => {
    const boonFortitude = { name: 'Boon of Fortitude', category: 'Epic Boon', prerequisites: { min_level: 19 } };
    const boonSpeed = { name: 'Boon of Speed', category: 'Epic Boon', prerequisites: { min_level: 19 } };
    component.availableFeats = [...component.availableFeats, boonFortitude, boonSpeed];
    component.manualLevel = 15;
    component.manualFeats = [];

    expect(component.canAddFeat(boonFortitude)).toBe(false);
    component.toggleFeat('Boon of Fortitude');
    expect(component.manualFeats).not.toContain('Boon of Fortitude');
    expect(component.featLimitWarning).toContain('Level 19');

    component.manualLevel = 19;
    expect(component.canAddFeat(boonFortitude)).toBe(true);
    component.toggleFeat('Boon of Fortitude');
    expect(component.manualFeats).toContain('Boon of Fortitude');
    expect(component.featLimitWarning).toBeNull();

    // 2nd Epic Boon blocked at Level 19
    expect(component.canAddFeat(boonSpeed)).toBe(false);
    component.toggleFeat('Boon of Speed');
    expect(component.manualFeats).not.toContain('Boon of Speed');
    expect(component.featLimitWarning).toContain('Epic Boon limit reached');

    // Verify locked button copy for Epic Boons below Level 19 in template
    component.manualLevel = 15;
    component.manualFeats = [];
    component.featTab = 'general';
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Locked (Lvl 19+)');
  });

  it('grants +1 Origin Feat slot for 2024 Warlock with Lessons of the First Ones', () => {
    component.is2024 = true;
    component.manualRace = 'Elf';
    component.manualClass = 'Warlock';
    component.manualLevel = 1;
    component.manualClassChoice = '';
    component.manualFeats = ['Alert'];

    const toughFeat = { name: 'Tough', category: 'Origin Feats' };
    expect(component.maxOriginFeats).toBe(1);
    expect(component.canAddFeat(toughFeat)).toBe(false);

    component.manualClassChoice = 'Lessons of the First Ones';
    expect(component.maxOriginFeats).toBe(2);
    expect(component.canAddFeat(toughFeat)).toBe(true);
    component.toggleFeat('Tough');
    expect(component.manualFeats).toEqual(['Alert', 'Tough']);
  });

  it('should load recommended feat suggestions up to capacity', () => {
    component.manualClass = 'Wizard';
    component.loadFeatSuggestions();
    expect(component.manualFeats.length).toBeLessThanOrEqual(component.maxOriginFeats + component.maxGeneralFeats);
    expect(component.manualFeats).toContain('Alert');
  });

  it('should toggle spell selection and count by level', () => {
    expect(component.isSpellSelected('Fire Bolt')).toBe(false);
    component.toggleSpell('Fire Bolt');
    expect(component.isSpellSelected('Fire Bolt')).toBe(true);
    expect(component.getSelectedSpellsCountByLevel(0)).toBe(1);
    expect(component.getSelectedSpellsCountByLevel(1)).toBe(0);

    component.toggleSpell('Shield');
    expect(component.getSelectedSpellsCountByLevel(1)).toBe(1);
  });

  it('should enforce cantrip capacity limit', () => {
    // Level 3 Wizard has 3 cantrips max
    expect(component.maxCantrips).toBe(3);

    component.toggleSpell('Fire Bolt');
    component.toggleSpell('Ray of Frost');
    component.toggleSpell('Light');
    expect(component.cantripsCount).toBe(3);
    expect(component.spellLimitWarning).toBeNull();

    // 4th cantrip should be blocked
    component.toggleSpell('Mage Hand');
    expect(component.cantripsCount).toBe(3);
    expect(component.manualSpells).not.toContain('Mage Hand');
    expect(component.spellLimitWarning).toContain('Cantrip limit reached');
  });

  it('should enforce prepared spell capacity limit', () => {
    // Level 3 Wizard in 2024 has 6 prepared spells
    expect(component.maxPreparedSpells).toBe(6);

    const leveledSpells = [
      'Spell 1', 'Spell 2', 'Spell 3', 'Spell 4', 'Spell 5', 'Spell 6'
    ];
    component.manualSpells = [...leveledSpells];
    expect(component.leveledSpellsCount).toBe(6);

    // Adding 7th leveled spell
    component.toggleSpell('Spell 7');
    expect(component.leveledSpellsCount).toBe(6);
    expect(component.spellLimitWarning).toContain('Prepared spell limit reached');
  });

  it('should load recommended spell suggestions up to capacity', () => {
    component.manualClass = 'Wizard';
    component.loadSpellSuggestions();
    expect(component.cantripsCount).toBeLessThanOrEqual(component.maxCantrips);
    expect(component.leveledSpellsCount).toBeLessThanOrEqual(component.maxPreparedSpells);
    expect(component.manualSpells).toContain('Fire Bolt');
    expect(component.manualSpells).toContain('Shield');
  });

  it('should correctly determine spellcaster status', () => {
    component.manualClass = 'Wizard';
    expect(component.isSpellcaster).toBe(true);

    component.manualClass = 'Barbarian';
    expect(component.isSpellcaster).toBe(false);

    component.manualClass = 'Fighter';
    component.manualSubclass = 'Eldritch Knight';
    component.manualLevel = 3;
    expect(component.isSpellcaster).toBe(true);
    expect(component.maxCantrips).toBe(2);
    expect(component.maxPreparedSpells).toBe(3);
  });

  it('should not treat min_level 0 feats without Origin category as Origin Feats in 2014 edition', () => {
    const gwm2014 = {
      name: 'Great Weapon Master',
      category: '',
      prerequisites: { min_level: 0 },
    };
    component.is2024 = false;
    expect(component.isOriginFeat(gwm2014)).toBe(false);

    component.is2024 = true;
    expect(component.isOriginFeat(gwm2014)).toBe(true);
  });

  it('should allow excess Origin Feats to overflow into General Feat slots at level 4+', () => {
    component.is2024 = true;
    component.manualRace = 'Elf'; // 1 Origin Feat
    component.manualClass = 'Wizard';
    component.manualLevel = 4; // 1 General Feat

    expect(component.maxOriginFeats).toBe(1);
    expect(component.maxGeneralFeats).toBe(1);

    component.toggleFeat('Alert'); // fills Origin slot (1/1)
    expect(component.originFeatsCount).toBe(1);
    expect(component.generalFeatsCount).toBe(0);

    // Selecting a 2nd Origin Feat overflows into the General Feat slot (1/1)
    component.toggleFeat('Tough');
    expect(component.manualFeats).toEqual(['Alert', 'Tough']);
    expect(component.originFeatsCount).toBe(1);
    expect(component.generalFeatsCount).toBe(1);

    // Selecting a 3rd Origin Feat or General Feat is now blocked
    component.toggleFeat('Lucky');
    expect(component.manualFeats).toEqual(['Alert', 'Tough']);
    expect(component.featLimitWarning).toContain('Feat capacity reached');
  });

  it('should identify species skills and background origin feats', () => {
    component.is2024 = true;
    component.manualRace = 'Elf';
    component.manualBackground = 'Criminal';
    expect(component.racialSkills).toEqual(['Perception']);
    expect(component.isRacialSkill('Perception')).toBe(true);
    expect(component.backgroundOriginFeat).toBe('Alert');
    expect(component.isBackgroundOriginFeat('Alert')).toBe(true);
  });

  it('offers Male, Female, and Other without Non-binary', () => {
    const select = fixture.nativeElement.querySelector('#manual-gender') as HTMLSelectElement;
    const values = Array.from(select.options).map((o) => o.value);
    expect(values).toEqual(['Male', 'Female', 'Other']);
    expect(values).not.toContain('Non-binary');
  });

  it('supports Artificer optimizeStats and 2014 Half-Elf / Variant Human bonus skills and feat hints', () => {
    component.is2024 = false;
    component.manualClass = 'Artificer';
    component.manualStatMethod = 'standard';
    component.standardArrayValues = [15, 14, 13, 12, 10, 8];
    const spy = jest.spyOn(component.manualStatsChange, 'emit');
    component.optimizeStats();
    expect(spy).toHaveBeenCalledWith({
      INT: 15,
      CON: 14,
      DEX: 13,
      WIS: 12,
      CHA: 10,
      STR: 8,
    });

    component.manualRace = 'Half-Elf';
    component.manualClass = 'Wizard'; // 2 class skills + 2 Half-Elf bonus = 4
    component.manualBackground = 'Acolyte';
    expect(component.racialBonusSkillCount).toBe(2);
    component.loadSkillSuggestions();
    expect(component.manualSkills.length).toBe(4);

    component.manualRace = 'Variant Human';
    component.manualLevel = 1;
    fixture.detectChanges();
    expect(component.racialBonusSkillCount).toBe(1);
    expect(component.maxOriginFeats).toBe(1);
    expect(fixture.nativeElement.textContent).toContain('Level 1 Bonus Feat');

    // Variant Human L1 can pick any non-origin 2014 feat (e.g. War Caster) in Manual Builder
    component.manualFeats = [];
    expect(component.canAddFeat({ name: 'War Caster', category: '' })).toBe(true);
    component.toggleFeat('War Caster');
    expect(component.manualFeats).toEqual(['War Caster']);
  });

  it('shows 2024 Divine Order / Primal Order pickers and grants +1 maxCantrips for Thaumaturge & Magician', () => {
    component.is2024 = true;
    component.manualLevel = 1;
    component.manualClass = 'Cleric';
    component.manualClassChoice = '';
    expect(component.manualClassChoiceConfig?.label).toBe('Divine Order (Level 1)');
    expect(component.maxCantrips).toBe(3);

    component.manualClassChoice = 'Divine Order: Thaumaturge';
    expect(component.maxCantrips).toBe(4);
    expect(component.selectedClassChoiceDescription).toContain('Arcana');

    component.manualClass = 'Druid';
    component.manualClassChoice = 'Primal Order: Magician';
    expect(component.manualClassChoiceConfig?.label).toBe('Primal Order (Level 1)');
    expect(component.maxCantrips).toBe(3);

    // 2014 Cleric does not expose 2024 Divine Order picker or 2024 bonus cantrip
    component.is2024 = false;
    component.manualClass = 'Cleric';
    component.manualClassChoice = 'Divine Order: Thaumaturge';
    expect(component.manualClassChoiceConfig).toBeNull();
    expect(component.maxCantrips).toBe(3);

    // 2024 Warlock L1 Invocation and Fighter L1 Fighting Style pickers have immediate fallbacks
    component.is2024 = true;
    component.availableClassChoices = {};
    component.manualClass = 'Warlock';
    expect(component.manualClassChoiceConfig?.label).toBe('Eldritch Invocation (Level 1)');
    expect(component.manualClassChoiceConfig?.options.some((o) => o.name === 'Pact of the Blade')).toBe(true);

    component.manualClass = 'Fighter';
    expect(component.manualClassChoiceConfig?.label).toBe('Fighting Style (Level 1)');
    expect(component.manualClassChoiceConfig?.options.some((o) => o.name === 'Fighting Style: Defense')).toBe(true);
  });

  it('swaps Standard Array scores cleanly without locking dropdowns and tracks duplicate rolled scores', () => {
    component.statKeys = ['STR', 'DEX', 'CON', 'INT', 'WIS', 'CHA'];
    component.standardArrayValues = [15, 14, 13, 12, 10, 8];
    component.manualStatMethod = 'standard';
    component.manualStats = { STR: 15, DEX: 14, CON: 13, INT: 12, WIS: 10, CHA: 8 };

    const emitSpy = jest.spyOn(component.manualStatsChange, 'emit');
    component.onStandardStatChange('WIS', 15);
    expect(component.manualStats).toEqual({
      STR: 10,
      DEX: 14,
      CON: 13,
      INT: 12,
      WIS: 15,
      CHA: 8,
    });
    expect(emitSpy).toHaveBeenCalledWith(component.manualStats);

    component.rolledScores = [14, 14, 12, 11, 10, 8];
    component.manualStats = { STR: 14, DEX: 12, CON: 11, INT: 10, WIS: 8, CHA: 9 };
    expect(component.isRolledInstanceUsed(0)).toBe(true);
    expect(component.isRolledInstanceUsed(1)).toBe(false);
  });

  it('conserves both Standard Array and rolled multiset scores even when switching from out-of-pool values', () => {
    component.statKeys = ['STR', 'DEX', 'CON', 'INT', 'WIS', 'CHA'];
    component.standardArrayValues = [15, 14, 13, 12, 10, 8];
    component.manualStatMethod = 'standard';
    component.manualStats = { STR: 18, DEX: 15, CON: 14, INT: 13, WIS: 12, CHA: 10 };
    component.onStandardStatChange('STR', 15);
    // Out-of-array 18 is replaced safely by unused array value 8 so no duplicate 15 exists
    expect(component.manualStats['DEX']).toBe(8);
    expect(component.manualStats['STR']).toBe(15);

    component.manualStatMethod = 'roll';
    component.rolledScores = [16, 14, 14, 12, 10, 8];
    component.manualStats = { STR: 16, DEX: 14, CON: 12, INT: 10, WIS: 8, CHA: 14 };
    expect(component.distinctRolledOptionsFor('STR').map((o) => o.value)).toEqual([16, 14, 12, 10, 8]);
    // Setting STR from 16 -> 14 exceeds the two rolled 14s and swaps DEX back to 16
    component.onRolledStatChange('STR', 14);
    expect(component.manualStats['STR']).toBe(14);
    expect(component.manualStats['DEX']).toBe(16);

    // Switching from Point Buy (multiple 15s) into Standard Array must not clone an over-allocated `prev`
    component.manualStatMethod = 'standard';
    component.manualStats = { STR: 15, DEX: 15, CON: 15, INT: 8, WIS: 8, CHA: 8 };
    component.onStandardStatChange('STR', 8);
    expect(component.manualStats['INT']).not.toBe(15);
    expect(Object.values(component.manualStats).filter((v) => v === 15).length).toBeLessThanOrEqual(2);
  });
});
