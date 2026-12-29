import {
  analyzeSpell,
  cantripDiceMultiplier,
  canCastAsRitual,
  diceForCast,
  isAlwaysPreparedSpell,
  isRitualSpell,
  isWarlockMysticArcanumSpell,
  maxPreparedSpells,
  preparedSpellsCount,
  RITUAL_SPELLS_2014,
  RITUAL_SPELLS_2024,
} from './index';
import { CharacterSchema } from '../models/character.model';

// Excerpts of the real texts in data/rules/spells_2014.json (OCR slips included).
const FIREBALL = {
  name: 'Fireball',
  level: '3',
  duration: 'Instantaneous',
  description:
    'Each creature in a 20-foot-radius sphere centered on that point must make a Dexterity saving throw. ' +
    'A target takes 8d6 fire damage on a failed save, or half as much damage on a successful one.',
  higherLevelSlot:
    'When you cast this spell using a spell slot of 4th level or higher, the damage increases by 1d6 for each slot level above 3rd.',
};
const SHATTER = {
  name: 'Shatter',
  level: '2',
  duration: 'Instantaneous',
  description:
    'Each creature in a lO-foot-radius sphere centered on that point must make a Constitution saving throw. ' +
    'A creature takes 3d8 thunder damage on a failed save, or half as much damage on a successful one.',
  higherLevelSlot:
    'When you cast this spell using a spell slot of 3rd levei or higher, the damage increases by ld8 for each slot level above 2nd.',
};
const FIRE_BOLT = {
  name: 'Fire Bolt',
  level: '0',
  duration: 'Instantaneous',
  description: 'Make a ranged spell attack against the target. On a hit, the target takes 1d10 fire damage.',
  higherLevelSlot: 'None',
};
const MAGIC_MISSILE = {
  name: 'Magic Missile',
  level: '1',
  duration: 'Instantaneous',
  description:
    'You create three glowing darts of magical force. Each dart hits a creature of your choice. A dart deals 1d4 + 1 force damage to its target.',
  higherLevelSlot:
    'When you cast this spell using a spell slot of 2nd level or higher, the spell creates one more dart for each slot level above 1st.',
};
const CURE_WOUNDS = {
  name: 'Cure Wounds',
  level: '1',
  duration: 'Instantaneous',
  description: 'A creature you touch regains a number of hit points equal to 1d8 + your spellcasting ability modifier.',
  higherLevelSlot:
    'When you cast this spell using a spell slot of 2nd level or higher, the healing increases by 1d8 for each slot level above 1st.',
};
const FIRE_SHIELD = {
  name: 'Fire Shield',
  level: '4',
  duration: '10 minutes',
  description:
    'Thin and wispy flames wreathe your body for the duration. Whenever a creature within 5 feet of you hits you with a melee attack, the shield erupts with flame. The attacker takes 2d8 fire damage from a warm shield.',
  higherLevelSlot: 'None',
};
const ABSORB_ELEMENTS = {
  name: 'Absorb Elements',
  level: '1',
  duration: '1 round',
  description:
    'The spell captures some of the incoming energy, lessening its effect on you and storing it for your next melee attack. ' +
    'You have resistance to the triggering damage type until the start of your next turn. ' +
    'Also, the first time you hit with a melee attack on your next turn, the target takes an extra 1d6 damage of the triggering type, and the spell ends.',
  higherLevelSlot:
    'When you cast this spell using a spell slot of 2nd level or higher, the extra damage increases by 1d6 for each slot level above 1st.',
};
const SACRED_FLAME = {
  name: 'Sacred Flame',
  level: '0',
  duration: 'Instantaneous',
  description: 'The target must succeed on a Dexterity saving throw or take 1d8 radiant damage.',
  higherLevelSlot: 'None',
};

describe('spell casting rolls', () => {
  it('reads Fireball: 8d6 fire, DEX save for half, +1d6 per slot level', () => {
    const fireball = analyzeSpell(FIREBALL);
    expect(fireball).toMatchObject({
      dice: '8d6',
      damageType: 'fire',
      save: { ability: 'DEX', halfOnSuccess: true },
      perSlotLevel: '1d6',
      spellAttack: false,
      rollsOnCast: true,
    });
    expect(diceForCast(fireball, 3, 8)).toBe('8d6');
    expect(diceForCast(fireball, 4, 8)).toBe('9d6');
    expect(diceForCast(fireball, 5, 8)).toBe('10d6');
  });

  it('copes with the OCR slips in the texts ("ld8", "lO-foot")', () => {
    const shatter = analyzeSpell(SHATTER);
    expect(shatter.save).toEqual({ ability: 'CON', halfOnSuccess: true });
    expect(diceForCast(shatter, 4, 8)).toBe('5d8');
  });

  it('scales damage cantrips with character level', () => {
    const bolt = analyzeSpell(FIRE_BOLT);
    expect(bolt.spellAttack).toBe(true);
    expect([1, 5, 11, 17].map((lvl) => diceForCast(bolt, 0, lvl))).toEqual(['1d10', '2d10', '3d10', '4d10']);
    expect(cantripDiceMultiplier(4)).toBe(1);
  });

  it('counts Magic Missile darts, including one more per upcast level', () => {
    const missile = analyzeSpell(MAGIC_MISSILE);
    expect(diceForCast(missile, 1, 8)).toBe('3d4+3');
    expect(diceForCast(missile, 2, 8)).toBe('4d4+4');
  });

  it('treats Cure Wounds as healing that adds the spellcasting modifier', () => {
    const cure = analyzeSpell(CURE_WOUNDS);
    expect(cure.healing).toBe(true);
    expect(cure.addsAbilityModifier).toBe(true);
    expect(cure.damageType).toBeNull();
    expect(diceForCast(cure, 3, 8)).toBe('3d8');
  });

  it('shows and rolls dice on cast for all spells with dice, including Fire Shield, buffs, and smites', () => {
    const fireShield = analyzeSpell(FIRE_SHIELD);
    expect(fireShield).toMatchObject({
      baseLevel: 4,
      dice: '2d8',
      damageType: 'fire',
      rollsOnCast: true,
    });
    expect(diceForCast(fireShield, 4, 8)).toBe('2d8');

    const brandingSmite = analyzeSpell({
      name: 'Branding Smite',
      level: '2',
      duration: 'Concentration, up to 1 minute',
      description: 'The attack deals an extra 2d6 radiant damage to the target.',
      higherLevelSlot:
        'When you cast this spell using a spell slot of 3rd level or higher, the extra damage increases by 1d6 for each slot level above 2nd.',
    });
    expect(brandingSmite.rollsOnCast).toBe(true);
    expect(brandingSmite.damageType).toBe('radiant');
    expect(diceForCast(brandingSmite, 2, 5)).toBe('2d6');
    expect(diceForCast(brandingSmite, 4, 5)).toBe('4d6');

    const hex = analyzeSpell({
      name: 'Hex',
      level: '1',
      duration: 'Concentration, up to 1 hour',
      description: 'Until the spell ends, you deal an extra 1d6 necrotic damage to the target whenever you hit it with an attack.',
      higherLevelSlot: 'When you cast this spell using a spell slot of 3rd or 4th level, you can maintain your concentration on the spell for up to 8 hours.',
    });
    expect(hex.rollsOnCast).toBe(true);
    expect(diceForCast(hex, 1, 5)).toBe('1d6');

    const haste = analyzeSpell({
      name: 'Haste',
      level: '3',
      duration: 'Concentration, up to 1 minute',
      description: "Until the spell ends, the target's speed is doubled and it gains a +2 bonus to AC.",
      higherLevelSlot: 'None',
    });
    expect(haste.dice).toBeNull();
    expect(haste.rollsOnCast).toBe(false);
  });

  it('rolls Absorb Elements stored elemental dice on cast and scales on upcast', () => {
    const absorb = analyzeSpell(ABSORB_ELEMENTS);
    expect(absorb).toMatchObject({
      baseLevel: 1,
      dice: '1d6',
      perSlotLevel: '1d6',
      damageType: null,
      rollsOnCast: true,
    });
    expect(diceForCast(absorb, 1, 11)).toBe('1d6');
    expect(diceForCast(absorb, 2, 11)).toBe('2d6');
    expect(diceForCast(absorb, 3, 11)).toBe('3d6');
  });

  it('supports 2024 saving throw wording, half-damage phrasing, and avoids non-healing false positives', () => {
    const wall2024 = analyzeSpell({
      name: 'Wall of Fire',
      level: 4,
      concentration: true,
      duration: 'up to 1 minute',
      description:
        'Each creature within its area makes a Dexterity saving throw, taking 5d8 Fire damage on a failed save or half as much damage on a successful one.',
      higherLevelSlot: 'The damage increases by 1d8 for each spell slot level above 4.',
    });
    expect(wall2024.save).toEqual({ ability: 'DEX', halfOnSuccess: true });
    expect(wall2024.rollsOnCast).toBe(true);
    expect(diceForCast(wall2024, 5, 9)).toBe('6d8');

    const sacredFlame2024 = analyzeSpell({
      name: 'Sacred Flame',
      level: 0,
      duration: 'Instantaneous',
      description:
        'The target must succeed on a Dexterity saving throw or take 1d8 Radiant damage. The target gains no benefit from Half Cover or Three-Quarters Cover.',
    });
    expect(sacredFlame2024.save).toEqual({ ability: 'DEX', halfOnSuccess: false });

    const animateObjects = analyzeSpell({
      name: 'Animate Objects',
      level: '5',
      duration: 'Concentration, up to 1 minute',
      description:
        'Objects come to life at your command. Choose up to ten nonmagical objects within range... Each target animates and becomes a creature under your control until reduced to 0 hit points. Tiny | 20 | 18 | +8 to hit, 1d4+4 damage | Small | 25 | 16 | +6 to hit, 1d8+2 damage.',
    });
    expect(animateObjects.healing).toBe(false);
    expect(animateObjects.dice).toBe('1d4');
    expect(animateObjects.flatBonus).toBe(4);

    const sleep2014 = analyzeSpell({
      name: 'Sleep',
      level: '1',
      duration: '1 minute',
      description: 'Roll 5d8; the total is how many hit points of creatures this spell can affect.',
      higherLevelSlot: 'When you cast this spell using a spell slot of 2nd level or higher, roll an additional 2d8 for each slot level above 1st.',
    });
    expect(sleep2014.healing).toBe(false);
    expect(diceForCast(sleep2014, 2, 3)).toBe('7d8');

    const slow2014 = analyzeSpell({
      name: 'Slow',
      level: '3',
      duration: 'Concentration, up to 1 minute',
      description: 'Each target must succeed on a wisdom saving throwor be affected by this spell for the duration.',
    });
    expect(slow2014.save).toEqual({ ability: 'WIS', halfOnSuccess: false });
    expect(slow2014.rollsOnCast).toBe(false);

    const enlarge2014 = analyzeSpell({
      name: 'Enlarge/Reduce',
      level: '2',
      duration: 'Concentration, up to 1 minute',
      description: "The target's weapons also grow to match its new size. While these weapons are enlarged, the target's attack with them deal 1d4 extra damage.",
    });
    expect(enlarge2014.dice).toBe('1d4');
    expect(enlarge2014.damageType).toBeNull();
    expect(enlarge2014.rollsOnCast).toBe(true);

    const extraTyped = analyzeSpell({
      name: 'Custom Strike',
      level: '1',
      duration: '1 round',
      description: 'The weapon deals 1d6 extra fire damage on a hit.',
    });
    expect(extraTyped.damageType).toBe('fire');

    const delayedBlast2024 = analyzeSpell({
      name: 'Delayed Blast Fireball',
      level: 7,
      duration: 'up to 1 minute',
      description:
        "Each creature in a 20-foot-radius Sphere makes a Dexterity saving throw. A creature takes Fire damage equal to the total accumulated damage on a failed save or half as much damage on a successful one. The spell's base damage is 12d6, and the damage increases by 1d6 whenever your turn ends.",
      higherLevelSlot: 'The base damage increases by 1d6 for each spell slot level above 7.',
    });
    expect(delayedBlast2024).toMatchObject({
      dice: '12d6',
      damageType: 'fire',
      perSlotLevel: '1d6',
      save: { ability: 'DEX', halfOnSuccess: true },
      rollsOnCast: true,
    });

    const mindSliver2024 = analyzeSpell({
      name: 'Mind Sliver',
      level: 0,
      duration: '1 round',
      description: 'The target must succeed on an Intelligence saving throw or take 1d6 Psychic damage.',
      higherLevelSlot: 'The damage increases by 1d6 when you reach levels 5 (2d6), 11 (3d6), and 17 (4d6).',
    });
    expect(mindSliver2024).toMatchObject({
      baseLevel: 0,
      dice: '1d6',
      perSlotLevel: null,
      rollsOnCast: true,
    });

    const animateObjects2024 = analyzeSpell({
      name: 'Animate Objects',
      level: 5,
      duration: 'up to 1 minute',
      description: 'Each target animates and becomes a Construct under your control until reduced to 0 Hit Points.',
      higherLevelSlot: "The creature's Slam damage increases by 1d4 (Medium or smaller) for each spell slot level above 5.",
    });
    expect(animateObjects2024).toMatchObject({
      dice: null,
      perSlotLevel: null,
      rollsOnCast: false,
    });
  });

  it('keeps Heroes Feast 2d10 HP boost across 2014/2024 and excludes mishap/stress/turn-count dice', () => {
    const heroesFeast2014 = analyzeSpell({
      name: "Heroes' Feast",
      level: '6',
      duration: 'Instantaneous',
      description: 'Its hit point maximum also increases by 2d10, and it gains the same number of hit points.',
    });
    const heroesFeast2024 = analyzeSpell({
      name: "Heroes' Feast",
      level: 6,
      duration: 'Instantaneous',
      description: 'Its Hit Point maximum also increases by 2d10, and it gains the same number of Hit Points.',
    });
    expect(heroesFeast2014).toMatchObject({ dice: '2d10', healing: true, addsAbilityModifier: false, rollsOnCast: true });
    expect(heroesFeast2024).toMatchObject({ dice: '2d10', healing: true, addsAbilityModifier: false, rollsOnCast: true });

    const conjureCelestial2024 = analyzeSpell({
      name: 'Conjure Celestial',
      level: 7,
      concentration: true,
      duration: 'up to 10 minutes',
      description:
        '**Healing Light.** The target regains Hit Points equal to 4d12 plus your spellcasting ability modifier. ' +
        'Searing Light. The target makes a Dexterity saving throw, taking 6d12 Radiant damage on a failed save or half as much damage on a successful one.',
      higherLevelSlot: 'The healing and the damage each increase by 1d12 for each spell slot level above 7.',
    });
    expect(conjureCelestial2024).toMatchObject({
      dice: '4d12',
      perSlotLevel: '1d12',
      healing: true,
      addsAbilityModifier: true,
      save: null,
      rollsOnCast: true,
    });

    const prismaticSpray2024 = analyzeSpell({
      name: 'Prismatic Spray',
      level: 7,
      duration: 'Instantaneous',
      description:
        'Each creature in the Cone makes a Dexterity saving throw. For each target, roll 1d8 to determine which color ray affects it. ' +
        '1 Red. Failed Save: 12d6 Fire damage. Successful Save: Half as much damage.',
    });
    expect(prismaticSpray2024).toMatchObject({
      dice: '12d6',
      damageType: 'fire',
      save: { ability: 'DEX', halfOnSuccess: true },
      rollsOnCast: true,
    });

    const meldIntoStone = analyzeSpell({
      name: 'Meld into Stone',
      level: 3,
      duration: '8 hours',
      description:
        'Minor physical damage to the stone does not harm you, but its partial destruction expels you and deals 6d6 force damage to you.',
    });
    expect(meldIntoStone.dice).toBeNull();
    expect(meldIntoStone.rollsOnCast).toBe(false);

    const teleport2024 = analyzeSpell({
      name: 'Teleport',
      level: 7,
      duration: 'Instantaneous',
      description:
        "The DM rolls 1d100.\n\n**Mishap**. The spell's unpredictable magic results in a difficult journey. Each teleporting creature (or the target object) takes 3d10 Force damage, and the DM rerolls on the table.",
    });
    expect(teleport2024.dice).toBeNull();
    expect(teleport2024.rollsOnCast).toBe(false);

    const dimensionDoor = analyzeSpell({
      name: 'Dimension Door',
      level: 4,
      duration: 'Instantaneous',
      description:
        'If you, the other creature, or both would arrive in a space occupied by a creature or completely filled by one or more objects, you and any creature traveling with you each take 4d6 Force damage, and the teleportation fails.',
    });
    expect(dimensionDoor.dice).toBeNull();
    expect(dimensionDoor.rollsOnCast).toBe(false);

    const wish = analyzeSpell({
      name: 'Wish',
      level: 9,
      duration: 'Instantaneous',
      description:
        'The stress of casting this spell to produce any effect other than duplicating another spell weakens you. After enduring that stress, each time you cast a spell until you finish a Long Rest, you take 1d10 Necrotic damage per level of that spell.',
    });
    expect(wish.dice).toBeNull();
    expect(wish.rollsOnCast).toBe(false);

    const contactOtherPlane = analyzeSpell({
      name: 'Contact Other Plane',
      level: 5,
      duration: '1 minute',
      description:
        'When you cast this spell, make a DC 15 Intelligence saving throw. On a failed save, you take 6d6 Psychic damage and have the Incapacitated condition.',
    });
    expect(contactOtherPlane.dice).toBeNull();
    expect(contactOtherPlane.rollsOnCast).toBe(false);
    expect(contactOtherPlane.save).toEqual({ ability: 'INT', halfOnSuccess: false });

    const timeStop = analyzeSpell({
      name: 'Time Stop',
      level: 9,
      duration: 'Instantaneous',
      description: 'No time passes for other creatures, while you take 1d4 + 1 turns in a row.',
    });
    expect(timeStop.dice).toBeNull();
    expect(timeStop.rollsOnCast).toBe(false);

    const controlWeather = analyzeSpell({
      name: 'Control Weather',
      level: 8,
      concentration: true,
      duration: 'up to 8 hours',
      description: 'It takes 1d4 × 10 minutes for the new conditions to take effect.',
    });
    expect(controlWeather.dice).toBeNull();
    expect(controlWeather.rollsOnCast).toBe(false);

    const rayOfEnfeeblement2024 = analyzeSpell({
      name: 'Ray of Enfeeblement',
      level: 2,
      concentration: true,
      duration: 'up to 1 minute',
      description:
        'The target must make a Constitution saving throw. On a failed save, it also subtracts 1d8 from all its damage rolls.',
    });
    expect(rayOfEnfeeblement2024.dice).toBeNull();
    expect(rayOfEnfeeblement2024.rollsOnCast).toBe(false);
    expect(rayOfEnfeeblement2024.save).toEqual({ ability: 'CON', halfOnSuccess: false });

    const bless2014 = analyzeSpell({
      name: 'Bless',
      level: 1,
      duration: 'Concentration, up to 1 minute',
      description: 'Whenever a target makes an attack roll or a saving throw before the spell ends, the target can roll a d4 and add the number rolled.',
    });
    const bless2024 = analyzeSpell({
      name: 'Bless',
      level: 1,
      duration: 'up to 1 minute',
      description: 'Whenever a target makes an attack roll or a saving throw before the spell ends, the target adds 1d4 to the attack roll or save.',
    });
    expect(bless2014.rollsOnCast).toBe(false);
    expect(bless2024.rollsOnCast).toBe(false);

    const guidance2024 = analyzeSpell({
      name: 'Guidance',
      level: 0,
      duration: 'up to 1 minute',
      description: 'Until the spell ends, the creature adds 1d4 to any ability check using the chosen skill.',
    });
    expect(guidance2024.rollsOnCast).toBe(false);

    const prayer2014 = analyzeSpell({
      name: 'Prayer of Healing',
      level: 2,
      duration: '10 minutes',
      description: 'Up to six creatures regain hit points equal to 2d8 + your spellcasting ability modifier.',
    });
    const prayer2024 = analyzeSpell({
      name: 'Prayer of Healing',
      level: 2,
      duration: '10 minutes',
      description: 'Up to five creatures gain the benefits of a Short Rest and also regain 2d8 Hit Points.',
    });
    expect(prayer2014).toMatchObject({ dice: '2d8', healing: true, addsAbilityModifier: true, rollsOnCast: true });
    expect(prayer2024).toMatchObject({ dice: '2d8', healing: true, addsAbilityModifier: false, rollsOnCast: true });

    const spiritualWeapon2014 = analyzeSpell({
      name: 'Spiritual Weapon',
      level: '2',
      duration: '1 minute',
      description: 'On a hit, the target takes force damage equal to 1d8 + your spellcasting ability modifier.',
      higherLevelSlot:
        'When you cast this spell using a spell slot of 3rd level or higher, the damage increases by 1d8 for every two slot levels above 2nd.',
    });
    expect(spiritualWeapon2014).toMatchObject({
      dice: '1d8',
      damageType: 'force',
      perSlotLevel: '1d8',
      perSlotStep: 2,
      rollsOnCast: true,
    });
    expect(diceForCast(spiritualWeapon2014, 2, 5)).toBe('1d8');
    expect(diceForCast(spiritualWeapon2014, 3, 5)).toBe('1d8');
    expect(diceForCast(spiritualWeapon2014, 4, 5)).toBe('2d8');
    expect(diceForCast(spiritualWeapon2014, 6, 9)).toBe('3d8');

    const magicActionCast = analyzeSpell({
      name: 'Custom Nova',
      level: '3',
      duration: '1 minute',
      description:
        'When you take a Magic action on your turn, the target makes a Dexterity saving throw and takes 4d8 radiant damage.',
    });
    expect(magicActionCast).toMatchObject({ dice: '4d8', damageType: 'radiant', rollsOnCast: true });

    const equalChoice = analyzeSpell({
      name: 'Custom Equal Choice',
      level: '2',
      duration: 'Instantaneous',
      description: 'The target takes acid or fire damage equal to 3d8.',
    });
    expect(equalChoice).toMatchObject({ dice: '3d8', damageType: null, rollsOnCast: true });

    const gainCoverAndDamage = analyzeSpell({
      name: 'Custom Cover Strike',
      level: '2',
      duration: 'Instantaneous',
      description: 'If the target gains no benefit from cover, it takes 3d8 radiant damage above 0 hit points.',
    });
    expect(gainCoverAndDamage).toMatchObject({
      dice: '3d8',
      damageType: 'radiant',
      healing: false,
      rollsOnCast: true,
    });
  });

  it('knows concentration from the data shape of either edition', () => {
    expect(analyzeSpell({ ...FIREBALL, concentration: 'False' }).concentration).toBe(false);
    expect(analyzeSpell({ name: 'Haste', level: 3, concentration: 'True' }).concentration).toBe(true); // 2014
    expect(analyzeSpell({ name: 'Haste', level: 3, concentration: true }).concentration).toBe(true); // 2024
    expect(analyzeSpell({ name: 'Bless', level: 1, duration: 'Concentration, up to 1 minute' }).concentration).toBe(true);
  });

  it('reads "must succeed on" saves; Sacred Flame has no half damage', () => {
    expect(analyzeSpell(SACRED_FLAME).save).toEqual({ ability: 'DEX', halfOnSuccess: false });
  });
});

describe('prepared caps, always-prepared split, and 2014 vs 2024 ritual casting (#261)', () => {
  function caster(overrides: Partial<CharacterSchema> = {}): CharacterSchema {
    return {
      char_id: 'c1',
      char_name: 'Lyra',
      char_class: 'Wizard',
      char_level: 5,
      race: 'Human',
      background: 'Sage',
      armor_class: 12,
      hp_max: 30,
      speed: 30,
      proficiency_bonus: 3,
      dnd_edition: '2014 Edition',
      stats: { STR: 8, DEX: 14, CON: 14, INT: 18, WIS: 16, CHA: 14 },
      spells: {
        cantrips: ['Fire Bolt'],
        level_1: ['Detect Magic', 'Mage Armor', 'Bless'],
        level_2: ['Hold Person'],
      },
      prepared_spells: ['Mage Armor'],
      always_prepared_spells: [],
      ...overrides,
    };
  }

  it('tracks ritual tag in analyzeSpell and canonical 2014/2024 ritual sets', () => {
    expect(analyzeSpell({ name: 'Detect Magic', level: 1, ritual: 'True' }).ritual).toBe(true);
    expect(analyzeSpell({ name: 'Detect Magic', level: 1, ritual: true }).ritual).toBe(true);
    expect(analyzeSpell({ name: 'Hold Person', level: 2, ritual: false }).ritual).toBe(false);

    expect(RITUAL_SPELLS_2014.has('purify food and drink')).toBe(true);
    expect(RITUAL_SPELLS_2024.has('purify food and drink')).toBe(true);
    expect(RITUAL_SPELLS_2014.has('hold person')).toBe(false);
    expect(RITUAL_SPELLS_2024.has('hold person')).toBe(false);
    expect(isRitualSpell('Purify Food and Drink', '2014 Edition')).toBe(true);
    expect(isRitualSpell('Hold Person', '2024 Revision (5.5e)')).toBe(false);
  });

  it('computes prepared spell caps across 2014, 2024, and multiclass builds', () => {
    expect(maxPreparedSpells(caster({ char_class: 'Wizard', char_level: 5 }))).toBe(9);
    expect(maxPreparedSpells(caster({ char_class: 'Cleric', char_level: 5 }))).toBe(8);
    expect(maxPreparedSpells(caster({ char_class: 'Paladin', char_level: 1 }))).toBeNull();
    expect(maxPreparedSpells(caster({ char_class: 'Sorcerer', char_level: 5 }))).toBeNull();

    expect(
      maxPreparedSpells(caster({ char_class: 'Bard', char_level: 5, dnd_edition: '2024 Revision (5.5e)' }))
    ).toBe(9);
    expect(
      maxPreparedSpells(
        caster({ char_class: 'Paladin', char_level: 1, dnd_edition: '2024 Revision (5.5e)' })
      )
    ).toBe(2);
    expect(
      maxPreparedSpells(
        caster({
          char_class: 'Fighter',
          subclass: 'Eldritch Knight',
          char_level: 3,
          dnd_edition: '2024 Revision (5.5e)',
        })
      )
    ).toBe(3);
    expect(
      maxPreparedSpells(
        caster({
          char_class: 'Artificer',
          char_level: 1,
          stats: { STR: 10, DEX: 14, CON: 14, INT: 16, WIS: 10, CHA: 10 },
          dnd_edition: '2024 Revision (5.5e)',
        })
      )
    ).toBe(2);
  });

  it('excludes cantrips and always_prepared_spells from preparedSpellsCount', () => {
    const c = caster({
      prepared_spells: ['Fire Bolt', 'Mage Armor', 'Bless', 'Mage Armor'],
      always_prepared_spells: ['Bless'],
    });
    expect(isAlwaysPreparedSpell(c, 'bless')).toBe(true);
    expect(preparedSpellsCount(c)).toBe(1);
  });

  it('enforces 2014 vs 2024 Ritual Casting eligibility rules', () => {
    // 2014 Wizard can cast unprepared Detect Magic directly from spellbook
    expect(canCastAsRitual(caster({ char_class: 'Wizard', dnd_edition: '2014 Edition' }), 'Detect Magic')).toBe(
      true
    );
    expect(canCastAsRitual(caster({ char_class: 'Wizard', dnd_edition: '2014 Edition' }), 'Hold Person')).toBe(
      false
    );

    // 2014 Cleric must have it prepared (or always prepared)
    expect(
      canCastAsRitual(
        caster({ char_class: 'Cleric', dnd_edition: '2014 Edition', prepared_spells: [] }),
        'Detect Magic'
      )
    ).toBe(false);
    expect(
      canCastAsRitual(
        caster({
          char_class: 'Cleric',
          dnd_edition: '2014 Edition',
          prepared_spells: ['Detect Magic'],
        }),
        'Detect Magic'
      )
    ).toBe(true);

    // 2014 Bard can ritual cast known spells; 2014 Sorcerer needs Ritual Caster feat
    expect(
      canCastAsRitual(
        caster({ char_class: 'Bard', dnd_edition: '2014 Edition', prepared_spells: [] }),
        'Detect Magic'
      )
    ).toBe(true);
    expect(
      canCastAsRitual(
        caster({ char_class: 'Sorcerer', dnd_edition: '2014 Edition', prepared_spells: ['Detect Magic'] }),
        'Detect Magic'
      )
    ).toBe(false);
    expect(
      canCastAsRitual(
        caster({
          char_class: 'Sorcerer',
          dnd_edition: '2014 Edition',
          features_traits: [{ name: 'Ritual Caster', description: 'Can cast rituals' }],
        }),
        'Detect Magic'
      )
    ).toBe(true);

    // 2024 Revision: any caster with a prepared ritual spell can ritual cast it; Wizard also casts from book
    expect(
      canCastAsRitual(
        caster({
          char_class: 'Sorcerer',
          dnd_edition: '2024 Revision (5.5e)',
          prepared_spells: ['Detect Magic'],
        }),
        'Detect Magic'
      )
    ).toBe(true);
    expect(
      canCastAsRitual(
        caster({
          char_class: 'Sorcerer',
          dnd_edition: '2024 Revision (5.5e)',
          prepared_spells: [],
        }),
        'Detect Magic'
      )
    ).toBe(false);
    expect(
      canCastAsRitual(
        caster({
          char_class: 'Wizard',
          dnd_edition: '2024 Revision (5.5e)',
          prepared_spells: [],
        }),
        'Detect Magic'
      )
    ).toBe(true);
  });

  it('falls back cleanly when max_prepared_spells is null (pre-#261 DB docs), supports PHB aliases, and guards Ritual Casting trait name', () => {
    // Pre-#261 MongoDB document with max_prepared_spells: null
    expect(
      maxPreparedSpells(
        caster({
          char_class: 'Wizard',
          char_level: 5,
          max_prepared_spells: null,
        })
      )
    ).toBe(9);

    // Eponymous PHB alias support
    expect(isRitualSpell("Leomund's Tiny Hut", '2014 Edition')).toBe(true);
    expect(
      canCastAsRitual(
        caster({
          char_class: 'Wizard',
          spells: { level_3: ["Leomund's Tiny Hut"] },
          prepared_spells: [],
        }),
        "Leomund's Tiny Hut"
      )
    ).toBe(true);

    // Generic 2014 Cleric "Ritual Casting" sub-trait must NOT bypass preparation requirement
    expect(
      canCastAsRitual(
        caster({
          char_class: 'Cleric',
          dnd_edition: '2014 Edition',
          prepared_spells: [],
          features_traits: [{ name: 'Ritual Casting', description: 'You can cast prepared cleric spells as rituals.' }],
        }),
        'Detect Magic'
      )
    ).toBe(false);

    // 2024 Pact of the Tome grants ritual book casting; 2014 Pact of the Tome requires Book of Ancient Secrets
    expect(
      canCastAsRitual(
        caster({
          char_class: 'Warlock',
          dnd_edition: '2024 Revision (5.5e)',
          prepared_spells: [],
          features_traits: [{ name: 'Pact of the Tome', description: 'Book of Shadows rituals' }],
        }),
        'Detect Magic'
      )
    ).toBe(true);
    expect(
      canCastAsRitual(
        caster({
          char_class: 'Warlock',
          dnd_edition: '2014 Edition',
          prepared_spells: [],
          features_traits: [{ name: 'Pact of the Tome', description: 'Grants extra cantrips' }],
        }),
        'Detect Magic'
      )
    ).toBe(false);
    expect(
      canCastAsRitual(
        caster({
          char_class: 'Warlock',
          dnd_edition: '2014 Edition',
          prepared_spells: [],
          features_traits: [{ name: 'Book of Ancient Secrets', description: 'Scribe ritual spells' }],
        }),
        'Detect Magic'
      )
    ).toBe(true);
  });

  it('excludes Warlock Mystic Arcanum (L6-L9) spells from preparedSpellsCount', () => {
    const warlock15 = caster({
      char_class: 'Warlock',
      char_level: 15,
      classes: [{ class_name: 'Warlock', level: 15, subclass: 'Fiend Patron' }],
      dnd_edition: '2024 Revision (5.5e)',
      spells: {
        cantrips: ['Eldritch Blast'],
        level_1: ['Hex', 'Armor of Agathys'],
        level_6: ['True Seeing'],
        level_7: ['Forcecage'],
        level_8: ['Dominate Monster'],
      },
      always_prepared_spells: ['Fireball'],
      prepared_spells: ['Eldritch Blast', 'Hex', 'Armor of Agathys', 'Fireball', 'True Seeing', 'Forcecage', 'Dominate Monster'],
    });
    expect(preparedSpellsCount(warlock15)).toBe(2);
    expect(isWarlockMysticArcanumSpell(warlock15, 'True Seeing')).toBe(true);
    expect(isWarlockMysticArcanumSpell(warlock15, 'Forcecage')).toBe(true);
    expect(isWarlockMysticArcanumSpell(warlock15, 'Hex')).toBe(false);
  });
});
