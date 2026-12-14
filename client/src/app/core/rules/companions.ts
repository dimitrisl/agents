import {
  CharacterSchema,
  Companion,
  CompanionAttack,
  FeatureTrait,
  OfficialSidekickDoc,
  SidekickClass,
  SidekickRole,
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

// ---------------------------------------------------------------------------
// D&D Sidekick Progression Engine (2014 & 2024 Parity — Zero CR Cap)
// ---------------------------------------------------------------------------

const SIZE_HIT_DIE: Record<string, number> = {
  tiny: 4,
  small: 6,
  medium: 8,
  large: 10,
  huge: 12,
  gargantuan: 20,
};

export const SPELLCASTER_SLOT_TABLE: Record<number, Record<string, number>> = {
  1: { '1': 2 },
  2: { '1': 2 },
  3: { '1': 3 },
  4: { '1': 3 },
  5: { '1': 4, '2': 2 },
  6: { '1': 4, '2': 2 },
  7: { '1': 4, '2': 3 },
  8: { '1': 4, '2': 3 },
  9: { '1': 4, '2': 3, '3': 2 },
  10: { '1': 4, '2': 3, '3': 2 },
  11: { '1': 4, '2': 3, '3': 3 },
  12: { '1': 4, '2': 3, '3': 3 },
  13: { '1': 4, '2': 3, '3': 3, '4': 1 },
  14: { '1': 4, '2': 3, '3': 3, '4': 1 },
  15: { '1': 4, '2': 3, '3': 3, '4': 2 },
  16: { '1': 4, '2': 3, '3': 3, '4': 2 },
  17: { '1': 4, '2': 3, '3': 3, '4': 3, '5': 1 },
  18: { '1': 4, '2': 3, '3': 3, '4': 3, '5': 1 },
  19: { '1': 4, '2': 3, '3': 3, '4': 3, '5': 2 },
  20: { '1': 4, '2': 3, '3': 3, '4': 3, '5': 2 },
};

export const SPELLCASTER_ROLE_CONFIG: Record<
  'mage' | 'healer' | 'prodigy',
  {
    label: string;
    ability: 'INT' | 'WIS' | 'CHA';
    spell_list: string;
    spells_by_tier: Record<number, string[]>;
  }
> = {
  mage: {
    label: 'Mage (Wizard Spell List)',
    ability: 'INT',
    spell_list: 'Wizard',
    spells_by_tier: {
      0: ['Fire Bolt', 'Mage Hand'],
      1: ['Magic Missile', 'Shield', 'Detect Magic'],
      2: ['Misty Step', 'Web'],
      3: ['Fireball', 'Counterspell'],
      4: ['Greater Invisibility', 'Dimension Door'],
      5: ['Cone of Cold', 'Wall of Force'],
    },
  },
  healer: {
    label: 'Healer (Cleric & Druid Lists)',
    ability: 'WIS',
    spell_list: 'Cleric / Druid',
    spells_by_tier: {
      0: ['Guidance', 'Sacred Flame'],
      1: ['Bless', 'Healing Word', 'Cure Wounds'],
      2: ['Lesser Restoration', 'Aid'],
      3: ['Revivify', 'Mass Healing Word'],
      4: ['Death Ward', 'Freedom of Movement'],
      5: ['Greater Restoration', 'Mass Cure Wounds'],
    },
  },
  prodigy: {
    label: 'Prodigy (Bard & Warlock Lists)',
    ability: 'CHA',
    spell_list: 'Bard / Warlock',
    spells_by_tier: {
      0: ['Eldritch Blast', 'Vicious Mockery'],
      1: ['Faerie Fire', 'Hex', 'Dissonant Whispers'],
      2: ['Hold Person', 'Invisibility'],
      3: ['Hypnotic Pattern', 'Dispel Magic'],
      4: ['Polymorph', 'Dimension Door'],
      5: ['Synaptic Static', 'Hold Monster'],
    },
  },
};

const FALLBACK_SIDEKICK_FEATURES: Record<
  SidekickClass,
  Array<{ level: number; name: string; description: string }>
> = {
  warrior: [
    {
      level: 1,
      name: 'Bonus Proficiencies & Martial Role',
      description:
        'Proficient with all armor, shields, and simple/martial weapons. Attacker adds +2 to attack rolls; Defender imposes Disadvantage via Reaction.',
    },
    {
      level: 2,
      name: 'Second Wind',
      description: 'Bonus action regains 1d10 + Sidekick level HP (1/Short or Long Rest).',
    },
    {
      level: 3,
      name: 'Improved Critical',
      description: 'Weapon attacks score a critical hit on a roll of 19 or 20.',
    },
    {
      level: 6,
      name: 'Extra Attack',
      description: 'Can attack twice whenever taking the Attack action.',
    },
    {
      level: 7,
      name: 'Battle Readiness',
      description: 'Has Advantage on Initiative rolls.',
    },
    {
      level: 10,
      name: 'Improved Defense',
      description: '+1 bonus to AC.',
    },
    {
      level: 11,
      name: 'Indomitable',
      description: 'Can reroll a failed saving throw (1/Long Rest).',
    },
    {
      level: 15,
      name: 'Extra Attack (2)',
      description: 'Can attack three times whenever taking the Attack action.',
    },
    {
      level: 18,
      name: 'Indomitable (2)',
      description: 'Can use Indomitable twice between Long Rests.',
    },
    {
      level: 20,
      name: 'Second Wind (2)',
      description: 'Can use Second Wind twice between Short or Long Rests.',
    },
  ],
  expert: [
    {
      level: 1,
      name: 'Helpful',
      description: 'Can take the Help action as a Bonus Action within 30 ft.',
    },
    {
      level: 2,
      name: 'Cunning Action',
      description: 'Can Dash, Disengage, or Hide as a Bonus Action.',
    },
    {
      level: 3,
      name: 'Expertise',
      description: 'Doubles proficiency bonus for 2 chosen skill proficiencies.',
    },
    {
      level: 6,
      name: 'Coordinated Strike & Inspiring Help (+1d6)',
      description: 'Helpful grants an ally +1d6 bonus to the aided d20 roll or damage roll.',
    },
    {
      level: 7,
      name: 'Evasion',
      description:
        'Takes half damage on failed DEX saves and zero damage on successful DEX saves.',
    },
    {
      level: 11,
      name: 'Reliable Talent',
      description: 'Treats d20 rolls of 9 or lower as 10 on proficient ability checks.',
    },
    {
      level: 15,
      name: 'Expertise (4 Skills)',
      description: 'Doubles proficiency bonus for 2 additional skill proficiencies.',
    },
    {
      level: 18,
      name: 'Sharp Mind',
      description: 'Gains proficiency in one extra saving throw (WIS, INT, or CHA).',
    },
    {
      level: 20,
      name: 'Inspiring Help (+2d6)',
      description: 'Helpful aid bonus scales up to +2d6.',
    },
  ],
  spellcaster: [
    {
      level: 1,
      name: 'Spellcasting',
      description:
        'Casts spells from Mage (Wizard), Healer (Cleric/Druid), or Prodigy (Bard/Warlock) list using INT, WIS, or CHA.',
    },
    {
      level: 6,
      name: 'Potent Cantrips',
      description: 'Adds spellcasting ability modifier to cantrip damage rolls.',
    },
    {
      level: 14,
      name: 'Empowered Spells',
      description:
        'Adds spellcasting ability modifier once per spell cast to one damage or healing roll.',
    },
    {
      level: 20,
      name: 'Focused Casting',
      description: 'Has Advantage on Constitution saving throws to maintain concentration.',
    },
  ],
};

export interface SidekickStarterPreset {
  id: string;
  label: string;
  defaultClass: SidekickClass;
  defaultRole: SidekickRole | null;
  creature: BeastPreset;
}

export const SIDEKICK_STARTER_PRESETS: SidekickStarterPreset[] = [
  {
    id: 'starter_guard',
    label: 'Town Guard (Warrior)',
    defaultClass: 'warrior',
    defaultRole: 'attacker',
    creature: {
      name: 'Shieldbearer Guard',
      size: 'Medium',
      type: 'Humanoid',
      cr: '1/8',
      ac: 16,
      max_hp: 11,
      speed: '30 ft.',
      stats: { STR: 14, DEX: 12, CON: 13, INT: 10, WIS: 11, CHA: 10 },
      senses: [],
      actions: [
        {
          name: 'Spear',
          attack_bonus: 4,
          damage_dice: '1d6+2',
          damage_type: 'piercing',
          description: 'Melee or Ranged Weapon Attack (20/60 ft.).',
        },
      ],
    },
  },
  {
    id: 'starter_scout',
    label: 'Woodland Scout (Expert)',
    defaultClass: 'expert',
    defaultRole: null,
    creature: {
      name: 'Trackfinder Scout',
      size: 'Medium',
      type: 'Humanoid',
      cr: '1/2',
      ac: 13,
      max_hp: 16,
      speed: '30 ft.',
      stats: { STR: 11, DEX: 15, CON: 12, INT: 11, WIS: 13, CHA: 10 },
      senses: [],
      actions: [
        {
          name: 'Shortbow',
          attack_bonus: 4,
          damage_dice: '1d6+2',
          damage_type: 'piercing',
          description: 'Ranged Weapon Attack (80/320 ft.).',
        },
        {
          name: 'Shortsword',
          attack_bonus: 4,
          damage_dice: '1d6+2',
          damage_type: 'piercing',
          description: 'Melee Weapon Attack.',
        },
      ],
    },
  },
  {
    id: 'starter_apprentice',
    label: 'Apprentice Mage (Spellcaster)',
    defaultClass: 'spellcaster',
    defaultRole: 'mage',
    creature: {
      name: 'Arcane Apprentice',
      size: 'Medium',
      type: 'Humanoid',
      cr: '1/4',
      ac: 11,
      max_hp: 9,
      speed: '30 ft.',
      stats: { STR: 9, DEX: 12, CON: 11, INT: 15, WIS: 12, CHA: 11 },
      senses: [],
      actions: [
        {
          name: 'Dagger',
          attack_bonus: 3,
          damage_dice: '1d4+1',
          damage_type: 'piercing',
          description: 'Melee or Thrown Weapon Attack.',
        },
      ],
    },
  },
];

export function inferHitDieFromSize(size?: string | null): number {
  const clean = String(size || 'Medium')
    .trim()
    .toLowerCase();
  return SIZE_HIT_DIE[clean] ?? 8;
}

function sidekickAsiCount(skClass: SidekickClass, level: number): number {
  const thresholds =
    skClass === 'warrior'
      ? [4, 8, 12, 14, 16, 19]
      : skClass === 'expert'
        ? [4, 8, 10, 12, 16, 19]
        : [4, 8, 12, 16, 19];
  return thresholds.filter((t) => level >= t).length;
}

const ALL_CATALOG_SIDEKICK_SPELLS = new Set<string>(
  Object.values(SPELLCASTER_ROLE_CONFIG).flatMap((cfg) =>
    Object.values(cfg.spells_by_tier).flat()
  )
);

export function stripSidekickMetadata(compData: Companion): Companion {
  return {
    ...compData,
    sidekick_class: null,
    sidekick_subclass: null,
    sidekick_level: null,
    hit_die: null,
    base_hp_max: null,
    base_ac: null,
    base_stats: null,
    spells: [],
    spell_slots: {},
    spell_ability: null,
    spell_save_dc: null,
    attacks: (compData.attacks || [])
      .filter((a) => a && !(a.name || '').startsWith('[Sidekick]'))
      .map(({ base_attack_bonus: _omit, ...rest }) => rest),
    traits: (compData.traits || []).filter(
      (t) => t && !String(t.source || '').startsWith('Sidekick')
    ),
  };
}

export function computeSidekickState(
  compData: Companion,
  heroData?: CharacterSchema | null,
  edition?: string | null,
  sidekickCatalog?: OfficialSidekickDoc[] | null
): Companion {
  const comp: Companion = {
    ...compData,
    kind: 'sidekick',
    stats: { ...(compData.stats || { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 }) },
    attacks: (compData.attacks || []).map((a) => ({ ...a })),
    traits: (compData.traits || []).map((t) => ({ ...t })),
    senses: [...(compData.senses || [])],
    saving_throws: [...(compData.saving_throws || [])],
  };

  const rawClass = String(comp.sidekick_class || 'warrior')
    .trim()
    .toLowerCase();
  const skClass: SidekickClass =
    rawClass === 'expert' || rawClass === 'spellcaster' ? rawClass : 'warrior';
  comp.sidekick_class = skClass;

  const rawRole = String(comp.sidekick_subclass || '')
    .trim()
    .toLowerCase();
  let skRole: SidekickRole | null = null;
  if (skClass === 'warrior') {
    skRole = rawRole === 'defender' ? 'defender' : 'attacker';
  } else if (skClass === 'spellcaster') {
    skRole = rawRole === 'healer' || rawRole === 'prodigy' ? rawRole : 'mage';
  }
  comp.sidekick_subclass = skRole;

  const heroLvl = Math.max(1, Math.min(20, Math.floor(heroData?.char_level || 1)));
  const effLevel = comp.auto_scale
    ? heroLvl
    : Math.max(1, Math.min(20, Math.floor(comp.sidekick_level || heroLvl)));
  comp.sidekick_level = effLevel;

  const is2024 =
    edition !== undefined && edition !== null
      ? String(edition).includes('2024')
      : is2024Edition(heroData);

  if (comp.base_hp_max === undefined || comp.base_hp_max === null) {
    comp.base_hp_max = Math.max(1, Math.floor(comp.hp_max || 10));
  }
  if (comp.base_ac === undefined || comp.base_ac === null) {
    comp.base_ac = Math.max(1, Math.min(35, Math.floor(comp.ac || 12)));
  }
  if (!comp.base_stats) {
    comp.base_stats = { ...comp.stats };
  }
  if (comp.hit_die === undefined || comp.hit_die === null) {
    comp.hit_die = inferHitDieFromSize(comp.size);
  }

  const baseHp = Math.max(1, Math.floor(comp.base_hp_max));
  const baseAc = Math.max(1, Math.min(35, Math.floor(comp.base_ac)));
  const hitDie = Math.max(4, Math.min(20, Math.floor(comp.hit_die)));
  const stats = normalizeStatBlock(comp.base_stats as unknown as Record<string, number>);

  const asiCount = sidekickAsiCount(skClass, effLevel);
  if (asiCount > 0) {
    let primaryStat: 'STR' | 'DEX' | 'INT' | 'WIS' | 'CHA';
    if (skClass === 'spellcaster') {
      const roleKey = (skRole || 'mage') as 'mage' | 'healer' | 'prodigy';
      primaryStat = (SPELLCASTER_ROLE_CONFIG[roleKey] || SPELLCASTER_ROLE_CONFIG.mage).ability;
    } else if (skClass === 'expert') {
      primaryStat = 'DEX';
    } else {
      primaryStat = stats.STR >= stats.DEX ? 'STR' : 'DEX';
    }
    const cap = Math.max(stats[primaryStat], is2024 && effLevel >= 19 ? 22 : 20);
    stats[primaryStat] = Math.min(cap, stats[primaryStat] + 2 * asiCount);
  }
  comp.stats = stats;

  const pb = 2 + Math.floor((effLevel - 1) / 4);
  const conMod = Math.floor((stats.CON - 10) / 2);
  const hpPerLvl = Math.max(1, Math.floor(hitDie / 2) + 1 + conMod);
  const oldMax = Math.max(1, Math.floor(comp.hp_max || baseHp));
  const oldCurr =
    comp.hp_current !== undefined && comp.hp_current !== null
      ? Math.floor(comp.hp_current)
      : oldMax;
  const newHpMax = Math.max(1, baseHp + (effLevel - 1) * hpPerLvl);
  const deltaHp = newHpMax - oldMax;
  comp.hp_max = newHpMax;
  comp.hp_current = Math.max(
    0,
    Math.min(newHpMax, deltaHp > 0 ? oldCurr + deltaHp : Math.min(oldCurr, newHpMax))
  );

  const acBonus = skClass === 'warrior' && effLevel >= 10 ? 1 : 0;
  comp.ac = Math.min(35, baseAc + acBonus);

  const pbDelta = pb - 2;
  const attackerBonus = skClass === 'warrior' && skRole === 'attacker' ? 2 : 0;
  const scaledAttacks: CompanionAttack[] = [];
  for (const atk of comp.attacks || []) {
    if (!atk || (atk.name || '').startsWith('[Sidekick]')) continue;
    const nextAtk: CompanionAttack = { ...atk };
    if ((nextAtk.kind ?? 'attack') === 'attack') {
      if (nextAtk.base_attack_bonus === undefined || nextAtk.base_attack_bonus === null) {
        nextAtk.base_attack_bonus = Math.floor(nextAtk.attack_bonus || 0);
      }
      nextAtk.attack_bonus = Math.floor(nextAtk.base_attack_bonus) + pbDelta + attackerBonus;
    }
    scaledAttacks.push(nextAtk);
  }

  if (skClass === 'expert') {
    const helpBonus = effLevel >= 20 ? '+2d6' : effLevel >= 6 ? '+1d6' : 'Advantage';
    scaledAttacks.push({
      name: '[Sidekick] Helpful Aid',
      kind: 'utility',
      attack_bonus: 0,
      damage: effLevel >= 20 ? '2d6' : effLevel >= 6 ? '1d6' : '0',
      damage_type: 'utility',
      notes: `Bonus Action Help (30 ft.): grants Advantage + ${helpBonus}.`,
    });
  } else if (skClass === 'spellcaster') {
    const roleKey = (skRole || 'mage') as 'mage' | 'healer' | 'prodigy';
    const roleCfg = SPELLCASTER_ROLE_CONFIG[roleKey] || SPELLCASTER_ROLE_CONFIG.mage;
    const ability = roleCfg.ability;
    const spellMod = Math.floor((stats[ability] - 10) / 2);
    const saveDc = 8 + pb + spellMod;
    const spellAtk = pb + spellMod;
    comp.spell_ability = ability;
    comp.spell_save_dc = saveDc;

    const rawSlots = SPELLCASTER_SLOT_TABLE[effLevel] || { '1': 2 };
    const existingSlots = comp.spell_slots || {};
    const nextSlots: Record<string, { max: number; used: number }> = {};
    let maxSlotLvl = 1;
    for (const [lvlKey, slotMax] of Object.entries(rawSlots)) {
      maxSlotLvl = Math.max(maxSlotLvl, Number(lvlKey) || 1);
      const prevUsed = Number(existingSlots[lvlKey]?.used || 0);
      nextSlots[lvlKey] = { max: slotMax, used: Math.min(slotMax, Math.max(0, prevUsed)) };
    }
    comp.spell_slots = nextSlots;

    const autoSpells: string[] = [];
    for (const [tierStr, spellNames] of Object.entries(roleCfg.spells_by_tier)) {
      if (Number(tierStr) <= maxSlotLvl) {
        autoSpells.push(...spellNames);
      }
    }

    const existingSpells = (comp.spells || []).map((s) => String(s).trim()).filter(Boolean);
    const customSpells = existingSpells.filter((s) => !ALL_CATALOG_SIDEKICK_SPELLS.has(s));
    comp.spells = Array.from(new Set([...autoSpells, ...customSpells]));

    const cantripDice =
      1 + (effLevel >= 5 ? 1 : 0) + (effLevel >= 11 ? 1 : 0) + (effLevel >= 17 ? 1 : 0);
    const potentBonus = effLevel >= 6 ? spellMod : 0;
    scaledAttacks.push({
      name: `[Sidekick] ${roleCfg.spell_list.split(' ')[0]} Cantrip`,
      kind: 'attack',
      attack_bonus: spellAtk,
      base_attack_bonus: spellAtk,
      damage: formatDiceBonus(`${cantripDice}d10`, potentBonus),
      damage_type: roleKey === 'healer' ? 'radiant' : 'force',
      notes: `Spell Save DC ${saveDc} (${ability}).`,
    });
  } else {
    comp.spell_ability = null;
    comp.spell_save_dc = null;
    comp.spell_slots = {};
    comp.spells = [];
  }
  comp.attacks = scaledAttacks;

  const existingTraits = (comp.traits || []).filter(
    (t) => t && !String(t.source || '').startsWith('Sidekick')
  );
  const clsDoc = (sidekickCatalog || []).find((d) => d.sidekick_class === skClass);
  const catalogFeatures = clsDoc?.features || FALLBACK_SIDEKICK_FEATURES[skClass];
  const skSource = `Sidekick (${skClass.charAt(0).toUpperCase() + skClass.slice(1)})`;
  for (const feat of catalogFeatures) {
    if ((feat.level || 1) <= effLevel) {
      existingTraits.push({
        name: `Lv ${feat.level}: ${feat.name}`,
        description: feat.description,
        source: skSource,
      });
    }
  }
  comp.traits = existingTraits;
  return comp;
}

/**
 * Promotes ANY Bestiary preset or existing Companion into a scaling Sidekick with NO CR limit.
 */
export function promoteCreatureToSidekick(
  source: BeastPreset | Companion,
  opts: {
    sidekickClass: SidekickClass;
    sidekickSubclass?: SidekickRole | null;
    autoScale?: boolean;
    sidekickLevel?: number;
    hitDie?: number | null;
  },
  heroData?: CharacterSchema | null,
  sidekickCatalog?: OfficialSidekickDoc[] | null
): Companion {
  const isComp = 'hp_max' in source && 'stats' in source && typeof (source as Companion).ac === 'number';
  const baseComp: Companion = isComp
    ? { ...(source as Companion) }
    : instantiateCompanionFromBeast(source as BeastPreset);

  const hitDie = opts.hitDie ?? baseComp.hit_die ?? inferHitDieFromSize(baseComp.size);
  const autoScale = opts.autoScale ?? true;
  const heroLvl = Math.max(1, Math.min(20, Math.floor(heroData?.char_level || 1)));
  const skLevel = autoScale
    ? heroLvl
    : Math.max(1, Math.min(20, Math.floor(opts.sidekickLevel || heroLvl)));

  const prepped: Companion = {
    ...baseComp,
    id: isComp && baseComp.id ? baseComp.id : makeUuid(),
    kind: 'sidekick',
    auto_scale: autoScale,
    sidekick_class: opts.sidekickClass,
    sidekick_subclass: opts.sidekickSubclass ?? null,
    sidekick_level: skLevel,
    hit_die: hitDie,
    base_hp_max: baseComp.base_hp_max ?? baseComp.hp_max,
    base_ac: baseComp.base_ac ?? baseComp.ac,
    base_stats: baseComp.base_stats ? { ...baseComp.base_stats } : { ...baseComp.stats },
    is_active: true,
    recommended: undefined,
  };
  return computeSidekickState(prepped, heroData, undefined, sidekickCatalog);
}

export function syncCharacterCompanions(
  char: CharacterSchema,
  sidekickCatalog?: OfficialSidekickDoc[] | null
): Companion[] {
  const list = char.companions || [];
  if (list.length === 0) return [];
  const templates = buildCompanionTemplates(char);
  const byTemplateId = new Map<string, Companion>();
  for (const t of templates) {
    if (t.template_id) byTemplateId.set(t.template_id, t);
  }

  return list.map((comp) => {
    if (comp.kind === 'sidekick') {
      return computeSidekickState(comp, char, undefined, sidekickCatalog);
    }
    const normalized =
      comp.sidekick_class || comp.spell_save_dc !== undefined && comp.spell_save_dc !== null
        ? stripSidekickMetadata(comp)
        : comp;
    if (normalized.auto_scale && normalized.template_id && byTemplateId.has(normalized.template_id)) {
      const scaled = byTemplateId.get(normalized.template_id)!;
      const oldMax = Math.max(1, normalized.hp_max || scaled.hp_max);
      const delta = scaled.hp_max - oldMax;
      return {
        ...normalized,
        ac: scaled.ac,
        hp_max: scaled.hp_max,
        hp_current: Math.max(0, Math.min(scaled.hp_max, normalized.hp_current + Math.max(0, delta))),
        speed: scaled.speed,
        size: scaled.size,
        attacks: scaled.attacks,
        traits: scaled.traits,
      };
    }
    return normalized;
  });
}

export function toggleSidekickSpellSlot(
  comp: Companion,
  slotLevel: string | number,
  targetUsed: number
): Companion {
  const key = String(slotLevel);
  const existing = comp.spell_slots || {};
  const slot = existing[key];
  if (!slot) return comp;
  const clamped = Math.max(0, Math.min(slot.max, Math.floor(targetUsed)));
  return {
    ...comp,
    spell_slots: {
      ...existing,
      [key]: { ...slot, used: clamped },
    },
  };
}

export function restoreCompanionsOnLongRest(
  companions: Companion[] | undefined
): Companion[] | undefined {
  if (!companions) return companions;
  return companions.map((c) => {
    if (!c.is_active) return c;
    const resetSlots = c.spell_slots
      ? Object.fromEntries(
          Object.entries(c.spell_slots).map(([lvl, data]) => [
            lvl,
            { max: data.max, used: 0 },
          ])
        )
      : c.spell_slots;
    return {
      ...c,
      hp_current: c.hp_max,
      hp_temp: 0,
      ...(resetSlots !== undefined ? { spell_slots: resetSlots } : {}),
    };
  });
}
