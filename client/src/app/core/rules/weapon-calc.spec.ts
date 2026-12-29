import {
  calculateWeaponBreakdown,
  extractMagicBonus,
  resolveWeaponStat,
  getArcheryBonus,
  getDuelingBonus,
} from './weapon-calc';
import { CharacterSchema, Weapon } from '../models/character.model';

describe('Weapon Bonus Calculations and Breakdown', () => {
  const uladBhor: CharacterSchema = {
    char_name: 'Ulad Bhor',
    char_class: 'Ranger',
    char_level: 9,
    proficiency_bonus: 4,
    stats: { STR: 18, DEX: 20, CON: 14, INT: 10, WIS: 14, CHA: 12 },
    features_traits: [
      { name: 'Fighting Style: Archery', description: '+2 bonus to attack rolls with ranged weapons' },
      { name: 'Planar Warrior', description: 'Bonus action force damage' },
    ],
  } as any;

  it('extracts magic bonus from name or field', () => {
    expect(extractMagicBonus({ name: 'Longbow +1', attack_bonus: '+9' })).toBe(1);
    expect(extractMagicBonus({ name: 'Dagger +2', attack_bonus: '+5' })).toBe(2);
    expect(extractMagicBonus({ name: 'Greatsword', attack_bonus: '+5', magic_bonus: 3 })).toBe(3);
    expect(extractMagicBonus({ name: 'Standard Mace', attack_bonus: '+4' })).toBe(0);
  });

  it('resolves correct stat modifier for ranged, finesse, and explicit weapons', () => {
    expect(resolveWeaponStat({ name: 'Longbow', attack_bonus: '+0' }, uladBhor)).toBe('DEX');
    expect(resolveWeaponStat({ name: 'Shortsword', attack_bonus: '+0', properties: 'finesse' }, uladBhor)).toBe('DEX');
    expect(resolveWeaponStat({ name: 'Rapier', attack_bonus: '+0', properties: ['Finesse'] as any }, uladBhor)).toBe('DEX');
    expect(resolveWeaponStat({ name: 'Greatsword', attack_bonus: '+0' }, uladBhor)).toBe('STR');
    expect(resolveWeaponStat({ name: 'Eldritch Blade', attack_bonus: '+0', ability_modifier: 'CHA' }, uladBhor)).toBe('CHA');
  });

  it('calculates full breakdown for Longbow +1 on Ulad Bhor with Archery style', () => {
    const longbow: Weapon = {
      name: 'Longbow +1',
      attack_bonus: '+9',
      damage_dice: '1d8 piercing',
      range: '150/600',
    };

    const breakdown = calculateWeaponBreakdown(longbow, uladBhor);

    // Attack breakdown: DEX (+5) + Prof (+4) + Magic (+1) + Archery (+2) = +12
    expect(breakdown.attack.statName).toBe('DEX');
    expect(breakdown.attack.statMod).toBe(5);
    expect(breakdown.attack.profBonus).toBe(4);
    expect(breakdown.attack.magicBonus).toBe(1);
    expect(breakdown.attack.fightingStyleBonus).toBe(2);
    expect(breakdown.attack.total).toBe(12);
    expect(breakdown.attack.formulaText).toBe('DEX (+5) + Prof (+4) + Magic (+1) + Archery (+2) = +12');

    // Damage breakdown: 1d8 + DEX (+5) + Magic (+1) = 1d8+6 piercing
    expect(breakdown.damage.dice).toBe('1d8');
    expect(breakdown.damage.statMod).toBe(5);
    expect(breakdown.damage.magicBonus).toBe(1);
    expect(breakdown.damage.totalBonus).toBe(6);
    expect(breakdown.damage.damageType).toBe('piercing');
    expect(breakdown.damage.notation).toBe('1d8+6');
    expect(breakdown.damage.formulaText).toBe('1d8 +5 (DEX) +1 (Magic) = 1d8+6 piercing');
  });

  it('handles custom misc attack and damage bonuses', () => {
    const customWeapon: Weapon = {
      name: 'Custom Dagger',
      attack_bonus: '+0',
      damage_dice: '1d4 piercing',
      properties: 'finesse',
      misc_attack_bonus: 1,
      misc_damage_bonus: 2,
    };

    const breakdown = calculateWeaponBreakdown(customWeapon, uladBhor);
    // DEX (+5) + Prof (+4) + Misc (+1) = +10
    expect(breakdown.attack.total).toBe(10);
    // 1d4 + 5 (DEX) + 2 (Misc) = 1d4+7
    expect(breakdown.damage.totalBonus).toBe(7);
  });

  it('non-destructively suppresses magic_bonus and global gear bonuses under Athas, and applies DM/exhaustion offsets', () => {
    const athasHero: CharacterSchema = {
      ...uladBhor,
      dnd_edition: '2024 Revision (5.5e)',
      magic_items_suppressed: true,
      global_attack_bonus: 2,
      global_damage_bonus: 1,
      exhaustion_level: 1, // -2 in 2024
      dm_modifiers: {
        attack_bonus: -1,
        damage_bonus: 3,
      },
    };
    const longbow: Weapon = {
      name: 'Longbow +1',
      attack_bonus: '+12',
      damage_dice: '1d8 piercing',
      magic_bonus: 1,
    };

    const suppressed = calculateWeaponBreakdown(longbow, athasHero);
    // Atk: DEX (+5) + Prof (+4) + Magic (0, suppressed!) + Archery (+2) + Global (0) + DM (-1) - Exh (2) = +8
    expect(suppressed.attack.magicBonus).toBe(0);
    expect(suppressed.attack.total).toBe(8);
    expect(suppressed.attack.formulaText).toContain('Magic Suppressed');
    expect(suppressed.attack.formulaText).toContain('DM (-1)');
    expect(suppressed.attack.formulaText).toContain('Exh (-2)');
    // Dmg: 1d8 + DEX (+5) + Magic (0) + DM (+3) = 1d8+8
    expect(suppressed.damage.magicBonus).toBe(0);
    expect(suppressed.damage.totalBonus).toBe(8);

    // Lifting suppression restores full +1 magic + global bonuses cleanly
    const restored = calculateWeaponBreakdown(longbow, { ...athasHero, magic_items_suppressed: false });
    expect(restored.attack.magicBonus).toBe(1);
    expect(restored.attack.total).toBe(11); // +5 + 4 + 1 + 2 + 2 - 1 - 2 = 11
    expect(restored.damage.totalBonus).toBe(10); // 5 + 1 + 1 + 3 = 10
  });

  it('adds Agonizing Blast +CHA damage on Eldritch Blast without double-counting explicit CHA modifier', () => {
    const warlock: CharacterSchema = {
      char_name: 'Morthos',
      char_class: 'Warlock',
      char_level: 5,
      proficiency_bonus: 3,
      stats: { STR: 8, DEX: 14, CON: 14, INT: 10, WIS: 12, CHA: 18 },
      features_traits: [{ name: 'Agonizing Blast', description: 'Add CHA mod to Eldritch Blast damage.' }],
    } as any;

    const ebNoStat: Weapon = {
      name: 'Eldritch Blast',
      attack_bonus: '+7',
      damage_dice: '1d10 force',
      ability_modifier: 'NONE',
      range: '120 ft.',
    };
    const breakdownNone = calculateWeaponBreakdown(ebNoStat, warlock);
    expect(breakdownNone.damage.totalBonus).toBe(4);
    expect(breakdownNone.damage.formulaText).toContain('+4 (Agonizing)');

    const ebExplicitCha: Weapon = { ...ebNoStat, ability_modifier: 'CHA' };
    const breakdownCha = calculateWeaponBreakdown(ebExplicitCha, warlock);
    expect(breakdownCha.damage.totalBonus).toBe(4);
    expect(breakdownCha.damage.formulaText).not.toContain('(Agonizing)');
  });

  it.each(['2014 Edition', '2024 Revision (5.5e)'])(
    'adds +2 bow damage for Bracers of Archery in %s on Longbow/Shortbow only and suppresses under Athas',
    (edition) => {
      const archer: CharacterSchema = {
        ...uladBhor,
        dnd_edition: edition,
        equipment: [{ name: 'Bracers of Archery', equipped: true, attuned: true } as any],
      };
      const longbow: Weapon = {
        name: 'Longbow',
        attack_bonus: '+9',
        damage_dice: '1d8 piercing',
        range: '150/600',
      };
      const shortbow: Weapon = {
        name: 'Shortbow',
        attack_bonus: '+9',
        damage_dice: '1d6 piercing',
        range: '80/320',
      };
      const longsword: Weapon = {
        name: 'Longsword',
        attack_bonus: '+8',
        damage_dice: '1d8 slashing',
      };

      const bowBd = calculateWeaponBreakdown(longbow, archer);
      expect(bowBd.damage.totalBonus).toBe(7); // 5 DEX + 2 Bracers
      expect(bowBd.damage.formulaText).toContain('+2 (Bracers of Archery)');

      const shortbowBd = calculateWeaponBreakdown(shortbow, archer);
      expect(shortbowBd.damage.totalBonus).toBe(7);

      const swordBd = calculateWeaponBreakdown(longsword, archer);
      expect(swordBd.damage.totalBonus).toBe(4); // 4 STR only (Bracers do not apply to melee weapons)
      expect(swordBd.damage.formulaText).not.toContain('Bracers of Archery');

      const suppBd = calculateWeaponBreakdown(longbow, { ...archer, magic_items_suppressed: true });
      expect(suppBd.damage.totalBonus).toBe(5);
      expect(suppBd.damage.formulaText).not.toContain('Bracers of Archery');
    },
  );

  it('prevents duplicate Bracers of Archery stacking, supports custom bow_damage_bonus, and enforces attunement cap', () => {
    const longbow: Weapon = {
      name: 'Longbow',
      attack_bonus: '+9',
      damage_dice: '1d8 piercing',
      range: '150/600',
    };

    const dupArcher: CharacterSchema = {
      ...uladBhor,
      equipment: [
        { name: 'Bracers of Archery', equipped: true, attuned: true } as any,
        { name: 'Bracers of Archery (Attuned)', equipped: true, attuned: true } as any,
      ],
    };
    expect(calculateWeaponBreakdown(longbow, dupArcher).damage.totalBonus).toBe(7);

    const customBowBonus: CharacterSchema = {
      ...uladBhor,
      equipment: [{ name: 'Quiver of Precision', equipped: true, bow_damage_bonus: 3 } as any],
    };
    expect(calculateWeaponBreakdown(longbow, customBowBonus).damage.totalBonus).toBe(8);

    const cappedArcher: CharacterSchema = {
      ...uladBhor,
      equipment: [
        { name: 'Item 1', equipped: true, attuned: true } as any,
        { name: 'Item 2', equipped: true, attuned: true } as any,
        { name: 'Item 3', equipped: true, attuned: true } as any,
        { name: 'Bracers of Archery', equipped: true, attuned: true } as any,
      ],
    };
    expect(calculateWeaponBreakdown(longbow, cappedArcher).damage.totalBonus).toBe(5);
  });

  it('does not double-count DM modifiers or 2024 Exhaustion on custom weapons with applied watermarks', () => {
    const customChar: CharacterSchema = {
      ...uladBhor,
      dnd_edition: '2024 Revision',
      exhaustion_level: 1,
      global_attack_bonus: 1,
      global_damage_bonus: 1,
      dm_modifiers: { attack_bonus: 2, damage_bonus: 3, ac_bonus: 0, save_dc_bonus: 0, speed_bonus: 0, initiative_bonus: 0 },
    };
    // Base custom was +5 atk / +3 dmg; backend already baked +2 DM atk, +1 global atk, -2 Exh (= +6), and +3 DM dmg, +1 global dmg (= +7)
    const customWeapon: Weapon = {
      name: 'Relic Blade',
      is_custom: true,
      attack_bonus: '+6',
      damage_dice: '1d8 slashing',
      damage_bonus: '+7',
      dm_attack_bonus_applied: 2,
      dm_damage_bonus_applied: 3,
      global_attack_bonus_applied: 1,
      global_damage_bonus_applied: 1,
      exhaustion_attack_penalty_applied: 2,
    };
    const breakdown = calculateWeaponBreakdown(customWeapon, customChar);
    expect(breakdown.attack.total).toBe(6);
    expect(breakdown.damage.totalBonus).toBe(7);
  });

  it('does not apply Dueling to Unarmed Strikes and supports 2024 Light Martial Monk weapons', () => {
    const duelistMonk2024: CharacterSchema = {
      ...uladBhor,
      char_class: 'Monk',
      char_level: 5,
      classes: [{ class_name: 'Monk', level: 5 }],
      dnd_edition: '2024 Revision',
      stats: { STR: 10, DEX: 18, CON: 14, INT: 10, WIS: 16, CHA: 8 },
      equipment: [],
      features_traits: [{ name: 'Fighting Style: Dueling', description: '+2 damage with 1-handed melee weapon' }],
    };
    const unarmed: Weapon = { name: 'Unarmed Strike', attack_bonus: '+0', damage_dice: '1d4 bludgeoning' };
    expect(calculateWeaponBreakdown(unarmed, duelistMonk2024).damage.fightingStyleBonus).toBe(0);

    const scimitar: Weapon = { name: 'Scimitar', attack_bonus: '+0', damage_dice: '1d6 slashing', properties: 'Light, Finesse' };
    const scimBreakdown = calculateWeaponBreakdown(scimitar, duelistMonk2024);
    expect(scimBreakdown.damage.dice).toBe('1d8'); // 2024 L5 Monk Martial Arts die scales Light Martial weapon
    expect(scimBreakdown.damage.fightingStyleBonus).toBe(2);
  });

  it('snaps non-custom Monk Unarmed Strike to exact edition Martial Arts die (2014 L15=1d8, 2024 L15=1d10)', () => {
    const monk15_2014: CharacterSchema = {
      ...uladBhor,
      char_class: 'Monk',
      char_level: 15,
      classes: [{ class_name: 'Monk', level: 15 }],
      dnd_edition: '2014 Edition',
      stats: { STR: 10, DEX: 20, CON: 15, INT: 8, WIS: 20, CHA: 8 },
      equipment: [],
      features_traits: [],
    };
    const hallucinatedUnarmed: Weapon = { name: 'Unarmed Strike', attack_bonus: '+10', damage_dice: '1d10 bludgeoning' };
    expect(calculateWeaponBreakdown(hallucinatedUnarmed, monk15_2014).damage.dice).toBe('1d8');

    const monk15_2024: CharacterSchema = { ...monk15_2014, dnd_edition: '2024 Revision (5.5e)' };
    expect(calculateWeaponBreakdown(hallucinatedUnarmed, monk15_2024).damage.dice).toBe('1d10');

    // Unarmed Fighting Style preserves legal 1d8 unarmed strike on a 2014 L2 Monk (1d4 Martial Arts die)
    const brawlerMonk2: CharacterSchema = {
      ...monk15_2014,
      char_level: 2,
      classes: [{ class_name: 'Monk', level: 2 }],
      features_traits: [{ name: 'Fighting Style: Unarmed Fighting', description: 'Unarmed strikes deal 1d8.' }],
    };
    const d8Unarmed: Weapon = { name: 'Unarmed Strike', attack_bonus: '+5', damage_dice: '1d8 bludgeoning' };
    expect(calculateWeaponBreakdown(d8Unarmed, brawlerMonk2).damage.dice).toBe('1d8');

    // 'Crown of Thorns' must not false-match 'horns', and multi-dice unarmed (2d10) is never downgraded
    const thornsMonk: CharacterSchema = {
      ...monk15_2014,
      features_traits: [{ name: 'Crown of Thorns', description: 'Decorative crown.' }],
    };
    expect(calculateWeaponBreakdown(hallucinatedUnarmed, thornsMonk).damage.dice).toBe('1d8');
    const multiDieUnarmed: Weapon = { name: 'Unarmed Strike', attack_bonus: '+10', damage_dice: '2d10 force' };
    expect(calculateWeaponBreakdown(multiDieUnarmed, thornsMonk).damage.dice).toBe('2d10');

    // Flat unarmed strikes with existing bonus or inline +N preserve damageType and match backend Martial Arts die
    const flatWithBonus: Weapon = { name: 'Unarmed Strike', attack_bonus: '+5', damage: '1 bludgeoning +3' };
    const flatInline: Weapon = { name: 'Unarmed Strike', attack_bonus: '+5', damage: '1 + 3 bludgeoning' };
    expect(calculateWeaponBreakdown(flatWithBonus, monk15_2014).damage.dice).toBe('1d8');
    expect(calculateWeaponBreakdown(flatWithBonus, monk15_2014).damage.damageType).toBe('bludgeoning');
    expect(calculateWeaponBreakdown(flatInline, monk15_2024).damage.dice).toBe('1d10');
    expect(calculateWeaponBreakdown(flatInline, monk15_2024).damage.damageType).toBe('bludgeoning');
  });

  it('uses INT for magic weapons when Battle Smith Artificer has Battle Ready', () => {
    const battleSmith: CharacterSchema = {
      ...uladBhor,
      char_class: 'Artificer',
      subclass: 'Battle Smith',
      char_level: 15,
      proficiency_bonus: 5,
      dnd_edition: '2014 Edition',
      stats: { STR: 8, DEX: 14, CON: 16, INT: 20, WIS: 12, CHA: 10 },
      features_traits: [{ name: 'Battle Ready', description: 'Use INT for magic weapon attacks and damage.' }],
    };
    const magicSword: Weapon = { name: 'Longsword', attack_bonus: '+0', damage_dice: '1d8 slashing', magic_bonus: 1 };
    const breakdown = calculateWeaponBreakdown(magicSword, battleSmith);
    expect(breakdown.attack.statName).toBe('INT');
    expect(breakdown.attack.total).toBe(11); // 5 INT + 5 PB + 1 magic
    expect(breakdown.damage.totalBonus).toBe(6); // 5 INT + 1 magic
  });

  it('uses CHA for 2014 Hexblade (1H melee) and 2024 Pact of the Blade (with proficiency)', () => {
    const hexblade2014: CharacterSchema = {
      ...uladBhor,
      char_class: 'Warlock',
      subclass: 'The Hexblade',
      char_level: 15,
      proficiency_bonus: 5,
      dnd_edition: '2014 Edition',
      stats: { STR: 8, DEX: 14, CON: 16, INT: 10, WIS: 12, CHA: 20 },
      features_traits: [{ name: 'Hex Warrior', description: 'Use CHA for eligible melee weapons.' }],
    };
    const longsword: Weapon = { name: 'Longsword', attack_bonus: '+0', damage_dice: '1d8 slashing', proficient: true };
    const hexBd = calculateWeaponBreakdown(longsword, hexblade2014);
    expect(hexBd.attack.statName).toBe('CHA');
    expect(hexBd.attack.total).toBe(10); // 5 CHA + 5 PB
    expect(hexBd.damage.totalBonus).toBe(5);

    const greatsword: Weapon = {
      name: 'Greatsword',
      attack_bonus: '+0',
      damage_dice: '2d6 slashing',
      properties: 'Heavy, Two-Handed',
      proficient: true,
    };
    // Without Pact of the Blade, Two-Handed weapons cannot use Hex Warrior CHA (even when properties field is omitted)
    expect(calculateWeaponBreakdown(greatsword, hexblade2014).attack.statName).toBe('STR');
    const bareGreatsword: Weapon = {
      name: 'Greatsword',
      attack_bonus: '+0',
      damage_dice: '2d6',
      proficient: true,
    };
    expect(calculateWeaponBreakdown(bareGreatsword, hexblade2014).attack.statName).toBe('STR');

    const hexbladePactBlade: CharacterSchema = {
      ...hexblade2014,
      features_traits: [
        ...(hexblade2014.features_traits || []),
        { name: 'Pact of the Blade', description: 'Bond a melee weapon.' },
      ],
    };
    expect(calculateWeaponBreakdown(bareGreatsword, hexbladePactBlade).attack.statName).toBe('CHA');

    const bladelock2024: CharacterSchema = {
      ...uladBhor,
      char_class: 'Warlock',
      subclass: 'Fiend Patron',
      char_level: 15,
      proficiency_bonus: 5,
      dnd_edition: '2024 Revision (5.5e)',
      stats: { STR: 8, DEX: 13, CON: 16, INT: 10, WIS: 12, CHA: 20 },
      features_traits: [{ name: 'Pact of the Blade', description: 'Bond a melee Pact Weapon using CHA.' }],
    };
    const pactSword: Weapon = {
      name: 'Longsword (Pact Weapon)',
      attack_bonus: '+0',
      damage_dice: '1d8 slashing',
      proficient: false,
    };
    const pactBd = calculateWeaponBreakdown(pactSword, bladelock2024);
    expect(pactBd.attack.statName).toBe('CHA');
    expect(pactBd.attack.proficient).toBe(true);
    expect(pactBd.attack.total).toBe(10);
    expect(pactBd.damage.totalBonus).toBe(5);

    // Same-modifier odd/even tie (STR 12 +1 vs CHA 13 +1) keeps STR, matching backend modifier comparison
    const tieHexblade: CharacterSchema = {
      ...hexblade2014,
      stats: { STR: 12, DEX: 10, CON: 14, INT: 10, WIS: 10, CHA: 13 },
    };
    expect(calculateWeaponBreakdown(longsword, tieHexblade).attack.statName).toBe('STR');
  });
});
