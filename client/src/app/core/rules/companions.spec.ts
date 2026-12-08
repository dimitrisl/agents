import { CharacterSchema } from '../models/character.model';
import {
  activateWildShape,
  applyWildShapeDamage,
  BeastPreset,
  buildCompanionTemplates,
  canWildShapeFly,
  canWildShapeSwim,
  formatDiceBonus,
  instantiateCompanionFromBeast,
  isBeastEligibleForWildShape,
  isCompanionAttackRoll,
  isMoonDruid,
  revertWildShape,
  wildShapeMaxCr,
} from './companions';

function makeHero(overrides: Partial<CharacterSchema> = {}): CharacterSchema {
  return {
    char_name: 'Sylvanus',
    char_class: 'Druid',
    subclass: 'Circle of the Moon',
    char_level: 4,
    classes: [{ class_name: 'Druid', level: 4, subclass: 'Circle of the Moon' }],
    race: 'Elf',
    background: 'Hermit',
    armor_class: 14,
    hp_max: 30,
    hp_current: 30,
    hp_temp: 0,
    speed: 30,
    proficiency_bonus: 2,
    dnd_edition: '2014 Edition',
    stats: { STR: 10, DEX: 14, CON: 14, INT: 12, WIS: 18, CHA: 10 },
    class_resources: [{ name: 'Wild Shape', current: 2, max: 2, recharge: 'short' }],
    ...overrides,
  };
}

const BROWN_BEAR: BeastPreset = {
  id: 'srd_brown_bear',
  name: 'Brown Bear',
  type: 'Beast',
  cr: '1',
  cr_numeric: 1,
  ac: 11,
  hp: 34,
  max_hp: 34,
  speed: '40 ft., climb 30 ft.',
  stats: { str: 19, dex: 10, con: 16, int: 2, wis: 13, cha: 7 },
  actions: [{ name: 'Claws', attack_bonus: 6, damage_dice: '2d6+4', damage_type: 'slashing' }],
};

const GIANT_EAGLE: BeastPreset = {
  id: 'srd_giant_eagle',
  name: 'Giant Eagle',
  type: 'Beast',
  cr: '1',
  cr_numeric: 1,
  ac: 13,
  hp: 26,
  speed: '10 ft., fly 80 ft.',
};

const REEF_SHARK: BeastPreset = {
  id: 'srd_reef_shark',
  name: 'Reef Shark',
  type: 'Beast',
  cr: '1/2',
  cr_numeric: 0.5,
  ac: 12,
  hp: 22,
  speed: '0 ft., swim 40 ft.',
};

describe('companions & wild shape rules (2014 vs 2024)', () => {
  it('enforces 2014 vs 2024 CR, swim, and fly limits', () => {
    const d14L2 = makeHero({
      char_level: 2,
      subclass: 'Circle of the Land',
      classes: [{ class_name: 'Druid', level: 2, subclass: 'Circle of the Land' }],
    });
    expect(wildShapeMaxCr(d14L2)).toBe(0.25);
    expect(canWildShapeSwim(d14L2)).toBe(false);
    expect(canWildShapeFly(d14L2)).toBe(false);
    expect(isBeastEligibleForWildShape(d14L2, BROWN_BEAR)).toBe(false);
    expect(isBeastEligibleForWildShape(d14L2, GIANT_EAGLE)).toBe(false);

    const d24L4 = makeHero({
      char_level: 4,
      subclass: 'Circle of the Land',
      classes: [{ class_name: 'Druid', level: 4, subclass: 'Circle of the Land' }],
      dnd_edition: '2024 Revision (5.5e)',
    });
    expect(wildShapeMaxCr(d24L4)).toBe(0.5);
    expect(canWildShapeSwim(d24L4)).toBe(true);
    expect(isBeastEligibleForWildShape(d24L4, REEF_SHARK)).toBe(true);
    expect(isBeastEligibleForWildShape(d24L4, GIANT_EAGLE)).toBe(false);
  });

  it('handles 2014 separate beast HP + excess damage carryover + auto-revert', () => {
    const hero = makeHero({ dnd_edition: '2014 Edition', hp_current: 30 });
    const transformed = activateWildShape(hero, BROWN_BEAR, true);
    expect(transformed.wild_shape?.active).toBe(true);
    expect(transformed.wild_shape?.beast_hp_current).toBe(34);
    expect(transformed.class_resources?.[0].current).toBe(1);

    const hit1 = applyWildShapeDamage(transformed, 14);
    expect(hit1.reverted).toBe(false);
    expect(hit1.char.wild_shape?.beast_hp_current).toBe(20);
    expect(hit1.char.hp_current).toBe(30);

    const hit2 = applyWildShapeDamage(hit1.char, 25);
    expect(hit2.reverted).toBe(true);
    expect(hit2.excessCarriedOver).toBe(5);
    expect(hit2.char.wild_shape?.active).toBe(false);
    expect(hit2.char.hp_current).toBe(25);
  });

  it('handles 2024 Moon Druid Temp HP (3x level) & AC (13 + WIS)', () => {
    const hero = makeHero({
      char_level: 6,
      classes: [{ class_name: 'Druid', level: 6, subclass: 'Circle of the Moon' }],
      dnd_edition: '2024 Revision (5.5e)',
      hp_max: 45,
      hp_current: 45,
      stats: { STR: 10, DEX: 14, CON: 14, INT: 10, WIS: 18, CHA: 10 },
    });
    const transformed = activateWildShape(hero, BROWN_BEAR, true);
    expect(transformed.wild_shape?.beast_ac).toBe(17); // 13 + 4 WIS
    expect(transformed.hp_temp).toBe(18); // 3 * 6

    const hit = applyWildShapeDamage(transformed, 20);
    expect(hit.reverted).toBe(false);
    expect(hit.char.hp_temp).toBe(0);
    expect(hit.char.hp_current).toBe(43);

    const reverted = revertWildShape(hit.char);
    expect(reverted.wild_shape?.active).toBe(false);
  });

  it('builds auto-scaled Beast Master and Battle Smith companion templates across editions', () => {
    const ranger24 = makeHero({
      char_class: 'Ranger',
      subclass: 'Beast Master',
      char_level: 5,
      classes: [{ class_name: 'Ranger', level: 5, subclass: 'Beast Master' }],
      proficiency_bonus: 3,
      dnd_edition: '2024 Revision (5.5e)',
      stats: { STR: 10, DEX: 18, CON: 14, INT: 10, WIS: 18, CHA: 10 },
    });
    const templates = buildCompanionTemplates(ranger24);
    const land = templates.find((t) => t.template_id === 'primal_land');
    expect(land?.recommended).toBe(true);
    expect(land?.ac).toBe(17); // 13 + WIS(+4)
    expect(land?.hp_max).toBe(30); // 5 + 5*5
    expect(land?.attacks[0].attack_bonus).toBe(7); // PB(3) + WIS(4)

    const battleSmith = makeHero({
      char_class: 'Artificer',
      subclass: 'Battle Smith',
      char_level: 15,
      classes: [{ class_name: 'Artificer', level: 15, subclass: 'Battle Smith' }],
      proficiency_bonus: 5,
      stats: { STR: 10, DEX: 14, CON: 14, INT: 20, WIS: 12, CHA: 10 },
    });
    const sd = buildCompanionTemplates(battleSmith).find((t) => t.template_id === 'steel_defender');
    expect(sd?.recommended).toBe(true);
    expect(sd?.ac).toBe(17);
    expect(sd?.hp_max).toBe(2 + 5 + 5 * 15);
    expect(sd?.traits.some((t) => t.name === 'Vigilant')).toBe(true);
  });

  it('keeps full 10-template parity, scopes multiclass subclasses, formats negative dice, and handles 2024 non-Moon & L3-L6 Primal rules', () => {
    // 1. All 10 templates exist (including Flamethrower & Protector cannons)
    const artillerist = makeHero({
      char_class: 'Artificer',
      subclass: 'Artillerist',
      char_level: 9,
      classes: [{ class_name: 'Artificer', level: 9, subclass: 'Artillerist' }],
      proficiency_bonus: 4,
      stats: { STR: 10, DEX: 14, CON: 14, INT: 18, WIS: 10, CHA: 10 },
    });
    const ids = buildCompanionTemplates(artillerist).map((t) => t.template_id);
    expect(ids).toHaveLength(10);
    expect(ids).toContain('eldritch_cannon_flamethrower');
    expect(ids).toContain('eldritch_cannon_protector');
    expect(ids).toContain('eldritch_cannon_force_ballista');

    // 2. Multiclass subclass scoping: Druid 2 + Sorcerer ("Lunar Moon") is NOT a Moon Druid
    const mc = makeHero({
      char_class: 'Sorcerer',
      subclass: 'Lunar Moon Sorcery',
      char_level: 5,
      classes: [
        { class_name: 'Sorcerer', level: 3, subclass: 'Lunar Moon Sorcery' },
        { class_name: 'Druid', level: 2, subclass: 'Circle of the Land' },
      ],
    });
    expect(isMoonDruid(mc)).toBe(false);
    expect(wildShapeMaxCr(mc)).toBe(0.25);

    // 3. 2024 non-Moon Druid Temp HP is 1x level (not 3x) and keeps beast AC
    const land24 = makeHero({
      char_level: 5,
      subclass: 'Circle of the Land',
      classes: [{ class_name: 'Druid', level: 5, subclass: 'Circle of the Land' }],
      dnd_edition: '2024 Revision (5.5e)',
    });
    const landWs = activateWildShape(land24, BROWN_BEAR, true);
    expect(landWs.hp_temp).toBe(5);
    expect(landWs.wild_shape?.beast_ac).toBe(11);

    // 4. 2024 Primal Companion deals slashing at L5 and Force at L7+, with Bestial Fury at L11
    const r5 = makeHero({
      char_class: 'Ranger',
      subclass: 'Beast Master',
      char_level: 5,
      classes: [{ class_name: 'Ranger', level: 5, subclass: 'Beast Master' }],
      dnd_edition: '2024 Revision (5.5e)',
    });
    const r11 = makeHero({
      char_class: 'Ranger',
      subclass: 'Beast Master',
      char_level: 11,
      classes: [{ class_name: 'Ranger', level: 11, subclass: 'Beast Master' }],
      dnd_edition: '2024 Revision (5.5e)',
    });
    expect(buildCompanionTemplates(r5).find((t) => t.template_id === 'primal_land')?.attacks[0].damage_type).toBe('slashing');
    const r11Land = buildCompanionTemplates(r11).find((t) => t.template_id === 'primal_land');
    expect(r11Land?.attacks[0].damage_type).toBe('force');
    expect(r11Land?.traits.some((t) => t.name === 'Bestial Fury')).toBe(true);

    // 5. Negative dice modifiers & +0 attack detection (Cat Claws vs Save/Utility)
    expect(formatDiceBonus('1d8', -1)).toBe('1d8-1');
    expect(formatDiceBonus('1d8', 0)).toBe('1d8');
    expect(isCompanionAttackRoll({ name: 'Claws', kind: 'attack', attack_bonus: 0, damage: '1', damage_type: 'slashing' })).toBe(true);
    expect(isCompanionAttackRoll({ name: 'Flamethrower', kind: 'save', attack_bonus: 0, damage: '2d8', damage_type: 'fire' })).toBe(false);
  });

  it('skips null Multiattack, classifies SRD save actions as save, preserves +0 attacks, and scales L17 2024 Find Steed to SL 5', () => {
    const realSrdBrownBear: BeastPreset = {
      id: 'srd_brown_bear_2014',
      name: 'Brown Bear',
      type: 'Beast',
      cr: '1',
      cr_numeric: 1,
      ac: 11,
      hp: 34,
      speed: '40 ft., climb 30 ft.',
      actions: [
        { name: 'Multiattack', attack_bonus: null, damage_dice: null, damage_type: null, description: 'Two attacks.' },
        { name: 'Bite', attack_bonus: 5, damage_dice: '1d8+4', damage_type: 'piercing' },
        { name: 'Claws', attack_bonus: 5, damage_dice: '2d6+4', damage_type: 'slashing' },
      ],
    };
    const ws = activateWildShape(makeHero({ dnd_edition: '2014 Edition' }), realSrdBrownBear, true);
    expect(ws.wild_shape?.attacks.map((a) => a.name)).toEqual(['Bite', 'Claws']);

    const wyrmling: BeastPreset = {
      id: 'srd_red_dragon_wyrmling_2014',
      name: 'Red Dragon Wyrmling',
      type: 'Dragon',
      cr: '4',
      ac: 17,
      hp: 75,
      speed: '30 ft., fly 60 ft.',
      actions: [
        { name: 'Bite', attack_bonus: 6, damage_dice: '1d10+4', damage_type: 'piercing' },
        {
          name: 'Fire Breath',
          attack_bonus: null,
          damage_dice: '7d6',
          damage_type: 'fire',
          description: 'Each creature makes a DC 13 Dexterity saving throw.',
        },
      ],
    };
    const summoned = instantiateCompanionFromBeast(wyrmling);
    expect(summoned.attacks[0].kind).toBe('attack');
    expect(summoned.attacks[1].kind).toBe('save');
    expect(summoned.attacks[1].damage).toBe('7d6');

    const cat: BeastPreset = {
      id: 'srd_cat_2014',
      name: 'Cat',
      type: 'Beast',
      cr: '0',
      ac: 12,
      hp: 2,
      actions: [{ name: 'Claws', attack_bonus: 0, damage_dice: '1', damage_type: 'slashing' }],
    };
    expect(instantiateCompanionFromBeast(cat).attacks[0].kind).toBe('attack');

    const pal17 = makeHero({
      char_class: 'Paladin',
      char_level: 17,
      classes: [{ class_name: 'Paladin', level: 17 }],
      dnd_edition: '2024 Revision (5.5e)',
      proficiency_bonus: 6,
      stats: { STR: 18, DEX: 10, CON: 14, INT: 10, WIS: 12, CHA: 20 },
    });
    const steed = buildCompanionTemplates(pal17).find((t) => t.template_id === 'find_steed');
    expect(steed?.ac).toBe(15);
    expect(steed?.hp_max).toBe(55);
    expect(steed?.attacks[0].damage).toBe('1d8+5');
  });

  it('scales Sidekicks across 2014 vs 2024 with zero CR limit, immutable base snapshot, and Long Rest slot reset', async () => {
    const {
      computeSidekickState,
      inferHitDieFromSize,
      promoteCreatureToSidekick,
      restoreCompanionsOnLongRest,
      toggleSidekickSpellSlot,
    } = await import('./companions');

    expect(inferHitDieFromSize('Huge')).toBe(12);
    expect(inferHitDieFromSize('Large')).toBe(10);

    // Promote a CR 5 Giant (zero CR cap) to Warrior Attacker Sidekick
    const hillGiant: BeastPreset = {
      id: 'srd_hill_giant',
      name: 'Hill Giant',
      size: 'Huge',
      type: 'Giant',
      cr: '5',
      ac: 13,
      max_hp: 105,
      speed: '40 ft.',
      stats: { STR: 21, DEX: 8, CON: 19, INT: 5, WIS: 9, CHA: 6 },
      actions: [{ name: 'Greatclub', attack_bonus: 8, damage_dice: '3d8+5', damage_type: 'bludgeoning' }],
    };

    const hero11 = makeHero({ char_level: 11, dnd_edition: '2024 Revision (5.5e)' });
    const skGiant = promoteCreatureToSidekick(
      hillGiant,
      { sidekickClass: 'warrior', sidekickSubclass: 'attacker', autoScale: true },
      hero11
    );
    expect(skGiant.kind).toBe('sidekick');
    expect(skGiant.cr).toBe('5');
    expect(skGiant.hit_die).toBe(12);
    expect(skGiant.base_hp_max).toBe(105);
    expect(skGiant.stats.STR).toBe(21); // Base STR 21 above 20 must never be nerfed by ASI cap
    expect(skGiant.ac).toBe(14); // 13 + 1 at Lv 10 Improved Defense
    expect(skGiant.attacks[0].attack_bonus).toBe(12); // base 8 + (PB4 - 2) + 2 Attacker

    // Scaling back down to Level 3 cleanly recomputes without compounding
    const hero3 = makeHero({ char_level: 3, dnd_edition: '2024 Revision (5.5e)' });
    const skGiantL3 = computeSidekickState(skGiant, hero3);
    expect(skGiantL3.ac).toBe(13);
    expect(skGiantL3.attacks[0].attack_bonus).toBe(10); // base 8 + 0 + 2

    // 2014 vs 2024 L19+ ASI cap: 20 in 2014 vs 22 in 2024
    const apprentice: BeastPreset = {
      name: 'Apprentice',
      size: 'Medium',
      type: 'Humanoid',
      cr: '1/4',
      ac: 11,
      max_hp: 9,
      stats: { STR: 9, DEX: 12, CON: 11, INT: 16, WIS: 12, CHA: 11 },
      actions: [],
    };
    const mage2014 = promoteCreatureToSidekick(
      apprentice,
      { sidekickClass: 'spellcaster', sidekickSubclass: 'mage', autoScale: false, sidekickLevel: 20 },
      makeHero({ dnd_edition: '2014 Edition', char_level: 20 })
    );
    const mage2024 = promoteCreatureToSidekick(
      apprentice,
      { sidekickClass: 'spellcaster', sidekickSubclass: 'mage', autoScale: false, sidekickLevel: 20 },
      makeHero({ dnd_edition: '2024 Revision (5.5e)', char_level: 20 })
    );
    expect(mage2014.stats.INT).toBe(20);
    expect(mage2024.stats.INT).toBe(22);
    expect(mage2024.spell_slots?.['5']?.max).toBe(2);

    const spent = toggleSidekickSpellSlot({ ...mage2024, hp_current: 4 }, '1', 2);
    expect(spent.spell_slots?.['1']?.used).toBe(2);

    const rested = restoreCompanionsOnLongRest([spent])!;
    expect(rested[0].hp_current).toBe(rested[0].hp_max);
    expect(rested[0].spell_slots?.['1']?.used).toBe(0);

    // Role switch (mage -> healer) & down-level prunes old role/tier catalog spells while keeping custom spells
    const switched = computeSidekickState(
      {
        ...mage2024,
        sidekick_subclass: 'healer',
        sidekick_level: 3,
        spells: [...(mage2024.spells || []), 'CustomBoon'],
      },
      makeHero({ dnd_edition: '2024 Revision (5.5e)' })
    );
    expect(switched.spells).toContain('Bless');
    expect(switched.spells).toContain('CustomBoon');
    expect(switched.spells).not.toContain('Fireball');
    expect(switched.spells).not.toContain('Revivify');

    const { stripSidekickMetadata } = await import('./companions');
    const converted = stripSidekickMetadata({ ...switched, kind: 'custom' });
    expect(converted.kind).toBe('custom');
    expect(converted.sidekick_class).toBeNull();
    expect(converted.spells).toEqual([]);
  });
});
