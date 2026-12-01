import {
  CharacterSchema,
  Companion,
  CompanionAttack,
  FeatureTrait,
  StatBlock,
  WildShapeState,
} from '../models/character.model';
import {
  abilityModifierOf,
  classLevelFor,
  is2024Edition,
  proficiencyBonus,
} from './ability';

/**
 * Pure deterministic D&D 2014 & 2024 rules for Druid Wild Shape and
 * character Companions / Summons. Mirrors `backend/services/companion_service.py`.
 */

export interface BeastPreset {
  id?: string;
  name: string;
  size?: string;
  type?: string;
  cr?: string;
  cr_numeric?: number;
  ac?: number;
  hp?: number;
  max_hp?: number;
  speed?: string;
  stats?: Record<string, number>;
  senses?: string | string[];
  traits?: { name: string; description: string }[];
  actions?: {
    name: string;
    attack_bonus?: number | null;
    damage_dice?: string | null;
    damage_type?: string | null;
    description?: string | null;
  }[];
}

export function formatDiceBonus(dice: string, mod: number): string {
  if (mod === 0) return dice;
  return mod > 0 ? `${dice}+${mod}` : `${dice}${mod}`;
}

export function isCompanionAttackRoll(attack: CompanionAttack | null | undefined): boolean {
  if (!attack) return false;
  if (attack.kind === 'save' || attack.kind === 'utility') return false;
  if (attack.kind === 'attack') return true;
  const dtype = (attack.damage_type || '').trim().toLowerCase();
  if (dtype === 'utility' || dtype === 'healing' || dtype === 'temp hp') return false;
  return true;
}

function hasSubclassKeyword(
  char: CharacterSchema | null | undefined,
  keyword: string,
  targetClass?: string
): boolean {
  if (!char) return false;
  const kw = keyword.trim().toLowerCase();
  const target = targetClass ? targetClass.trim().toLowerCase() : null;
  const entries = (char.classes || []).filter((c) => !!(c && c.class_name));
  for (const entry of entries) {
    if (target && (entry.class_name || '').trim().toLowerCase() !== target) continue;
    if ((entry.subclass || '').toLowerCase().includes(kw)) return true;
  }
  if (
    entries.length === 0 ||
    !target ||
    (char.char_class || '').trim().toLowerCase() === target
  ) {
    if ((char.subclass || '').toLowerCase().includes(kw)) return true;
  }
  return false;
}

export function isDruid(char: CharacterSchema | null | undefined): boolean {
  return classLevelFor(char, 'druid') >= 2;
}

export function isMoonDruid(char: CharacterSchema | null | undefined): boolean {
  const minLvl = is2024Edition(char) ? 3 : 2;
  return classLevelFor(char, 'druid') >= minLvl && hasSubclassKeyword(char, 'moon', 'druid');
}

export function wildShapeMaxCr(char: CharacterSchema | null | undefined): number {
  const druidLvl = classLevelFor(char, 'druid');
  if (druidLvl < 2) return -1;
  if (isMoonDruid(char)) {
    return druidLvl >= 6 ? Math.max(1, Math.floor(druidLvl / 3)) : 1;
  }
  if (druidLvl >= 8) return 1;
  if (druidLvl >= 4) return 0.5;
  return 0.25;
}

export function canWildShapeSwim(char: CharacterSchema | null | undefined): boolean {
  const druidLvl = classLevelFor(char, 'druid');
  if (druidLvl < 2) return false;
  return is2024Edition(char) ? true : druidLvl >= 4;
}

export function canWildShapeFly(char: CharacterSchema | null | undefined): boolean {
  return classLevelFor(char, 'druid') >= 8;
}

export function isBeastEligibleForWildShape(
  char: CharacterSchema | null | undefined,
  beast: BeastPreset
): boolean {
  const maxCr = wildShapeMaxCr(char);
  if (maxCr < 0) return false;
  if (!String(beast.type || 'beast').toLowerCase().includes('beast')) return false;
  const crVal = Number(beast.cr_numeric ?? 99);
  if (Number.isNaN(crVal) || crVal > maxCr) return false;
  const spd = String(beast.speed || '').toLowerCase();
  if (!canWildShapeSwim(char) && spd.includes('swim')) return false;
  if (!canWildShapeFly(char) && spd.includes('fly')) return false;
  return true;
}

export function normalizeStatBlock(raw?: Record<string, number> | null): StatBlock {
  const map: Record<string, number> = {};
  if (raw) {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'number') map[k.toUpperCase()] = v;
    }
  }
  const clamp = (n: number) => Math.max(1, Math.min(30, Math.floor(n || 10)));
  return {
    STR: clamp(map['STR'] ?? 10),
    DEX: clamp(map['DEX'] ?? 10),
    CON: clamp(map['CON'] ?? 10),
    INT: clamp(map['INT'] ?? 10),
    WIS: clamp(map['WIS'] ?? 10),
    CHA: clamp(map['CHA'] ?? 10),
  };
}

function parseSenses(raw: string | string[] | undefined): string[] {
  if (Array.isArray(raw)) return raw.map((s) => String(s).trim()).filter(Boolean);
  if (typeof raw === 'string' && raw.trim()) {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function monsterActionsToCompanionAttacks(beast: BeastPreset): CompanionAttack[] {
  const out: CompanionAttack[] = [];
  for (const act of beast.actions || []) {
    if (!act?.name) continue;
    const hasBonus =
      act.attack_bonus !== null &&
      act.attack_bonus !== undefined &&
      !Number.isNaN(Number(act.attack_bonus));
    const dmgDice = (act.damage_dice || '').trim();
    if (!hasBonus && !dmgDice) continue;
    const desc = act.description || '';
    let kind: 'attack' | 'save' | 'utility';
    if (hasBonus) {
      kind = 'attack';
    } else {
      const lower = desc.toLowerCase();
      kind =
        lower.includes('saving throw') || lower.includes('save') || lower.includes('dc ')
          ? 'save'
          : 'utility';
    }
    out.push({
      name: act.name,
      kind,
      attack_bonus: hasBonus ? Number(act.attack_bonus) : 0,
      damage: dmgDice || '1',
      damage_type: (act.damage_type || '').trim() || 'bludgeoning',
      notes: desc,
    });
  }
  return out;
}

function monsterTraitsToFeatures(beast: BeastPreset, source = 'Wild Shape'): FeatureTrait[] {
  return (beast.traits || [])
    .filter((t) => t?.name)
    .map((t) => ({ name: t.name, description: t.description || '', source }));
}

export function buildWildShapeState(
  char: CharacterSchema,
  beast: BeastPreset
): WildShapeState {
  const is2024 = is2024Edition(char);
  const druidLvl = Math.max(1, classLevelFor(char, 'druid'));
  const wisMod = abilityModifierOf(char, 'WIS');
  const moon = isMoonDruid(char);
  const baseAc = Number(beast.ac || 10);
  const baseHp = Math.max(1, Number(beast.max_hp || beast.hp || 1));
  const tempHp = is2024 ? (moon ? druidLvl * 3 : druidLvl) : 0;
  const effectiveAc = is2024 && moon ? Math.max(baseAc, 13 + wisMod) : baseAc;

  return {
    active: true,
    beast_id: beast.id || null,
    beast_name: beast.name,
    cr: beast.cr ?? '0',
    beast_ac: effectiveAc,
    beast_hp_current: baseHp,
    beast_hp_max: baseHp,
    beast_speed: beast.speed || '30 ft.',
    beast_stats: normalizeStatBlock(beast.stats),
    beast_senses: parseSenses(beast.senses),
    attacks: monsterActionsToCompanionAttacks(beast),
    traits: monsterTraitsToFeatures(beast),
    temp_hp_granted: tempHp,
    edition_mode: is2024 ? '2024' : '2014',
  };
}

export function activateWildShape(
  char: CharacterSchema,
  beast: BeastPreset,
  consumeResource = true
): CharacterSchema {
  const ws = buildWildShapeState(char, beast);
  const is2024 = is2024Edition(char);

  let nextResources = char.class_resources ? [...char.class_resources] : [];
  if (consumeResource) {
    let spent = false;
    nextResources = nextResources.map((r) => {
      if (!spent && r.name.toLowerCase().includes('wild shape') && r.current > 0) {
        spent = true;
        return { ...r, current: r.current - 1 };
      }
      return r;
    });
  }

  return {
    ...char,
    wild_shape: ws,
    class_resources: nextResources,
    hp_temp: is2024 ? Math.max(char.hp_temp || 0, ws.temp_hp_granted || 0) : char.hp_temp || 0,
  };
}

export function revertWildShape(char: CharacterSchema): CharacterSchema {
  if (!char.wild_shape) return char;
  return {
    ...char,
    wild_shape: {
      ...char.wild_shape,
      active: false,
    },
  };
}

export interface WildShapeDamageResult {
  char: CharacterSchema;
  reverted: boolean;
  excessCarriedOver: number;
}

export function applyWildShapeDamage(
  char: CharacterSchema,
  rawDamage: number
): WildShapeDamageResult {
  const dmg = Math.max(0, Math.floor(rawDamage || 0));
  if (dmg === 0) return { char, reverted: false, excessCarriedOver: 0 };

  const ws = char.wild_shape;
  const is2024 = is2024Edition(char);

  if (ws?.active && !is2024) {
    const beastHp = Math.max(0, Math.floor(ws.beast_hp_current || 0));
    if (dmg < beastHp) {
      return {
        char: {
          ...char,
          wild_shape: { ...ws, beast_hp_current: beastHp - dmg },
        },
        reverted: false,
        excessCarriedOver: 0,
      };
    }

    const excess = dmg - beastHp;
    const revertedWs: WildShapeState = { ...ws, beast_hp_current: 0, active: false };
    let remaining = excess;
    let nextTemp = Math.max(0, char.hp_temp || 0);
    if (nextTemp > 0 && remaining > 0) {
      const absorbed = Math.min(nextTemp, remaining);
      nextTemp -= absorbed;
      remaining -= absorbed;
    }
    const baseCurr = char.hp_current ?? char.hp_max;
    const nextHp = Math.max(0, baseCurr - remaining);
    return {
      char: {
        ...char,
        wild_shape: revertedWs,
        hp_temp: nextTemp,
        hp_current: nextHp,
      },
      reverted: true,
      excessCarriedOver: excess,
    };
  }

  let remaining = dmg;
  let nextTemp = Math.max(0, char.hp_temp || 0);
  if (nextTemp > 0) {
    const absorbed = Math.min(nextTemp, remaining);
    nextTemp -= absorbed;
    remaining -= absorbed;
  }
  const baseCurr = char.hp_current ?? char.hp_max;
  const nextHp = Math.max(0, baseCurr - remaining);
  const droppedToZero = is2024 && !!ws?.active && nextHp <= 0;

  return {
    char: {
      ...char,
      hp_temp: nextTemp,
      hp_current: nextHp,
      wild_shape: droppedToZero && ws ? { ...ws, active: false } : ws,
    },
    reverted: droppedToZero,
    excessCarriedOver: 0,
  };
}

function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `comp-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function buildCompanionTemplates(char: CharacterSchema): Companion[] {
  const is2024 = is2024Edition(char);
  const pb = proficiencyBonus(char);
  const wisMod = abilityModifierOf(char, 'WIS');
  const intMod = abilityModifierOf(char, 'INT');
  const chaMod = abilityModifierOf(char, 'CHA');
  const spellMod = Math.max(wisMod, intMod, chaMod);

  const rangerLvl = Math.max(1, classLevelFor(char, 'ranger'));
  const artificerLvl = Math.max(1, classLevelFor(char, 'artificer'));
  const paladinLvl = Math.max(1, classLevelFor(char, 'paladin'));

  const isBm =
    classLevelFor(char, 'ranger') >= 3 && hasSubclassKeyword(char, 'beast master', 'ranger');
  const isDw =
    classLevelFor(char, 'ranger') >= 3 && hasSubclassKeyword(char, 'drakewarden', 'ranger');
  const isBs =
    classLevelFor(char, 'artificer') >= 3 &&
    hasSubclassKeyword(char, 'battle smith', 'artificer');
  const isArt =
    classLevelFor(char, 'artificer') >= 3 &&
    hasSubclassKeyword(char, 'artillerist', 'artificer');
  const isPal = classLevelFor(char, 'paladin') >= 5;
  const hasFamiliarClass =
    classLevelFor(char, 'wizard') >= 1 ||
    classLevelFor(char, 'warlock') >= 1 ||
    classLevelFor(char, 'druid') >= 2;

  const primalAc = is2024 ? 13 + wisMod : 13 + pb;
  const primalDmgMod = 2 + (is2024 ? wisMod : pb);
  const primalSkyDmgMod = 3 + (is2024 ? wisMod : pb);
  const primalAtk = pb + wisMod;
  const primalHp = 5 + 5 * rangerLvl;
  const useForcePrimal = is2024 && rangerLvl >= 7;

  const landTraits: FeatureTrait[] = [
    {
      name: 'Primal Bond',
      description: `Add +${pb} (PB) to any ability check or saving throw the beast makes.`,
      source: 'Beast Master',
    },
    {
      name: 'Charge',
      description:
        'If the beast moves at least 20 ft. straight toward a target before a Maul hit, it deals +1d6 damage and forces a Save vs Prone.',
      source: 'Beast Master',
    },
  ];
  const seaTraits: FeatureTrait[] = [
    {
      name: 'Amphibious',
      description: 'The beast can breathe both air and water.',
      source: 'Beast Master',
    },
    {
      name: 'Primal Bond',
      description: `Add +${pb} (PB) to any ability check or saving throw.`,
      source: 'Beast Master',
    },
  ];
  const skyTraits: FeatureTrait[] = [
    {
      name: 'Flyby',
      description: "Does not provoke opportunity attacks when flying out of an enemy's reach.",
      source: 'Beast Master',
    },
    {
      name: 'Primal Bond',
      description: `Add +${pb} (PB) to any ability check or saving throw.`,
      source: 'Beast Master',
    },
  ];
  if (rangerLvl >= 11) {
    landTraits.push({
      name: 'Bestial Fury',
      description: "When commanded to take the Attack action, the beast makes two Beast's Strike attacks.",
      source: 'Beast Master',
    });
    seaTraits.push({
      name: 'Bestial Fury',
      description: 'When commanded to take the Attack action, the beast makes two Binding Strike attacks.',
      source: 'Beast Master',
    });
    skyTraits.push({
      name: 'Bestial Fury',
      description: 'When commanded to take the Attack action, the beast makes two Shred attacks.',
      source: 'Beast Master',
    });
  }

  const cannonDice = artificerLvl >= 9 ? '3d8' : '2d8';
  const cannonSaveDc = 8 + pb + intMod;
  const deflectDmg =
    artificerLvl >= 15 ? `${formatDiceBonus('1d4', intMod)} force` : 'Disadvantage';
  const steedSpellLvl = paladinLvl < 9 ? 2 : paladinLvl < 13 ? 3 : paladinLvl < 17 ? 4 : 5;
  const steedSpeed =
    '60 ft.' + (is2024 && steedSpellLvl >= 4 ? ' (fly 60 ft. @ SL 4+)' : '');

  const templates: Companion[] = [
    {
      id: 'tpl_primal_land',
      name: 'Beast of the Land',
      kind: 'primal_companion',
      template_id: 'primal_land',
      auto_scale: true,
      recommended: isBm,
      creature_type: 'Beast',
      size: 'Medium',
      ac: primalAc,
      hp_current: primalHp,
      hp_max: primalHp,
      speed: '40 ft., climb 40 ft.',
      stats: { STR: 14, DEX: 14, CON: 15, INT: 8, WIS: 14, CHA: 11 },
      senses: ['Darkvision 60 ft.'],
      attacks: [
        {
          name: "Beast's Strike (Maul)",
          kind: 'attack',
          attack_bonus: primalAtk,
          damage: formatDiceBonus('1d8', primalDmgMod),
          damage_type: useForcePrimal ? 'force' : 'slashing',
          notes: is2024
            ? 'Deals Force or Bludgeoning/Piercing/Slashing damage (Exceptional Training L7+).'
            : 'Counts as magical from Ranger L7+.',
        },
      ],
      traits: landTraits,
      is_active: true,
    },
    {
      id: 'tpl_primal_sea',
      name: 'Beast of the Sea',
      kind: 'primal_companion',
      template_id: 'primal_sea',
      auto_scale: true,
      recommended: isBm,
      creature_type: 'Beast',
      size: 'Medium',
      ac: primalAc,
      hp_current: primalHp,
      hp_max: primalHp,
      speed: '5 ft., swim 60 ft.',
      stats: { STR: 14, DEX: 14, CON: 15, INT: 8, WIS: 14, CHA: 11 },
      senses: ['Darkvision 60 ft.'],
      attacks: [
        {
          name: 'Binding Strike',
          kind: 'attack',
          attack_bonus: primalAtk,
          damage: formatDiceBonus('1d6', primalDmgMod),
          damage_type: useForcePrimal ? 'force' : 'piercing',
          notes: 'Target is Grappled (escape DC 8 + PB + WIS) on a hit.',
        },
      ],
      traits: seaTraits,
      is_active: true,
    },
    {
      id: 'tpl_primal_sky',
      name: 'Beast of the Sky',
      kind: 'primal_companion',
      template_id: 'primal_sky',
      auto_scale: true,
      recommended: isBm,
      creature_type: 'Beast',
      size: 'Small',
      ac: primalAc,
      hp_current: 4 + 4 * rangerLvl,
      hp_max: 4 + 4 * rangerLvl,
      speed: '10 ft., fly 60 ft.',
      stats: { STR: 6, DEX: 16, CON: 13, INT: 8, WIS: 14, CHA: 11 },
      senses: ['Darkvision 60 ft.'],
      attacks: [
        {
          name: 'Shred',
          kind: 'attack',
          attack_bonus: primalAtk,
          damage: formatDiceBonus('1d4', primalSkyDmgMod),
          damage_type: useForcePrimal ? 'force' : 'slashing',
          notes: 'Flyby prevents Opportunity Attacks when flying out of reach.',
        },
      ],
      traits: skyTraits,
      is_active: true,
    },
    {
      id: 'tpl_steel_defender',
      name: 'Steel Defender',
      kind: 'steel_defender',
      template_id: 'steel_defender',
      auto_scale: true,
      recommended: isBs,
      creature_type: 'Construct',
      size: 'Medium',
      ac: artificerLvl >= 15 ? 17 : 15,
      hp_current: Math.max(1, 2 + intMod + 5 * artificerLvl),
      hp_max: Math.max(1, 2 + intMod + 5 * artificerLvl),
      speed: '40 ft.',
      stats: { STR: 14, DEX: 12, CON: 14, INT: 4, WIS: 10, CHA: 6 },
      senses: ['Darkvision 60 ft.'],
      attacks: [
        {
          name: 'Force-Empowered Rend',
          kind: 'attack',
          attack_bonus: pb + intMod,
          damage: formatDiceBonus('1d8', pb),
          damage_type: 'force',
          notes: 'Commanded via Bonus Action.',
        },
        {
          name: 'Repair (3/Day)',
          kind: 'utility',
          attack_bonus: 0,
          damage: formatDiceBonus('2d8', pb),
          damage_type: 'healing',
          notes: 'Restores HP to itself or one construct/object within 5 ft.',
        },
      ],
      traits: [
        {
          name: 'Deflect Attack',
          description: `Reaction imposes Disadvantage on an attack within 5 ft. (${deflectDmg}).`,
          source: 'Battle Smith',
        },
        {
          name: 'Vigilant',
          description: "The defender can't be surprised.",
          source: 'Battle Smith',
        },
      ],
      is_active: true,
    },
    {
      id: 'tpl_eldritch_cannon_ballista',
      name: 'Eldritch Cannon (Force Ballista)',
      kind: 'eldritch_cannon',
      template_id: 'eldritch_cannon_force_ballista',
      auto_scale: true,
      recommended: isArt,
      creature_type: 'Construct',
      size: 'Small',
      ac: 18,
      hp_current: 5 * artificerLvl,
      hp_max: 5 * artificerLvl,
      speed: '15 ft. (walk/climb)',
      stats: { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 },
      attacks: [
        {
          name: 'Force Ballista (120 ft.)',
          kind: 'attack',
          attack_bonus: pb + intMod,
          damage: cannonDice,
          damage_type: 'force',
          notes: 'Pushes target 5 ft. away on hit.',
        },
      ],
      traits: [
        {
          name: 'Magical Object',
          description: 'Immune to Poison and Psychic damage; Mending restores 2d6 HP.',
          source: 'Artillerist',
        },
      ],
      is_active: true,
    },
    {
      id: 'tpl_eldritch_cannon_flamethrower',
      name: 'Eldritch Cannon (Flamethrower)',
      kind: 'eldritch_cannon',
      template_id: 'eldritch_cannon_flamethrower',
      auto_scale: true,
      recommended: isArt,
      creature_type: 'Construct',
      size: 'Small',
      ac: 18,
      hp_current: 5 * artificerLvl,
      hp_max: 5 * artificerLvl,
      speed: '15 ft. (walk/climb)',
      stats: { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 },
      attacks: [
        {
          name: 'Flamethrower (15-ft Cone)',
          kind: 'save',
          attack_bonus: 0,
          damage: cannonDice,
          damage_type: 'fire',
          notes: `DEX Save DC ${cannonSaveDc} (half on success).`,
        },
      ],
      traits: [
        {
          name: 'Magical Object',
          description: 'Immune to Poison and Psychic damage; Mending restores 2d6 HP.',
          source: 'Artillerist',
        },
      ],
      is_active: true,
    },
    {
      id: 'tpl_eldritch_cannon_protector',
      name: 'Eldritch Cannon (Protector)',
      kind: 'eldritch_cannon',
      template_id: 'eldritch_cannon_protector',
      auto_scale: true,
      recommended: isArt,
      creature_type: 'Construct',
      size: 'Small',
      ac: 18,
      hp_current: 5 * artificerLvl,
      hp_max: 5 * artificerLvl,
      speed: '15 ft. (walk/climb)',
      stats: { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 },
      attacks: [
        {
          name: 'Protector Pulse (10-ft)',
          kind: 'utility',
          attack_bonus: 0,
          damage: formatDiceBonus('1d8', Math.max(1, intMod)),
          damage_type: 'temp hp',
          notes: 'Grants Temporary HP to self and allies within 10 ft.',
        },
      ],
      traits: [
        {
          name: 'Magical Object',
          description: 'Immune to Poison and Psychic damage; Mending restores 2d6 HP.',
          source: 'Artillerist',
        },
      ],
      is_active: true,
    },
    {
      id: 'tpl_drake_companion',
      name: 'Drake Companion',
      kind: 'drake_companion',
      template_id: 'drake_companion',
      auto_scale: true,
      recommended: isDw,
      creature_type: 'Dragon',
      size: rangerLvl >= 15 ? 'Large' : rangerLvl >= 7 ? 'Medium' : 'Small',
      ac: 14 + pb,
      hp_current: 5 + 5 * rangerLvl,
      hp_max: 5 + 5 * rangerLvl,
      speed: rangerLvl >= 7 ? '40 ft., fly 40 ft.' : '40 ft.',
      stats: { STR: 16, DEX: 12, CON: 15, INT: 8, WIS: 14, CHA: 8 },
      senses: ['Darkvision 60 ft.'],
      attacks: [
        {
          name: 'Bite',
          kind: 'attack',
          attack_bonus: 3 + pb,
          damage: formatDiceBonus('1d6', pb),
          damage_type: 'piercing',
          notes:
            rangerLvl >= 7
              ? 'Plus 1d6 infused elemental damage.'
              : 'Infused Strikes adds +1d6 reaction damage.',
        },
      ],
      traits: [
        {
          name: 'Draconic Essence',
          description:
            'Resistance to chosen elemental damage type (Acid, Cold, Fire, Lightning, or Poison).',
          source: 'Drakewarden',
        },
      ],
      is_active: true,
    },
    {
      id: 'tpl_find_steed',
      name: is2024 ? 'Otherworldly Steed' : 'Find Steed (Warhorse)',
      kind: 'steed',
      template_id: 'find_steed',
      auto_scale: is2024,
      recommended: isPal,
      creature_type: 'Celestial / Fey / Fiend',
      size: 'Large',
      ac: is2024 ? 10 + steedSpellLvl : 11,
      hp_current: is2024 ? 5 + 10 * steedSpellLvl : 19,
      hp_max: is2024 ? 5 + 10 * steedSpellLvl : 19,
      speed: steedSpeed,
      stats: { STR: 18, DEX: 12, CON: 14, INT: 6, WIS: 12, CHA: 8 },
      attacks: [
        {
          name: is2024 ? 'Otherworldly Slam' : 'Hooves',
          kind: 'attack',
          attack_bonus: is2024 ? pb + chaMod : 6,
          damage: is2024 ? formatDiceBonus('1d8', steedSpellLvl) : '2d4+4',
          damage_type: is2024 ? 'radiant' : 'bludgeoning',
          notes: 'Shares self-targeted spells while mounted.',
        },
      ],
      traits: [
        {
          name: 'Bonded Mount',
          description: 'Telepathic bond within 1 mile; acts as an independent or controlled mount.',
          source: 'Paladin',
        },
      ],
      is_active: true,
    },
    {
      id: 'tpl_familiar_owl',
      name: 'Owl Familiar',
      kind: 'familiar',
      template_id: 'familiar_owl',
      auto_scale: false,
      recommended: hasFamiliarClass,
      creature_type: 'Fey',
      size: 'Tiny',
      cr: '0',
      ac: 11,
      hp_current: 1,
      hp_max: 1,
      speed: '5 ft., fly 60 ft.',
      stats: { STR: 3, DEX: 13, CON: 8, INT: 2, WIS: 12, CHA: 7 },
      senses: ['Darkvision 120 ft.'],
      attacks: [
        {
          name: 'Help Action / Deliver Touch Spell',
          kind: 'utility',
          attack_bonus: pb + spellMod,
          damage: '0',
          damage_type: 'utility',
          notes: "Grants Advantage on an ally's next attack roll or delivers Touch spells.",
        },
      ],
      traits: [
        {
          name: 'Flyby',
          description: "Doesn't provoke opportunity attacks when flying out of reach.",
          source: 'Find Familiar',
        },
      ],
      is_active: true,
    },
  ];

  return templates.sort((a, b) => {
    const ra = a.recommended ? 0 : 1;
    const rb = b.recommended ? 0 : 1;
    return ra !== rb ? ra - rb : a.name.localeCompare(b.name);
  });
}

export function instantiateCompanionFromTemplate(tpl: Companion): Companion {
  return {
    ...tpl,
    id: makeUuid(),
    stats: { ...tpl.stats },
    attacks: (tpl.attacks || []).map((a) => ({ ...a })),
    traits: (tpl.traits || []).map((t) => ({ ...t })),
    senses: [...(tpl.senses || [])],
    recommended: undefined,
  };
}

export function instantiateCompanionFromBeast(beast: BeastPreset): Companion {
  const hp = Math.max(1, Number(beast.max_hp || beast.hp || 10));
  return {
    id: makeUuid(),
    name: beast.name,
    kind: 'summon',
    auto_scale: false,
    creature_type: beast.type || 'Beast',
    size: beast.size || 'Medium',
    cr: beast.cr || '0',
    ac: Math.max(1, Number(beast.ac || 10)),
    hp_current: hp,
    hp_max: hp,
    hp_temp: 0,
    speed: beast.speed || '30 ft.',
    stats: normalizeStatBlock(beast.stats),
    senses: parseSenses(beast.senses),
    attacks: monsterActionsToCompanionAttacks(beast),
    traits: monsterTraitsToFeatures(beast, 'Bestiary'),
    is_active: true,
  };
}
