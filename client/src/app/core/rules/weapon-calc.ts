import { CharacterSchema, Weapon } from '../models/character.model';
import { abilityModifier, exhaustionD20Penalty, maxAttunementSlots } from './ability';

export interface WeaponAttackBreakdown {
  statName: string;
  statMod: number;
  proficient: boolean;
  profBonus: number;
  magicBonus: number;
  fightingStyleName?: string;
  fightingStyleBonus: number;
  miscBonus: number;
  total: number;
  formulaText: string;
}

export interface WeaponDamageBreakdown {
  dice: string;
  statName: string;
  statMod: number;
  magicBonus: number;
  fightingStyleName?: string;
  fightingStyleBonus: number;
  miscBonus: number;
  totalBonus: number;
  damageType: string;
  formulaText: string;
  notation: string;
}

export interface WeaponBreakdown {
  attack: WeaponAttackBreakdown;
  damage: WeaponDamageBreakdown;
}

/** Parses magic bonus from explicit field or from weapon name (e.g. "Longbow +1" -> 1). */
export function extractMagicBonus(weapon: Weapon): number {
  if (typeof weapon.magic_bonus === 'number' && weapon.magic_bonus !== 0) {
    return weapon.magic_bonus;
  }
  const match = /\+([1-9])\b/.exec(weapon.name || '');
  return match ? parseInt(match[1], 10) : 0;
}

/** Normalizes weapon.properties whether stored as string or string[]. */
function weaponPropertiesText(weapon: Weapon): string {
  const raw = weapon.properties as unknown;
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item || '')).join(' ').toLowerCase();
  }
  return String(raw || '').toLowerCase();
}

/** Returns the Monk's Martial Arts die string when active (unarmored, no shield, Monk >= 1), else null. */
function activeMartialArtsDie(char?: CharacterSchema | null): string | null {
  if (!char) return null;
  let monkLvl = 0;
  if (char.classes && char.classes.length > 0) {
    const monk = char.classes.find((c) => (c.class_name || '').trim().toLowerCase() === 'monk');
    monkLvl = monk?.level ?? 0;
  } else if ((char.char_class || '').trim().toLowerCase() === 'monk') {
    monkLvl = char.char_level || 1;
  }
  if (monkLvl < 1) return null;

  const wearsArmorOrShield = (char.equipment || []).some((eq: any) => {
    if (!eq?.equipped) return false;
    const text = `${eq.name || ''} ${eq.type || ''}`.toLowerCase();
    return (
      /\b(armor|mail|plate|hide|leather|breastplate|shield|buckler)\b/.test(text) ||
      (typeof eq.ac_base === 'number' && eq.ac_base > 0)
    );
  });
  if (wearsArmorOrShield) return null;

  const is2024 = String(char.dnd_edition || '').includes('2024');
  if (is2024) {
    return monkLvl >= 17 ? '1d12' : monkLvl >= 11 ? '1d10' : monkLvl >= 5 ? '1d8' : '1d6';
  }
  return monkLvl >= 17 ? '1d10' : monkLvl >= 11 ? '1d8' : monkLvl >= 5 ? '1d6' : '1d4';
}

function isMonkWeapon(weapon: Weapon, char?: CharacterSchema | null): boolean {
  const props = weaponPropertiesText(weapon);
  const name = (weapon.name || '').toLowerCase();
  if (props.includes('heavy') || props.includes('two-handed')) return false;
  if (props.includes('ammunition') || /\b(bow|crossbow|sling|dart|blowgun)\b/.test(name)) {
    return false;
  }
  if (props.includes('simple') && !props.includes('ranged')) return true;
  const is2024 = String(char?.dnd_edition || '').includes('2024');
  if (is2024 && (props.includes('light') || /\bscimitar\b/.test(name)) && !props.includes('ranged')) {
    return true;
  }
  return /unarmed|quarterstaff|shortsword|spear|dagger|club|mace|sickle|handaxe|light hammer|greatclub/.test(name);
}

/** True when a 2024 Warlock with Pact of the Blade wields a melee non-unarmed weapon. */
function isPactBlade2024Weapon(weapon: Weapon, char?: CharacterSchema | null): boolean {
  if (!char) return false;
  const is2024 = String(char.dnd_edition || char.ruleset_version || '').includes('2024');
  if (!is2024) return false;
  const hasPactBlade = (char.features_traits || []).some((f) =>
    (typeof f === 'string' ? f : f.name || '').toLowerCase().includes('pact of the blade'),
  );
  if (!hasPactBlade) return false;
  const props = weaponPropertiesText(weapon);
  const range = (weapon.range || '').toLowerCase();
  const name = (weapon.name || '').toLowerCase();
  if (name.includes('unarmed')) return false;
  const isStrictRanged =
    props.includes('ammunition') ||
    /\b(bow|crossbow|sling|dart|blowgun)\b/.test(name) ||
    /longbow|shortbow/.test(name);
  const isRanged = isStrictRanged || (range.includes('/') && !props.includes('thrown'));
  return !isRanged;
}

/** True when a Hexblade Warlock (Hex Warrior) wields an eligible melee weapon. */
function isHexWarriorWeapon(weapon: Weapon, char?: CharacterSchema | null): boolean {
  if (!char) return false;
  const hasPactBlade = (char.features_traits || []).some((f) =>
    (typeof f === 'string' ? f : f.name || '').toLowerCase().includes('pact of the blade'),
  );
  const hasHexWarrior =
    String(char.subclass || '').toLowerCase().includes('hexblade') ||
    (char.classes || []).some(
      (c) =>
        String(c.class_name || '').trim().toLowerCase() === 'warlock' &&
        String(c.subclass || '').toLowerCase().includes('hexblade'),
    ) ||
    (char.features_traits || []).some((f) =>
      (typeof f === 'string' ? f : f.name || '').toLowerCase().includes('hex warrior'),
    );
  if (!hasHexWarrior) return false;
  const props = weaponPropertiesText(weapon);
  const range = (weapon.range || '').toLowerCase();
  const name = (weapon.name || '').toLowerCase();
  if (name.includes('unarmed')) return false;
  const isStrictRanged =
    props.includes('ammunition') ||
    /\b(bow|crossbow|sling|dart|blowgun)\b/.test(name) ||
    /longbow|shortbow/.test(name);
  const isRanged = isStrictRanged || (range.includes('/') && !props.includes('thrown'));
  const isTwoHanded =
    props.includes('two-handed') ||
    /\b(greatsword|greataxe|maul|glaive|halberd|pike|greatclub)\b/.test(name);
  return !isRanged && (!isTwoHanded || hasPactBlade);
}

/** Determines which ability modifier applies (DEX, STR, etc.). */
export function resolveWeaponStat(weapon: Weapon, char?: CharacterSchema | null): string {
  if (weapon.ability_modifier) {
    const explicit = String(weapon.ability_modifier).toUpperCase().trim();
    if (['STR', 'DEX', 'CON', 'INT', 'WIS', 'CHA', 'NONE'].includes(explicit)) {
      return explicit;
    }
  }

  const props = weaponPropertiesText(weapon);
  const range = (weapon.range || '').toLowerCase();
  const name = (weapon.name || '').toLowerCase();

  const isStrictRanged =
    props.includes('ammunition') || /\b(bow|crossbow|sling|dart|blowgun)\b/.test(name) || /longbow|shortbow/.test(name);
  const isRanged = range.includes('/') || isStrictRanged;
  const isFinesse = props.includes('finesse') || /rapier|scimitar|dagger|shortsword|whip|dart/.test(name);

  const hasBattleReady = (char?.features_traits || []).some((f) =>
    (typeof f === 'string' ? f : f.name || '').toLowerCase().includes('battle ready'),
  );
  const isMagicWeapon =
    extractMagicBonus(weapon) > 0 ||
    props.includes('magic') ||
    (weapon.description || '').toLowerCase().includes('magic');
  const usesChaMelee = isPactBlade2024Weapon(weapon, char) || isHexWarriorWeapon(weapon, char);

  let chosen: 'STR' | 'DEX' | 'INT' | 'CHA' = 'STR';
  if (isStrictRanged || (isRanged && !props.includes('thrown'))) {
    chosen = 'DEX';
  } else if ((isFinesse || (activeMartialArtsDie(char) !== null && isMonkWeapon(weapon, char))) && char?.stats) {
    const str = char.stats.STR ?? 10;
    const dex = char.stats.DEX ?? 10;
    chosen = dex >= str ? 'DEX' : 'STR';
  }

  if (
    hasBattleReady &&
    isMagicWeapon &&
    char?.stats &&
    abilityModifier(char.stats.INT ?? 10) > abilityModifier(char.stats[chosen] ?? 10)
  ) {
    chosen = 'INT';
  }
  if (
    usesChaMelee &&
    char?.stats &&
    abilityModifier(char.stats.CHA ?? 10) > abilityModifier(char.stats[chosen] ?? 10)
  ) {
    chosen = 'CHA';
  }

  return chosen;
}

/** Checks for Fighting Style: Archery (+2 to ranged attack rolls; never melee thrown weapons). */
export function getArcheryBonus(weapon: Weapon, char?: CharacterSchema | null): number {
  if (!char?.features_traits) return 0;
  const hasArchery = char.features_traits.some((f) => {
    const name = (typeof f === 'string' ? f : f.name || '').toLowerCase();
    const desc = (typeof f === 'string' ? '' : f.description || '').toLowerCase();
    return name.includes('archery') || desc.includes('+2 bonus to attack rolls you make with ranged weapons');
  });

  if (!hasArchery) return 0;

  const range = (weapon.range || '').toLowerCase();
  const name = (weapon.name || '').toLowerCase();
  const props = weaponPropertiesText(weapon);
  const isStrictRanged =
    props.includes('ammunition') ||
    /longbow|shortbow|\b(bow|crossbow|sling|dart|blowgun)\b/.test(name);
  const isRanged = isStrictRanged || (range.includes('/') && !props.includes('thrown'));

  return isRanged ? 2 : 0;
}

/** Checks for Fighting Style: Dueling (+2 to melee damage rolls when wielding 1-handed). */
export function getDuelingBonus(weapon: Weapon, char?: CharacterSchema | null): number {
  if (!char?.features_traits) return 0;
  const hasDueling = char.features_traits.some((f) => {
    const name = (typeof f === 'string' ? f : f.name || '').toLowerCase();
    return name.includes('dueling');
  });

  if (!hasDueling) return 0;

  const props = weaponPropertiesText(weapon);
  const name = (weapon.name || '').toLowerCase();
  const isUnarmed = name.includes('unarmed');
  const isTwoHanded = props.includes('two-handed');
  const range = (weapon.range || '').toLowerCase();
  const isRanged = range.includes('/') && !props.includes('thrown');

  return !isTwoHanded && !isRanged && !isUnarmed ? 2 : 0;
}

/** Checks for Agonizing Blast (+CHA damage on Eldritch Blast when CHA isn't already the weapon stat). */
export function getAgonizingBlastBonus(
  weapon: Weapon,
  char?: CharacterSchema | null,
  statName?: string
): number {
  if (!char?.features_traits) return 0;
  const wName = (weapon.name || '').toLowerCase();
  if (!wName.includes('eldritch blast')) return 0;
  const resolved = statName ?? resolveWeaponStat(weapon, char);
  if (resolved === 'CHA') return 0;
  const hasAgonizing = char.features_traits.some((f) => {
    const name = (typeof f === 'string' ? f : f.name || '').toLowerCase();
    return name.includes('agonizing blast');
  });
  return hasAgonizing ? abilityModifier(char.stats?.CHA ?? 10) : 0;
}

/** Checks for Bracers of Archery (or explicit bow_damage_bonus) on Longbow/Shortbow when equipped & not suppressed. */
export function getBracersOfArcheryBonus(weapon: Weapon, char?: CharacterSchema | null): number {
  if (!char || char.magic_items_suppressed) return 0;
  const wName = (weapon.name || '').toLowerCase();
  if (!wName.includes('longbow') && !wName.includes('shortbow')) return 0;

  const maxAttuned = maxAttunementSlots(char);
  let attunedCount = 0;
  let total = 0;
  const seenNames = new Set<string>();
  for (const eq of char.equipment || []) {
    if (!eq || !eq.equipped) continue;
    if (eq.attuned) {
      attunedCount++;
      if (attunedCount > maxAttuned) continue;
    }
    const rawName = String(eq.name || '').trim().toLowerCase();
    const normName = rawName.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    const explicitBow = Math.trunc(Number((eq as { bow_damage_bonus?: number }).bow_damage_bonus ?? 0) || 0);
    const catalogBow = rawName.includes('bracers of archery') ? 2 : 0;
    const itemBow = explicitBow || catalogBow;
    const dedupeKey = catalogBow > 0 ? 'bracers of archery' : normName;
    if (itemBow > 0 && (!dedupeKey || !seenNames.has(dedupeKey))) {
      total += itemBow;
      if (dedupeKey) seenNames.add(dedupeKey);
    }
  }
  return total;
}

/** Computes full breakdown for a weapon's to-hit and damage. */
export function calculateWeaponBreakdown(weapon: Weapon, char?: CharacterSchema | null): WeaponBreakdown {
  const stats = char?.stats || { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 };
  const pb = char?.proficiency_bonus || 2;
  const exhPenalty = exhaustionD20Penalty(char);
  const dmAttack = char?.dm_modifiers?.attack_bonus ?? 0;
  const dmDamage = char?.dm_modifiers?.damage_bonus ?? 0;
  const isCustomFlag = weapon.is_custom === true || String(weapon.is_custom).toLowerCase() === 'true';

  if (isCustomFlag) {
    const rawDice = weapon.damage_dice || weapon.damage || '1d4';
    const diceMatch = /(\d+d\d+)/.exec(rawDice);
    const baseDice = diceMatch ? diceMatch[1] : '1d4';
    const typeMatch = /\d\s*([a-zA-Z][a-zA-Z ]*)$/.exec(rawDice);
    const damageType = weapon.damage_type || (typeMatch ? typeMatch[1].trim() : '');
    const storedAtk = Number.parseInt(String(weapon.attack_bonus || '0').replace(/\+/g, '').trim(), 10) || 0;
    const storedDmg = Number.parseInt(String(weapon.damage_bonus || '0').replace(/\+/g, '').trim(), 10) || 0;
    const globalAttack = char?.magic_items_suppressed ? 0 : (char?.global_attack_bonus ?? 0);
    const globalDamage = char?.magic_items_suppressed ? 0 : (char?.global_damage_bonus ?? 0);
    const prevDmAtk = weapon.dm_attack_bonus_applied ?? 0;
    const prevDmDmg = weapon.dm_damage_bonus_applied ?? 0;
    const prevGlobalAtk = weapon.global_attack_bonus_applied ?? 0;
    const prevGlobalDmg = weapon.global_damage_bonus_applied ?? 0;
    const prevExh = weapon.exhaustion_attack_penalty_applied ?? 0;
    const targetSupMagic = char?.magic_items_suppressed ? extractMagicBonus(weapon) : 0;
    const prevSupMagic = weapon.magic_bonus_suppressed_applied ?? 0;

    // Recover unadjusted base custom value so already-baked backend deltas are never double-counted
    const baseCustomAtk = storedAtk - prevDmAtk - prevGlobalAtk + prevExh;
    const baseCustomDmg = storedDmg - prevDmDmg - prevGlobalDmg;
    const totalAttack = storedAtk + (dmAttack - prevDmAtk) + (globalAttack - prevGlobalAtk) - (exhPenalty - prevExh) - (targetSupMagic - prevSupMagic);
    const totalDamageBonus = storedDmg + (dmDamage - prevDmDmg) + (globalDamage - prevGlobalDmg) - (targetSupMagic - prevSupMagic);
    const bonusString = totalDamageBonus !== 0 ? (totalDamageBonus > 0 ? `+${totalDamageBonus}` : `${totalDamageBonus}`) : '';

    const customAtkParts = [`Custom (${baseCustomAtk >= 0 ? '+' + baseCustomAtk : baseCustomAtk})`];
    if (globalAttack !== 0) customAtkParts.push(`Gear (${globalAttack > 0 ? '+' + globalAttack : globalAttack})`);
    if (dmAttack !== 0) customAtkParts.push(`DM (${dmAttack > 0 ? '+' + dmAttack : dmAttack})`);
    if (exhPenalty > 0) customAtkParts.push(`Exh (-${exhPenalty})`);

    return {
      attack: {
        statName: 'NONE',
        statMod: 0,
        proficient: weapon.proficient !== false,
        profBonus: 0,
        magicBonus: 0,
        fightingStyleBonus: 0,
        miscBonus: baseCustomAtk,
        total: totalAttack,
        formulaText: `${customAtkParts.join(' + ')} = ${totalAttack >= 0 ? '+' + totalAttack : totalAttack}`,
      },
      damage: {
        dice: baseDice,
        statName: 'NONE',
        statMod: 0,
        magicBonus: 0,
        fightingStyleBonus: 0,
        miscBonus: baseCustomDmg,
        totalBonus: totalDamageBonus,
        damageType,
        formulaText: `${baseDice}${bonusString} ${damageType}`.trim(),
        notation: `${baseDice}${bonusString}`,
      },
    };
  }

  // 1. Ability Mod
  const statName = resolveWeaponStat(weapon, char);
  const statScore = statName === 'NONE' ? 10 : (stats[statName as keyof typeof stats] ?? 10);
  const statMod = statName === 'NONE' ? 0 : abilityModifier(statScore);

  // 2. Proficiency
  const isProficient = weapon.proficient !== false || isPactBlade2024Weapon(weapon, char);
  const profBonus = isProficient ? pb : 0;

  // 3. Magic Bonus (non-destructively suppressed when DM activates Athas / Antimagic)
  const magicBonus = char?.magic_items_suppressed ? 0 : extractMagicBonus(weapon);

  // 4. Fighting Styles, Invocations & Magic Gear
  const archery = getArcheryBonus(weapon, char);
  const dueling = getDuelingBonus(weapon, char);
  const agonizing = getAgonizingBlastBonus(weapon, char, statName);
  const bracersOfArchery = getBracersOfArcheryBonus(weapon, char);

  // 5. Misc, Gear & DM Modifiers
  const miscAttack = weapon.misc_attack_bonus ?? 0;
  const miscDamage = weapon.misc_damage_bonus ?? 0;
  const globalAttack = char?.magic_items_suppressed ? 0 : (char?.global_attack_bonus ?? 0);
  const globalDamage = char?.magic_items_suppressed ? 0 : (char?.global_damage_bonus ?? 0);

  // Attack Breakdown
  const totalAttack = statMod + profBonus + magicBonus + archery + miscAttack + globalAttack + dmAttack - exhPenalty;
  const attackParts: string[] = [];
  if (statName !== 'NONE') attackParts.push(`${statName} (${statMod >= 0 ? '+' + statMod : statMod})`);
  if (profBonus > 0) attackParts.push(`Prof (+${profBonus})`);
  if (magicBonus > 0) attackParts.push(`Magic (+${magicBonus})`);
  if (char?.magic_items_suppressed && extractMagicBonus(weapon) > 0) attackParts.push('Magic Suppressed');
  if (archery > 0) attackParts.push(`Archery (+${archery})`);
  if (globalAttack !== 0) attackParts.push(`Gear (${globalAttack > 0 ? '+' + globalAttack : globalAttack})`);
  if (dmAttack !== 0) attackParts.push(`DM (${dmAttack > 0 ? '+' + dmAttack : dmAttack})`);
  if (miscAttack !== 0) attackParts.push(`Misc (${miscAttack > 0 ? '+' + miscAttack : miscAttack})`);
  if (exhPenalty > 0) attackParts.push(`Exh (-${exhPenalty})`);

  const attackFormula =
    attackParts.length > 0
      ? `${attackParts.join(' + ')} = ${totalAttack >= 0 ? '+' + totalAttack : totalAttack}`
      : `${totalAttack >= 0 ? '+' + totalAttack : totalAttack}`;

  // Damage Breakdown
  const rawDice = weapon.damage_dice || weapon.damage || '1d4';
  const diceMatch = /(\d+d\d+)/.exec(rawDice);
  let baseDice = diceMatch ? diceMatch[1] : '1d4';
  const maDie = activeMartialArtsDie(char);
  if (maDie && isMonkWeapon(weapon, char)) {
    const maM = /^1d(\d+)/.exec(maDie);
    const curM = /^1d(\d+)/.exec(baseDice);
    const isUnarmed = (weapon.name || '').toLowerCase().includes('unarmed');
    const naturalWeaponRe = /\b(?:cat['’]s claws|claws|talons|hungry jaws|horns|hooves|natural weapons?)\b/;
    const hasEnhancedUnarmed = (char?.features_traits || []).some((f) => {
      const fName = (typeof f === 'string' ? f : f.name || '').toLowerCase();
      const fDesc = (typeof f === 'string' ? '' : f.description || '').toLowerCase();
      return (
        fName.includes('unarmed fighting') ||
        fDesc.includes('unarmed fighting') ||
        naturalWeaponRe.test(fName)
      );
    });
    if (maM && curM && ((isUnarmed && !hasEnhancedUnarmed) || Number(maM[1]) > Number(curM[1]))) {
      baseDice = `1d${maM[1]}`;
    }
  }

  const cleanedRawDice = rawDice.replace(/\s*[+-]\s*\d+\s*$/, '');
  const typeMatch = /\d\s*([a-zA-Z][a-zA-Z ]*)$/.exec(cleanedRawDice);
  const damageType = weapon.damage_type || (typeMatch ? typeMatch[1].trim() : '');

  const totalDamageBonus =
    statMod + magicBonus + dueling + agonizing + bracersOfArchery + miscDamage + globalDamage + dmDamage;
  const damageParts: string[] = [baseDice];
  if (statName !== 'NONE' && statMod !== 0) damageParts.push(`${statMod >= 0 ? '+' + statMod : statMod} (${statName})`);
  if (magicBonus > 0) damageParts.push(`+${magicBonus} (Magic)`);
  if (dueling > 0) damageParts.push(`+${dueling} (Dueling)`);
  if (agonizing !== 0) damageParts.push(`${agonizing > 0 ? '+' + agonizing : agonizing} (Agonizing)`);
  if (bracersOfArchery > 0) damageParts.push(`+${bracersOfArchery} (Bracers of Archery)`);
  if (globalDamage !== 0) damageParts.push(`${globalDamage > 0 ? '+' + globalDamage : globalDamage} (Gear)`);
  if (dmDamage !== 0) damageParts.push(`${dmDamage > 0 ? '+' + dmDamage : dmDamage} (DM)`);
  if (miscDamage !== 0) damageParts.push(`${miscDamage > 0 ? '+' + miscDamage : miscDamage} (Misc)`);

  const bonusString = totalDamageBonus !== 0 ? (totalDamageBonus > 0 ? `+${totalDamageBonus}` : `${totalDamageBonus}`) : '';
  const damageFormula =
    damageParts.length > 1
      ? `${damageParts.join(' ')} = ${baseDice}${bonusString} ${damageType}`.trim()
      : `${baseDice}${bonusString} ${damageType}`.trim();

  const notation = `${baseDice}${bonusString}`;

  return {
    attack: {
      statName,
      statMod,
      proficient: isProficient,
      profBonus,
      magicBonus,
      fightingStyleName: archery > 0 ? 'Archery' : undefined,
      fightingStyleBonus: archery,
      miscBonus: miscAttack,
      total: totalAttack,
      formulaText: attackFormula,
    },
    damage: {
      dice: baseDice,
      statName,
      statMod,
      magicBonus,
      fightingStyleName: dueling > 0 ? 'Dueling' : undefined,
      fightingStyleBonus: dueling,
      miscBonus: miscDamage,
      totalBonus: totalDamageBonus,
      damageType,
      formulaText: damageFormula,
      notation,
    },
  };
}
