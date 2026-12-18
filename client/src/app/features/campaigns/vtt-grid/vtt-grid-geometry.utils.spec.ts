import {
  buildCombatantToken,
  calculateGridDistanceFeet,
  clampZoomLevel,
  distancePointToSegment,
  findHitAnnotationId,
  getClampedCellCoordsFromClient,
  getHpPercent,
  getStagePointFromClient,
  getTokenDimension,
  getTokenFontSize,
  getTokenHp,
  getTokenInnerDimension,
  getTokenScale,
  hexToRgba,
  isProtectedAssetUrl,
  isSafeCssImageUrl,
  parseCreatureSize,
  resolveAssetRequestUrl,
  snapTokenPosition,
} from './vtt-grid-geometry.utils';
import { VTTAnnotation, VTTToken } from '../../../core/models/vtt.model';
import { InitiativeCombatant } from '../../../core/models/initiative.model';

describe('vtt-grid-geometry.utils', () => {
  it('parses numeric and named D&D creature sizes into clamped cell counts', () => {
    expect(parseCreatureSize(1)).toBe(1);
    expect(parseCreatureSize(3.8)).toBe(3);
    expect(parseCreatureSize(10)).toBe(6);
    expect(parseCreatureSize('Large')).toBe(2);
    expect(parseCreatureSize('Huge')).toBe(3);
    expect(parseCreatureSize('Gargantuan')).toBe(4);
    expect(parseCreatureSize('Medium')).toBe(1);
    expect(parseCreatureSize(undefined)).toBe(1);
  });

  it('computes token scale, dimensions, font size, and HP percentage safely', () => {
    const largeToken: VTTToken = {
      id: 'ogre-1',
      name: 'Ogre',
      x: 0,
      y: 0,
      size: 2,
      is_enemy: true,
      hp: 30,
      max_hp: 60,
    };
    expect(getTokenScale(largeToken)).toBe(2);
    expect(getTokenDimension(largeToken, 50)).toBe(100);
    expect(getTokenInnerDimension(largeToken, 50)).toBe(90);
    expect(getTokenFontSize(largeToken)).toBe(28);
    expect(getHpPercent({ hp: 30, max_hp: 60 })).toBe(50);
    expect(getHpPercent({ hp: -10, max_hp: 0 })).toBe(0);
  });

  it('prefers live combatant HP over token snapshot while falling back to ally name match', () => {
    const heroToken: VTTToken = { id: 'tok-hero', name: 'Kaelen', x: 0, y: 0, is_enemy: false, hp: 10, max_hp: 20 };
    const combatants = [
      { id: 'c1', name: 'kaelen', hp: 18, max_hp: 25, ac: 16, initiative: 14, is_player: true },
    ] as unknown as InitiativeCombatant[];

    expect(getTokenHp(heroToken, combatants)).toEqual({ hp: 18, max_hp: 25 });
  });

  it('computes 5e grid Chebyshev distance, zoom clamp, and snapped boundaries', () => {
    expect(calculateGridDistanceFeet(1, 2, 4, 4)).toEqual({ cells: 3, feet: 15 });
    expect(clampZoomLevel(0.1)).toBe(0.5);
    expect(clampZoomLevel(3.4)).toBe(2.5);
    expect(clampZoomLevel(1.256)).toBe(1.26);

    expect(snapTokenPosition(-25, 1900, 2, 50, 10, 10)).toEqual({ x: 0, y: 400 });
    expect(
      getClampedCellCoordsFromClient(175, 125, { left: 50, top: 50 }, 1, 50, 10, 10)
    ).toEqual({ cx: 2, cy: 1 });
    expect(
      getStagePointFromClient(500, 500, { left: 0, top: 0 }, 2, 200, 200)
    ).toEqual({ x: 200, y: 200 });
  });

  it('validates asset URLs, CSS image safety, and hex-to-rgba conversion', () => {
    expect(isProtectedAssetUrl('/api/v1/campaigns/Test/assets/map.png')).toBe(true);
    expect(isProtectedAssetUrl('https://cdn.example.com/map.png')).toBe(false);
    expect(
      resolveAssetRequestUrl('/api/v1/campaigns/Test/assets/a.png', 'http://localhost:8000/api/v1')
    ).toBe('http://localhost:8000/api/v1/campaigns/Test/assets/a.png');

    expect(isSafeCssImageUrl('https://example.com/map.png')).toBe(true);
    expect(isSafeCssImageUrl('assets/grid.png')).toBe(true);
    expect(isSafeCssImageUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeCssImageUrl('url("evil")')).toBe(false);

    expect(hexToRgba('#0a84ff', 0.25, 'fallback')).toBe('rgba(10, 132, 255, 0.25)');
    expect(hexToRgba('invalid', 0.5, 'rgba(0,0,0,0.5)')).toBe('rgba(0,0,0,0.5)');
  });

  it('builds deduplicated enemy tokens while preventing duplicate player tokens', () => {
    const hero = { id: 'p1', name: 'Aria', hp: 20, max_hp: 20, ac: 15, initiative: 12, is_player: true } as InitiativeCombatant;
    const goblin = { id: 'g1', name: 'Goblin', hp: 7, max_hp: 7, ac: 15, initiative: 10, is_player: false, size: 'Large' } as InitiativeCombatant;

    const firstHero = buildCombatantToken(hero, [], { cell_size: 50, width: 20, height: 20 }, true);
    expect(firstHero).not.toBeNull();
    expect(buildCombatantToken(hero, [firstHero!], undefined, true)).toBeNull();

    const gob1 = buildCombatantToken(goblin, [firstHero!], undefined, true)!;
    const gob2 = buildCombatantToken(goblin, [firstHero!, gob1], undefined, true)!;
    const gob3 = buildCombatantToken(goblin, [firstHero!, gob1, gob2], undefined, true)!;
    expect(gob1.is_hidden).toBe(true);
    expect(gob1.size).toBe(2);
    expect(gob2.id).toBe('g1_2');
    expect(gob2.name).toBe('Goblin #2');
    expect(gob3.id).toBe('g1_3');
    expect(gob3.name).toBe('Goblin #3');

    // Removing intermediate duplicate `g1_2` must not collide with existing `g1_3` / `Goblin #3`
    const gobAfterDelete = buildCombatantToken(goblin, [firstHero!, gob1, gob3], undefined, true)!;
    expect(gobAfterDelete.id).toBe('g1_4');
    expect(gobAfterDelete.name).toBe('Goblin #4');
  });

  it('places tokens near viewport centerCell without colliding on occupied cells (#320)', () => {
    const hero = { id: 'p1', name: 'Aria', hp: 20, max_hp: 20, ac: 15, initiative: 12, is_player: true } as InitiativeCombatant;
    const orc = { id: 'o1', name: 'Orc', hp: 15, max_hp: 15, ac: 13, initiative: 10, is_player: false } as InitiativeCombatant;
    const grid = { cell_size: 50, width: 20, height: 20 };

    const t1 = buildCombatantToken(hero, [], grid, false, { col: 10, row: 10 })!;
    expect({ x: t1.x, y: t1.y }).toEqual({ x: 500, y: 500 });

    const t2 = buildCombatantToken(orc, [t1], grid, false, { col: 10, row: 10 })!;
    expect(t2.is_hidden).toBe(false);
    expect({ x: t2.x, y: t2.y }).not.toEqual({ x: 500, y: 500 });
    expect(Math.abs(t2.x - 500)).toBeLessThanOrEqual(50);
    expect(Math.abs(t2.y - 500)).toBeLessThanOrEqual(50);
  });

  it('hit-tests freehand annotations with distancePointToSegment, overlap priority, excludeIds, and RBAC', () => {
    expect(distancePointToSegment(50, 10, 0, 0, 100, 0)).toBeCloseTo(10, 5);
    expect(distancePointToSegment(103, 4, 0, 0, 100, 0)).toBeCloseTo(5, 5);
    expect(distancePointToSegment(10, 10, 10, 10, 10, 10)).toBe(0);

    const annotations: VTTAnnotation[] = [
      {
        id: 'ann-dm',
        author_id: 'dm-1',
        color: '#ef4444',
        stroke_width: 3,
        points: [
          { x: 10, y: 10 },
          { x: 110, y: 10 },
        ],
      },
      {
        id: 'ann-player-1',
        author_id: 'player-1',
        color: '#38bdf8',
        stroke_width: 3,
        points: [
          { x: 10, y: 12 },
          { x: 110, y: 12 },
        ],
      },
      {
        id: 'ann-player-2',
        author_id: 'player-2',
        color: '#22c55e',
        stroke_width: 3,
        points: [
          { x: 200, y: 200 },
          { x: 260, y: 200 },
        ],
      },
    ];

    // DM hits top-most stroke first, then underlying stroke once excluded
    expect(
      findHitAnnotationId({ x: 50, y: 11 }, annotations, { role: 'dm', currentUserId: 'dm-1' })
    ).toBe('ann-player-1');
    expect(
      findHitAnnotationId({ x: 50, y: 11 }, annotations, {
        role: 'dm',
        currentUserId: 'dm-1',
        excludeIds: new Set(['ann-player-1']),
      })
    ).toBe('ann-dm');

    // Point far away misses all strokes
    expect(
      findHitAnnotationId({ x: 400, y: 400 }, annotations, { role: 'dm', currentUserId: 'dm-1' })
    ).toBeNull();

    // Player can hit their own stroke, but not DM or other players' strokes
    expect(
      findHitAnnotationId({ x: 50, y: 11 }, annotations, { role: 'player', currentUserId: 'player-1' })
    ).toBe('ann-player-1');
    expect(
      findHitAnnotationId({ x: 50, y: 11 }, annotations, {
        role: 'player',
        currentUserId: 'player-1',
        excludeIds: new Set(['ann-player-1']),
      })
    ).toBeNull();
    expect(
      findHitAnnotationId({ x: 230, y: 200 }, annotations, { role: 'player', currentUserId: 'player-1' })
    ).toBeNull();
  });
});
