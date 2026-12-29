import { InitiativeCombatant } from '../../../core/models/initiative.model';
import { VTTAnnotation, VTTToken } from '../../../core/models/vtt.model';
import { extractDarkvisionFromSenses } from '../../../core/rules/vtt-lighting';

/** Builds a new VTT token for a combatant with collision-safe naming/ID and grid slot placement. */
export function buildCombatantToken(
  combatant: InitiativeCombatant,
  existingTokens: VTTToken[],
  grid: { width?: number; height?: number; cell_size?: number } | undefined,
  spawnEnemiesHidden: boolean,
  centerCell?: { col: number; row: number }
): VTTToken | null {
  const existingIds = new Set(existingTokens.map((t) => t.id));
  const alreadyExists = existingIds.has(combatant.id);
  if (alreadyExists && combatant.is_player) {
    return null;
  }

  let tokenName = combatant.name;
  const escapedName = combatant.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const suffixRe = new RegExp(`^${escapedName}\\s*#\\d+$`, 'i');
  const existingNames = new Set(existingTokens.map((t) => t.name.toLowerCase()));
  const sameNameTokens = existingTokens.filter(
    (t) => t.name.toLowerCase() === combatant.name.toLowerCase() || suffixRe.test(t.name)
  );
  if (sameNameTokens.length > 0 && !/(\s+\d+|\s*#\d+)$/.test(combatant.name)) {
    let nameSuffix = sameNameTokens.length + 1;
    while (existingNames.has(`${combatant.name.toLowerCase()} #${nameSuffix}`)) {
      nameSuffix++;
    }
    tokenName = `${combatant.name} #${nameSuffix}`;
  }

  let tokenId = combatant.id;
  if (alreadyExists) {
    let idSuffix = Math.max(2, sameNameTokens.length + 1);
    while (existingIds.has(`${combatant.id}_${idSuffix}`)) {
      idSuffix++;
    }
    tokenId = `${combatant.id}_${idSuffix}`;
  }
  const cellSize = grid?.cell_size || 50;
  const gridCols = grid?.width || 30;
  const gridRows = grid?.height || 30;
  const creatureCells = parseCreatureSize(
    combatant.size || (combatant as InitiativeCombatant & { creature_size?: unknown }).creature_size
  );

  let col: number;
  let row: number;
  if (centerCell) {
    const occupied = new Set(
      existingTokens.map((t) => `${Math.round(t.x / cellSize)},${Math.round(t.y / cellSize)}`)
    );
    const maxCol = Math.max(0, gridCols - creatureCells);
    const maxRow = Math.max(0, gridRows - creatureCells);
    const baseCol = Math.max(0, Math.min(maxCol, Math.round(centerCell.col)));
    const baseRow = Math.max(0, Math.min(maxRow, Math.round(centerCell.row)));
    col = baseCol;
    row = baseRow;
    let found = false;
    for (let radius = 0; radius <= Math.max(gridCols, gridRows) && !found; radius++) {
      for (let dr = -radius; dr <= radius && !found; dr++) {
        for (let dc = -radius; dc <= radius && !found; dc++) {
          if (Math.max(Math.abs(dc), Math.abs(dr)) !== radius) continue;
          const cc = Math.max(0, Math.min(maxCol, baseCol + dc));
          const cr = Math.max(0, Math.min(maxRow, baseRow + dr));
          if (!occupied.has(`${cc},${cr}`)) {
            col = cc;
            row = cr;
            found = true;
          }
        }
      }
    }
  } else {
    const spanCols = Math.max(1, Math.min(8, gridCols - 2));
    const slot = existingTokens.length;
    col = 2 + (slot % spanCols);
    row = 2 + (Math.floor(slot / spanCols) % Math.max(1, gridRows - 2));
  }

  const isEnemy = !combatant.is_player;
  const extended = combatant as InitiativeCombatant & { senses?: string; creature_size?: unknown };
  const darkvisionFt = extractDarkvisionFromSenses(extended.senses);
  return {
    id: tokenId,
    name: tokenName,
    x: col * cellSize,
    y: row * cellSize,
    size: creatureCells,
    is_enemy: isEnemy,
    is_hidden: isEnemy && spawnEnemiesHidden,
    hp: combatant.hp,
    max_hp: combatant.max_hp,
    image_url: combatant.portrait || '',
    vision_ft: 60,
    darkvision_ft: darkvisionFt,
    light_bright_ft: 0,
    light_dim_ft: 0,
  };
}

/** Parses a D&D creature size value (numeric multiplier or string label) into grid cell span (1-6). */
export function parseCreatureSize(rawSize: unknown): number {
  if (typeof rawSize === 'number' && rawSize >= 1) {
    return Math.min(6, Math.floor(rawSize));
  }
  if (typeof rawSize === 'string') {
    const lower = rawSize.toLowerCase().trim();
    if (lower.includes('gargantuan')) return 4;
    if (lower.includes('huge')) return 3;
    if (lower.includes('large')) return 2;
  }
  return 1;
}

/** Returns valid token cell scale (>= 1). */
export function getTokenScale(token: VTTToken): number {
  const s = Number(token?.size);
  return Number.isFinite(s) && s >= 1 ? s : 1;
}

/** Pixel width/height occupied by a token on the VTT grid. */
export function getTokenDimension(token: VTTToken, cellSize: number): number {
  return (cellSize || 50) * getTokenScale(token);
}

/** Inner avatar pixel width/height for a VTT token. */
export function getTokenInnerDimension(token: VTTToken, cellSize: number): number {
  const dim = getTokenDimension(token, cellSize);
  return Math.max(30, dim - 10);
}

/** Initials font size proportional to token cell span. */
export function getTokenFontSize(token: VTTToken): number {
  const scale = getTokenScale(token);
  return Math.max(16, 14 * scale);
}

/** Resolves current/max HP for a token from live combatants first, then token snapshot fields. */
export function getTokenHp(
  token: VTTToken,
  combatants: InitiativeCombatant[]
): { hp: number; max_hp: number } | null {
  const exact = combatants.find((c) => c.id === token.id);
  if (exact && exact.max_hp) {
    return { hp: exact.hp, max_hp: exact.max_hp };
  }
  if (!token.is_enemy && token.name) {
    const lower = token.name.toLowerCase();
    const byName = combatants.find(
      (c) => c.name.toLowerCase() === lower && c.max_hp
    );
    if (byName) {
      return { hp: byName.hp, max_hp: byName.max_hp };
    }
  }
  if (token.max_hp && token.hp !== undefined) {
    return { hp: token.hp, max_hp: token.max_hp };
  }
  return null;
}

/** Clamped 0-100 HP bar percentage. */
export function getHpPercent(hpInfo: { hp: number; max_hp: number }): number {
  if (!hpInfo.max_hp || hpInfo.max_hp <= 0) return 0;
  return Math.max(0, Math.min(100, (hpInfo.hp / hpInfo.max_hp) * 100));
}

/** 5e grid Chebyshev distance in grid cells and 5-foot increments. */
export function calculateGridDistanceFeet(
  c1: number,
  r1: number,
  c2: number,
  r2: number
): { cells: number; feet: number } {
  const cells = Math.max(Math.abs(c2 - c1), Math.abs(r2 - r1));
  return { cells, feet: cells * 5 };
}

/** Clamps VTT canvas zoom to [0.5, 2.5] rounded to two decimal places. */
export function clampZoomLevel(level: number): number {
  return Math.max(0.5, Math.min(2.5, Math.round(level * 100) / 100));
}

/** Snaps pixel coordinates to the nearest grid cell clamped inside board boundaries. */
export function snapTokenPosition(
  scaledX: number,
  scaledY: number,
  tokenCells: number,
  cellSize: number,
  gridCols: number,
  gridRows: number
): { x: number; y: number } {
  const maxX = Math.max(0, (gridCols - tokenCells) * cellSize);
  const maxY = Math.max(0, (gridRows - tokenCells) * cellSize);
  const rawSnappedX = Math.round(scaledX / cellSize) * cellSize;
  const rawSnappedY = Math.round(scaledY / cellSize) * cellSize;
  return {
    x: Math.max(0, Math.min(rawSnappedX, maxX)),
    y: Math.max(0, Math.min(rawSnappedY, maxY)),
  };
}

/** Computes snapped, grid-clamped positions when shifting a selected group of tokens by (deltaX, deltaY). */
export function computeGroupDeltaMoves(
  tokens: ReadonlyArray<VTTToken>,
  deltaX: number,
  deltaY: number,
  grid: { width?: number; height?: number; cell_size?: number } | undefined
): Array<{ token_id: string; x: number; y: number }> {
  const cellSize = grid?.cell_size || 50;
  const gridCols = grid?.width || 30;
  const gridRows = grid?.height || 30;
  return tokens.map((tok) => {
    const snapped = snapTokenPosition(
      tok.x + deltaX,
      tok.y + deltaY,
      getTokenScale(tok),
      cellSize,
      gridCols,
      gridRows
    );
    return { token_id: tok.id, x: snapped.x, y: snapped.y };
  });
}

/** Arranges a group of tokens in a compact grid formation centered on `anchorCell` within board bounds. */
export function computeFormationMoves(
  tokens: ReadonlyArray<VTTToken>,
  anchorCell: { col: number; row: number },
  grid: { width?: number; height?: number; cell_size?: number } | undefined
): Array<{ token_id: string; x: number; y: number }> {
  if (!tokens.length) return [];
  const cellSize = grid?.cell_size || 50;
  const gridCols = grid?.width || 30;
  const gridRows = grid?.height || 30;
  const cols = Math.max(1, Math.ceil(Math.sqrt(tokens.length)));
  const rows = Math.max(1, Math.ceil(tokens.length / cols));
  const stepCells = Math.max(1, ...tokens.map((t) => Math.min(2, getTokenScale(t))));
  const startCol = anchorCell.col - Math.floor(((cols - 1) * stepCells) / 2);
  const startRow = anchorCell.row - Math.floor(((rows - 1) * stepCells) / 2);

  return tokens.map((tok, index) => {
    const c = index % cols;
    const r = Math.floor(index / cols);
    const targetCol = startCol + c * stepCells;
    const targetRow = startRow + r * stepCells;
    const snapped = snapTokenPosition(
      targetCol * cellSize,
      targetRow * cellSize,
      getTokenScale(tok),
      cellSize,
      gridCols,
      gridRows
    );
    return { token_id: tok.id, x: snapped.x, y: snapped.y };
  });
}

/** Converts client pointer coordinates to clamped grid cell indices [0..gridW-1, 0..gridH-1]. */
export function getClampedCellCoordsFromClient(
  clientX: number,
  clientY: number,
  rect: Pick<DOMRect, 'left' | 'top'>,
  scale: number,
  cellSize: number,
  gridW: number,
  gridH: number
): { cx: number; cy: number } {
  const safeScale = scale || 1;
  const localX = (clientX - rect.left) / safeScale;
  const localY = (clientY - rect.top) / safeScale;
  return {
    cx: Math.max(0, Math.min(gridW - 1, Math.floor(localX / cellSize))),
    cy: Math.max(0, Math.min(gridH - 1, Math.floor(localY / cellSize))),
  };
}

/** Converts client pointer coordinates to unclamped grid cell indices for brush radius checks. */
export function getRawCellCoordsFromClient(
  clientX: number,
  clientY: number,
  rect: Pick<DOMRect, 'left' | 'top'>,
  scale: number,
  cellSize: number
): { cx: number; cy: number } {
  const safeScale = scale || 1;
  const localX = (clientX - rect.left) / safeScale;
  const localY = (clientY - rect.top) / safeScale;
  return {
    cx: Math.floor(localX / cellSize),
    cy: Math.floor(localY / cellSize),
  };
}

/** Converts client pointer coordinates to stage pixels clamped to [0..canvasW, 0..canvasH] (0.1px precision). */
export function getStagePointFromClient(
  clientX: number,
  clientY: number,
  rect: Pick<DOMRect, 'left' | 'top'>,
  scale: number,
  canvasW: number,
  canvasH: number
): { x: number; y: number } {
  const safeScale = scale || 1;
  const x = Math.max(0, Math.min(canvasW, (clientX - rect.left) / safeScale));
  const y = Math.max(0, Math.min(canvasH, (clientY - rect.top) / safeScale));
  return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
}

/** Checks whether a map URL points to an auth-protected campaign asset endpoint. */
export function isProtectedAssetUrl(url: string): boolean {
  return /\/api\/v1\/campaigns\/[^/]+\/assets\//.test(url);
}

/** Rewrites relative `/api/v1/...` asset URLs against configured `environment.apiBaseUrl`. */
export function resolveAssetRequestUrl(url: string, apiBaseUrl: string): string {
  if (url.startsWith('/api/v1/') && apiBaseUrl !== '/api/v1') {
    return `${apiBaseUrl}${url.slice('/api/v1'.length)}`;
  }
  return url;
}

/** Rejects unsafe CSS `url(...)` values while allowing safe http/https/blob/local asset paths. */
export function isSafeCssImageUrl(url: string): boolean {
  if (/[\n\r"\\()]/.test(url)) return false;
  if (url.startsWith('/') || url.startsWith('assets/')) return true;
  try {
    const parsed = new URL(url, 'http://localhost');
    return ['http:', 'https:', 'blob:'].includes(parsed.protocol);
  } catch {
    return false;
  }
}

/** Reads a CSS custom property value from `document.documentElement`, returning `fallback` when absent. */
export function getThemeColor(varName: string, fallback: string): string {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return fallback;
  }
  const raw = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
  return raw || fallback;
}

/** Converts a 6-digit hex color string into `rgba(r, g, b, alpha)`, falling back cleanly on malformed inputs. */
export function hexToRgba(hexColor: string, alpha: number, fallback: string): string {
  const clean = hexColor.replace('#', '').trim();
  if (clean.length !== 6) return fallback;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if ([r, g, b].some((n) => Number.isNaN(n))) return fallback;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** Shortest Euclidean distance from point `(px, py)` to line segment `(x1, y1)-(x2, y2)`. */
export function distancePointToSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 0.0001) {
    return Math.hypot(px - x1, py - y1);
  }
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/**
 * Finds the top-most erasable freehand annotation whose polyline passes within
 * `tolerancePx` of `point`. Enforces DM-all / Player-own RBAC filtering.
 */
export function findHitAnnotationId(
  point: { x: number; y: number },
  annotations: ReadonlyArray<VTTAnnotation>,
  opts: {
    role: 'dm' | 'player';
    currentUserId: string | null;
    tolerancePx?: number;
    excludeIds?: ReadonlySet<string>;
  }
): string | null {
  const baseTolerance = opts.tolerancePx ?? 12;
  for (let i = annotations.length - 1; i >= 0; i--) {
    const ann = annotations[i];
    if (!ann?.id || opts.excludeIds?.has(ann.id) || !Array.isArray(ann.points) || ann.points.length === 0) {
      continue;
    }
    if (opts.role !== 'dm' && (!opts.currentUserId || ann.author_id !== opts.currentUserId)) {
      continue;
    }
    const threshold = Math.max(baseTolerance, (ann.stroke_width || 3) * 2.5);
    if (ann.points.length === 1) {
      if (Math.hypot(point.x - ann.points[0].x, point.y - ann.points[0].y) <= threshold) {
        return ann.id;
      }
      continue;
    }
    for (let j = 0; j < ann.points.length - 1; j++) {
      const a = ann.points[j];
      const b = ann.points[j + 1];
      if (distancePointToSegment(point.x, point.y, a.x, a.y, b.x, b.y) <= threshold) {
        return ann.id;
      }
    }
  }
  return null;
}
