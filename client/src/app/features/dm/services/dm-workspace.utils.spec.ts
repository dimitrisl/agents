import type { InitiativeCombatant } from '../../../core/models/initiative.model';
import type { PartyMember } from '../../../core/models/party.model';
import {
  deduplicateBestiaryMonsterName,
  findPartyTarget,
  formatApiError,
  formatRollSummary,
  hpPercent,
  isSameHeroIdentity,
  mergePartyUpdatePayload,
  parseHpExpression,
  sortCombatants,
  timestampSortValue,
} from './dm-workspace.utils';

describe('dm-workspace.utils', () => {
  describe('isSameHeroIdentity & findPartyTarget', () => {
    it('isolates char_id-backed heroes from homonymous custom rows', () => {
      const heroA = { char_id: 'c1', name: 'Aria' };
      const heroB = { char_id: 'c2', name: 'Aria' };
      const paper = { name: 'Aria' };

      expect(isSameHeroIdentity(heroA, { char_id: 'c1', name: 'Aria Renamed' })).toBe(true);
      expect(isSameHeroIdentity(heroA, heroB)).toBe(false);
      expect(isSameHeroIdentity(heroA, paper)).toBe(false);
      expect(isSameHeroIdentity(paper, { name: 'Aria' })).toBe(true);
    });

    it('prefers char_id match then paper row then name match', () => {
      const members: PartyMember[] = [
        { char_id: 'c1', name: 'Aria', char_class: 'Wizard', level: 5, hp_current: 30, hp_max: 30, ac: 14, passive_perception: 12, conditions: [] },
        { name: 'Aria', char_class: 'Fighter', level: 3, hp_current: 24, hp_max: 24, ac: 16, passive_perception: 10, conditions: [] },
      ];
      expect(findPartyTarget(members, 'c1')?.char_id).toBe('c1');
      expect(findPartyTarget(members, 'Aria')?.char_id).toBeUndefined();
    });
  });

  describe('sortCombatants', () => {
    it('sorts by descending initiative and breaks ties by descending DEX without mutating input', () => {
      const input: InitiativeCombatant[] = [
        { id: '1', name: 'Slow', initiative: 12, hp: 10, max_hp: 10, ac: 12, dex: 10, is_player: false, conditions: [] },
        { id: '2', name: 'Fast', initiative: 18, hp: 10, max_hp: 10, ac: 12, dex: 12, is_player: false, conditions: [] },
        { id: '3', name: 'TieHighDex', initiative: 12, hp: 10, max_hp: 10, ac: 12, dex: 16, is_player: true, conditions: [] },
      ];
      const sorted = sortCombatants(input);
      expect(sorted.map((c) => c.id)).toEqual(['2', '3', '1']);
      expect(input[0].id).toBe('1');
    });
  });

  describe('deduplicateBestiaryMonsterName', () => {
    it('increments suffixes cleanly across existing monsters', () => {
      expect(deduplicateBestiaryMonsterName('Goblin', [])).toBe('Goblin');
      expect(deduplicateBestiaryMonsterName('Goblin', [{ name: 'Goblin' }])).toBe('Goblin 2');
      expect(deduplicateBestiaryMonsterName('Goblin', [{ name: 'Goblin' }, { name: 'Goblin 2' }])).toBe('Goblin 3');
      expect(deduplicateBestiaryMonsterName('Skeleton 1', [{ name: 'Skeleton 1' }, { name: 'Skeleton 4' }])).toBe('Skeleton 5');
    });
  });

  describe('formatRollSummary & formatApiError', () => {
    it('normalizes initiative labels and formats Pydantic detail arrays', () => {
      expect(formatRollSummary('initiative', 'DEX')).toBe('Initiative');
      expect(formatRollSummary('saving_throw', 'WIS')).toBe('saving_throw (WIS)');
      expect(formatApiError({ error: { detail: 'Bad input' } }, 'fallback')).toBe('Bad input');
      expect(formatApiError({ error: { detail: [{ msg: 'a' }, { msg: 'b' }] } }, 'fallback')).toBe('a · b');
      expect(formatApiError({}, 'fallback')).toBe('fallback');
    });
  });

  describe('hpPercent, timestampSortValue & mergePartyUpdatePayload', () => {
    it('clamps hpPercent and parses SQL/ISO timestamps', () => {
      const m: PartyMember = {
        char_id: 'c1',
        name: 'Talia',
        char_class: 'Cleric',
        level: 4,
        hp_current: 15,
        hp_max: 30,
        ac: 18,
        passive_perception: 15,
        conditions: ['Blessed'],
      };
      expect(hpPercent(m)).toBe(50);
      expect(hpPercent({ ...m, hp_max: 0 })).toBe(0);
      expect(timestampSortValue('2026-12-06 10:00:00')).toBeGreaterThan(0);
      expect(timestampSortValue('invalid')).toBe(0);

      const merged = mergePartyUpdatePayload(m, { hp_current: 12, conditions: ['Poisoned'], exhaustion_level: 2 });
      expect(merged.hp_current).toBe(12);
      expect(merged.hp_max).toBe(30);
      expect(merged.conditions).toEqual(['Poisoned']);
      expect(merged.exhaustion_level).toBe(2);
    });
  });

  describe('parseHpExpression (#319)', () => {
    it('evaluates relative deltas, inline base±delta expressions, absolute numbers, clamping, and invalid text', () => {
      expect(parseHpExpression('45-12', 45, 50)).toBe(33);
      expect(parseHpExpression('20 + 15', 10, 50)).toBe(35);
      expect(parseHpExpression('60-5', 20, 50)).toBe(50);
      expect(parseHpExpression('10-40', 20, 50)).toBe(0);
      expect(parseHpExpression('-12', 30, 50)).toBe(18);
      expect(parseHpExpression('+8', 30, 50)).toBe(38);
      expect(parseHpExpression('27', 30, 50)).toBe(27);
      expect(parseHpExpression('abc', 30, 50)).toBe(30);
      expect(parseHpExpression('', 30, 50)).toBe(30);
    });
  });
});
