import { CharacterSchema } from '../models/character.model';
import {
  ALL_SKILLS,
  SkillDefinition,
  abilityCheckModifier,
  abilityModifier,
  abilityModifierOf,
  abilityScore,
  adjustedHp,
  availableHitDice,
  availableHitDieOptions,
  clampHp,
  conModifier,
  currentHp,
  describeDmModifiers,
  effectiveExhaustionLevel,
  equipmentAbilityCheckBonus,
  exhaustionD20Penalty,
  findSkill,
  formatClassSummary,
  formatModifier,
  formatSubclassSummary,
  getMulticlassEligibility,
  hasExhaustionDisadvantage,
  hasJackOfAllTrades,
  hasRemarkableAthlete,
  hasInitiativeAdvantage,
  hasAthleticsAdvantage,
  hasReliableTalent,
  is2024Edition,
  isDeceasedByExhaustion,
  isIncapacitated,
  hasSpellSlotLevel,
  hitDieSize,
  isProficientIn,
  isSaveProficient,
  levelUp,
  passiveInsightOf,
  passiveInvestigationOf,
  passivePerceptionOf,
  planShortRest,
  proficiencyBonus,
  proficiencyBonusForLevel,
  regainSpellSlot,
  removeClassResourceAt,
  resolveLongRest,
  resolveRollMode,
  resolveShortRest,
  resourceEditedMax,
  resourceRulesMax,
  restoreAllSpellSlots,
  savingThrowModifier,
  setClassResourceCurrent,
  skillModifier,
  skillModifierString,
  spellSlotKey,
  upsertClassResourceList,
  spellSlotMax,
  spellSlotUsed,
  spendSpellSlot,
} from './index';

/**
 * #44: this arithmetic used to live inside a 1400-line component, where reaching
 * it meant standing up an HttpClient, a Router, a WebSocket and three services to
 * ask what a +3 was. It is the one part of the sheet where a wrong answer is
 * visible to the player, so it is now plain functions and these are plain tests.
 *
 * The extraction itself was behaviour-preserving. The four rules bugs it exposed
 * are then fixed on top, and each fix says here what the old answer was.
 */
function hero(overrides: Partial<CharacterSchema> = {}): CharacterSchema {
  return {
    char_id: 'lyra1',
    char_name: 'Lyra Meadowlark',
    char_class: 'Ranger',
    char_level: 5,
    race: 'Half-Elf',
    background: 'Outlander',
    armor_class: 15,
    hp_max: 44,
    speed: 30,
    proficiency_bonus: 3,
    stats: { STR: 10, DEX: 18, CON: 14, INT: 12, WIS: 16, CHA: 8 },
    saving_throws: ['DEX'],
    skill_proficiencies: ['Perception'],
    ...overrides,
  };
}

const skill = (name: string, ability: SkillDefinition['ability']): SkillDefinition => ({
  name,
  ability,
});

// --------------------------------------------------------------------------- //

describe('ability rules', () => {
  describe('abilityModifier', () => {
    it.each([
      [1, -5],
      [3, -4],
      [8, -1],
      [9, -1],
      [10, 0],
      [11, 0],
      [16, 3],
      [20, 5],
      [30, 10],
    ])('score %i is a %i modifier', (score, expected) => {
      expect(abilityModifier(score)).toBe(expected);
    });

    it('rounds a negative modifier down, not toward zero', () => {
      // The trap in this formula: -1.5 is a -2, never a -1.
      expect(abilityModifier(7)).toBe(-2);
    });
  });

  describe('formatModifier', () => {
    it.each([
      [3, '+3'],
      [-1, '-1'],
      [0, '+0'],
    ])('shows %i as %s', (value, expected) => {
      expect(formatModifier(value)).toBe(expected);
    });
  });

  describe('abilityScore', () => {
    it('reads the score off the sheet', () => {
      expect(abilityScore(hero(), 'DEX')).toBe(18);
    });

    it('treats an unwritten line, and no sheet at all, as a 10', () => {
      expect(abilityScore(hero(), 'LUCK')).toBe(10);
      expect(abilityScore(null, 'DEX')).toBe(10);
      expect(abilityModifierOf(null, 'DEX')).toBe(0);
    });
  });

  describe('proficiencyBonus', () => {
    it('uses the sheet value', () => {
      expect(proficiencyBonus(hero({ proficiency_bonus: 4 }))).toBe(4);
    });

    it('falls back to +2 when the sheet does not say', () => {
      const unwritten = hero();
      delete (unwritten as Partial<CharacterSchema>).proficiency_bonus;

      expect(proficiencyBonus(unwritten)).toBe(2);
      expect(proficiencyBonus(hero({ proficiency_bonus: 0 }))).toBe(2);
      expect(proficiencyBonus(null)).toBe(2);
    });
  });

  describe('proficiencyBonusForLevel', () => {
    it.each([
      [1, 2],
      [4, 2],
      [5, 3],
      [8, 3],
      [9, 4],
      [12, 4],
      [13, 5],
      [16, 5],
      [17, 6],
      [20, 6],
    ])('level %i is a +%i', (level, expected) => {
      expect(proficiencyBonusForLevel(level)).toBe(expected);
    });

    it('treats a levelless sheet as level 1 rather than going below +2', () => {
      expect(proficiencyBonusForLevel(0)).toBe(2);
      expect(proficiencyBonusForLevel(-3)).toBe(2);
    });
  });

  describe('savingThrowModifier', () => {
    it('adds proficiency to a trained save', () => {
      // DEX 18 (+4), proficient (+3).
      expect(isSaveProficient(hero(), 'DEX')).toBe(true);
      expect(savingThrowModifier(hero(), 'DEX')).toBe(7);
    });

    it('leaves an untrained save on the bare ability modifier', () => {
      // CHA 8 (-1), not proficient.
      expect(isSaveProficient(hero(), 'CHA')).toBe(false);
      expect(savingThrowModifier(hero(), 'CHA')).toBe(-1);
    });

    it('treats a sheet with no save list as proficient in nothing', () => {
      const untrained = hero({ saving_throws: undefined });
      expect(isSaveProficient(untrained, 'DEX')).toBe(false);
      expect(savingThrowModifier(untrained, 'DEX')).toBe(4);
    });
  });
});

// --------------------------------------------------------------------------- //

describe('skill rules', () => {
  it('lists the eighteen skills of the sheet', () => {
    expect(ALL_SKILLS).toHaveLength(18);
    expect(ALL_SKILLS.map((s) => s.name)).toContain('Sleight of Hand');
  });

  describe('isProficientIn', () => {
    it('matches the name exactly, and says no for everything else', () => {
      expect(isProficientIn(hero(), 'Perception')).toBe(true);
      expect(isProficientIn(hero(), 'Stealth')).toBe(false);
      expect(isProficientIn(hero(), 'perception')).toBe(false);
      expect(isProficientIn(hero({ skill_proficiencies: undefined }), 'Perception')).toBe(false);
      expect(isProficientIn(null, 'Perception')).toBe(false);
    });
  });

  describe('skillModifier', () => {
    it('adds the proficiency bonus to a trained skill', () => {
      // WIS 16 (+3) + proficiency (+3).
      expect(skillModifier(hero(), skill('Perception', 'WIS'))).toBe(6);
    });

    it('leaves an untrained skill on the ability modifier alone', () => {
      // WIS 16 (+3), no proficiency.
      expect(skillModifier(hero(), skill('Insight', 'WIS'))).toBe(3);
    });

    it('carries a negative ability modifier through', () => {
      // CHA 8 (-1), untrained.
      expect(skillModifier(hero(), skill('Deception', 'CHA'))).toBe(-1);
      // And proficiency can still pull it back above zero: -1 +3.
      expect(
        skillModifier(hero({ skill_proficiencies: ['Deception'] }), skill('Deception', 'CHA'))
      ).toBe(2);
    });

    it('falls back to a +2 proficiency bonus when the sheet omits one', () => {
      const unwritten = hero();
      delete (unwritten as Partial<CharacterSchema>).proficiency_bonus;

      // WIS 16 (+3) + the assumed +2.
      expect(skillModifier(unwritten, skill('Perception', 'WIS'))).toBe(5);
    });

    it('scores an unknown ability off a 10', () => {
      const unknown = { name: 'Thaumaturgy', ability: 'LCK' } as unknown as SkillDefinition;
      expect(skillModifier(hero(), unknown)).toBe(0);
    });

    it('scores 0 flat when there is no sheet, or no stat block on it', () => {
      // Pinned: the old component bailed before it read the proficiency list, so a
      // statless sheet shows nothing rather than a lone +3 beside a blank ability.
      const statless = hero({ skill_proficiencies: ['Perception'] });
      delete (statless as Partial<CharacterSchema>).stats;

      expect(skillModifier(statless, skill('Perception', 'WIS'))).toBe(0);
      expect(skillModifier(null, skill('Perception', 'WIS'))).toBe(0);
    });

    it('applies Bard Jack of All Trades half-proficiency to untrained skills', () => {
      // Bard level 2, PB +2, half-prof = 1
      // WIS 16 (+3), untrained Insight -> 3 + 1 = 4
      const bard = hero({
        char_class: 'Bard',
        char_level: 2,
        proficiency_bonus: 2,
        skill_proficiencies: [],
      });
      expect(hasJackOfAllTrades(bard)).toBe(true);
      expect(skillModifier(bard, skill('Insight', 'WIS'))).toBe(4);
      // STR 10 (+0), untrained Athletics -> 0 + 1 = 1
      expect(skillModifier(bard, skill('Athletics', 'STR'))).toBe(1);
    });

    it('applies Champion Remarkable Athlete half-proficiency only to physical skills', () => {
      // Champion level 7, PB +3, half-prof (rounded up per 5e RAW) = 2
      const champion = hero({
        char_class: 'Fighter',
        subclass: 'Champion',
        char_level: 7,
        proficiency_bonus: 3,
        skill_proficiencies: [],
      });
      expect(hasRemarkableAthlete(champion)).toBe(true);
      // STR 10 (+0) Athletics -> 0 + 2 = 2
      expect(skillModifier(champion, skill('Athletics', 'STR'))).toBe(2);
      // DEX 18 (+4) Stealth -> 4 + 2 = 6
      expect(skillModifier(champion, skill('Stealth', 'DEX'))).toBe(6);
      // WIS 16 (+3) Insight -> does not apply to WIS, remains 3
      expect(skillModifier(champion, skill('Insight', 'WIS'))).toBe(3);
    });

    it('does not stack Jack of All Trades and Remarkable Athlete on the same check', () => {
      // Multiclass Bard 2 / Champion 7, PB +4, half-prof = 2
      const multiclass = hero({
        char_class: 'Bard',
        char_level: 9,
        classes: [
          { class_name: 'Bard', level: 2 },
          { class_name: 'Fighter', level: 7, subclass: 'Champion' },
        ],
        proficiency_bonus: 4,
        skill_proficiencies: [],
      });
      expect(hasJackOfAllTrades(multiclass)).toBe(true);
      expect(hasRemarkableAthlete(multiclass)).toBe(true);
      // STR 10 (+0) Athletics: bonus is +2 (not +4)
      expect(skillModifier(multiclass, skill('Athletics', 'STR'))).toBe(2);
    });

    it('under 2024 RAW, Champion Remarkable Athlete unlocks at Level 3 and does not grant flat half-proficiency', () => {
      // 2024 Champion level 3, PB +2
      const champion2024 = hero({
        char_class: 'Fighter',
        subclass: 'Champion',
        char_level: 3,
        dnd_edition: '2024 Revision',
        proficiency_bonus: 2,
        skill_proficiencies: [],
      });
      expect(is2024Edition(champion2024)).toBe(true);
      expect(hasRemarkableAthlete(champion2024)).toBe(true);
      expect(hasInitiativeAdvantage(champion2024)).toBe(true);
      expect(hasAthleticsAdvantage(champion2024)).toBe(true);

      // In 2024, Remarkable Athlete grants Advantage, NOT flat numerical half-proficiency
      // STR 10 (+0) Athletics -> 0 + 0 = 0 (NOT +1)
      expect(skillModifier(champion2024, skill('Athletics', 'STR'))).toBe(0);
      // DEX 18 (+4) Stealth -> 4 + 0 = 4 (NOT +1)
      expect(skillModifier(champion2024, skill('Stealth', 'DEX'))).toBe(4);
    });
  });

  describe('skillModifierString', () => {
    it.each<[string, SkillDefinition['ability'], string]>([
      ['Insight', 'WIS', '+3'],
      ['Deception', 'CHA', '-1'],
      ['Athletics', 'STR', '+0'],
    ])('formats %s as %s', (name, ability, expected) => {
      expect(skillModifierString(hero(), skill(name, ability))).toBe(expected);
    });
  });

  describe('findSkill', () => {
    it('ignores the case the DM typed', () => {
      expect(findSkill(ALL_SKILLS, 'sleight of hand')?.name).toBe('Sleight of Hand');
      expect(findSkill(ALL_SKILLS, 'PERCEPTION')?.name).toBe('Perception');
    });

    it('returns nothing for a name that is not a skill', () => {
      expect(findSkill(ALL_SKILLS, 'DEX')).toBeUndefined();
    });
  });

  describe('passiveInvestigationOf & passiveInsightOf', () => {
    it('computes 2014 passive Investigation/Insight with Observant (+5 Investigation) and L1 Exhaustion (-5)', () => {
      const detective = hero({
        dnd_edition: '2014 Edition',
        stats: { STR: 10, DEX: 14, CON: 12, INT: 16, WIS: 14, CHA: 10 },
        proficiency_bonus: 3,
        skill_proficiencies: ['Investigation', 'Insight'],
        features_traits: [{ name: 'Observant', description: '+5 to passive Perception and Investigation' }],
      });
      // Investigation: 10 + 3 (INT) + 3 (PB) + 5 (Observant) = 21
      expect(passiveInvestigationOf(detective)).toBe(21);
      // Perception: 10 + 2 (WIS) + 5 (Observant) = 17
      expect(passivePerceptionOf(detective)).toBe(17);
      // Insight: 10 + 2 (WIS) + 3 (PB) = 15
      expect(passiveInsightOf(detective)).toBe(15);

      const exhausted = { ...detective, exhaustion_level: 1 };
      expect(passiveInvestigationOf(exhausted)).toBe(16);
      expect(passivePerceptionOf(exhausted)).toBe(12);
      expect(passiveInsightOf(exhausted)).toBe(10);
    });

    it('computes 2024 passive Investigation/Insight with -2 per exhaustion level and no 2014 +5 Observant bonus', () => {
      const scholar2024 = hero({
        dnd_edition: '2024 Revision (5.5e)',
        stats: { STR: 10, DEX: 14, CON: 12, INT: 16, WIS: 14, CHA: 10 },
        proficiency_bonus: 3,
        skill_proficiencies: ['Investigation', 'Insight'],
        features_traits: [{ name: 'Observant', description: '2024 Observant feat' }],
        exhaustion_level: 2,
      });
      // Investigation: 10 + (3 + 3 - 4) = 12
      expect(passiveInvestigationOf(scholar2024)).toBe(12);
      // Perception: 10 + (2 - 4) = 8 (no 2014 +5 flat Observant bonus under 2024 rules)
      expect(passivePerceptionOf(scholar2024)).toBe(8);
      // Insight: 10 + (2 + 3 - 4) = 11
      expect(passiveInsightOf(scholar2024)).toBe(11);
    });
  });

  describe('class resource helpers', () => {
    it('adds, edits auto bonus adjustments, updates current immutably, and deletes pools', () => {
      const added = upsertClassResourceList([], null, {
        name: 'Lucky Points',
        max: 3,
        recharge: 'long',
        current: 3,
        bonus: 0,
      })!;
      expect(added).toEqual([{ name: 'Lucky Points', current: 3, max: 3, recharge: 'long' }]);
      expect(upsertClassResourceList(added, null, { name: '  ', max: 3, recharge: 'long', current: 3, bonus: 0 })).toBeNull();

      const autoPool = { name: 'Rage', current: 2, max: 3, bonus: 1, recharge: 'long' as const, auto: true };
      expect(resourceRulesMax(autoPool)).toBe(2);
      expect(resourceEditedMax(autoPool, 3, 2)).toBe(4);

      const editedAuto = upsertClassResourceList([autoPool], autoPool, {
        name: 'Ignored',
        max: 3,
        recharge: 'short',
        current: 5,
        bonus: 2,
      })!;
      expect(editedAuto[0].max).toBe(4);
      expect(editedAuto[0].current).toBe(4);
      expect(editedAuto[0].bonus).toBe(2);

      const decremented = setClassResourceCurrent(editedAuto, editedAuto[0], -3);
      expect(decremented[0].current).toBe(0);
      expect(removeClassResourceAt(decremented, 0)).toEqual([]);
    });
  });
});

// --------------------------------------------------------------------------- //

describe('hit dice', () => {
  /**
   * There used to be two class → die lookups that disagreed: the player sheet
   * matched substrings, the class-combat table matched exactly. A wizard whose
   * sheet said `1d10` was shown "1d10+2" by the action dock and then handed a d6
   * by the short rest. This is now the only lookup.
   */
  describe('hitDieSize', () => {
    it.each([
      ['Barbarian', 12],
      ['Fighter', 10],
      ['Paladin', 10],
      ['Ranger', 10],
      ['Sorcerer', 6],
      ['Wizard', 6],
      ['Rogue', 8],
      ['Warlock', 8],
      ['Artificer', 8],
    ])('gives a %s a d%i', (char_class, expected) => {
      expect(hitDieSize({ char_class })).toBe(expected);
    });

    it('lets the sheet outrank the class table', () => {
      expect(hitDieSize({ char_class: 'Wizard', hit_dice: '5d10' })).toBe(10);
      expect(hitDieSize({ char_class: 'Wizard', hit_dice: 'd12' })).toBe(12);
    });

    it('falls back to the class table when the string is malformed or missing', () => {
      expect(hitDieSize({ char_class: 'Barbarian', hit_dice: 'five' })).toBe(12);
      expect(hitDieSize({ char_class: 'Barbarian', hit_dice: '3' })).toBe(12);
      expect(hitDieSize({ char_class: 'Barbarian', hit_dice: '' })).toBe(12);
      expect(hitDieSize({ char_class: 'Barbarian' })).toBe(12);
    });

    it('finds the class inside a free-text subclass string', () => {
      // `char_class` is a free-text field; this is what heroes actually hold.
      expect(hitDieSize({ char_class: 'Eldritch Knight Fighter' })).toBe(10);
      expect(hitDieSize({ char_class: 'Barbarian (Totem Warrior)' })).toBe(12);
      expect(hitDieSize({ char_class: 'Arcane Trickster Rogue' })).toBe(8);
    });

    it('resolves a multiclass string to the first class in table order', () => {
      expect(hitDieSize({ char_class: 'Fighter/Wizard' })).toBe(10);
    });

    it('falls back to a d8 for no class at all, or one it does not know', () => {
      expect(hitDieSize({ char_class: '' })).toBe(8);
      expect(hitDieSize({ char_class: 'Blood Hunter' })).toBe(8);
      expect(hitDieSize(null)).toBe(8);
    });
  });

  describe('availableHitDice', () => {
    it('is the level minus what has been spent', () => {
      expect(availableHitDice(hero({ char_level: 5, hit_dice_used: 2 }))).toBe(3);
      expect(availableHitDice(hero({ char_level: 5 }))).toBe(5);
    });

    it('never goes negative, however many the sheet claims were spent', () => {
      expect(availableHitDice(hero({ char_level: 5, hit_dice_used: 9 }))).toBe(0);
      expect(availableHitDice(hero({ char_level: 0, hit_dice_used: 0 }))).toBe(1);
      expect(availableHitDice(null)).toBe(0);
    });
  });

  describe('conModifier', () => {
    it('is the CON ability modifier', () => {
      expect(conModifier(hero())).toBe(2);
      expect(conModifier(hero({ stats: { ...hero().stats, CON: 6 } }))).toBe(-2);
    });
  });
});

// --------------------------------------------------------------------------- //

describe('short rest', () => {
  describe('planShortRest', () => {
    it('spends what was asked for when the dice are there', () => {
      const plan = planShortRest(hero({ char_level: 5, hit_dice_used: 0 }), 3);

      expect(plan).toEqual({ diceSpent: 3, dieSize: 10, conModifier: 2, conBonus: 6 });
    });

    it('refuses to spend more hit dice than are left', () => {
      // Level 3, two already spent: one die remains, whatever the stepper says.
      const plan = planShortRest(hero({ char_level: 3, hit_dice_used: 2 }), 5);

      expect(plan?.diceSpent).toBe(1);
    });

    it('always spends at least one die', () => {
      expect(planShortRest(hero(), 0)?.diceSpent).toBe(1);
      expect(planShortRest(hero(), -4)?.diceSpent).toBe(1);
    });

    it('returns nothing at all when there are no dice to spend', () => {
      expect(planShortRest(hero({ char_level: 3, hit_dice_used: 3 }), 1)).toBeNull();
      expect(planShortRest(null, 1)).toBeNull();
    });

    it('applies CON once per die spent', () => {
      const tough = hero({ char_level: 5, hit_dice_used: 0, stats: { ...hero().stats, CON: 18 } });

      expect(planShortRest(tough, 3)?.conBonus).toBe(12);
    });

    it('respects overrideDieSize when provided for multiclass rest planning and caps to that class pool', () => {
      const multiclassChar = hero({
        char_class: 'Barbarian',
        char_level: 8,
        classes: [
          { class_name: 'Barbarian', level: 5 },
          { class_name: 'Wizard', level: 3 },
        ],
      });

      // Default uses Barbarian hit die (d12)
      expect(planShortRest(multiclassChar, 1)?.dieSize).toBe(12);
      // Explicit override specifies Wizard die pool (d6)
      expect(planShortRest(multiclassChar, 2, 6)?.dieSize).toBe(6);
      // Requesting 5 Wizard d6 dice caps at Wizard level (3)
      expect(planShortRest(multiclassChar, 5, 6)?.diceSpent).toBe(3);
    });

    it('allows a Warlock to take a 0-dice short rest to recover Pact Magic slots', () => {
      const warlock = hero({
        char_class: 'Warlock',
        char_level: 3,
        hit_dice_used: 3,
      });

      const plan = planShortRest(warlock, 0);
      expect(plan).toEqual({
        diceSpent: 0,
        dieSize: 8,
        conModifier: 2,
        conBonus: 0,
      });
    });
  });

  describe('availableHitDieOptions', () => {
    it('returns empty array if char is null or undefined', () => {
      expect(availableHitDieOptions(null)).toEqual([]);
      expect(availableHitDieOptions(undefined)).toEqual([]);
    });

    it('returns single option for single-class character', () => {
      const single = hero({ char_class: 'Paladin', char_level: 4 });
      const options = availableHitDieOptions(single);
      expect(options).toEqual([
        { className: 'Paladin', level: 4, dieSize: 10, used: 0, remaining: 4 },
      ]);
    });

    it('returns all class hit die options for multiclass character', () => {
      const multi = hero({
        char_class: 'Barbarian',
        char_level: 8,
        classes: [
          { class_name: 'Barbarian', level: 5 },
          { class_name: 'Wizard', level: 3 },
        ],
      });
      const options = availableHitDieOptions(multi);
      expect(options).toEqual([
        { className: 'Barbarian', level: 5, dieSize: 12, used: 0, remaining: 5 },
        { className: 'Wizard', level: 3, dieSize: 6, used: 0, remaining: 3 },
      ]);
    });
  });

  describe('resolveShortRest', () => {
    const plan = { diceSpent: 2, dieSize: 10, conModifier: 2, conBonus: 4 };

    it('heals by the rolled total and books the dice as spent', () => {
      const char = hero({ hp_max: 44, hp_current: 20, hit_dice_used: 1 });
      const rest = resolveShortRest(char, plan, 15);

      expect(rest).toEqual({
        rolled: 15,
        hpGained: 15,
        hpBefore: 20,
        hpAfter: 35,
        hitDiceUsed: 3,
        hitDiceUsedBySize: { d10: 2 },
        restoresPactSlots: false,
      });
    });

    it('never heals past the maximum', () => {
      const char = hero({ hp_max: 44, hp_current: 40 });

      expect(resolveShortRest(char, plan, 20).hpAfter).toBe(44);
    });

    it('starts from full HP when the sheet never wrote a current value', () => {
      const char = hero({ hp_max: 44, hp_current: undefined });
      const rest = resolveShortRest(char, plan, 8);

      expect(rest.hpBefore).toBe(44);
      expect(rest.hpAfter).toBe(44);
    });

    it('cannot make a hit die deal damage', () => {
      // 1 on a d6 with CON -2 is a total of -1. A rest is never a wound.
      const frail = hero({ hp_max: 20, hp_current: 10, stats: { ...hero().stats, CON: 6 } });
      const rest = resolveShortRest(frail, { ...plan, conModifier: -2, conBonus: -4 }, -1);

      expect(rest.rolled).toBe(0);
      expect(rest.hpGained).toBe(0);
      expect(rest.hpAfter).toBe(10);
    });

    it('gives a warlock their pact slots back, and nobody else theirs', () => {
      expect(resolveShortRest(hero({ char_class: 'Warlock' }), plan, 5).restoresPactSlots).toBe(
        true
      );
      expect(
        resolveShortRest(hero({ char_class: 'Hexblade Warlock' }), plan, 5).restoresPactSlots
      ).toBe(true);
      expect(resolveShortRest(hero({ char_class: 'Ranger' }), plan, 5).restoresPactSlots).toBe(
        false
      );
      expect(resolveShortRest(hero({ char_class: '' }), plan, 5).restoresPactSlots).toBe(false);
    });

    /**
     * The sheet used to report the rolled total as HP healed: at 40/44 a rolled
     * 20 announced "Healed for +20 HP! (40 ➡️ 44)", which is four points of
     * healing described as twenty. The two numbers are separate now — the roll
     * display shows `rolled`, the message shows `hpGained`.
     */
    it('separates what was rolled from what the hero actually got', () => {
      const rest = resolveShortRest(hero({ hp_max: 44, hp_current: 40 }), plan, 20);

      expect(rest.rolled).toBe(20);
      expect(rest.hpGained).toBe(4);
      expect(rest.hpAfter - rest.hpBefore).toBe(rest.hpGained);
    });

    it('gains nothing at full health', () => {
      const rest = resolveShortRest(hero({ hp_max: 44, hp_current: 44 }), plan, 12);

      expect(rest.rolled).toBe(12);
      expect(rest.hpGained).toBe(0);
    });
  });
});

// --------------------------------------------------------------------------- //

describe('long rest', () => {
  it('restores full HP', () => {
    expect(resolveLongRest(hero({ hp_max: 44, hp_current: 3 })).hpCurrent).toBe(44);
  });

  it('gives back half the hero total hit dice', () => {
    const rest = resolveLongRest(hero({ char_level: 5, hit_dice_used: 5 }));

    expect(rest.hitDiceRecovered).toBe(2);
    expect(rest.hitDiceUsed).toBe(3);
  });

  it('gives a level 1 hero their single die back rather than nothing', () => {
    // floor(1 / 2) is 0, which would make a long rest worthless at level 1.
    const rest = resolveLongRest(hero({ char_level: 1, hit_dice_used: 1 }));

    expect(rest.hitDiceRecovered).toBe(1);
    expect(rest.hitDiceUsed).toBe(0);
  });

  it('cannot push the spent count below zero', () => {
    const rest = resolveLongRest(hero({ char_level: 9, hit_dice_used: 1 }));

    expect(rest.hitDiceRecovered).toBe(4);
    expect(rest.hitDiceUsed).toBe(0);
  });

  it('treats a sheet with no level as level 1', () => {
    expect(resolveLongRest(hero({ char_level: 0, hit_dice_used: 0 })).hitDiceRecovered).toBe(1);
  });

  it('restores every spell slot', () => {
    const slots = { level_1: { max: 4, used: 4 }, level_2: { max: 3, used: 1 } };

    expect(restoreAllSpellSlots(slots)).toEqual({
      level_1: { max: 4, used: 0 },
      level_2: { max: 3, used: 0 },
    });
  });

  it('has nothing to restore for a hero with no slots', () => {
    expect(restoreAllSpellSlots(undefined)).toEqual({});
  });
});

// --------------------------------------------------------------------------- //

describe('spell slots', () => {
  const slots = () => ({ level_1: { max: 4, used: 1 }, level_2: { max: 3, used: 3 } });

  it('keys a level the way the sheet does', () => {
    expect(spellSlotKey(3)).toBe('level_3');
  });

  describe('reading', () => {
    it('reads max and used off the sheet', () => {
      const char = hero({ spell_slots: slots() });

      expect(spellSlotMax(char, 1)).toBe(4);
      expect(spellSlotUsed(char, 1)).toBe(1);
      expect(hasSpellSlotLevel(char, 1)).toBe(true);
    });

    it('reports a level the sheet does not have as zero', () => {
      const char = hero({ spell_slots: slots() });

      expect(spellSlotMax(char, 9)).toBe(0);
      expect(spellSlotUsed(char, 9)).toBe(0);
      expect(hasSpellSlotLevel(char, 9)).toBe(false);
      expect(hasSpellSlotLevel(hero(), 1)).toBe(false);
      expect(hasSpellSlotLevel(null, 1)).toBe(false);
      expect(spellSlotMax(null, 1)).toBe(0);
      expect(spellSlotUsed(null, 1)).toBe(0);
    });
  });

  describe('spendSpellSlot', () => {
    it('spends one', () => {
      expect(spendSpellSlot(slots(), 1)['level_1']).toEqual({ max: 4, used: 2 });
    });

    it('cannot push used past max', () => {
      // level_2 is already 3 of 3.
      expect(spendSpellSlot(slots(), 2)['level_2']).toEqual({ max: 3, used: 3 });
    });

    it('leaves the other levels alone', () => {
      expect(spendSpellSlot(slots(), 1)['level_2']).toEqual({ max: 3, used: 3 });
    });

    /**
     * The old code invented an unrecorded level with four slots — four being a
     * guess, not a rule — so anything that asked to spend a 9th-level slot handed
     * a level 1 wizard four of them.
     */
    it('is a no-op for a level the sheet does not have', () => {
      expect(spendSpellSlot(slots(), 5)).toEqual(slots());
      expect(spendSpellSlot(slots(), 5)['level_5']).toBeUndefined();
      expect(spendSpellSlot(undefined, 1)).toEqual({});
    });
  });

  describe('regainSpellSlot', () => {
    it('gives one back', () => {
      expect(regainSpellSlot(slots(), 2)['level_2']).toEqual({ max: 3, used: 2 });
    });

    it('cannot go below zero', () => {
      const spent = { level_1: { max: 4, used: 0 } };

      expect(regainSpellSlot(spent, 1)['level_1']).toEqual({ max: 4, used: 0 });
    });

    it('is a no-op for a level the sheet does not have', () => {
      expect(regainSpellSlot(slots(), 5)).toEqual(slots());
      expect(regainSpellSlot(undefined, 1)).toEqual({});
    });
  });
});

// --------------------------------------------------------------------------- //

describe('hit points', () => {
  it('reads an unwritten current HP as full health', () => {
    expect(currentHp(hero({ hp_max: 44, hp_current: undefined }))).toBe(44);
    expect(currentHp(hero({ hp_max: 44, hp_current: 0 }))).toBe(0);
  });

  it('clamps between zero and the maximum', () => {
    expect(clampHp(-5, 20)).toBe(0);
    expect(clampHp(25, 20)).toBe(20);
    expect(clampHp(12, 20)).toBe(12);
  });

  describe('adjustedHp', () => {
    it('applies the delta', () => {
      expect(adjustedHp(hero({ hp_max: 44, hp_current: 20 }), -7)).toBe(13);
      expect(adjustedHp(hero({ hp_max: 44, hp_current: 20 }), 7)).toBe(27);
    });

    it('stops at zero', () => {
      expect(adjustedHp(hero({ hp_max: 44, hp_current: 3 }), -10)).toBe(0);
    });

    it('goes no further down once the hero is already at zero', () => {
      expect(adjustedHp(hero({ hp_max: 44, hp_current: 0 }), -1)).toBe(0);
    });

    it('stops at the maximum', () => {
      expect(adjustedHp(hero({ hp_max: 44, hp_current: 40 }), 10)).toBe(44);
      expect(adjustedHp(hero({ hp_max: 44, hp_current: undefined }), 5)).toBe(44);
    });
  });

  describe('isIncapacitated', () => {
    it('returns false for healthy characters even when hp_current is undefined (Issue DEF-CR-01)', () => {
      expect(isIncapacitated(hero({ hp_max: 44, hp_current: undefined }))).toBe(false);
      expect(isIncapacitated(hero({ hp_max: 44, hp_current: 44 }))).toBe(false);
    });

    it('returns true when current HP is 0', () => {
      expect(isIncapacitated(hero({ hp_max: 44, hp_current: 0 }))).toBe(true);
    });

    it('returns true when afflicted by an incapacitating condition', () => {
      expect(isIncapacitated(hero({ hp_max: 44, hp_current: 30, conditions: ['Incapacitated'] }))).toBe(true);
      expect(isIncapacitated(hero({ hp_max: 44, hp_current: 30, conditions: ['unconscious'] }))).toBe(true);
      expect(isIncapacitated(hero({ hp_max: 44, hp_current: 30, conditions: ['Paralyzed'] }))).toBe(true);
      expect(isIncapacitated(hero({ hp_max: 44, hp_current: 30, conditions: ['Petrified'] }))).toBe(true);
      expect(isIncapacitated(hero({ hp_max: 44, hp_current: 30, conditions: ['Stunned'] }))).toBe(true);
    });

    it('returns false for non-incapacitating conditions when HP > 0', () => {
      expect(isIncapacitated(hero({ hp_max: 44, hp_current: 30, conditions: ['Poisoned', 'Charmed', 'Frightened'] }))).toBe(false);
    });
  });
});

// --------------------------------------------------------------------------- //

describe('level up', () => {
  const analysis = { new_total_hp: 52 };

  it('advances the level by one', () => {
    expect(levelUp(hero({ char_level: 5 }), analysis).char_level).toBe(6);
    expect(levelUp(hero({ char_level: 0 }), analysis).char_level).toBe(2);
  });

  it('takes the new maximum from the analysis and heals to it', () => {
    const advanced = levelUp(hero({ hp_max: 44, hp_current: 9 }), analysis);

    // Pinned: levelling up is a full heal on this sheet, whatever the hero's HP was.
    expect(advanced.hp_max).toBe(52);
    expect(advanced.hp_current).toBe(52);
  });

  it('appends the new features to the ones already on the sheet', () => {
    const existing = { name: 'Favored Enemy', description: 'Humanoids' };
    const gained = { name: 'Extra Attack', description: 'Attack twice.' };

    const advanced = levelUp(hero({ features_traits: [existing] }), {
      ...analysis,
      new_features: [gained],
    });

    expect(advanced.features_traits).toEqual([existing, gained]);
  });

  it('starts the list when the sheet had none', () => {
    const gained = { name: 'Extra Attack', description: 'Attack twice.' };

    expect(levelUp(hero(), { ...analysis, new_features: [gained] }).features_traits).toEqual([
      gained,
    ]);
  });

  it('leaves the existing features alone when the analysis brought none', () => {
    // Undefined rather than `[]`, so the caller knows not to overwrite the list.
    expect(levelUp(hero({ features_traits: [] }), analysis).features_traits).toBeUndefined();
  });

  it('does not touch the sheet it was given', () => {
    const char = hero({ char_level: 4, hp_max: 44, proficiency_bonus: 2 });
    levelUp(char, analysis);

    expect(char.char_level).toBe(4);
    expect(char.hp_max).toBe(44);
    expect(char.proficiency_bonus).toBe(2);
  });

  /**
   * The level-up used to leave `proficiency_bonus` exactly as it found it, so a
   * hero crossing level 5 kept a stale +2 on every proficient skill, save and
   * attack until someone edited the sheet by hand.
   */
  it('recalculates the proficiency bonus from the new level', () => {
    expect(levelUp(hero({ char_level: 4, proficiency_bonus: 2 }), analysis)).toMatchObject({
      char_level: 5,
      proficiency_bonus: 3,
    });
  });

  it('leaves the bonus alone on a level that does not cross a threshold', () => {
    expect(levelUp(hero({ char_level: 5, proficiency_bonus: 3 }), analysis)).toMatchObject({
      char_level: 6,
      proficiency_bonus: 3,
    });
  });
});

describe('2024 Weapon Masteries rules', () => {
  const { getMasteryDefinition, calculateToppleDc, WEAPON_MASTERIES } = require('./weapon-masteries');

  it('contains all 8 official 2024 weapon masteries', () => {
    const keys = Object.keys(WEAPON_MASTERIES);
    expect(keys).toEqual(
      expect.arrayContaining(['Cleave', 'Graze', 'Nick', 'Push', 'Sap', 'Slow', 'Topple', 'Vex'])
    );
  });

  it('finds mastery definitions case-insensitively', () => {
    const topple = getMasteryDefinition('topple');
    expect(topple).toBeDefined();
    expect(topple?.name).toBe('Topple');
    expect(topple?.trigger).toBe('Hit');
    expect(topple?.hasSaveDc).toBe(true);

    const vex = getMasteryDefinition('VEX');
    expect(vex?.name).toBe('Vex');
    expect(vex?.trigger).toBe('Damage');
  });

  it('calculates Topple Save DC accurately according to 8 + abilityMod + PB', () => {
    // 8 + STR(+3) + PB(+2) = 13
    expect(calculateToppleDc(3, 2)).toBe(13);
    // 8 + STR(+4) + PB(+3) = 15
    expect(calculateToppleDc(4, 3)).toBe(15);
  });
});

describe('Multiclass Pact Magic & 2024 Short Rest Resource Recovery', () => {
  const { restorePactSpellSlots, spendSpellSlot } = require('./spell-slots');
  const { rechargeShortRestResources } = require('./rest');

  it('prevents Short Rest from recharging regular Paladin slots on a Paladin/Warlock multiclass', () => {
    // Paladin 4 (3 L1 slots) + Warlock 2 (2 L1 Pact slots) = 5 max, 2 pact_max
    let slots = {
      level_1: { max: 5, used: 0, pact_max: 2, pact_used: 0 },
      pact: { max: 2, used: 0, level: 1 },
    };
    // Spend 4 slots total (2 Pact + 2 Paladin)
    slots = spendSpellSlot(slots, 1);
    slots = spendSpellSlot(slots, 1);
    slots = spendSpellSlot(slots, 1);
    slots = spendSpellSlot(slots, 1);
    expect(slots.level_1.used).toBe(4);
    expect(slots.level_1.pact_used).toBe(2);

    // First Short Rest recovers the 2 Pact Magic slots (leaving 2 Paladin slots spent)
    slots = restorePactSpellSlots(slots, 1, 2);
    expect(slots.level_1.used).toBe(2);
    expect(slots.level_1.pact_used).toBe(0);
    expect(slots.pact.used).toBe(0);

    // A second consecutive Short Rest without spending Pact slots recovers 0 Paladin slots!
    slots = restorePactSpellSlots(slots, 1, 2);
    expect(slots.level_1.used).toBe(2);
  });

  it('restores +1 use on 2024 Rage, Second Wind, Channel Divinity & Wild Shape on Short Rest', () => {
    const pools = [
      { name: 'Rage', current: 0, max: 3, recharge: 'long' as const },
      { name: 'Second Wind', current: 0, max: 3, recharge: 'short' as const },
      { name: 'Channel Divinity', current: 0, max: 2, recharge: 'short' as const },
      { name: 'Focus Points', current: 1, max: 5, recharge: 'short' as const },
    ];
    const after2024 = rechargeShortRestResources(pools, '2024 Revision');
    expect(after2024.find((p: any) => p.name === 'Rage')?.current).toBe(1);
    expect(after2024.find((p: any) => p.name === 'Second Wind')?.current).toBe(1);
    expect(after2024.find((p: any) => p.name === 'Channel Divinity')?.current).toBe(1);
    expect(after2024.find((p: any) => p.name === 'Focus Points')?.current).toBe(5);
  });
});

describe('2014 vs 2024 Exhaustion & Pact Slot Regain QA Fixes', () => {
  const { calculateWeaponBreakdown } = require('./weapon-calc');

  it('applies -2/lvl exhaustion D20 penalty only in 2024 Revision', () => {
    const c2024 = hero({
      dnd_edition: '2024 Revision (5.5e)',
      exhaustion_level: 2,
      stats: { STR: 10, DEX: 16, CON: 14, INT: 12, WIS: 14, CHA: 10 },
      skill_proficiencies: ['Perception'],
    });
    const c2014 = hero({
      dnd_edition: '2014 Edition',
      exhaustion_level: 2,
      stats: { STR: 10, DEX: 16, CON: 14, INT: 12, WIS: 14, CHA: 10 },
      skill_proficiencies: ['Perception'],
    });

    expect(exhaustionD20Penalty(c2024)).toBe(4);
    expect(exhaustionD20Penalty(c2014)).toBe(0);

    // Perception: WIS (+2) + Prof (+3) = +5; minus 4 under 2024 Exh 2 -> +1
    expect(skillModifier(c2024, skill('Perception', 'WIS'))).toBe(1);
    expect(skillModifier(c2014, skill('Perception', 'WIS'))).toBe(5);

    // INT save fallback: +1 -> -3 under 2024 Exh 2
    expect(savingThrowModifier(c2024, 'INT')).toBe(-3);
    expect(savingThrowModifier(c2014, 'INT')).toBe(1);

    const wpnBd2024 = calculateWeaponBreakdown(
      { name: 'Rapier', damage_dice: '1d8 piercing', properties: 'Finesse' },
      c2024
    );
    const wpnBd2014 = calculateWeaponBreakdown(
      { name: 'Rapier', damage_dice: '1d8 piercing', properties: 'Finesse' },
      c2014
    );
    // DEX (+3) + Prof (+3) = +6; minus 4 -> +2 under 2024 Exh 2
    expect(wpnBd2024.attack.total).toBe(2);
    expect(wpnBd2024.attack.formulaText).toContain('Exh (-4)');
    expect(wpnBd2014.attack.total).toBe(6);
    expect(wpnBd2014.attack.formulaText).not.toContain('Exh');
  });

  it('restores 2014 L4 HP Max when exhaustion drops to L3 and applies edition hit-dice rest rules', () => {
    const l5_2014 = hero({
      dnd_edition: '2014 Edition',
      char_level: 5,
      hp_max: 22,
      base_hp_max: 44,
      exhaustion_level: 4,
      hit_dice_used: 4,
    });
    const res2014 = resolveLongRest(l5_2014);
    expect(res2014.exhaustionLevel).toBe(3);
    expect(res2014.hpMax).toBe(44);
    expect(res2014.hitDiceRecovered).toBe(2);
    expect(res2014.hitDiceUsed).toBe(2);

    const l5_2024 = hero({
      dnd_edition: '2024 Revision (5.5e)',
      char_level: 5,
      hp_max: 44,
      exhaustion_level: 2,
      hit_dice_used: 4,
    });
    const res2024 = resolveLongRest(l5_2024);
    expect(res2024.exhaustionLevel).toBe(1);
    expect(res2024.hitDiceRecovered).toBe(5);
    expect(res2024.hitDiceUsed).toBe(0);
  });

  it('decrements mirrored pact.used when regaining a pact-backed slot level', () => {
    const slots = {
      level_3: { max: 2, used: 2, pact_max: 2, pact_used: 2 },
      pact: { max: 2, used: 2, level: 3 },
    };
    const regained = regainSpellSlot(slots as any, 3);
    expect(regained['level_3'].used).toBe(1);
    expect((regained['level_3'] as any).pact_used).toBe(1);
    expect(regained['pact'].used).toBe(1);
  });
});

describe('Code Review Regression Fixes (Rules)', () => {
  const { calculateWeaponBreakdown } = require('./weapon-calc');
  const {
    getMaxPreparedSpells,
    getMaxOriginFeats,
    getMaxGeneralFeats,
  } = require('./recommendations');

  it('includes 2024 Artificer in halfCaster table for getMaxPreparedSpells', () => {
    expect(getMaxPreparedSpells('Artificer', 5, 4, true)).toBe(6);
    expect(getMaxPreparedSpells('Artificer', 5, 4, false)).toBe(6); // floor(5/2) + 4 = 6
    expect(getMaxPreparedSpells('Artificer', 1, 3, true)).toBe(2);
  });

  it('grants Human (2024) 2 origin feats without treating half-races as Human, and sums multiclass general feats', () => {
    expect(getMaxOriginFeats('Human (2024)', '2024 Revision (5.5e)')).toBe(2);
    expect(getMaxOriginFeats('Half-Elf', '2024 Revision (5.5e)')).toBe(1);
    expect(
      getMaxGeneralFeats('Fighter', 8, [
        { class_name: 'Fighter', level: 4 },
        { class_name: 'Rogue', level: 4 },
      ])
    ).toBe(2);
  });

  it('treats Dart as finesse/ranged and includes global weapon bonuses', () => {
    const rogue = hero({
      stats: { STR: 8, DEX: 18, CON: 12, INT: 10, WIS: 12, CHA: 10 },
      proficiency_bonus: 3,
      global_attack_bonus: 2,
      global_damage_bonus: 1,
    });
    const bd = calculateWeaponBreakdown({ name: 'Dart', damage_dice: '1d4 piercing' }, rogue);
    // DEX +4 + Prof +3 + Global +2 = +9 attack; DEX +4 + Global +1 = +5 damage
    expect(bd.attack.statName).toBe('DEX');
    expect(bd.attack.total).toBe(9);
    expect(bd.damage.totalBonus).toBe(5);
  });

  it('prefers authoritative char.skills[name] value when present and numeric', () => {
    const customHero = hero({
      stats: { STR: 10, DEX: 12, CON: 12, INT: 10, WIS: 14, CHA: 10 },
      proficiency_bonus: 3,
      skill_proficiencies: ['Perception'],
      skills: { Perception: 11 },
    });
    expect(skillModifier(customHero, skill('Perception', 'WIS'))).toBe(11);
  });

  it('formats single-class and multiclass summaries cleanly', () => {
    const single = hero({ char_class: 'Paladin', char_level: 5, subclass: 'Oath of Devotion' });
    expect(formatClassSummary(single, 'long')).toBe('Paladin • Level 5');
    expect(formatClassSummary(single, 'compact')).toBe('Paladin Lv 5');
    expect(formatSubclassSummary(single)).toBe('Oath of Devotion');

    const multi = hero({
      char_class: 'Paladin',
      char_level: 8,
      subclass: 'Oath of Devotion',
      classes: [
        { class_name: 'Paladin', level: 5, subclass: 'Oath of Devotion' },
        { class_name: 'Sorcerer', level: 3, subclass: 'Draconic Sorcery' },
      ],
    });
    expect(formatClassSummary(multi, 'long')).toBe('Paladin 5 / Sorcerer 3');
    expect(formatClassSummary(multi, 'compact')).toBe('Paladin 5 / Sorcerer 3');
    expect(formatSubclassSummary(multi)).toBe('Oath of Devotion / Draconic Sorcery');
  });
});

describe('DM Controls, 2014 vs 2024 Exhaustion Parity, Roll Modes & Passive Perception', () => {
  it('computes effectiveExhaustionLevel, isDeceasedByExhaustion, and exhaustionD20Penalty with bypass', () => {
    const h2024 = hero({ dnd_edition: '2024 Revision (5.5e)', exhaustion_level: 3 });
    expect(effectiveExhaustionLevel(h2024)).toBe(3);
    expect(isDeceasedByExhaustion(h2024)).toBe(false);
    expect(exhaustionD20Penalty(h2024)).toBe(6);

    const deadHero = hero({ dnd_edition: '2014 Edition', exhaustion_level: 6 });
    expect(isDeceasedByExhaustion(deadHero)).toBe(true);
    expect(exhaustionD20Penalty(deadHero)).toBe(0); // 2014 uses Disadvantage instead of flat penalty

    const waived = hero({ dnd_edition: '2024 Revision (5.5e)', exhaustion_level: 6, exhaustion_bypass: true });
    expect(effectiveExhaustionLevel(waived)).toBe(0);
    expect(isDeceasedByExhaustion(waived)).toBe(false);
    expect(exhaustionD20Penalty(waived)).toBe(0);
  });

  it('enforces 2014 Exhaustion Disadvantage thresholds and adv/dis cancellation', () => {
    const h2014L1 = hero({ dnd_edition: '2014 Edition', exhaustion_level: 1 });
    expect(hasExhaustionDisadvantage(h2014L1, 'check')).toBe(true);
    expect(hasExhaustionDisadvantage(h2014L1, 'initiative')).toBe(true);
    expect(hasExhaustionDisadvantage(h2014L1, 'save')).toBe(false);
    expect(hasExhaustionDisadvantage(h2014L1, 'attack')).toBe(false);

    const h2014L3 = hero({ dnd_edition: '2014 Edition', exhaustion_level: 3 });
    expect(hasExhaustionDisadvantage(h2014L3, 'save')).toBe(true);
    expect(hasExhaustionDisadvantage(h2014L3, 'attack')).toBe(true);

    const h2014Waived = hero({ dnd_edition: '2014 Edition', exhaustion_level: 5, exhaustion_bypass: true });
    expect(hasExhaustionDisadvantage(h2014Waived, 'check')).toBe(false);
    expect(hasExhaustionDisadvantage(h2014Waived, 'save')).toBe(false);

    const h2024L5 = hero({ dnd_edition: '2024 Revision (5.5e)', exhaustion_level: 5 });
    expect(hasExhaustionDisadvantage(h2024L5, 'check')).toBe(false);
    expect(hasExhaustionDisadvantage(h2024L5, 'save')).toBe(false);

    expect(resolveRollMode('advantage', true)).toEqual({ mode: 'normal', cancelled: true });
    expect(resolveRollMode('normal', true, true)).toEqual({ mode: 'normal', cancelled: true });
    expect(resolveRollMode('normal', true, false)).toEqual({ mode: 'disadvantage', cancelled: false });
    expect(resolveRollMode('disadvantage', false, false)).toEqual({ mode: 'disadvantage', cancelled: false });
  });

  it('calculates abilityCheckModifier, passivePerceptionOf, and describeDmModifiers accurately', () => {
    const modHero = hero({
      dnd_edition: '2024 Revision (5.5e)',
      stats: { STR: 10, DEX: 18, CON: 14, INT: 12, WIS: 16, CHA: 8 },
      proficiency_bonus: 3,
      skill_proficiencies: ['Perception'],
      exhaustion_level: 2, // -4 in 2024
      dm_modifiers: {
        ability_checks_bonus: 2,
        passive_perception_bonus: -1,
        speed_bonus: -5,
        attack_bonus: 1,
        note: 'Swamp miasma',
      },
    });
    // DEX +4 - 4 (Exh) + 2 (DM check) = +2
    expect(abilityCheckModifier(modHero, 'DEX')).toBe(2);
    // Passive Perception: 10 + (3 WIS + 3 prof - 4 exh + 2 DM check) - 1 DM passive = 13
    expect(passivePerceptionOf(modHero)).toBe(13);

    const h2014L1 = hero({
      dnd_edition: '2014 Edition',
      stats: { STR: 10, DEX: 18, CON: 14, INT: 12, WIS: 16, CHA: 8 },
      proficiency_bonus: 3,
      skill_proficiencies: ['Perception'],
      features_traits: [{ name: 'Observant', description: '+5 passive' }],
      exhaustion_level: 1, // -5 passive in 2014 due to Perception Disadvantage
    });
    // 10 + (3 + 3) + 5 (Observant) - 5 (2014 Disadvantage) = 16
    expect(passivePerceptionOf(h2014L1)).toBe(16);

    expect(describeDmModifiers(modHero.dm_modifiers)).toEqual([
      '+1 Atk',
      '-5ft Spd',
      '+2 Checks',
      '-1 Passive Perc',
    ]);
  });

  it('normalizes saving throws and resolves Diamond Soul, Slippery Mind, Aura of Protection, Soul of Artifice, and Reliable Talent', () => {
    const monk14 = hero({
      char_class: 'Monk',
      char_level: 14,
      proficiency_bonus: 5,
      stats: { STR: 10, DEX: 18, CON: 14, INT: 10, WIS: 16, CHA: 8 },
      saving_throws: ['Strength', 'Dexterity'],
    });
    expect(isSaveProficient(monk14, 'STR')).toBe(true);
    expect(isSaveProficient(monk14, 'WIS')).toBe(true); // Diamond Soul
    expect(savingThrowModifier(monk14, 'CHA')).toBe(4); // -1 + 5

    const rogue15 = hero({
      char_class: 'Rogue',
      char_level: 15,
      proficiency_bonus: 5,
      stats: { STR: 8, DEX: 20, CON: 14, INT: 14, WIS: 12, CHA: 10 },
      saving_throws: ['DEX', 'INT'],
      dnd_edition: '2014 Edition',
    });
    expect(isSaveProficient(rogue15, 'WIS')).toBe(true); // Slippery Mind
    expect(isSaveProficient(rogue15, 'CHA')).toBe(false);
    expect(savingThrowModifier(rogue15, 'WIS')).toBe(6);

    const rogue15_2024 = hero({
      char_class: 'Rogue',
      char_level: 15,
      proficiency_bonus: 5,
      stats: { STR: 8, DEX: 20, CON: 14, INT: 14, WIS: 12, CHA: 10 },
      saving_throws: ['DEX', 'INT'],
      dnd_edition: '2024 Revision (5.5e)',
    });
    expect(isSaveProficient(rogue15_2024, 'WIS')).toBe(true);
    expect(isSaveProficient(rogue15_2024, 'CHA')).toBe(true); // 2024 Slippery Mind grants WIS + CHA
    expect(savingThrowModifier(rogue15_2024, 'CHA')).toBe(5);

    const paladin6 = hero({
      char_class: 'Paladin',
      char_level: 6,
      proficiency_bonus: 3,
      stats: { STR: 18, DEX: 10, CON: 14, INT: 8, WIS: 12, CHA: 18 },
      saving_throws: ['WIS', 'CHA'],
    });
    expect(savingThrowModifier(paladin6, 'DEX')).toBe(4); // +4 Aura of Protection

    const artificer20 = hero({
      char_class: 'Artificer',
      char_level: 20,
      proficiency_bonus: 6,
      stats: { STR: 10, DEX: 14, CON: 16, INT: 20, WIS: 12, CHA: 10 },
      saving_throws: ['CON', 'INT'],
      equipment: [
        { name: 'Item 1', attuned: true },
        { name: 'Item 2', attuned: true },
        { name: 'Item 3', attuned: true },
      ],
    });
    expect(savingThrowModifier(artificer20, 'INT')).toBe(14); // +5 + 6 + 3
    expect(savingThrowModifier({ ...artificer20, magic_items_suppressed: true }, 'INT')).toBe(11); // Suppressed disables Soul of Artifice

    // Reliable Talent edition parity: L11 in 2014 vs L7 in 2024
    expect(hasReliableTalent(hero({ char_class: 'Rogue', char_level: 10, dnd_edition: '2014 Edition' }))).toBe(false);
    expect(hasReliableTalent(hero({ char_class: 'Rogue', char_level: 11, dnd_edition: '2014 Edition' }))).toBe(true);
    expect(hasReliableTalent(hero({ char_class: 'Rogue', char_level: 6, dnd_edition: '2024 Revision' }))).toBe(false);
    expect(hasReliableTalent(hero({ char_class: 'Rogue', char_level: 7, dnd_edition: '2024 Revision' }))).toBe(true);
  });

  it('applies equipment save bonuses (mod1 SAVES, STR_SAVE, Cloak of Protection) across 2014 & 2024 with suppression and attunement caps', () => {
    for (const edition of ['2014 Edition', '2024 Revision (5.5e)']) {
      const ranger = hero({
        char_class: 'Ranger',
        char_level: 11,
        dnd_edition: edition,
        proficiency_bonus: 4,
        stats: { STR: 8, DEX: 20, CON: 14, INT: 10, WIS: 14, CHA: 12 },
        saving_throws: ['STR', 'DEX'],
        equipment: [
          {
            name: 'Cloak of Protection (+1 AC)',
            equipped: true,
            attuned: true,
            mod1: 'SAVES',
            val1: 1,
          },
          {
            name: 'Ring of Warmth',
            equipped: false,
            attuned: true,
            mod1: 'SAVES',
            val1: 2,
          },
          {
            name: 'Belt Tag',
            equipped: true,
            attuned: false,
            mod1: 'STR_SAVE',
            val1: 1,
          },
        ],
      });

      // Base STR save (-1 + 4 = +3) + Cloak (+1) + Belt STR_SAVE (+1) = +5; unequipped Ring (+2) ignored
      expect(savingThrowModifier(ranger, 'STR')).toBe(5);
      // DEX save (+5 + 4 + 1 = +10)
      expect(savingThrowModifier(ranger, 'DEX')).toBe(10);

      // Cloak named without mod1 still resolves normalized catalog +1 save without double counting
      const namedCloakRanger = hero({
        ...ranger,
        equipment: [{ name: 'Cloak of Protection (+1 AC)', equipped: true, attuned: true }],
      });
      expect(savingThrowModifier(namedCloakRanger, 'STR')).toBe(4);

      // Athas / Antimagic suppresses item save bonuses cleanly
      expect(savingThrowModifier({ ...ranger, magic_items_suppressed: true }, 'STR')).toBe(3);

      // 4th attuned+equipped item exceeds 3-slot cap and is ignored
      const overAttuned = hero({
        ...ranger,
        equipment: [
          { name: 'Item 1', equipped: true, attuned: true },
          { name: 'Item 2', equipped: true, attuned: true },
          { name: 'Item 3', equipped: true, attuned: true },
          { name: 'Cloak of Protection', equipped: true, attuned: true, mod1: 'SAVES', val1: 1 },
        ],
      });
      expect(savingThrowModifier(overAttuned, 'STR')).toBe(3);
    }
  });

  describe('2024 Divine Order (Thaumaturge) & Primal Order (Magician) skill bonuses', () => {
    const { orderSkillBonus } = require('./skills');
    const { getMaxCantrips } = require('./recommendations');
    const arcana = { name: 'Arcana', ability: 'INT' as const };
    const religion = { name: 'Religion', ability: 'INT' as const };
    const nature = { name: 'Nature', ability: 'INT' as const };

    it('adds +max(1, WIS mod) to Arcana & Religion for 2024 Cleric Thaumaturge and ignores 2014 / generic placeholders', () => {
      const thaum = hero({
        dnd_edition: '2024 Revision (5.5e)',
        char_class: 'Cleric',
        stats: { STR: 10, DEX: 10, CON: 12, INT: 10, WIS: 16, CHA: 10 },
        skills: {},
        skill_proficiencies: [],
        features_traits: [{ name: 'Divine Order: Thaumaturge', description: '' }],
      });
      expect(orderSkillBonus(thaum, 'Arcana')).toBe(3);
      expect(skillModifier(thaum, arcana)).toBe(3);
      expect(skillModifier(thaum, religion)).toBe(3);
      expect(skillModifier(thaum, nature)).toBe(0);

      // Floor at +1 when WIS mod <= 0
      const lowWis = hero({ ...thaum, stats: { STR: 10, DEX: 10, CON: 12, INT: 10, WIS: 8, CHA: 10 } });
      expect(orderSkillBonus(lowWis, 'Arcana')).toBe(1);
      expect(skillModifier(lowWis, arcana)).toBe(1);

      // Generic or combined placeholder "Divine Order (Protector or Thaumaturge)" does not apply bonus
      const generic = hero({ ...thaum, features_traits: [{ name: 'Divine Order', description: 'Protector or Thaumaturge' }] });
      expect(orderSkillBonus(generic, 'Arcana')).toBe(0);
      const combined = hero({
        ...thaum,
        features_traits: [{ name: 'Divine Order (Protector or Thaumaturge)', description: '' }],
      });
      expect(orderSkillBonus(combined, 'Arcana')).toBe(0);

      // Legacy string entries in features_traits are normalized safely
      const legacyStringFeat = hero({
        ...thaum,
        features_traits: ['Divine Order: Thaumaturge' as any],
      });
      expect(orderSkillBonus(legacyStringFeat, 'Arcana')).toBe(3);

      // 2014 Edition ignores 2024 Thaumaturge bonus
      const legacy = hero({ ...thaum, dnd_edition: '2014 Edition' });
      expect(orderSkillBonus(legacy, 'Arcana')).toBe(0);
    });

    it('adds +max(1, WIS mod) to Arcana & Nature for 2024 Druid Magician and +1 cantrip in getMaxCantrips', () => {
      const mag = hero({
        dnd_edition: '2024 Revision (5.5e)',
        char_class: 'Druid',
        stats: { STR: 10, DEX: 12, CON: 12, INT: 10, WIS: 18, CHA: 10 },
        skills: {},
        skill_proficiencies: [],
        features_traits: [{ name: 'Primal Order: Magician', description: '' }],
      });
      expect(skillModifier(mag, arcana)).toBe(4);
      expect(skillModifier(mag, nature)).toBe(4);
      expect(skillModifier(mag, religion)).toBe(0);

      expect(getMaxCantrips('Cleric', 1, '', [])).toBe(3);
      expect(getMaxCantrips('Cleric', 1, '', ['Divine Order: Thaumaturge'], true)).toBe(4);
      expect(getMaxCantrips('Cleric', 1, '', ['Divine Order: Thaumaturge'], false)).toBe(3);
      expect(getMaxCantrips('Druid', 1, '', [])).toBe(2);
      expect(getMaxCantrips('Druid', 1, '', ['Primal Order: Magician'], true)).toBe(3);
      expect(getMaxCantrips('Druid', 1, '', ['Primal Order: Magician'], false)).toBe(2);
    });
  });

  describe('2014 & 2024 expanded magic items (Luckstone, Staff of Power, Sentinel Shield)', () => {
    it.each(['2014 Edition', '2024 Revision (5.5e)'])(
      'adds +1 to ability checks, all skills, passive scores, and saving throws for Stone of Good Luck in %s (and respects Athas)',
      (edition) => {
        const wiz = hero({
          char_class: 'Wizard',
          char_level: 5,
          proficiency_bonus: 3,
          dnd_edition: edition,
          stats: { STR: 10, DEX: 14, CON: 14, INT: 18, WIS: 12, CHA: 10 },
          skill_proficiencies: ['Arcana', 'Perception'],
          saving_throws: ['INT', 'WIS'],
          skills: undefined,
          passive_perception: undefined,
          saving_throw_values: undefined,
          equipment: [
            { name: 'Stone of Good Luck (Luckstone)', equipped: true, attuned: true } as any,
            { name: 'Staff of Power', equipped: true, attuned: true } as any,
          ],
        });

        expect(equipmentAbilityCheckBonus(wiz)).toBe(1);
        expect(abilityCheckModifier(wiz, 'STR')).toBe(1); // 0 STR + 1 Luckstone
        expect(skillModifier(wiz, skill('Arcana', 'INT'))).toBe(8); // +4 INT + 3 PB + 1 Luckstone
        expect(passivePerceptionOf(wiz)).toBe(15); // 10 + 1 WIS + 3 PB + 1 Luckstone
        expect(savingThrowModifier(wiz, 'CON')).toBe(5); // +2 CON + 1 Luckstone + 2 Staff of Power

        const suppressed = { ...wiz, magic_items_suppressed: true };
        expect(equipmentAbilityCheckBonus(suppressed)).toBe(0);
        expect(abilityCheckModifier(suppressed, 'STR')).toBe(0);
        expect(skillModifier(suppressed, skill('Arcana', 'INT'))).toBe(7);
        expect(savingThrowModifier(suppressed, 'CON')).toBe(2);
      },
    );

    it.each(['2014 Edition', '2024 Revision (5.5e)'])(
      'grants initiative advantage from Sentinel Shield in %s and suppresses it under Athas',
      (edition) => {
        const cleric = hero({
          char_class: 'Cleric',
          dnd_edition: edition,
          equipment: [{ name: 'Sentinel Shield', equipped: true } as any],
        });
        expect(hasInitiativeAdvantage(cleric)).toBe(true);
        expect(hasInitiativeAdvantage({ ...cleric, magic_items_suppressed: true })).toBe(false);
      },
    );

    it('enforces attunement cap on Weapon of Warning in hasInitiativeAdvantage', () => {
      const capped = hero({
        char_class: 'Fighter',
        char_level: 5,
        equipment: [
          { name: 'Ring A', equipped: true, attuned: true } as any,
          { name: 'Ring B', equipped: true, attuned: true } as any,
          { name: 'Ring C', equipped: true, attuned: true } as any,
          { name: 'Weapon of Warning', equipped: true, attuned: true } as any,
        ],
      });
      expect(hasInitiativeAdvantage(capped)).toBe(false);

      const artificer10 = hero({
        char_class: 'Artificer',
        char_level: 10,
        equipment: capped.equipment,
      });
      expect(hasInitiativeAdvantage(artificer10)).toBe(true);
    });

    it('supports comma-separated "+N" catalog names and omits flat Scarab of Protection save bonus', () => {
      const commaHero = hero({
        char_class: 'Wizard',
        char_level: 5,
        proficiency_bonus: 3,
        stats: { STR: 10, DEX: 14, CON: 14, INT: 18, WIS: 12, CHA: 10 },
        saving_throws: ['INT', 'WIS'],
        skills: undefined,
        saving_throw_values: undefined,
        equipment: [
          { name: 'Stone of Good Luck, +1', equipped: true, attuned: true } as any,
          { name: 'Cloak of Protection, +1', equipped: true, attuned: true } as any,
          { name: 'Scarab of Protection', equipped: true, attuned: true } as any,
        ],
      });
      expect(equipmentAbilityCheckBonus(commaHero)).toBe(1);
      expect(savingThrowModifier(commaHero, 'CON')).toBe(4); // +2 CON + 1 Luckstone + 1 Cloak (Scarab adds +0)
    });
  });

  describe('Multiclass Eligibility & 2014/2024 Proficiencies (#264)', () => {
    it('evaluates 13+ rules (Fighter OR vs Paladin AND) and current-class gatekeeper lock', () => {
      const fighter = hero({
        char_class: 'Fighter',
        char_level: 3,
        stats: { STR: 16, DEX: 14, CON: 14, INT: 10, WIS: 12, CHA: 10 },
        classes: [{ class_name: 'Fighter', level: 3 }],
      });
      const options = getMulticlassEligibility(fighter);
      expect(options).toHaveLength(13);

      const byName = new Map(options.map((o) => [o.class_name, o]));
      expect(byName.get('Fighter')?.is_existing).toBe(true);
      expect(byName.get('Fighter')?.eligible).toBe(true);
      expect(byName.get('Rogue')?.eligible).toBe(true);
      expect(byName.get('Barbarian')?.eligible).toBe(true);
      expect(byName.get('Wizard')?.eligible).toBe(false);
      expect(byName.get('Paladin')?.eligible).toBe(false); // STR 16 ok, CHA 10 fails
      expect(byName.get('Ranger')?.eligible).toBe(false); // DEX 14 ok, WIS 12 fails

      // Fighter missing STR/DEX 13 cannot multiclass into anything, but still levels Fighter
      const weakFighter = hero({
        char_class: 'Fighter',
        char_level: 3,
        stats: { STR: 10, DEX: 10, CON: 14, INT: 16, WIS: 16, CHA: 16 },
        classes: [{ class_name: 'Fighter', level: 3 }],
      });
      const weakMap = new Map(getMulticlassEligibility(weakFighter).map((o) => [o.class_name, o]));
      expect(weakMap.get('Fighter')?.eligible).toBe(true);
      expect(weakMap.get('Wizard')?.eligible).toBe(false);
      expect(weakMap.get('Wizard')?.missing_prerequisites[0]).toContain('Current class Fighter requires STR 13 or DEX 13');
    });

    it('matches 2014 vs 2024 PHB multiclass proficiency grants for Druid, Monk, Warlock, and Rogue', () => {
      const proStats = { STR: 14, DEX: 14, CON: 14, INT: 14, WIS: 14, CHA: 14 };
      const hero2014 = hero({
        char_class: 'Fighter',
        char_level: 4,
        dnd_edition: '2014 Edition',
        stats: proStats,
      });
      const hero2024 = hero({
        char_class: 'Fighter',
        char_level: 4,
        dnd_edition: '2024 Revision (5.5e)',
        stats: proStats,
      });

      const map2014 = new Map(getMulticlassEligibility(hero2014).map((o) => [o.class_name, o]));
      const map2024 = new Map(getMulticlassEligibility(hero2024).map((o) => [o.class_name, o]));

      expect(map2014.get('Druid')?.granted_proficiencies).toEqual(['Light Armor', 'Medium Armor', 'Shields']);
      expect(map2024.get('Druid')?.granted_proficiencies).toEqual(['Light Armor', 'Shields']);

      expect(map2014.get('Monk')?.granted_proficiencies).toEqual(['Simple Weapons', 'Shortswords']);
      expect(map2024.get('Monk')?.granted_proficiencies).toEqual([]);

      expect(map2014.get('Warlock')?.granted_proficiencies).toEqual(['Light Armor', 'Simple Weapons']);
      expect(map2024.get('Warlock')?.granted_proficiencies).toEqual(['Light Armor']);

      expect(map2024.get('Rogue')?.granted_proficiencies).toEqual([
        'Light Armor',
        "Thieves' Tools",
        '1 Rogue Skill',
      ]);

      // Empty base_stats object falls back to populated stats (matches Python falsiness)
      const emptyBaseHero = hero({
        char_class: 'Fighter',
        char_level: 3,
        base_stats: {} as any,
        stats: { STR: 16, DEX: 12, CON: 14, INT: 16, WIS: 10, CHA: 8 },
      });
      const emptyBaseMap = new Map(getMulticlassEligibility(emptyBaseHero).map((o) => [o.class_name, o]));
      expect(emptyBaseMap.get('Wizard')?.eligible).toBe(true);
    });
  });

  describe('multiclass class-level gating parity (skills.ts vs backend)', () => {
    it('does not leak Remarkable Athlete, Jack of All Trades, or Reliable Talent from total char_level', () => {
      const fight5Wiz15 = hero({
        char_class: 'Fighter',
        subclass: 'Champion',
        char_level: 20,
        dnd_edition: '2014 Edition',
        features_traits: [],
        classes: [
          { class_name: 'Fighter', level: 5, subclass: 'Champion' },
          { class_name: 'Wizard', level: 15, subclass: 'School of Abjuration' },
        ],
      });
      expect(hasRemarkableAthlete(fight5Wiz15)).toBe(false);

      const fight5Wiz15_2024 = hero({
        ...fight5Wiz15,
        dnd_edition: '2024 Revision (5.5e)',
      });
      expect(hasRemarkableAthlete(fight5Wiz15_2024)).toBe(true);

      const bard1Fight5 = hero({
        char_class: 'Bard',
        char_level: 6,
        features_traits: [],
        classes: [
          { class_name: 'Bard', level: 1 },
          { class_name: 'Fighter', level: 5 },
        ],
      });
      expect(hasJackOfAllTrades(bard1Fight5)).toBe(false);

      const rogue6Fight5_2014 = hero({
        char_class: 'Rogue',
        char_level: 11,
        dnd_edition: '2014 Edition',
        features_traits: [],
        classes: [
          { class_name: 'Rogue', level: 6 },
          { class_name: 'Fighter', level: 5 },
        ],
      });
      expect(hasReliableTalent(rogue6Fight5_2014)).toBe(false);

      const rogue7Fight5_2024 = hero({
        ...rogue6Fight5_2014,
        char_level: 12,
        dnd_edition: '2024 Revision (5.5e)',
        classes: [
          { class_name: 'Rogue', level: 7 },
          { class_name: 'Fighter', level: 5 },
        ],
      });
      expect(hasReliableTalent(rogue7Fight5_2024)).toBe(true);

      // Legacy single-class Fighter with subclass only at top-level still resolves Champion
      const legacyChamp = hero({
        char_class: 'Fighter',
        subclass: 'Champion',
        char_level: 7,
        dnd_edition: '2014 Edition',
        features_traits: [],
        classes: [{ class_name: 'Fighter', level: 7 }],
      });
      expect(hasRemarkableAthlete(legacyChamp)).toBe(true);
    });

    it('grants all-saving-throw proficiency for both 2014 Diamond Soul and 2024 Disciplined Survivor', () => {
      const monk2014 = hero({
        char_class: 'Monk',
        char_level: 10,
        dnd_edition: '2014 Edition',
        saving_throws: ['STR', 'DEX'],
        features_traits: [{ name: 'Diamond Soul', description: 'All saves.' }],
      });
      const monk2024 = hero({
        char_class: 'Monk',
        char_level: 10,
        dnd_edition: '2024 Revision (5.5e)',
        saving_throws: ['STR', 'DEX'],
        features_traits: [{ name: 'Disciplined Survivor', description: 'All saves.' }],
      });
      for (const stat of ['STR', 'DEX', 'CON', 'INT', 'WIS', 'CHA']) {
        expect(isSaveProficient(monk2014, stat)).toBe(true);
        expect(isSaveProficient(monk2024, stat)).toBe(true);
      }
    });
  });
});
