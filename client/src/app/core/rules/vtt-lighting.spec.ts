import {
  computeVisibilityPolygon,
  extractDarkvisionFromSenses,
  hasLineOfSight,
  isTokenVisibleUnderLighting,
} from './vtt-lighting';
import { VTTLightSource, VTTToken, VTTWall } from '../models/vtt.model';

const CELL = 50;

function makeToken(overrides: Partial<VTTToken> & { id: string; name: string }): VTTToken {
  return {
    x: 0,
    y: 0,
    size: 1,
    is_enemy: false,
    is_hidden: false,
    vision_ft: 60,
    darkvision_ft: 0,
    light_bright_ft: 0,
    light_dim_ft: 0,
    ...overrides,
  };
}

describe('vtt-lighting 2D raycast engine (#279)', () => {
  const WALL: VTTWall = {
    id: 'w-1',
    x1: 200,
    y1: 0,
    x2: 200,
    y2: 400,
    blocks_light: true,
    is_door: false,
    is_open: false,
  };

  it('computes a visibility polygon clipped by a full wall and peeks around partial wall corners', () => {
    const fullWall: VTTWall = { ...WALL, y1: 0, y2: 600 };
    const polyFull = computeVisibilityPolygon({ x: 100, y: 200 }, 300, [fullWall], 600, 600);
    expect(polyFull.length).toBeGreaterThan(8);
    // Full-height wall at x=200 blocks every ray from x=100
    for (const pt of polyFull) {
      expect(pt.x).toBeLessThanOrEqual(200.5);
    }

    // Partial wall ending at y=400 blocks straight-ahead rays (y~200) but lets corner rays peek past x=200 below y=400
    const polyPartial = computeVisibilityPolygon({ x: 100, y: 200 }, 300, [WALL], 600, 600);
    const straightHit = polyPartial.find((p) => Math.abs(p.y - 200) < 5 && p.x > 100);
    expect(straightHit?.x).toBeCloseTo(200, 0);
    expect(polyPartial.some((p) => p.x > 205 && p.y > 400)).toBe(true);
  });

  it('blocks line of sight for closed doors and passes light when the door opens', () => {
    const closedDoor: VTTWall = { ...WALL, id: 'd-1', is_door: true, is_open: false };
    const openDoor: VTTWall = { ...WALL, id: 'd-1', is_door: true, is_open: true };

    expect(hasLineOfSight({ x: 100, y: 200 }, { x: 300, y: 200 }, [closedDoor])).toBe(false);
    expect(hasLineOfSight({ x: 100, y: 200 }, { x: 300, y: 200 }, [openDoor])).toBe(true);
  });

  it('enforces enemy visibility under global darkness with Darkvision and static lights', () => {
    const humanHero = makeToken({
      id: 'hero-1',
      name: 'Human Fighter',
      x: 50,
      y: 100,
      vision_ft: 60,
      darkvision_ft: 0,
    });
    const elfHero = makeToken({
      id: 'hero-2',
      name: 'Elf Ranger',
      x: 50,
      y: 100,
      vision_ft: 60,
      darkvision_ft: 60,
    });
    const nearGoblin = makeToken({
      id: 'gob-1',
      name: 'Goblin',
      x: 100,
      y: 100,
      is_enemy: true,
    });
    const behindWallGoblin = makeToken({
      id: 'gob-2',
      name: 'Hidden Behind Wall',
      x: 250,
      y: 100,
      is_enemy: true,
    });

    // In total darkness without lights: Human cannot see nearGoblin, Elf with Darkvision CAN
    expect(
      isTokenVisibleUnderLighting(nearGoblin, [humanHero, nearGoblin], [], [], CELL, true)
    ).toBe(false);
    expect(
      isTokenVisibleUnderLighting(nearGoblin, [elfHero, nearGoblin], [], [], CELL, true)
    ).toBe(true);

    // Adding a torch light near nearGoblin makes it visible to the Human too
    const brazier: VTTLightSource = {
      id: 'lt-1',
      x: 125,
      y: 125,
      bright_ft: 20,
      dim_ft: 40,
      color: '#fbbf24',
    };
    expect(
      isTokenVisibleUnderLighting(nearGoblin, [humanHero, nearGoblin], [], [brazier], CELL, true)
    ).toBe(true);

    // Wall blocks Elf Darkvision from seeing goblin behind wall
    expect(
      isTokenVisibleUnderLighting(
        behindWallGoblin,
        [elfHero, behindWallGoblin],
        [WALL],
        [brazier],
        CELL,
        true
      )
    ).toBe(false);
  });

  it('hides enemies when no player observers exist in darkness or behind walls, and respects short vision_ft', () => {
    const gob = makeToken({ id: 'g1', name: 'Goblin', x: 250, y: 100, is_enemy: true });
    expect(isTokenVisibleUnderLighting(gob, [gob], [], [], CELL, true)).toBe(false);
    expect(isTokenVisibleUnderLighting(gob, [gob], [WALL], [], CELL, false)).toBe(false);

    const shortSightHero = makeToken({
      id: 'h-short',
      name: 'Short Sight',
      x: 0,
      y: 100,
      vision_ft: 15,
      darkvision_ft: 0,
    });
    // Distance is 250px = 25ft > 15ft explicit vision_ft (no hardcoded 60ft floor)
    expect(isTokenVisibleUnderLighting(gob, [shortSightHero, gob], [], [], CELL, false)).toBe(false);

    // Daylight spell (60/120ft) reveals an enemy 100ft away along unobstructed LOS in darkness
    const daylightHero = makeToken({
      id: 'h-daylight',
      name: 'Cleric',
      x: 0,
      y: 100,
      vision_ft: 60,
      darkvision_ft: 0,
      light_bright_ft: 60,
      light_dim_ft: 120,
    });
    const farEnemy = makeToken({ id: 'g-far', name: 'Far Orc', x: 1000, y: 100, is_enemy: true });
    expect(
      isTokenVisibleUnderLighting(farEnemy, [daylightHero, farEnemy], [], [], CELL, true)
    ).toBe(true);
    // Still hidden if blocked by a wall
    expect(
      isTokenVisibleUnderLighting(farEnemy, [daylightHero, farEnemy], [WALL], [], CELL, true)
    ).toBe(false);
  });

  it('extracts Darkvision, Devil’s Sight, Truesight, and Blindsight radii from character senses', () => {
    expect(extractDarkvisionFromSenses('Darkvision 60 ft., Passive Perception 14')).toBe(60);
    expect(extractDarkvisionFromSenses(['Superior Darkvision 120 ft.'])).toBe(120);
    expect(extractDarkvisionFromSenses("Devil's Sight")).toBe(120);
    expect(extractDarkvisionFromSenses('Blindsight 30 ft., Truesight 90 ft.')).toBe(90);
    expect(extractDarkvisionFromSenses('Normal Vision')).toBe(0);
  });
});
