import type { CharacterSchema } from '../../../core/models/character.model';
import { ALL_SKILLS } from '../../../core/rules';
import {
  applyExhaustionDelta,
  describeConflictPatch,
  formatLootSummary,
  isRollRequestForCharacter,
  isWhisperForCharacter,
  mergePartyUpdateFields,
  resolveEffectiveRoll,
  resolveRollTarget,
  senderInitials,
  syncLevelUpChoicesFromAnalysis,
} from './player-sheet.utils';

function makeChar(overrides: Partial<CharacterSchema> = {}): CharacterSchema {
  return {
    char_id: 'hero-1',
    char_name: 'Kaelen',
    char_class: 'Fighter',
    char_level: 5,
    armor_class: 18,
    hp_max: 44,
    hp_current: 44,
    speed: 30,
    base_speed: 30,
    proficiency_bonus: 3,
    race: 'Human',
    background: 'Soldier',
    dnd_edition: '2014 Edition',
    stats: { STR: 18, DEX: 14, CON: 16, INT: 10, WIS: 12, CHA: 8 },
    ...overrides,
  };
}

describe('player-sheet.utils', () => {
  describe('applyExhaustionDelta', () => {
    it('applies 2014 exhaustion speed halving, L4 HP halving, and L6 death cleanly', () => {
      const base = makeChar({ dnd_edition: '2014 Edition', hp_max: 40, hp_current: 40, speed: 30, base_speed: 30 });
      const l2 = applyExhaustionDelta(base, 2);
      expect(l2.speed).toBe(15);

      const l4 = applyExhaustionDelta(l2, 4);
      expect(l4.hp_max).toBe(20);
      expect(l4.hp_current).toBe(20);
      expect(l4.base_hp_max).toBe(40);

      const recovered = applyExhaustionDelta(l4, 1);
      expect(recovered.hp_max).toBe(40);
      expect(recovered.base_hp_max).toBeUndefined();

      const l6 = applyExhaustionDelta(base, 6);
      expect(l6.hp_current).toBe(0);
      expect(l6.speed).toBe(0);
    });

    it('applies 2024 exhaustion -2 per level to d20 derivatives and -5ft speed per level', () => {
      const base = makeChar({
        dnd_edition: '2024 Revision (5.5e)',
        speed: 30,
        base_speed: 30,
        initiative_modifier: 4,
        passive_perception: 15,
        spell_attack_bonus: '+7',
      });
      const l2 = applyExhaustionDelta(base, 2);
      expect(l2.speed).toBe(20);
      expect(l2.initiative_modifier).toBe(0);
      expect(l2.passive_perception).toBe(11);
      expect(l2.spell_attack_bonus).toBe('+3');
    });
  });

  describe('resolveRollTarget & resolveEffectiveRoll', () => {
    it('resolves saving throw, skill, initiative, and auto-fail notes accurately', () => {
      const char = makeChar({ conditions: ['Paralyzed'] });
      const saveTarget = resolveRollTarget(char, ALL_SKILLS, 'saving_throw', 'DEX');
      expect(saveTarget?.label).toBe('DEX saving throw');

      const initTarget = resolveRollTarget(char, ALL_SKILLS, 'initiative', 'Initiative');
      expect(initTarget?.title).toBe('⚔️ INITIATIVE ROLL');

      const eff = resolveEffectiveRoll(char, 'save', 'normal', 'DEX');
      expect(eff.noteSuffix).toContain('[AUTO-FAIL CONDITION]');
    });

    it('applies 2024 Revision exhaustion penalties (-2/level) on saves/checks and merges party fields', () => {
      const char2024 = makeChar({
        dnd_edition: '2024 Revision (5.5e)',
        exhaustion_level: 3,
        conditions: ['Invisible'],
      });
      const saveTarget = resolveRollTarget(char2024, ALL_SKILLS, 'saving_throw', 'DEX');
      expect(saveTarget?.modifier).toBe(2 - 6); // +2 DEX - 6 exhaustion
      const deathTarget = resolveRollTarget(char2024, ALL_SKILLS, 'death_save', 'Death Save');
      expect(deathTarget?.modifier).toBe(-6);

      const initEff = resolveEffectiveRoll(char2024, 'initiative', 'normal');
      expect(initEff.resolved.mode).toBe('advantage');

      const merged = makeChar({ dnd_edition: '2024 Revision (5.5e)', exhaustion_level: 1 });
      mergePartyUpdateFields(
        merged,
        {
          exhaustion_level: 4,
          exhaustion_bypass: true,
          magic_items_suppressed: true,
          dm_short_rest_unlocked: true,
          hp_current: 20,
          ac: 19,
        },
        true
      );
      expect(merged.exhaustion_level).toBe(4);
      expect(merged.exhaustion_bypass).toBe(true);
      expect(merged.magic_items_suppressed).toBe(true);
      expect(merged.dm_short_rest_unlocked).toBe(true);
      expect(merged.hp_current).toBe(20);
      expect(merged.armor_class).toBe(19);

      // Explicit nulls clear stale spellcasting fields when syncing a non-caster
      merged.spell_ability = 'WIS';
      merged.spell_save_dc = 18;
      merged.spell_attack_bonus = '+10';
      mergePartyUpdateFields(
        merged,
        { spell_ability: null, spell_save_dc: null, spell_attack_bonus: null },
        false
      );
      expect(merged.spell_ability).toBeUndefined();
      expect(merged.spell_save_dc).toBeUndefined();
      expect(merged.spell_attack_bonus).toBeUndefined();
    });
  });

  describe('whisper & roll-request character isolation', () => {
    it('matches by char_id when present and isolates homonymous heroes', () => {
      const char = makeChar({ char_id: 'c1', char_name: 'Aria' });
      expect(
        isWhisperForCharacter(
          { sender: 'DM', recipient: 'Aria', recipient_character_id: 'c2', message: 'Secret' },
          char
        )
      ).toBe(false);
      expect(
        isWhisperForCharacter(
          { sender: 'DM', recipient: 'Aria', recipient_character_id: 'c1', message: 'Secret' },
          char
        )
      ).toBe(true);
      expect(
        isRollRequestForCharacter(
          { id: 'r1', char_name: 'Aria', char_filename: 'aria_c2.json', target_char_id: 'c2', roll_type: 'save', stat: 'DEX', status: 'pending' },
          char
        )
      ).toBe(false);
    });
  });

  describe('formatting & level-up choice sync helpers', () => {
    it('formats loot summaries, sender initials, and conflict patches', () => {
      expect(formatLootSummary({ gp: 25, sp: 10 }, ['Wand'])).toBe(': 25gp, 10sp & Wand');
      expect(senderInitials('Dungeon Master')).toBe('DM');
      expect(senderInitials('Vex Vessar')).toBe('VV');
      expect(describeConflictPatch({ hp_current: 12, spell_slots: {} })).toEqual([
        'HP: 12',
        'Spell Slots modified',
      ]);
    });

    it('drops stale indexed level-up choices not matching analysis slots', () => {
      const synced = syncLevelUpChoicesFromAnalysis(
        { level_up_class: 'Fighter', fighting_style_0: 'Archery', hp_method: 'average' },
        { hp_increase: 8, hp_bonus_per_level: 0, choices_required: [] } as any,
        0
      );
      expect(synced['fighting_style_0']).toBeUndefined();
      expect(synced['custom_hp_increase']).toBe('8');
    });
  });
});
