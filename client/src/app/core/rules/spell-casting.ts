/**
 * What casting a spell actually rolls, read from the rules text.
 *
 * The spell database stores prose ("Each creature … takes 8d6 fire damage on a
 * failed save, or half as much damage on a successful one"), not structured
 * damage, so this extracts the parts a cast needs: dice, damage type, healing,
 * save ability (and whether a save halves it), spell attack, and how the dice
 * grow when upcast. Anything it can't read safely is left out rather than
 * guessed — the cast still spends its slot and just shows no roll.
 */

import { CharacterSchema } from '../models/character.model';
import { abilityModifierOf, is2024Edition } from './ability';

export type SaveAbility = 'STR' | 'DEX' | 'CON' | 'INT' | 'WIS' | 'CHA';

export interface SpellRulesText {
  name: string;
  level: string | number;
  description?: string;
  higherLevelSlot?: string | null;
  duration?: string;
  /** 2014 data stores "True"/"False", 2024 data stores booleans. */
  concentration?: boolean | string | null;
  ritual?: boolean | string | null;
}

export interface SpellCastProfile {
  baseLevel: number;
  /** Dice of one instance at the spell's own level, e.g. "8d6". */
  dice: string | null;
  /** Flat bonus per instance: Magic Missile's darts deal 1d4 + 1. */
  flatBonus: number;
  /** How many instances hit at once: Magic Missile's three darts. */
  instances: number;
  /** Extra instances per slot level above the base ("one more dart"). */
  instancesPerSlotLevel: number;
  /** Extra dice per slot level above the base, e.g. "1d6". */
  perSlotLevel: string | null;
  /** Number of extra slot levels needed per `perSlotLevel` bump (defaults to 1; 2 for 2014 Spiritual Weapon / Flame Blade). */
  perSlotStep?: number;
  /** "fire", "radiant"… for damage; null for healing or "type you chose". */
  damageType: string | null;
  healing: boolean;
  /** Healing that adds the caster's spellcasting modifier (Cure Wounds). */
  addsAbilityModifier: boolean;
  spellAttack: boolean;
  save: { ability: SaveAbility; halfOnSuccess: boolean } | null;
  /**
   * True whenever the spell specifies dice to display in Cast/Upcast previews
   * and roll automatically when cast (including delayed, buff, and smite effects).
   */
  rollsOnCast: boolean;
  /** Casting it starts concentration (and ends any other: only one at a time). */
  concentration: boolean;
  /** Spell has the ritual tag and can be cast in +10 minutes without spending a slot when eligible. */
  ritual: boolean;
}

const ABILITIES: Record<string, SaveAbility> = {
  strength: 'STR',
  dexterity: 'DEX',
  constitution: 'CON',
  intelligence: 'INT',
  wisdom: 'WIS',
  charisma: 'CHA',
};

const WORD_NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };

const DAMAGE_TYPES = new Set([
  'acid',
  'bludgeoning',
  'cold',
  'fire',
  'force',
  'lightning',
  'necrotic',
  'piercing',
  'poison',
  'psychic',
  'radiant',
  'slashing',
  'thunder',
]);

const DAMAGE_MODIFIER_WORDS = new Set([...DAMAGE_TYPES, 'extra', 'initial', 'bonus', 'additional', 'or']);

const DAMAGE_TAIL_ALTS = Array.from(DAMAGE_MODIFIER_WORDS).join('|');
const DAMAGE_TYPE_ALTS = Array.from(DAMAGE_TYPES).join('|');
const EXPLICIT_DAMAGE_RE = new RegExp(
  `\\b(\\d+d\\d+)\\b(?:\\s*\\+\\s*(\\d+))?((?:(?:,\\s*|\\s+)(?:${DAMAGE_TAIL_ALTS}))*)\\s+(?:damage\\b|of the type you chose\\b)`,
  'g'
);
const EQUAL_DAMAGE_RE = /\bdamage\s+(?:equal\s+to|is)\s+(\d+d\d+)\b(?:\s*\+\s*(\d+))?/g;
const ADJACENT_DAMAGE_TAIL_RE = new RegExp(`(?:^|[^a-z,])((?:(?:${DAMAGE_TAIL_ALTS})(?:,\\s*|\\s+))+)$`);
const PRIOR_DAMAGE_TYPE_RE = new RegExp(`\\b(${DAMAGE_TYPE_ALTS})\\s+damage\\s+equal\\s+to\\b`, 'g');
const PARAGRAPH_MISHAP_RE = /\bmishap\b|\benduring that stress\b/;
const SENTENCE_MISHAP_RE =
  /expels you|\boccupied\s+by\b|\byou (?:and [^.;]{0,40})?(?:each )?take\s+(?:\d+d\d+|(?:[a-z]+\s+)?damage)\b/;
const HEALING_PRIMARY_RE =
  /\b(?:regains?|restores?|gains?)\b(?:(?!\bdamage\b)[^.;])*\b(\d+d\d+)\b(?:\s*\+\s*(\d+))?(?:(?!\bdamage\b)[^.;])*\b(?:temporary\s+)?hit points\b/;
const HEALING_EQUAL_RE =
  /\b(?:regains?|restores?|gains?)\b(?:(?!\bdamage\b)[^.;])*\bhit points\s+equal\s+to\s+(\d+d\d+)\b(?:\s*\+\s*(\d+))?/;
const HEALING_INCREASE_RE =
  /\bhit points?\s+(?:maximum\s+)?(?:also\s+)?increases?\s+by\s+(\d+d\d+)\b(?:\s*\+\s*(\d+))?/;
const HP_POOL_RE = /\broll\s+(\d+d\d+)\s*;\s*the total is how many hit points\b/;

interface ParsedSpellDice {
  dice: string;
  flatBonus: number;
  damageType: string | null;
  healing: boolean;
}

function resolveSingleDamageType(raw: string): string | null {
  if (!raw || /,|\bor\b/.test(raw)) return null;
  const matchedTypes = raw
    .trim()
    .split(/\s+/)
    .filter((token) => DAMAGE_TYPES.has(token));
  return matchedTypes.length === 1 ? matchedTypes[0] : null;
}

function isSelfMishapContext(text: string, matchStart: number, matchEnd: number): boolean {
  const windowStart = Math.max(0, matchStart - 200);
  const paraBreak = text.lastIndexOf('\n\n', matchStart);
  const paraStart = paraBreak >= windowStart ? paraBreak + 2 : windowStart;
  if (PARAGRAPH_MISHAP_RE.test(text.slice(paraStart, matchEnd))) return true;

  const dotBreak = text.lastIndexOf('.', matchStart);
  const sentenceStart = dotBreak >= windowStart ? dotBreak + 1 : windowStart;
  return SENTENCE_MISHAP_RE.test(text.slice(sentenceStart, matchEnd));
}

/**
 * Extracts explicit spell combat/effect dice (damage, healing/HP boost, or HP threshold pools),
 * ignoring table rolls ("roll 1d8 to determine"), durations ("1d4 x 10 minutes"), turn counts
 * ("1d4 + 1 turns"), enemy penalties ("subtracts 1d8 from"), and mishap/stress self-damage
 * (Meld into Stone, Teleport, Dimension Door, Wish, Contact Other Plane).
 */
function extractSpellDice(text: string): ParsedSpellDice | null {
  const damageCandidates: Array<ParsedSpellDice & { index: number }> = [];

  for (const match of text.matchAll(EXPLICIT_DAMAGE_RE)) {
    const idx = match.index ?? 0;
    if (isSelfMishapContext(text, idx, idx + match[0].length)) continue;
    damageCandidates.push({
      index: idx,
      dice: match[1],
      flatBonus: match[2] ? Number(match[2]) : 0,
      damageType: resolveSingleDamageType(match[3] || ''),
      healing: false,
    });
  }

  for (const match of text.matchAll(EQUAL_DAMAGE_RE)) {
    const idx = match.index ?? 0;
    if (isSelfMishapContext(text, idx, idx + match[0].length)) continue;
    const beforeSlice = text.slice(Math.max(0, idx - 80), idx);
    const adjacentMatch = ADJACENT_DAMAGE_TAIL_RE.exec(beforeSlice);
    let damageType: string | null = null;
    if (adjacentMatch) {
      damageType = resolveSingleDamageType(adjacentMatch[1]);
    } else {
      const prior = text.slice(Math.max(0, idx - 220), idx);
      const priorMatches = Array.from(prior.matchAll(PRIOR_DAMAGE_TYPE_RE));
      if (priorMatches.length) damageType = priorMatches[priorMatches.length - 1][1];
    }
    damageCandidates.push({
      index: idx,
      dice: match[1],
      flatBonus: match[2] ? Number(match[2]) : 0,
      damageType,
      healing: false,
    });
  }

  damageCandidates.sort((a, b) => a.index - b.index);
  const firstDamage = damageCandidates[0] ?? null;

  const healingMatch =
    HEALING_PRIMARY_RE.exec(text) || HEALING_EQUAL_RE.exec(text) || HEALING_INCREASE_RE.exec(text);
  const hpPoolMatch = HP_POOL_RE.exec(text);

  // Pick whichever effect clause appears first in the rules text (e.g., 2024 Conjure Celestial
  // describes Healing Light 4d12 before Searing Light 6d12).
  if (healingMatch && (!firstDamage || healingMatch.index < firstDamage.index)) {
    return {
      dice: healingMatch[1],
      flatBonus: healingMatch[2] ? Number(healingMatch[2]) : 0,
      damageType: null,
      healing: true,
    };
  }

  if (firstDamage && (!hpPoolMatch || firstDamage.index < hpPoolMatch.index)) {
    return {
      dice: firstDamage.dice,
      flatBonus: firstDamage.flatBonus,
      damageType: firstDamage.damageType,
      healing: false,
    };
  }

  if (hpPoolMatch) {
    return {
      dice: hpPoolMatch[1],
      flatBonus: 0,
      damageType: null,
      healing: false,
    };
  }

  return null;
}

/** The imported texts contain OCR slips: "ld8" for 1d8, "lO-foot". */
function cleanText(text: string | null | undefined): string {
  return (text || '')
    .replace(/\bl(d\d+)\b/gi, '1$1')
    .replace(/\b(\d+)l\b/g, '$11')
    .toLowerCase();
}

export function analyzeSpell(spell: SpellRulesText): SpellCastProfile {
  const text = cleanText(spell.description);
  const higher = cleanText(spell.higherLevelSlot === 'None' ? '' : spell.higherLevelSlot);
  const baseLevel = Number(spell.level) || 0;

  const parsedDice = extractSpellDice(text);
  const dice = parsedDice?.dice ?? null;
  const healing = parsedDice?.healing ?? false;

  const perSlot =
    baseLevel > 0 && dice ? /(?:inc(?:rea|ea)ses?[^.]*?\bby|roll an additional)\s+(\d+d\d+)/.exec(higher) : null;
  const save =
    /(?:makes?|succeeds? on) an?(?: dc \d+)? (strength|dexterity|constitution|intelligence|wisdom|charisma) sav(?:ing throw|e\b)/.exec(
      text
    );
  const darts = /creates? (\w+) glowing darts/.exec(text);
  const spellAttack = /spell attack/.test(text);

  return {
    baseLevel,
    dice,
    flatBonus: parsedDice?.flatBonus ?? 0,
    instances: darts ? WORD_NUMBERS[darts[1]] ?? (Number(darts[1]) || 1) : 1,
    instancesPerSlotLevel: darts && /one more dart/.test(higher) ? 1 : 0,
    perSlotLevel: perSlot ? perSlot[1] : null,
    perSlotStep: perSlot && /for every two slot levels/.test(higher) ? 2 : 1,
    damageType: parsedDice?.damageType ?? null,
    healing,
    addsAbilityModifier: healing && /spellcasting ability modifier/.test(text),
    spellAttack,
    // Healing rolls must never receive a half-damage save toggle (e.g. 2024 Conjure Celestial).
    save:
      !healing && save
        ? {
            ability: ABILITIES[save[1]],
            halfOnSuccess: /half as much|takes?\s+half(?: the initial)? damage|half damage on/.test(text),
          }
        : null,
    rollsOnCast: Boolean(dice),
    concentration:
      String(spell.concentration).toLowerCase() === 'true' || /concentration/i.test(spell.duration || ''),
    ritual: spell.ritual === true || String(spell.ritual).toLowerCase() === 'true',
  };
}

/** Damage cantrips gain a die at character levels 5, 11 and 17. */
export function cantripDiceMultiplier(characterLevel: number): number {
  return characterLevel >= 17 ? 4 : characterLevel >= 11 ? 3 : characterLevel >= 5 ? 2 : 1;
}

/**
 * The dice for this cast, as notation: cantrips scale with character level,
 * leveled spells add `perSlotLevel` (or another instance) for every slot level
 * above their own. Fireball at 4th → "9d6"; Magic Missile at 2nd → "4d4+4".
 */
export function diceForCast(profile: SpellCastProfile, slotLevel: number, characterLevel: number): string | null {
  if (!profile.dice) return null;
  const [count, sides] = profile.dice.split('d').map(Number);
  const extraLevels = profile.baseLevel === 0 ? 0 : Math.max(0, slotLevel - profile.baseLevel);

  const instances = profile.instances + profile.instancesPerSlotLevel * extraLevels;
  let diceCount = count * instances;
  if (profile.baseLevel === 0) diceCount *= cantripDiceMultiplier(characterLevel);

  let extra = '';
  const step = profile.perSlotStep && profile.perSlotStep > 1 ? profile.perSlotStep : 1;
  const scaledSteps = Math.floor(extraLevels / step);
  if (scaledSteps > 0 && profile.perSlotLevel) {
    const [perCount, perSides] = profile.perSlotLevel.split('d').map(Number);
    if (perSides === sides) diceCount += perCount * scaledSteps;
    else extra = ` + ${perCount * scaledSteps}d${perSides}`;
  }

  const flat = profile.flatBonus * instances;
  return `${diceCount}d${sides}${flat ? `+${flat}` : ''}${extra}`;
}

export const RITUAL_SPELLS_2014 = new Set([
  'alarm',
  'animal messenger',
  'augury',
  'beast sense',
  'commune',
  'commune with nature',
  'comprehend languages',
  'contact other plane',
  'detect magic',
  'detect poison and disease',
  'divination',
  'feign death',
  'find familiar',
  'floating disk',
  'forbiddance',
  'gentle repose',
  'identify',
  'illusory script',
  'instant summons',
  'locate animals or plants',
  'magic mouth',
  'meld into stone',
  'phantom steed',
  'purify food and drink',
  'silence',
  'skywrite',
  'speak with animals',
  'telepathic bond',
  'tiny hut',
  'unseen servant',
  'water breathing',
  'water walk',
]);

export const RITUAL_SPELLS_2024 = new Set([
  'alarm',
  'animal messenger',
  'augury',
  'beast sense',
  'commune',
  'commune with nature',
  'comprehend languages',
  'contact other plane',
  'detect magic',
  'detect poison and disease',
  'divination',
  'find familiar',
  'floating disk',
  'forbiddance',
  'gentle repose',
  'identify',
  'illusory script',
  'instant summons',
  'locate animals or plants',
  'magic mouth',
  'meld into stone',
  'phantom steed',
  'purify food and drink',
  'silence',
  'speak with animals',
  'telepathic bond',
  'tiny hut',
  'unseen servant',
  'water breathing',
  'water walk',
]);

const PREPARED_2024_TABLES: Record<string, number[]> = {
  wizard: [4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 18, 19, 21, 22, 23, 24, 25],
  cleric: [4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 17, 18, 18, 19, 20, 21, 22],
  druid: [4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 17, 18, 18, 19, 20, 21, 22],
  bard: [4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 17, 18, 18, 19, 20, 21, 22],
  sorcerer: [2, 4, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 17, 18, 18, 19, 20, 21, 22],
  warlock: [2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14, 15, 15],
  paladin: [2, 3, 4, 5, 6, 6, 7, 7, 9, 9, 10, 10, 11, 11, 12, 12, 14, 14, 15, 15],
  ranger: [2, 3, 4, 5, 6, 6, 7, 7, 9, 9, 10, 10, 11, 11, 12, 12, 14, 14, 15, 15],
  artificer: [2, 3, 4, 5, 6, 6, 7, 7, 9, 9, 10, 10, 11, 11, 12, 12, 14, 14, 15, 15],
  eldritch_knight: [0, 0, 3, 4, 4, 4, 5, 6, 6, 7, 8, 8, 9, 10, 10, 11, 11, 11, 12, 13],
  arcane_trickster: [0, 0, 3, 4, 4, 4, 5, 6, 6, 7, 8, 8, 9, 10, 10, 11, 11, 11, 12, 13],
};

export function normalizeSpellKey(name: string | null | undefined): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'");
}

export function isAlwaysPreparedSpell(
  char: CharacterSchema | null | undefined,
  spellName: string
): boolean {
  const key = normalizeSpellKey(spellName);
  if (!key || !char?.always_prepared_spells?.length) return false;
  return char.always_prepared_spells.some((s) => normalizeSpellKey(s) === key);
}

export function maxPreparedSpells(char: CharacterSchema | null | undefined): number | null {
  if (!char) return null;
  if (typeof char.max_prepared_spells === 'number') {
    return char.max_prepared_spells;
  }

  const is2024 = is2024Edition(char);
  const entries =
    char.classes && char.classes.length > 0
      ? char.classes.map((c) => ({
          name: (c.class_name || '').trim().toLowerCase(),
          subclass: (
            c.subclass ||
            ((c.class_name || '').trim().toLowerCase() === (char.char_class || '').trim().toLowerCase()
              ? char.subclass
              : '') ||
            ''
          )
            .trim()
            .toLowerCase(),
          level: Math.max(1, Math.min(20, Number(c.level || 1))),
        }))
      : char.char_class
        ? [
            {
              name: char.char_class.trim().toLowerCase(),
              subclass: (char.subclass || '').trim().toLowerCase(),
              level: Math.max(1, Math.min(20, Number(char.char_level || 1))),
            },
          ]
        : [];

  const intMod = abilityModifierOf(char, 'INT');
  const wisMod = abilityModifierOf(char, 'WIS');
  const chaMod = abilityModifierOf(char, 'CHA');

  let total = 0;
  let hasPrepared = false;
  for (const cls of entries) {
    if (is2024) {
      if (cls.name in PREPARED_2024_TABLES) {
        total += PREPARED_2024_TABLES[cls.name][cls.level - 1];
        hasPrepared = true;
      } else if (cls.name === 'fighter' && cls.subclass.includes('eldritch knight') && cls.level >= 3) {
        total += PREPARED_2024_TABLES['eldritch_knight'][cls.level - 1];
        hasPrepared = true;
      } else if (cls.name === 'rogue' && cls.subclass.includes('arcane trickster') && cls.level >= 3) {
        total += PREPARED_2024_TABLES['arcane_trickster'][cls.level - 1];
        hasPrepared = true;
      }
    } else {
      if (cls.name === 'cleric' || cls.name === 'druid') {
        total += Math.max(1, cls.level + wisMod);
        hasPrepared = true;
      } else if (cls.name === 'wizard') {
        total += Math.max(1, cls.level + intMod);
        hasPrepared = true;
      } else if (cls.name === 'paladin' && cls.level >= 2) {
        total += Math.max(1, Math.floor(cls.level / 2) + chaMod);
        hasPrepared = true;
      } else if (cls.name === 'artificer') {
        total += Math.max(1, Math.floor(cls.level / 2) + intMod);
        hasPrepared = true;
      }
    }
  }

  return hasPrepared ? total : null;
}

function warlockMysticArcanumSpellKeys(char: CharacterSchema | null | undefined): Set<string> {
  const keys = new Set<string>();
  if (!char?.spells) return keys;
  let warlockLvl = 0;
  let fullCasterLvl = 0;
  if (char.classes && char.classes.length > 0) {
    for (const c of char.classes) {
      const cn = (c.class_name || '').trim().toLowerCase();
      const cl = Number(c.level || 0);
      if (cn === 'warlock') warlockLvl += cl;
      else if (['bard', 'cleric', 'druid', 'sorcerer', 'wizard'].includes(cn)) fullCasterLvl += cl;
    }
  } else if ((char.char_class || '').trim().toLowerCase() === 'warlock') {
    warlockLvl = Number(char.char_level || 1);
  }
  if (warlockLvl < 11 || fullCasterLvl >= 11) return keys;
  for (const tier of ['level_6', 'level_7', 'level_8', 'level_9'] as const) {
    for (const sp of char.spells[tier] || []) {
      const k = normalizeSpellKey(sp);
      if (k) keys.add(k);
    }
  }
  return keys;
}

/** True when the spell is a Warlock Mystic Arcanum (L6-L9) granted as a 1/Long Rest feature rather than a daily prepared slot. */
export function isWarlockMysticArcanumSpell(
  char: CharacterSchema | null | undefined,
  spellName: string,
): boolean {
  const key = normalizeSpellKey(spellName);
  if (!key) return false;
  return warlockMysticArcanumSpellKeys(char).has(key);
}

/** Counts daily prepared leveled spells excluding cantrips, Mystic Arcanum, and locked always-prepared spells. */
export function preparedSpellsCount(char: CharacterSchema | null | undefined): number {
  if (!char?.prepared_spells?.length) return 0;
  const cantrips = new Set((char.spells?.cantrips || []).map((s) => normalizeSpellKey(s)));
  const always = new Set((char.always_prepared_spells || []).map((s) => normalizeSpellKey(s)));
  const arcanum = warlockMysticArcanumSpellKeys(char);
  const unique = new Set<string>();
  for (const s of char.prepared_spells) {
    const key = normalizeSpellKey(s);
    if (!key || cantrips.has(key) || always.has(key) || arcanum.has(key)) continue;
    unique.add(key);
  }
  return unique.size;
}

const EPONYMOUS_RITUAL_PREFIXES = [
  "leomund's ",
  "tenser's ",
  "rary's ",
  "drawmij's ",
  "melan's ",
  "otto's ",
];

export function normalizeRitualLookupKey(name: string | null | undefined): string {
  const key = normalizeSpellKey(name);
  if (!key) return '';
  if (RITUAL_SPELLS_2014.has(key) || RITUAL_SPELLS_2024.has(key)) return key;
  for (const prefix of EPONYMOUS_RITUAL_PREFIXES) {
    if (key.startsWith(prefix)) {
      const stripped = key.slice(prefix.length).trim();
      if (RITUAL_SPELLS_2014.has(stripped) || RITUAL_SPELLS_2024.has(stripped)) {
        return stripped;
      }
    }
  }
  return key;
}

export function isRitualSpell(
  spellName: string,
  edition?: string | null,
  profile?: SpellCastProfile | null
): boolean {
  if (profile) return !!profile.ritual;
  const key = normalizeRitualLookupKey(spellName);
  if (!key) return false;
  return String(edition || '').includes('2024')
    ? RITUAL_SPELLS_2024.has(key)
    : RITUAL_SPELLS_2014.has(key);
}

/**
 * Checks D&D 5e (2014) vs 2024 Revision eligibility to cast `spellName` as a Ritual:
 * - Always requires the spell to carry the Ritual tag (and not be a cantrip).
 * - 2024 PHB: any character with the spell prepared/always-prepared can cast it as a ritual;
 *   Wizard (*Ritual Adept*), *Ritual Caster*, or *Book of Ancient Secrets* can also cast directly from the spellbook.
 * - 2014 PHB: Wizard casts from spellbook even if unprepared; Bard casts from known spells;
 *   Cleric / Druid / Artificer must have it prepared; *Ritual Caster* / *Book of Ancient Secrets* grants ritual casting for known/scribed rituals.
 */
export function canCastAsRitual(
  char: CharacterSchema | null | undefined,
  spellName: string,
  profile?: SpellCastProfile | null
): boolean {
  if (!char || !isRitualSpell(spellName, char.dnd_edition, profile)) return false;
  const key = normalizeSpellKey(spellName);
  if (!key) return false;

  const spells = char.spells;
  const isCantrip = (spells?.cantrips || []).some((s) => normalizeSpellKey(s) === key);
  if (isCantrip) return false;

  const isAlways = isAlwaysPreparedSpell(char, spellName);
  const isPrepared =
    isAlways || (char.prepared_spells || []).some((s) => normalizeSpellKey(s) === key);
  let hasInLeveledSpells = false;
  if (spells) {
    for (const lvlKey of [
      'level_1',
      'level_2',
      'level_3',
      'level_4',
      'level_5',
      'level_6',
      'level_7',
      'level_8',
      'level_9',
    ] as const) {
      if ((spells[lvlKey] || []).some((s) => normalizeSpellKey(s) === key)) {
        hasInLeveledSpells = true;
        break;
      }
    }
  }
  const knowsOrHasSpell = isPrepared || hasInLeveledSpells;
  if (!knowsOrHasSpell) return false;

  const classNames = new Set<string>();
  for (const c of char.classes || []) {
    const cname = (c.class_name || '').trim().toLowerCase();
    if (cname) classNames.add(cname);
  }
  if (char.char_class) classNames.add(char.char_class.trim().toLowerCase());

  const is2024 = is2024Edition(char);
  const featureNames = (char.features_traits || []).map((f) =>
    (typeof f === 'string' ? f : f?.name || '').toLowerCase()
  );
  const hasBookOrFeat = featureNames.some(
    (fn) =>
      fn.includes('ritual caster') ||
      fn.includes('book of ancient secrets') ||
      (is2024 && (fn.includes('ritual adept') || fn.includes('pact of the tome')))
  );

  if (is2024) {
    if (isPrepared) return true;
    return (classNames.has('wizard') || hasBookOrFeat) && hasInLeveledSpells;
  }

  // 2014 Edition
  if (classNames.has('wizard') || hasBookOrFeat) return knowsOrHasSpell;
  if (classNames.has('bard') && hasInLeveledSpells) return true;
  if (classNames.has('cleric') || classNames.has('druid') || classNames.has('artificer')) {
    return isPrepared;
  }
  return false;
}
