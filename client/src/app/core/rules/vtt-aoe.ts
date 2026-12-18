import { VTTAnnotationPoint, VTTAoeTemplate, VTTToken } from '../models/vtt.model';

/** Standard D&D 5e / 5.5e (2024) tactical square scale: 5 ft per grid cell. */
export const VTT_FT_PER_CELL = 5;

/**
 * 5e / 5.5e PHB Cone rule: width at any distance d from the point of origin equals d.
 * Therefore half-width = d / 2 => tan(halfAngle) = 0.5 (~26.565 deg, ~53.13 deg aperture).
 */
const CONE_HALF_TAN = 0.5;

export interface AoeSvgGeometry {
  kind: 'circle' | 'polygon';
  cx?: number;
  cy?: number;
  r?: number;
  points?: string;
  labelX: number;
  labelY: number;
}

function degToRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * Tests whether a single point (px, py) in VTT pixel coordinates lies inside the AoE template.
 * Uses Euclidean distance & standard 5e/5.5e PHB geometry for Sphere, Cone, Cube, and Line.
 */
export function isPointInAoe(
  px: number,
  py: number,
  template: VTTAoeTemplate,
  cellSize: number
): boolean {
  const safeCell = Math.max(1, cellSize || 50);
  const sizePx = (Math.max(5, template.size_ft || 5) / VTT_FT_PER_CELL) * safeCell;
  const dx = px - template.origin_x;
  const dy = py - template.origin_y;
  const eps = 1e-4;

  if (template.shape === 'sphere') {
    return Math.hypot(dx, dy) <= sizePx + eps;
  }

  // Rotate vector into template-local frame where +X points along angle_deg
  const rad = degToRad(template.angle_deg || 0);
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const localX = dx * cos + dy * sin;
  const localY = -dx * sin + dy * cos;

  if (template.shape === 'cone') {
    // Matches the flat-base 5e/5.5e triangle (width == distance at every point along localX)
    if (localX < -eps || localX > sizePx + eps) return false;
    return Math.abs(localY) <= localX * CONE_HALF_TAN + eps;
  }

  if (template.shape === 'cube') {
    // Anchored on the center of one face at origin, extending forward along +X by sizePx
    const half = sizePx / 2;
    return localX >= -eps && localX <= sizePx + eps && Math.abs(localY) <= half + eps;
  }

  // 'line': 5ft wide (1 cell) rectangle extending forward along +X by sizePx
  const halfWidth = safeCell / 2;
  return localX >= -eps && localX <= sizePx + eps && Math.abs(localY) <= halfWidth + eps;
}

/**
 * Returns true if any occupied grid cell center of `token` lies inside `template`.
 * Supports Medium (1x1), Large (2x2), Huge (3x3), and Gargantuan (4x4) tokens.
 */
export function isTokenAffectedByAoe(
  token: VTTToken,
  template: VTTAoeTemplate,
  cellSize: number
): boolean {
  const safeCell = Math.max(1, cellSize || 50);
  const scale = Math.max(1, Math.floor(token.size || 1));
  for (let row = 0; row < scale; row++) {
    for (let col = 0; col < scale; col++) {
      const cx = token.x + (col + 0.5) * safeCell;
      const cy = token.y + (row + 0.5) * safeCell;
      if (isPointInAoe(cx, cy, template, safeCell)) {
        return true;
      }
    }
  }
  return false;
}

/** Returns IDs of all tokens affected by a single AoE template. */
export function getAoeAffectedTokenIds(
  template: VTTAoeTemplate,
  tokens: ReadonlyArray<VTTToken>,
  cellSize: number
): string[] {
  const affected: string[] = [];
  for (const token of tokens) {
    if (isTokenAffectedByAoe(token, template, cellSize)) {
      affected.push(token.id);
    }
  }
  return affected;
}

/** Returns the union of token IDs affected by any active AoE template. */
export function getAllAffectedTokenIds(
  templates: ReadonlyArray<VTTAoeTemplate>,
  tokens: ReadonlyArray<VTTToken>,
  cellSize: number
): Set<string> {
  const result = new Set<string>();
  for (const tpl of templates) {
    for (const token of tokens) {
      if (!result.has(token.id) && isTokenAffectedByAoe(token, tpl, cellSize)) {
        result.add(token.id);
      }
    }
  }
  return result;
}

/** Computes SVG shape primitives and label anchor for rendering an AoE template. */
export function buildAoeSvgGeometry(template: VTTAoeTemplate, cellSize: number): AoeSvgGeometry {
  const safeCell = Math.max(1, cellSize || 50);
  const sizePx = (Math.max(5, template.size_ft || 5) / VTT_FT_PER_CELL) * safeCell;
  const ox = template.origin_x;
  const oy = template.origin_y;

  if (template.shape === 'sphere') {
    return {
      kind: 'circle',
      cx: ox,
      cy: oy,
      r: sizePx,
      labelX: ox,
      labelY: oy,
    };
  }

  const rad = degToRad(template.angle_deg || 0);
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const toWorld = (lx: number, ly: number): [number, number] => [
    Math.round((ox + lx * cos - ly * sin) * 10) / 10,
    Math.round((oy + lx * sin + ly * cos) * 10) / 10,
  ];

  let localPts: Array<[number, number]>;
  let labelLocal: [number, number];

  if (template.shape === 'cone') {
    const halfBase = sizePx * CONE_HALF_TAN;
    localPts = [
      [0, 0],
      [sizePx, -halfBase],
      [sizePx, halfBase],
    ];
    labelLocal = [sizePx * 0.62, 0];
  } else if (template.shape === 'cube') {
    const half = sizePx / 2;
    localPts = [
      [0, -half],
      [sizePx, -half],
      [sizePx, half],
      [0, half],
    ];
    labelLocal = [sizePx * 0.5, 0];
  } else {
    // 'line': 5ft wide (1 cell)
    const halfW = safeCell / 2;
    localPts = [
      [0, -halfW],
      [sizePx, -halfW],
      [sizePx, halfW],
      [0, halfW],
    ];
    labelLocal = [sizePx * 0.5, 0];
  }

  const worldPts = localPts.map(([lx, ly]) => toWorld(lx, ly));
  const [labelX, labelY] = toWorld(labelLocal[0], labelLocal[1]);

  return {
    kind: 'polygon',
    points: worldPts.map(([x, y]) => `${x},${y}`).join(' '),
    labelX,
    labelY,
  };
}

/** Converts annotation points into an SVG polyline `points` string. */
export function buildPolylinePoints(points: ReadonlyArray<VTTAnnotationPoint>): string {
  return points.map((p) => `${Math.round(p.x * 10) / 10},${Math.round(p.y * 10) / 10}`).join(' ');
}
