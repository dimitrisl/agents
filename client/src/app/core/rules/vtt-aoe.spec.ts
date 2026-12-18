import {
  buildAoeSvgGeometry,
  buildPolylinePoints,
  getAllAffectedTokenIds,
  getAoeAffectedTokenIds,
  isPointInAoe,
} from './vtt-aoe';
import { VTTAoeTemplate, VTTToken } from '../models/vtt.model';

const CELL = 50;

function makeToken(id: string, col: number, row: number, size = 1): VTTToken {
  return {
    id,
    name: id,
    x: col * CELL,
    y: row * CELL,
    size,
    is_enemy: true,
    is_hidden: false,
  };
}

describe('vtt-aoe geometry engine (#265)', () => {
  it('computes 20ft Fireball sphere intersection accurately including Large 2x2 tokens', () => {
    const fireball: VTTAoeTemplate = {
      id: 'aoe-1',
      shape: 'sphere',
      size_ft: 20, // 4 cells = 200px radius
      origin_x: 5 * CELL,
      origin_y: 5 * CELL,
      angle_deg: 0,
      color: '#f97316',
    };
    const tokens = [
      makeToken('inside', 5, 5, 1), // center at (5.5, 5.5) -> dist ~0.7 cells
      makeToken('edge-hit', 8, 5, 1), // center at (8.5, 5.5) -> dist ~3.53 cells <= 4
      makeToken('outside', 10, 5, 1), // center at (10.5, 5.5) -> dist ~5.52 cells > 4
      makeToken('large-clip', 8, 6, 2), // occupies (8,6),(9,6),(8,7),(9,7); (8.5,6.5) dist ~3.81 <= 4
    ];

    const hits = getAoeAffectedTokenIds(fireball, tokens, CELL);
    expect(hits).toEqual(['inside', 'edge-hit', 'large-clip']);

    const svg = buildAoeSvgGeometry(fireball, CELL);
    expect(svg.kind).toBe('circle');
    expect(svg.r).toBe(200);
  });

  it('computes 15ft Burning Hands 5e/5.5e cone (width == distance) along angle', () => {
    const cone: VTTAoeTemplate = {
      id: 'aoe-2',
      shape: 'cone',
      size_ft: 15, // 3 cells = 150px
      origin_x: 2 * CELL,
      origin_y: 5 * CELL,
      angle_deg: 0, // pointing +X (right)
      color: '#ef4444',
    };
    const tokens = [
      makeToken('in-cone', 4, 5, 1), // center (4.5, 5.5) -> localX=2.5 cells, localY=0.5 <= 1.25
      makeToken('behind', 1, 5, 1), // localX < 0
      makeToken('too-wide', 3, 7, 1), // localX=1.5, localY=2.5 > 0.75
      makeToken('too-far', 6, 5, 1), // localX=4.5 > 3
    ];

    expect(getAoeAffectedTokenIds(cone, tokens, CELL)).toEqual(['in-cone']);
    expect(buildAoeSvgGeometry(cone, CELL).kind).toBe('polygon');
  });

  it('computes 15ft Thunderwave cube rotated 90 degrees (+Y downward)', () => {
    const cube: VTTAoeTemplate = {
      id: 'aoe-3',
      shape: 'cube',
      size_ft: 15, // 3x3 cells
      origin_x: 5 * CELL,
      origin_y: 2 * CELL,
      angle_deg: 90, // +Y
      color: '#38bdf8',
    };
    const tokens = [
      makeToken('in-cube', 5, 3, 1), // center (5.5, 3.5) -> localX=1.5, localY=-0.5
      makeToken('above-cube', 5, 1, 1), // localX=-0.5
      makeToken('side-out', 8, 3, 1), // localY=-3.5 outside +/-1.5
    ];

    expect(getAoeAffectedTokenIds(cube, tokens, CELL)).toEqual(['in-cube']);
  });

  it('computes 30ft Lightning Bolt line (5ft wide)', () => {
    const line: VTTAoeTemplate = {
      id: 'aoe-4',
      shape: 'line',
      size_ft: 30, // 6 cells long, 1 cell wide
      origin_x: 1 * CELL,
      origin_y: 3.5 * CELL,
      angle_deg: 0,
      color: '#a855f7',
    };
    const tokens = [
      makeToken('on-line-near', 2, 3, 1), // center y = 3.5*CELL -> localY = 0
      makeToken('on-line-far', 6, 3, 1), // localX = 5.5 cells <= 6
      makeToken('off-line', 3, 4, 1), // localY = 1 cell > 0.5
    ];

    expect(getAoeAffectedTokenIds(line, tokens, CELL)).toEqual(['on-line-near', 'on-line-far']);
    expect(isPointInAoe(3 * CELL, 3.5 * CELL, line, CELL)).toBe(true);
  });

  it('unions affected tokens across multiple templates and formats SVG polylines', () => {
    const t1: VTTAoeTemplate = {
      id: 'a',
      shape: 'sphere',
      size_ft: 10,
      origin_x: 1 * CELL,
      origin_y: 1 * CELL,
      angle_deg: 0,
      color: '#f97316',
    };
    const t2: VTTAoeTemplate = {
      id: 'b',
      shape: 'sphere',
      size_ft: 10,
      origin_x: 10 * CELL,
      origin_y: 10 * CELL,
      angle_deg: 0,
      color: '#22c55e',
    };
    const tokens = [makeToken('t1', 1, 1), makeToken('t2', 10, 10), makeToken('t3', 5, 5)];
    const affected = getAllAffectedTokenIds([t1, t2], tokens, CELL);
    expect(Array.from(affected).sort()).toEqual(['t1', 't2']);

    expect(buildPolylinePoints([{ x: 10.24, y: 20.76 }, { x: 30, y: 40 }])).toBe('10.2,20.8 30,40');
  });
});
