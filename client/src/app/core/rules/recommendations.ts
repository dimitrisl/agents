export interface ClassSkillRules {
  allowed: string[];
  recommended: string[];
  count: number;
}

export const ALL_DND_SKILLS = [
  { name: 'Acrobatics', ability: 'DEX', description: 'Agility, balance, and tumbling.' },
  { name: 'Animal Handling', ability: 'WIS', description: 'Calming or controlling animals.' },
  { name: 'Arcana', ability: 'INT', description: 'Lore on spells, magic items, and planes.' },
  { name: 'Athletics', ability: 'STR', description: 'Climbing, jumping, swimming, and grappling.' },
  { name: 'Deception', ability: 'CHA', description: 'Hiding the truth, lying, and dissembling.' },
  { name: 'History', ability: 'INT', description: 'Historical events, figures, and kingdoms.' },
  { name: 'Insight', ability: 'WIS', description: 'Reading body language and true intentions.' },
  { name: 'Intimidation', ability: 'CHA', description: 'Overt threats, hostility, and coercion.' },
  { name: 'Investigation', ability: 'INT', description: 'Finding clues and deducing secrets.' },
  { name: 'Medicine', ability: 'WIS', description: 'Stabilizing allies and diagnosing illnesses.' },
  { name: 'Nature', ability: 'INT', description: 'Terrain, flora, fauna, and weather.' },
  { name: 'Perception', ability: 'WIS', description: 'Noticing hidden creatures and danger.' },
  { name: 'Performance', ability: 'CHA', description: 'Delighting an audience with art or music.' },
  { name: 'Persuasion', ability: 'CHA', description: 'Diplomacy, charm, and social grace.' },
  { name: 'Religion', ability: 'INT', description: 'Deities, rituals, prayers, and holy lore.' },
  { name: 'Sleight of Hand', ability: 'DEX', description: 'Pickpocketing and manual concealment.' },
  { name: 'Stealth', ability: 'DEX', description: 'Concealment and moving silently.' },
  { name: 'Survival', ability: 'WIS', description: 'Tracking, foraging, and navigating the wild.' },
];

export const CLASS_SKILL_MAP: Record<string, ClassSkillRules> = {
  Barbarian: {
    allowed: ['Animal Handling', 'Athletics', 'Intimidation', 'Nature', 'Perception', 'Survival'],
    recommended: ['Athletics', 'Perception'],
    count: 2,
  },
  Bard: {
    allowed: ALL_DND_SKILLS.map((s) => s.name),
    recommended: ['Deception', 'Performance', 'Persuasion'],
    count: 3,
  },
  Cleric: {
    allowed: ['History', 'Insight', 'Medicine', 'Persuasion', 'Religion'],
    recommended: ['Insight', 'Religion'],
    count: 2,
  },
  Druid: {
    allowed: ['Arcana', 'Animal Handling', 'Insight', 'Medicine', 'Nature', 'Perception', 'Religion', 'Survival'],
    recommended: ['Nature', 'Perception'],
    count: 2,
  },
  Fighter: {
    allowed: ['Acrobatics', 'Animal Handling', 'Athletics', 'History', 'Insight', 'Intimidation', 'Perception', 'Survival'],
    recommended: ['Athletics', 'Perception'],
    count: 2,
  },
  Monk: {
    allowed: ['Acrobatics', 'Athletics', 'History', 'Insight', 'Religion', 'Stealth'],
    recommended: ['Acrobatics', 'Stealth'],
    count: 2,
  },
  Paladin: {
    allowed: ['Athletics', 'Insight', 'Intimidation', 'Medicine', 'Persuasion', 'Religion'],
    recommended: ['Athletics', 'Persuasion'],
    count: 2,
  },
  Ranger: {
    allowed: ['Animal Handling', 'Athletics', 'Insight', 'Investigation', 'Nature', 'Perception', 'Stealth', 'Survival'],
    recommended: ['Perception', 'Stealth', 'Survival'],
    count: 3,
  },
  Rogue: {
    allowed: [
      'Acrobatics',
      'Athletics',
      'Deception',
      'Insight',
      'Intimidation',
      'Investigation',
      'Perception',
      'Performance',
      'Persuasion',
      'Sleight of Hand',
      'Stealth',
    ],
    recommended: ['Stealth', 'Sleight of Hand', 'Perception', 'Acrobatics'],
    count: 4,
  },
  Sorcerer: {
    allowed: ['Arcana', 'Deception', 'Insight', 'Intimidation', 'Persuasion', 'Religion'],
    recommended: ['Arcana', 'Persuasion'],
    count: 2,
  },
  Warlock: {
    allowed: ['Arcana', 'Deception', 'History', 'Intimidation', 'Investigation', 'Nature', 'Religion'],
    recommended: ['Arcana', 'Deception'],
    count: 2,
  },
  Wizard: {
    allowed: ['Arcana', 'History', 'Insight', 'Investigation', 'Medicine', 'Religion'],
    recommended: ['Arcana', 'Investigation'],
    count: 2,
  },
  Artificer: {
    allowed: ['Arcana', 'History', 'Investigation', 'Medicine', 'Nature', 'Perception', 'Sleight of Hand'],
    recommended: ['Arcana', 'Investigation'],
    count: 2,
  },
};

export function getClassSkillRules(className: string): ClassSkillRules {
  const norm = Object.keys(CLASS_SKILL_MAP).find((c) => c.toLowerCase() === (className || '').toLowerCase());
  return norm
    ? CLASS_SKILL_MAP[norm]
    : { allowed: ALL_DND_SKILLS.map((s) => s.name), recommended: ['Athletics', 'Perception'], count: 2 };
}

export function isSpellcasterClass(
  className: string,
  subclass?: string | null,
  level: number = 1,
  is2024: boolean = false
): boolean {
  const c = (className || '').toLowerCase();
  const sub = (subclass || '').toLowerCase();

  // Full casters & Artificer
  if (['bard', 'cleric', 'druid', 'sorcerer', 'warlock', 'wizard', 'artificer'].includes(c)) {
    return true;
  }

  // Half casters
  if (['paladin', 'ranger'].includes(c)) {
    return is2024 ? true : level >= 2;
  }

  // Third casters
  if (c === 'fighter' && sub.includes('eldritch knight') && level >= 3) {
    return true;
  }
  if (c === 'rogue' && sub.includes('arcane trickster') && level >= 3) {
    return true;
  }

  return false;
}

export const CLASS_SUGGESTED_FEATS: Record<string, string[]> = {
  Barbarian: ['Great Weapon Master', 'Polearm Master', 'Sentinel', 'Tough', 'Alert', 'Savage Attacker'],
  Fighter: ['Great Weapon Master', 'Polearm Master', 'Sharpshooter', 'Crossbow Expert', 'Heavy Armor Master', 'Sentinel', 'Alert', 'Tough'],
  Paladin: ['War Caster', 'Polearm Master', 'Great Weapon Master', 'Heavy Armor Master', 'Sentinel', 'Alert', 'Tough'],
  Cleric: ['War Caster', 'Resilient', 'Alert', 'Magic Initiate', 'Telekinetic', 'Tough'],
  Druid: ['War Caster', 'Resilient', 'Alert', 'Telepathic', 'Tough', 'Observant'],
  Wizard: ['War Caster', 'Resilient', 'Alert', 'Telekinetic', 'Fey Touched', 'Lucky'],
  Sorcerer: ['War Caster', 'Fey Touched', 'Alert', 'Metamagic Adept', 'Lucky', 'Telekinetic'],
  Warlock: ['War Caster', 'Fey Touched', 'Shadow Touched', 'Alert', 'Spell Sniper', 'Lucky'],
  Bard: ['Inspiring Leader', 'War Caster', 'Fey Touched', 'Musician', 'Alert', 'Lucky'],
  Ranger: ['Sharpshooter', 'Crossbow Expert', 'Alert', 'Mobile', 'Skilled', 'Tough'],
  Rogue: ['Alert', 'Skilled', 'Mobile', 'Sharpshooter', 'Crossbow Expert', 'Lucky', 'Observant'],
  Monk: ['Mobile', 'Alert', 'Tough', 'Crusher', 'Observant'],
  Artificer: ['War Caster', 'Sharpshooter', 'Alert', 'Tough'],
};

export const ORIGIN_SUGGESTED_FEATS = ['Alert', 'Tough', 'Magic Initiate', 'Lucky', 'Musician', 'Savage Attacker', 'Skilled', 'Healer'];

export const ORIGIN_FEAT_NAMES_2024 = [
  'Alert',
  'Crafter',
  'Healer',
  'Lucky',
  'Magic Initiate',
  'Musician',
  'Savage Attacker',
  'Skilled',
  'Tavern Brawler',
  'Tough',
];

export function getRecommendedFeats(className: string, level: number = 1, is2024: boolean = false): string[] {
  const norm = Object.keys(CLASS_SUGGESTED_FEATS).find((c) => c.toLowerCase() === (className || '').toLowerCase());
  const classSpecific = norm ? CLASS_SUGGESTED_FEATS[norm] : ['Alert', 'Tough', 'Lucky'];

  if (level < 4 && is2024) {
    // Level 1-3 origin feats
    return ORIGIN_SUGGESTED_FEATS.filter((f) => classSpecific.includes(f) || ['Alert', 'Tough', 'Lucky'].includes(f));
  }

  return classSpecific;
}

export const CLASS_SUGGESTED_SPELLS: Record<string, string[]> = {
  Wizard: [
    'Fire Bolt', 'Ray of Frost', 'Mage Hand', 'Minor Illusion', 'Prestidigitation',
    'Shield', 'Mage Armor', 'Magic Missile', 'Find Familiar', 'Absorb Elements', 'Detect Magic',
    'Misty Step', 'Mirror Image', 'Web', 'Scorching Ray', 'Hold Person',
    'Fireball', 'Counterspell', 'Haste', 'Fly', 'Hypnotic Pattern',
    'Dimension Door', 'Polymorph', 'Greater Invisibility',
    'Wall of Force', 'Synaptic Static'
  ],
  Cleric: [
    'Sacred Flame', 'Guidance', 'Toll the Dead', 'Thaumaturgy', 'Light',
    'Bless', 'Healing Word', 'Guiding Bolt', 'Sanctuary', 'Cure Wounds',
    'Spiritual Weapon', 'Hold Person', 'Aid', 'Lesser Restoration', 'Silence',
    'Spirit Guardians', 'Revivify', 'Dispel Magic', 'Mass Healing Word',
    'Banishment', 'Death Ward',
    'Flame Strike', 'Greater Restoration', 'Mass Cure Wounds'
  ],
  Warlock: [
    'Eldritch Blast', 'Mage Hand', 'Prestidigitation', 'Minor Illusion',
    'Hex', 'Armor of Agathys', 'Hellish Rebuke', 'Witch Bolt',
    'Misty Step', 'Darkness', 'Invisibility', 'Hold Person',
    'Hunger of Hadar', 'Hypnotic Pattern', 'Counterspell', 'Fly',
    'Dimension Door', 'Banishment',
    'Synaptic Static', 'Hold Monster'
  ],
  Sorcerer: [
    'Fire Bolt', 'Shocking Grasp', 'Light', 'Prestidigitation', 'Ray of Frost',
    'Shield', 'Magic Missile', 'Chaos Bolt', 'Mage Armor', 'Absorb Elements',
    'Misty Step', 'Scorching Ray', 'Mirror Image', 'Hold Person',
    'Fireball', 'Counterspell', 'Haste', 'Lightning Bolt',
    'Greater Invisibility', 'Polymorph', 'Dimension Door',
    'Synaptic Static', 'Wall of Stone'
  ],
  Druid: [
    'Shillelagh', 'Thorn Whip', 'Druidcraft', 'Guidance', 'Produce Flame',
    'Entangle', 'Cure Wounds', 'Goodberry', 'Faerie Fire', 'Healing Word',
    'Moonbeam', 'Spike Growth', 'Pass without Trace', 'Barkskin',
    'Call Lightning', 'Revivify', 'Dispel Magic', 'Plant Growth',
    'Polymorph', 'Confusion',
    'Wall of Stone', 'Greater Restoration'
  ],
  Bard: [
    'Vicious Mockery', 'Minor Illusion', 'Mage Hand', 'Prestidigitation',
    'Healing Word', 'Dissonant Whispers', 'Faerie Fire', 'Tasha\'s Hideous Laughter', 'Bane',
    'Invisibility', 'Heat Metal', 'Shatter', 'Hold Person', 'Suggestion',
    'Hypnotic Pattern', 'Dispel Magic', 'Major Image',
    'Dimension Door', 'Polymorph',
    'Synaptic Static', 'Greater Restoration'
  ],
  Paladin: [
    'Bless', 'Thunderous Smite', 'Compelled Duel', 'Wrathful Smite', 'Cure Wounds',
    'Aid', 'Find Steed', 'Lesser Restoration', 'Misty Step',
    'Revivify', 'Dispel Magic', 'Crusader\'s Mantle',
    'Death Ward', 'Find Greater Steed',
    'Holy Weapon', 'Destructive Wave'
  ],
  Ranger: [
    'Hunter\'s Mark', 'Cure Wounds', 'Zephyr Strike', 'Ensnaring Strike', 'Goodberry',
    'Pass without Trace', 'Spike Growth', 'Lesser Restoration', 'Silence',
    'Conjure Animals', 'Lightning Arrow', 'Revivify',
    'Freedom of Movement', 'Grasping Vine',
    'Swift Quiver', 'Commune with Nature'
  ],
  Artificer: [
    'Fire Bolt', 'Mending', 'Guidance', 'Shocking Grasp',
    'Cure Wounds', 'Shield', 'Faerie Fire', 'Absorb Elements', 'Catapult',
    'Aid', 'Invisibility', 'Web', 'Heat Metal', 'Lesser Restoration',
    'Revivify', 'Dispel Magic', 'Haste'
  ]
};

export function getRecommendedSpells(className: string, subclass: string = ''): string[] {
  const c = (className || '').toLowerCase();
  const sub = (subclass || '').toLowerCase();
  if (
    (c === 'fighter' && sub.includes('eldritch knight')) ||
    (c === 'rogue' && sub.includes('arcane trickster'))
  ) {
    return CLASS_SUGGESTED_SPELLS['Wizard'];
  }
  const norm = Object.keys(CLASS_SUGGESTED_SPELLS).find((k) => k.toLowerCase() === c);
  return norm ? CLASS_SUGGESTED_SPELLS[norm] : [];
}

export function getSubclassUnlockLevel(className: string, is2024: boolean = false): number {
  if (is2024) return 3;
  const c = (className || '').toLowerCase();
  if (['cleric', 'sorcerer', 'warlock'].includes(c)) return 1;
  if (['druid', 'wizard'].includes(c)) return 2;
  return 3;
}

// --- Maximum Capacity Limits ---

export function getMaxOriginFeats(
  race: string,
  edition: string = '2014',
  className: string = '',
  classChoices: string[] = []
): number {
  const r = (race || '').trim().toLowerCase();
  const is2024 = (edition || '').includes('2024');
  if (is2024) {
    const base = r.includes('human') && !r.includes('half') ? 2 : 1;
    const c = (className || '').trim().toLowerCase();
    const lessonsBonus =
      c === 'warlock'
        ? (classChoices || []).filter((ch) =>
            String(ch || '').trim().toLowerCase().includes('lessons of the first ones')
          ).length
        : 0;
    return base + lessonsBonus;
  }
  return r.includes('variant human') || r.includes('custom lineage') ? 1 : 0;
}

export function isOriginFeatMeta(feat: any, is2024: boolean): boolean {
  if (!is2024) return false;
  const rawName = (typeof feat === 'string' ? feat : feat?.name || '').trim();
  const baseName = rawName.replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase();
  const lowerName = rawName.toLowerCase();
  const category = String(feat?.category || '').toLowerCase();
  if (category.includes('origin')) return true;
  if (
    ORIGIN_FEAT_NAMES_2024.some((of) => {
      const ofLow = of.toLowerCase();
      return ofLow === lowerName || ofLow === baseName;
    })
  ) {
    return true;
  }
  return feat?.prerequisites?.min_level === 0;
}

export function isEpicBoonFeatMeta(feat: any, is2024: boolean): boolean {
  if (!is2024) return false;
  const name = (typeof feat === 'string' ? feat : feat?.name || '').trim().toLowerCase();
  const category = String(feat?.category || '').toLowerCase();
  return category.includes('epic boon') || name.startsWith('boon of ');
}

export function pruneSelectedFeats(
  selectedFeats: string[],
  availableFeats: any[],
  race: string,
  charClass: string,
  level: number,
  is2024: boolean,
  classChoices: string[] = []
): string[] {
  if (!selectedFeats.length) return [];
  const safeLevel = Math.max(1, Math.floor(Number(level) || 1));
  if (!is2024) {
    const totalCap =
      getMaxOriginFeats(race, '2014') + getMaxGeneralFeats(charClass, safeLevel);
    return selectedFeats.slice(0, totalCap);
  }
  const maxOrigin = getMaxOriginFeats(race, '2024', charClass, classChoices);
  const maxGeneral = getMaxGeneralFeats(charClass, safeLevel);
  let originUsed = 0;
  let generalUsed = 0;
  let epicBoonUsed = false;
  return selectedFeats.filter((featName) => {
    const meta = (availableFeats || []).find((f) => f?.name === featName) || { name: featName };
    if (isEpicBoonFeatMeta(meta, true)) {
      if (safeLevel < 19 || epicBoonUsed || generalUsed >= maxGeneral) {
        return false;
      }
      epicBoonUsed = true;
      generalUsed += 1;
      return true;
    }
    if (isOriginFeatMeta(meta, true)) {
      if (originUsed < maxOrigin) {
        originUsed += 1;
        return true;
      }
      if (generalUsed < maxGeneral) {
        generalUsed += 1;
        return true;
      }
      return false;
    }
    if (generalUsed < maxGeneral) {
      generalUsed += 1;
      return true;
    }
    return false;
  });
}

/**
 * Returns the number of bonus chosen skill proficiencies granted by a race/species
 * in addition to any fixed racial skills (e.g., Half-Elf Skill Versatility +2,
 * Variant Human / 2024 Human Skillful / Warforged Specialized Design +1).
 */
export function getRacialBonusSkillCount(race: string, is2024: boolean = true): number {
  const r = (race || '').trim().toLowerCase();
  if (!r) return 0;
  if (!is2024) {
    if (r.includes('half-elf') || r.includes('half elf')) return 2;
    if (r.includes('variant human')) return 1;
    return 0;
  }
  if (r === 'human' || (r.includes('human') && !r.includes('half'))) return 1;
  if (r.includes('warforged')) return 1;
  return 0;
}

export function getMaxGeneralFeats(
  className: string,
  level: number = 1,
  classes?: Array<{ class_name?: string; level?: number }>
): number {
  const milestonesFor = (name: string): number[] => {
    const c = (name || '').toLowerCase();
    if (c === 'fighter') return [4, 6, 8, 12, 14, 16, 19];
    if (c === 'rogue') return [4, 8, 10, 12, 16, 19];
    return [4, 8, 12, 16, 19];
  };
  if (classes && classes.length > 0) {
    return classes.reduce((total, cls) => {
      const clsLvl = Number(cls.level ?? 1);
      return total + milestonesFor(cls.class_name || '').filter((m) => m <= clsLvl).length;
    }, 0);
  }
  return milestonesFor(className).filter((m) => m <= level).length;
}

export function getMaxCantrips(
  className: string,
  level: number = 1,
  subclass: string = '',
  classChoices: string[] = [],
  is2024: boolean = true
): number {
  const c = (className || '').toLowerCase();
  const sub = (subclass || '').toLowerCase();
  const lvl = Math.max(1, level);
  const choicesLow = (classChoices || []).map((ch) => String(ch || '').trim().toLowerCase());
  let extraCantrips = 0;
  if (is2024) {
    if (c === 'cleric' && choicesLow.some((ch) => ch.includes('thaumaturge') && !ch.includes('protector'))) {
      extraCantrips += 1;
    }
    if (c === 'druid' && choicesLow.some((ch) => ch.includes('magician') && !ch.includes('warden'))) {
      extraCantrips += 1;
    }
  }
  if (['wizard', 'cleric'].includes(c)) return (lvl < 4 ? 3 : lvl < 10 ? 4 : 5) + extraCantrips;
  if (['sorcerer'].includes(c)) return lvl < 4 ? 4 : lvl < 10 ? 5 : 6;
  if (['druid', 'bard', 'warlock'].includes(c)) return (lvl < 4 ? 2 : lvl < 10 ? 3 : 4) + extraCantrips;
  if (['artificer'].includes(c)) return lvl < 10 ? 2 : lvl < 14 ? 3 : 4;
  if (c === 'fighter' && sub.includes('eldritch knight')) {
    return lvl >= 10 ? 3 : lvl >= 3 ? 2 : 0;
  }
  if (c === 'rogue' && sub.includes('arcane trickster')) {
    return lvl >= 10 ? 4 : lvl >= 3 ? 3 : 0;
  }
  return 0;
}

export function getMaxPreparedSpells(
  className: string,
  level: number = 1,
  abilityMod: number = 0,
  is2024: boolean = false,
  subclass: string = ''
): number {
  const c = (className || '').toLowerCase();
  const sub = (subclass || '').toLowerCase();
  const idx = Math.min(19, Math.max(0, level - 1));
  const thirdCaster = [0, 0, 3, 4, 4, 4, 5, 6, 6, 7, 8, 8, 9, 10, 10, 11, 11, 11, 12, 13];

  if (
    (c === 'fighter' && sub.includes('eldritch knight')) ||
    (c === 'rogue' && sub.includes('arcane trickster'))
  ) {
    return level >= 3 ? thirdCaster[idx] : 0;
  }

  if (is2024) {
    const wizard2024 = [4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 18, 19, 21, 22, 23, 24, 25];
    const fullCaster = [4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 17, 18, 18, 19, 20, 21, 22];
    const sorcerer2024 = [2, 4, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 17, 18, 18, 19, 20, 21, 22];
    const warlock = [2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14, 15, 15];
    const halfCaster = [2, 3, 4, 5, 6, 6, 7, 7, 9, 9, 10, 10, 11, 11, 12, 12, 14, 14, 15, 15];

    if (c === 'wizard') return wizard2024[idx];
    if (c === 'sorcerer') return sorcerer2024[idx];
    if (['cleric', 'druid', 'bard'].includes(c)) return fullCaster[idx];
    if (c === 'warlock') return warlock[idx];
    if (['paladin', 'ranger', 'artificer'].includes(c)) return halfCaster[idx];
    return 0;
  } else {
    // 2014 rules
    if (['wizard', 'cleric', 'druid'].includes(c)) return Math.max(1, level + abilityMod);
    if (c === 'paladin') return level >= 2 ? Math.max(1, Math.floor(level / 2) + abilityMod) : 0;
    if (c === 'artificer') return Math.max(1, Math.floor(level / 2) + abilityMod);

    const bard = [4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 15, 15, 16, 18, 19, 19, 20, 22, 22, 22];
    const sorcerer = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 12, 13, 13, 14, 14, 15, 15, 15, 15];
    const warlock = [2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14, 15, 15];
    const ranger = [0, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11];

    if (c === 'bard') return bard[idx];
    if (c === 'sorcerer') return sorcerer[idx];
    if (c === 'warlock') return warlock[idx];
    if (c === 'ranger') return ranger[idx];
    return 0;
  }
}

export const BACKGROUND_SKILLS_MAP: Record<string, string[]> = {
  Acolyte: ['Insight', 'Religion'],
  Anthropologist: ['Insight', 'Religion'],
  Archaeologist: ['History', 'Survival'],
  Artisan: ['Investigation', 'Persuasion'],
  Athlete: ['Acrobatics', 'Athletics'],
  Charlatan: ['Deception', 'Sleight of Hand'],
  'City Watch': ['Athletics', 'Insight'],
  'Clan Crafter': ['History', 'Insight'],
  'Cloistered Scholar': ['History', 'Arcana'],
  Courtier: ['Insight', 'Persuasion'],
  Criminal: ['Deception', 'Stealth'],
  Entertainer: ['Acrobatics', 'Performance'],
  'Faction Agent': ['Insight', 'Persuasion'],
  'Far Traveler': ['Insight', 'Perception'],
  Farmer: ['Animal Handling', 'Nature'],
  Fisher: ['History', 'Survival'],
  'Folk Hero': ['Animal Handling', 'Survival'],
  Gladiator: ['Acrobatics', 'Performance'],
  Guard: ['Athletics', 'Perception'],
  Guide: ['Stealth', 'Survival'],
  'Guild Artisan': ['Insight', 'Persuasion'],
  Hermit: ['Medicine', 'Religion'],
  Inheritor: ['Survival', 'History'],
  Knight: ['History', 'Persuasion'],
  'Knight of the Order': ['Persuasion', 'Religion'],
  Marine: ['Athletics', 'Survival'],
  'Mercenary Veteran': ['Athletics', 'Persuasion'],
  Merchant: ['Animal Handling', 'Persuasion'],
  Noble: ['History', 'Persuasion'],
  Outlander: ['Athletics', 'Survival'],
  Sage: ['Arcana', 'History'],
  Sailor: ['Athletics', 'Perception'],
  Scribe: ['Investigation', 'Perception'],
  Soldier: ['Athletics', 'Intimidation'],
  'Urban Bounty Hunter': ['Deception', 'Stealth'],
  Urchin: ['Sleight of Hand', 'Stealth'],
  'Uthgardt Tribe Member': ['Athletics', 'Survival'],
  'Waterdhavian Noble': ['History', 'Persuasion'],
  Wayfarer: ['Insight', 'Stealth'],
};

export function getBackgroundSkills(background: string, is2024: boolean = false): string[] {
  const norm = Object.keys(BACKGROUND_SKILLS_MAP).find(
    (b) => b.toLowerCase() === (background || '').toLowerCase()
  );
  if (!norm) return [];
  if (is2024 && norm === 'Criminal') {
    return ['Sleight of Hand', 'Stealth'];
  }
  if (is2024 && norm === 'Sailor') {
    return ['Acrobatics', 'Perception'];
  }
  return BACKGROUND_SKILLS_MAP[norm];
}

export const BACKGROUND_ORIGIN_FEAT_MAP: Record<string, string> = {
  Acolyte: 'Magic Initiate',
  Artisan: 'Crafter',
  Charlatan: 'Skilled',
  Criminal: 'Alert',
  Entertainer: 'Musician',
  Farmer: 'Tough',
  Guard: 'Alert',
  Guide: 'Magic Initiate',
  Hermit: 'Healer',
  Merchant: 'Lucky',
  Noble: 'Skilled',
  Sage: 'Magic Initiate',
  Sailor: 'Tavern Brawler',
  Scribe: 'Skilled',
  Soldier: 'Savage Attacker',
  Wayfarer: 'Lucky',
};

export function getBackgroundOriginFeat(background: string, is2024: boolean = true): string | null {
  if (!is2024) return null;
  const norm = Object.keys(BACKGROUND_ORIGIN_FEAT_MAP).find(
    (b) => b.toLowerCase() === (background || '').toLowerCase()
  );
  return norm ? BACKGROUND_ORIGIN_FEAT_MAP[norm] : null;
}

export function getRacialSkills(race: string, is2024: boolean = true): string[] {
  const r = (race || '').trim().toLowerCase();
  if ((r.includes('elf') || r.includes('drow')) && !r.includes('half')) {
    return ['Perception'];
  }
  if (!is2024 && r.includes('half-orc')) {
    return ['Intimidation'];
  }
  return [];
}

export function getMaxCastableSpellLevel(
  className: string,
  level: number = 1,
  is2024: boolean = false,
  subclass?: string | null
): number {
  const c = (className || '').toLowerCase();
  const lvl = Math.max(1, level);

  if (subclass !== undefined && subclass !== null) {
    if (!isSpellcasterClass(className, subclass, level, is2024)) {
      return 0;
    }
  } else if (
    !['wizard', 'cleric', 'druid', 'bard', 'sorcerer', 'warlock', 'paladin', 'ranger', 'artificer', 'fighter', 'rogue'].includes(c)
  ) {
    return 0;
  }

  // Full casters
  if (['wizard', 'cleric', 'druid', 'bard', 'sorcerer'].includes(c)) {
    return Math.min(9, Math.ceil(lvl / 2));
  }

  // Warlock (Pact Magic)
  if (c === 'warlock') {
    return Math.min(5, Math.ceil(lvl / 2));
  }

  // Half casters
  if (['paladin', 'ranger'].includes(c)) {
    if (!is2024 && lvl < 2) return 0;
    return Math.min(5, Math.ceil(lvl / 4));
  }

  // Artificer
  if (c === 'artificer') {
    return Math.min(5, Math.ceil(lvl / 4));
  }

  // Third casters
  if (lvl < 3) return 0;
  return Math.min(4, Math.ceil(Math.floor((lvl + 2) / 3) / 2));
}
