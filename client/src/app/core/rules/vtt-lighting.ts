import { VTTLightSource, VTTToken, VTTWall } from '../models/vtt.model';

export interface Point2D {
  x: number;
  y: number;
}

export interface Segment2D {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const FT_PER_CELL = 5;
const RAY_EPS = 0.00015;

/** Filters walls to opaque, light-blocking segments (open doors do not block light). */
export function getOpaqueSegments(walls: ReadonlyArray<VTTWall>): Segment2D[] {
  const result: Segment2D[] = [];
  for (let i = 0; i < walls.length; i++) {
    const w = walls[i];
    if (!w.blocks_light) continue;
    if (w.is_door && w.is_open) continue;
    result.push({ x1: w.x1, y1: w.y1, x2: w.x2, y2: w.y2 });
  }
  return result;
}

/**
 * Ray-segment intersection: ray origin (ox, oy) + t*(dx, dy) with t >= 0
 * against segment (x1, y1) + u*(x2 - x1, y2 - y1) with u in [0, 1].
 * Returns distance t along unit direction (dx, dy), or null if no hit.
 */
export function raySegmentIntersect(
  ox: number,
  oy: number,
  dx: number,
  dy: number,
  seg: Segment2D
): number | null {
  const sx = seg.x2 - seg.x1;
  const sy = seg.y2 - seg.y1;
  const denom = dx * sy - dy * sx;
  if (Math.abs(denom) < 1e-9) return null;

  const qpx = seg.x1 - ox;
  const qpy = seg.y1 - oy;
  const t = (qpx * sy - qpy * sx) / denom;
  const u = (qpx * dy - qpy * dx) / denom;
  if (t >= 0 && u >= -1e-6 && u <= 1 + 1e-6) {
    return t;
  }
  return null;
}

/** Exact segment-vs-segment intersection test (strictly excluding shared endpoints). */
export function segmentsIntersect(a: Point2D, b: Point2D, seg: Segment2D): boolean {
  const rx = b.x - a.x;
  const ry = b.y - a.y;
  const sx = seg.x2 - seg.x1;
  const sy = seg.y2 - seg.y1;
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) < 1e-9) return false;

  const qpx = seg.x1 - a.x;
  const qpy = seg.y1 - a.y;
  const t = (qpx * sy - qpy * sx) / denom;
  const u = (qpx * ry - qpy * rx) / denom;
  return t > 1e-4 && t < 1 - 1e-4 && u >= -1e-6 && u <= 1 + 1e-6;
}

/**
 * Computes a 2D visibility polygon from `origin` clipped to `maxRadiusPx` and map bounds.
 * Casts ±ε rays toward every wall endpoint within the bounding box plus 16 compass rays
 * for smooth circular fallback when few walls are nearby.
 */
export function computeVisibilityPolygon(
  origin: Point2D,
  maxRadiusPx: number,
  walls: ReadonlyArray<VTTWall>,
  mapWidthPx: number,
  mapHeightPx: number
): Point2D[] {
  const r = Math.max(1, maxRadiusPx);
  const minX = Math.max(0, origin.x - r);
  const maxX = Math.min(Math.max(1, mapWidthPx), origin.x + r);
  const minY = Math.max(0, origin.y - r);
  const maxY = Math.min(Math.max(1, mapHeightPx), origin.y + r);

  // Spatial AABB culling on opaque segments
  const candidates: Segment2D[] = [
    { x1: minX, y1: minY, x2: maxX, y2: minY },
    { x1: maxX, y1: minY, x2: maxX, y2: maxY },
    { x1: maxX, y1: maxY, x2: minX, y2: maxY },
    { x1: minX, y1: maxY, x2: minX, y2: minY },
  ];

  const opaque = getOpaqueSegments(walls);
  for (let i = 0; i < opaque.length; i++) {
    const s = opaque[i];
    const segMinX = Math.min(s.x1, s.x2);
    const segMaxX = Math.max(s.x1, s.x2);
    const segMinY = Math.min(s.y1, s.y2);
    const segMaxY = Math.max(s.y1, s.y2);
    if (segMaxX < minX || segMinX > maxX || segMaxY < minY || segMinY > maxY) {
      continue;
    }
    candidates.push(s);
  }

  const angles: number[] = [];
  // 16 uniform compass rays guarantee smooth bounds even with 0 walls
  for (let i = 0; i < 16; i++) {
    angles.push(-Math.PI + (i * 2 * Math.PI) / 16);
  }

  const seenVerts = new Set<string>();
  for (let i = 0; i < candidates.length; i++) {
    const s = candidates[i];
    const verts: Array<[number, number]> = [
      [s.x1, s.y1],
      [s.x2, s.y2],
    ];
    for (const [vx, vy] of verts) {
      const key = `${Math.round(vx * 2)},${Math.round(vy * 2)}`;
      if (seenVerts.has(key)) continue;
      seenVerts.add(key);
      const base = Math.atan2(vy - origin.y, vx - origin.x);
      angles.push(base - RAY_EPS, base, base + RAY_EPS);
    }
  }

  const hits: Array<{ angle: number; x: number; y: number }> = [];
  for (let i = 0; i < angles.length; i++) {
    const rawAngle = angles[i];
    const dx = Math.cos(rawAngle);
    const dy = Math.sin(rawAngle);
    let bestT = r;
    for (let j = 0; j < candidates.length; j++) {
      const t = raySegmentIntersect(origin.x, origin.y, dx, dy, candidates[j]);
      if (t !== null && t < bestT) {
        bestT = t;
      }
    }
    const normAngle = Math.atan2(dy, dx);
    hits.push({
      angle: normAngle,
      x: origin.x + dx * bestT,
      y: origin.y + dy * bestT,
    });
  }

  hits.sort((a, b) => a.angle - b.angle);
  return hits.map((h) => ({ x: h.x, y: h.y }));
}

/** Returns true if an unobstructed straight line-of-sight exists between `a` and `b`. */
export function hasLineOfSight(a: Point2D, b: Point2D, walls: ReadonlyArray<VTTWall>): boolean {
  const opaque = getOpaqueSegments(walls);
  for (let i = 0; i < opaque.length; i++) {
    if (segmentsIntersect(a, b, opaque[i])) {
      return false;
    }
  }
  return true;
}

/** Returns center pixel point of a token (supporting multi-cell Large/Huge tokens). */
export function tokenCenterPx(token: VTTToken, cellSize: number): Point2D {
  const safeCell = Math.max(1, cellSize || 50);
  const scale = Math.max(1, Math.floor(token.size || 1));
  return {
    x: token.x + (scale * safeCell) / 2,
    y: token.y + (scale * safeCell) / 2,
  };
}

/**
 * Determines whether `target` token is visible to player observers when Dynamic Lighting is enabled.
 * Player tokens are always visible to the party; enemy tokens require unobstructed LOS from at least
 * one player observer within their effective vision/darkvision radius OR illuminated by an active light
 * source that the observer can see.
 */
export function isTokenVisibleUnderLighting(
  target: VTTToken,
  allTokens: ReadonlyArray<VTTToken>,
  walls: ReadonlyArray<VTTWall>,
  lights: ReadonlyArray<VTTLightSource>,
  cellSize: number,
  globalDarkness: boolean
): boolean {
  if (!target.is_enemy) return true;
  if (target.is_hidden) return false;

  const safeCell = Math.max(1, cellSize || 50);
  const pxPerFt = safeCell / FT_PER_CELL;
  const targetPt = tokenCenterPx(target, safeCell);

  const observers = allTokens.filter((t) => !t.is_enemy && !t.is_hidden);
  if (observers.length === 0) {
    return !globalDarkness && getOpaqueSegments(walls).length === 0;
  }

  // Collect all active light sources (static map lights + token-carried lights)
  const activeLights: Array<{ x: number; y: number; radiusPx: number }> = [];
  for (const lt of lights) {
    const maxFt = Math.max(lt.bright_ft || 0, lt.dim_ft || 0);
    if (maxFt > 0) {
      activeLights.push({ x: lt.x, y: lt.y, radiusPx: maxFt * pxPerFt });
    }
  }
  for (const tok of allTokens) {
    if (tok.is_hidden) continue;
    const maxFt = Math.max(tok.light_bright_ft || 0, tok.light_dim_ft || 0);
    if (maxFt > 0) {
      const c = tokenCenterPx(tok, safeCell);
      activeLights.push({ x: c.x, y: c.y, radiusPx: maxFt * pxPerFt });
    }
  }

  const targetIlluminated =
    !globalDarkness ||
    activeLights.some(
      (lt) =>
        Math.hypot(targetPt.x - lt.x, targetPt.y - lt.y) <= lt.radiusPx + safeCell * 0.5 &&
        hasLineOfSight({ x: lt.x, y: lt.y }, targetPt, walls)
    );

  for (const obs of observers) {
    const obsPt = tokenCenterPx(obs, safeCell);
    const distPx = Math.hypot(targetPt.x - obsPt.x, targetPt.y - obsPt.y);
    const visionFt = obs.vision_ft ?? 60;
    const visionPx = visionFt * pxPerFt;
    const darkvisionPx = (obs.darkvision_ft ?? 0) * pxPerFt;
    const ownLightPx = Math.max(obs.light_bright_ft ?? 0, obs.light_dim_ft ?? 0) * pxPerFt;
    // Unrestricted normal vision (>= 60ft) sees illuminated targets along clear LOS (e.g. Daylight 120ft);
    // explicit shorter vision_ft caps reach cleanly.
    const litSightPx = visionFt >= 60 ? Infinity : Math.max(visionPx, darkvisionPx, ownLightPx);

    if (!hasLineOfSight(obsPt, targetPt, walls)) {
      continue;
    }

    // In darkness: visible if within observer's Darkvision OR target is lit & within observer sight
    if (globalDarkness) {
      if (darkvisionPx > 0 && distPx <= darkvisionPx + safeCell * 0.5) {
        return true;
      }
      if (targetIlluminated && distPx <= litSightPx + safeCell * 0.5) {
        return true;
      }
    } else if (distPx <= litSightPx + safeCell * 0.5) {
      return true;
    }
  }

  return false;
}

/**
 * Extracts maximum dark/special sight radius (ft) from character senses string/array
 * (e.g. 'Darkvision 60 ft.', "Devil's Sight", 'Truesight 120 ft.', 'Blindsight 30 ft.').
 */
export function extractDarkvisionFromSenses(senses: unknown): number {
  const text = Array.isArray(senses) ? senses.join(' ') : String(senses || '');
  if (!text.trim()) return 0;

  let best = 0;
  const namedRangeRe = /(?:darkvision|truesight|blindsight)\s*(\d+)/gi;
  let match: RegExpExecArray | null;
  while ((match = namedRangeRe.exec(text)) !== null) {
    const val = parseInt(match[1], 10);
    if (Number.isFinite(val) && val > best) {
      best = val;
    }
  }
  if (/devil['’]?s\s+sight/i.test(text)) {
    const devilMatch = /devil['’]?s\s+sight\s*(\d+)/i.exec(text);
    const val = devilMatch ? parseInt(devilMatch[1], 10) : 120;
    if (Number.isFinite(val) && val > best) {
      best = val;
    }
  }
  return Math.max(0, Math.min(300, best));
}
