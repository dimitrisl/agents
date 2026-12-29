import { CharacterSchema } from '../models/character.model';
import {
  abilityModifier,
  abilityScore,
  classLevelFor,
  effectiveExhaustionLevel,
  equipmentAbilityCheckBonus,
  exhaustionD20Penalty,
  formatModifier,
  is2024Edition,
  maxAttunementSlots,
  proficiencyBonus,
} from './ability';

export type SkillAbility = 'STR' | 'DEX' | 'CON' | 'INT' | 'WIS' | 'CHA';

export interface SkillDefinition {
  name: string;
  ability: SkillAbility;
}

/** The eighteen skills the player sheet lists, in the order it lists them. */
export const ALL_SKILLS: readonly SkillDefinition[] = [
  { name: 'Athletics', ability: 'STR' },
  { name: 'Acrobatics', ability: 'DEX' },
  { name: 'Sleight of Hand', ability: 'DEX' },
  { name: 'Stealth', ability: 'DEX' },
  { name: 'Arcana', ability: 'INT' },
  { name: 'History', ability: 'INT' },
  { name: 'Investigation', ability: 'INT' },
  { name: 'Nature', ability: 'INT' },
  { name: 'Religion', ability: 'INT' },
  { name: 'Animal Handling', ability: 'WIS' },
  { name: 'Insight', ability: 'WIS' },
  { name: 'Medicine', ability: 'WIS' },
  { name: 'Perception', ability: 'WIS' },
  { name: 'Survival', ability: 'WIS' },
  { name: 'Deception', ability: 'CHA' },
  { name: 'Intimidation', ability: 'CHA' },
  { name: 'Performance', ability: 'CHA' },
  { name: 'Persuasion', ability: 'CHA' },
];

export function isProficientIn(
  char: CharacterSchema | null | undefined,
  skillName: string
): boolean {
  return char?.skill_proficiencies?.includes(skillName) || false;
}

export function hasExpertiseIn(
  char: CharacterSchema | null | undefined,
  skillName: string
): boolean {
  return char?.skill_expertise?.includes(skillName) || false;
}

export function hasJackOfAllTrades(char: CharacterSchema | null | undefined): boolean {
  if (!char) return false;
  if (char.features_traits?.some((f) => (f.name || '').toLowerCase().includes('jack of all trades'))) {
    return true;
  }
  if (char.classes && char.classes.length > 0) {
    return char.classes.some(
      (c) => (c.class_name || '').toLowerCase() === 'bard' && (c.level || 0) >= 2
    );
  }
  if ((char.char_class || '').toLowerCase() === 'bard' && (char.char_level || 1) >= 2) {
    return true;
  }
  return false;
}

export function hasRemarkableAthlete(char: CharacterSchema | null | undefined): boolean {
  if (!char) return false;
  if (char.features_traits?.some((f) => (f.name || '').toLowerCase().includes('remarkable athlete'))) {
    return true;
  }
  const minLevel = is2024Edition(char) ? 3 : 7;
  if (char.classes && char.classes.length > 0) {
    const primaryClassLow = (char.char_class || '').trim().toLowerCase();
    return char.classes.some((c, idx) => {
      const cNameLow = (c.class_name || '').toLowerCase();
      const isPrimary =
        char.classes!.length === 1 || (primaryClassLow ? cNameLow === primaryClassLow : idx === 0);
      const subVal = c.subclass || (isPrimary ? char.subclass || '' : '');
      return (
        cNameLow === 'fighter' &&
        subVal.toLowerCase().includes('champion') &&
        (c.level || 0) >= minLevel
      );
    });
  }
  if (
    (char.char_class || '').toLowerCase() === 'fighter' &&
    (char.subclass || '').toLowerCase().includes('champion') &&
    (char.char_level || 1) >= minLevel
  ) {
    return true;
  }
  return false;
}

export function hasInitiativeAdvantage(char: CharacterSchema | null | undefined): boolean {
  if (!char) return false;
  if (char.initiative_advantage) return true;
  if (is2024Edition(char) && hasRemarkableAthlete(char)) return true;
  if (is2024Edition(char)) {
    const subLow = String(char.subclass || '').toLowerCase();
    const isAssassin =
      (classLevelFor(char, 'rogue') >= 3 && subLow.includes('assassin')) ||
      (char.classes || []).some(
        (c) =>
          String(c?.class_name || '').toLowerCase() === 'rogue' &&
          String(c?.subclass || '').toLowerCase().includes('assassin') &&
          Number(c?.level || 0) >= 3
      );
    if (isAssassin) return true;
  }
  if (!char.magic_items_suppressed) {
    const maxAttuned = maxAttunementSlots(char);
    let attunedCount = 0;
    for (const eq of char.equipment || []) {
      if (!eq || !eq.equipped) continue;
      if (eq.attuned) {
        attunedCount++;
        if (attunedCount > maxAttuned) continue;
      }
      const eqName = String(eq.name || '').toLowerCase();
      if (eqName.includes('weapon of warning') || eqName.includes('sentinel shield')) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Rogue Reliable Talent: treat d20 rolls of 9 or lower as 10 on proficient ability/skill checks.
 * 2014 unlocks at Rogue 11; 2024 unlocks at Rogue 7.
 */
export function hasReliableTalent(char: CharacterSchema | null | undefined): boolean {
  if (!char) return false;
  if (char.features_traits?.some((f) => (f.name || '').toLowerCase().includes('reliable talent'))) {
    return true;
  }
  const minLevel = is2024Edition(char) ? 7 : 11;
  if (char.classes && char.classes.length > 0) {
    return char.classes.some(
      (c) => (c.class_name || '').toLowerCase() === 'rogue' && (c.level || 0) >= minLevel
    );
  }
  return (char.char_class || '').toLowerCase() === 'rogue' && (char.char_level || 1) >= minLevel;
}

export function hasAthleticsAdvantage(char: CharacterSchema | null | undefined): boolean {
  if (!char) return false;
  if (char.athletics_advantage) return true;
  if (is2024Edition(char) && hasRemarkableAthlete(char)) return true;
  return false;
}

/**
 * Ability modifier, plus the proficiency bonus (or double for expertise) when the hero is trained in it,
 * or half proficiency bonus for Jack of All Trades (all skills) or Remarkable Athlete (physical skills).
 *
 * A sheet with no stat block scores 0 flat: the old code bailed before it ever
 * read the proficiency list, and adding a lone `+3` beside a blank ability would
 * be a worse answer than nothing.
 */
/**
 * 2024 Revision Cleric Divine Order (Thaumaturge: +max(1, WIS mod) to Arcana & Religion)
 * and Druid Primal Order (Magician: +max(1, WIS mod) to Arcana & Nature).
 */
export function orderSkillBonus(
  char: CharacterSchema | null | undefined,
  skillName: string
): number {
  if (!char || !is2024Edition(char)) return 0;
  const features = char.features_traits || [];
  if (!features.length) return 0;

  const namesLow = features.map((f) =>
    String(typeof f === 'string' ? f : f?.name || '')
      .trim()
      .toLowerCase()
  );
  const wisBonus = Math.max(1, abilityModifier(abilityScore(char, 'WIS')));
  let bonus = 0;

  const hasThaumaturge = namesLow.some((fn) => fn.includes('thaumaturge') && !fn.includes('protector'));
  const hasMagician = namesLow.some(
    (fn) =>
      !fn.includes('warden') &&
      (fn.includes('primal order: magician') ||
        fn === 'magician' ||
        (fn.includes('magician') && (fn.includes('primal') || fn.includes('druid'))))
  );

  if (hasThaumaturge && (skillName === 'Arcana' || skillName === 'Religion')) {
    bonus += wisBonus;
  }
  if (hasMagician && (skillName === 'Arcana' || skillName === 'Nature')) {
    bonus += wisBonus;
  }
  return bonus;
}

export function skillModifier(
  char: CharacterSchema | null | undefined,
  skill: SkillDefinition
): number {
  if (!char?.stats) return 0;

  if (char.skills && typeof char.skills[skill.name] === 'number') {
    return char.skills[skill.name];
  }

  const profBonus = proficiencyBonus(char);
  let bonus = 0;

  if (hasExpertiseIn(char, skill.name)) {
    bonus = profBonus * 2;
  } else if (isProficientIn(char, skill.name)) {
    bonus = profBonus;
  } else {
    const halfProfDown = Math.floor(profBonus / 2);
    const halfProfUp = Math.ceil(profBonus / 2);
    const isPhysical = skill.ability === 'STR' || skill.ability === 'DEX' || skill.ability === 'CON';
    // 2014 RAW: Remarkable Athlete adds +ceil(PB/2) to physical checks.
    // 2024 RAW: Remarkable Athlete gives Advantage on Athletics (no flat numerical bonus).
    if (!is2024Edition(char) && hasRemarkableAthlete(char) && isPhysical) {
      bonus = halfProfUp;
    } else if (hasJackOfAllTrades(char)) {
      bonus = halfProfDown;
    }
  }

  const dmCheckBonus = char.dm_modifiers?.ability_checks_bonus ?? 0;
  return (
    abilityModifier(abilityScore(char, skill.ability)) +
    bonus +
    orderSkillBonus(char, skill.name) +
    equipmentAbilityCheckBonus(char) -
    exhaustionD20Penalty(char) +
    dmCheckBonus
  );
}

/**
 * Passive Perception matching backend `stats_service.calculate_passive_perception`:
 * `10 + WIS mod + skill prof/expertise - 2024 exh - (5 if 2014 L1+ exh) + Observant + DM bonuses`.
 */
export function passivePerceptionOf(char: CharacterSchema | null | undefined): number {
  if (!char) return 10;
  if (typeof char.passive_perception === 'number') {
    return char.passive_perception;
  }
  const perceptionSkill = { name: 'Perception', ability: 'WIS' as const };
  const basePerc = skillModifier(char, perceptionSkill);
  const hasObservant =
    !is2024Edition(char) &&
    (char.features_traits || []).some((f) =>
      (typeof f === 'string' ? f : f.name || '').toLowerCase().includes('observant')
    );
  const disadv2014 = !is2024Edition(char) && effectiveExhaustionLevel(char) >= 1 ? 5 : 0;
  const dmPassive = char.dm_modifiers?.passive_perception_bonus ?? 0;
  return 10 + basePerc + (hasObservant ? 5 : 0) - disadv2014 + dmPassive;
}

/**
 * Passive Investigation: `10 + Investigation modifier + (Observant +5 in 2014) - (5 if 2014 L1+ exh)`.
 * Under 2024 rules, Observant grants proficiency/expertise (already in `skillModifier`) and exhaustion is `-2 * lvl`.
 */
export function passiveInvestigationOf(char: CharacterSchema | null | undefined): number {
  if (!char) return 10;
  const baseInv = skillModifier(char, { name: 'Investigation', ability: 'INT' });
  const hasObservant =
    !is2024Edition(char) &&
    (char.features_traits || []).some((f) =>
      (typeof f === 'string' ? f : f.name || '').toLowerCase().includes('observant')
    );
  const disadv2014 = !is2024Edition(char) && effectiveExhaustionLevel(char) >= 1 ? 5 : 0;
  return 10 + baseInv + (hasObservant ? 5 : 0) - disadv2014;
}

/**
 * Passive Insight: `10 + Insight modifier - (5 if 2014 L1+ exh)`.
 */
export function passiveInsightOf(char: CharacterSchema | null | undefined): number {
  if (!char) return 10;
  const baseIns = skillModifier(char, { name: 'Insight', ability: 'WIS' });
  const disadv2014 = !is2024Edition(char) && effectiveExhaustionLevel(char) >= 1 ? 5 : 0;
  return 10 + baseIns - disadv2014;
}

export function skillModifierString(
  char: CharacterSchema | null | undefined,
  skill: SkillDefinition
): string {
  return formatModifier(skillModifier(char, skill));
}

/**
 * Finds a skill by the name the DM typed. The match ignores case because a roll
 * request carries whatever was in the DM's text box, not a picked identifier.
 */
export function findSkill(
  skills: readonly SkillDefinition[],
  name: string
): SkillDefinition | undefined {
  return skills.find((skill) => skill.name.toLowerCase() === name.toLowerCase());
}
