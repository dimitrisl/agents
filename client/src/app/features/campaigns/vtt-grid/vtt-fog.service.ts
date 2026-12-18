import { ElementRef, Injectable, inject } from '@angular/core';
import { WebSocketService } from '../../../core/services/websocket.service';
import { VttScenePrepService } from './vtt-scene-prep.service';
import {
  getClampedCellCoordsFromClient,
  getRawCellCoordsFromClient,
  getThemeColor,
  hexToRgba,
} from './vtt-grid-geometry.utils';

export type VttFogBrushMode = 'reveal' | 'hide' | 'rect_reveal' | 'rect_hide' | null;

/** Component-scoped Fog of War state, HTML5 canvas punch-out renderer, and pointer brush/rect handler. */
@Injectable()
export class VttFogService {
  private readonly wsService = inject(WebSocketService);
  private readonly scenePrep = inject(VttScenePrepService);

  fogBrushMode: VttFogBrushMode = null;
  fogBrushSize = 1; // 1 or 3
  isPaintingFog = false;
  readonly paintedFogCells = new Set<string>();
  rectStartCol: number | null = null;
  rectStartRow: number | null = null;
  rectCurrentCol: number | null = null;
  rectCurrentRow: number | null = null;
  cachedCanvasRect: DOMRect | null = null;

  // Effect diff cache to prevent redundant canvas redraws on token/HP updates
  lastFogEnabled?: boolean;
  lastFogRevealed?: number[];
  lastFogRevealedSet?: Set<number>;
  lastGridWidth?: number;
  lastGridHeight?: number;
  lastGridCellSize?: number;

  resetContext(): void {
    this.fogBrushMode = null;
    this.isPaintingFog = false;
    this.paintedFogCells.clear();
    this.rectStartCol = null;
    this.rectStartRow = null;
    this.rectCurrentCol = null;
    this.rectCurrentRow = null;
    this.cachedCanvasRect = null;
    this.lastFogEnabled = undefined;
    this.lastFogRevealed = undefined;
    this.lastFogRevealedSet = undefined;
    this.lastGridWidth = undefined;
    this.lastGridHeight = undefined;
    this.lastGridCellSize = undefined;
  }

  hasFogRevealedChanged(current?: number[]): boolean {
    if (!current && !this.lastFogRevealed) return false;
    if (!current || !this.lastFogRevealed) return true;
    if (current === this.lastFogRevealed) return false;
    if (current.length !== this.lastFogRevealed.length) return true;

    const last = this.lastFogRevealed;
    const len = current.length;
    let match = true;
    for (let i = 0; i < len; i++) {
      if (current[i] !== last[i]) {
        match = false;
        break;
      }
    }
    if (match) return false;

    const lastSet = this.lastFogRevealedSet || new Set(last);
    for (let i = 0; i < len; i++) {
      if (!lastSet.has(current[i])) {
        return true;
      }
    }
    return false;
  }

  toggleFog(role: 'dm' | 'player'): void {
    if (role !== 'dm') return;
    const current = !!this.scenePrep.displayState()?.fog?.enabled;
    if (this.scenePrep.prepScene()) {
      this.scenePrep.prepScene.update((ps) =>
        ps ? { ...ps, fog: { enabled: !current, revealed: ps.fog?.revealed || [] } } : ps
      );
      return;
    }
    this.wsService.sendVttFogToggle(!current);
  }

  /** Toggles or selects fog brush mode. Returns true when a brush became active (caller clears sibling tools). */
  setFogBrush(mode: VttFogBrushMode): boolean {
    this.fogBrushMode = this.fogBrushMode === mode ? null : mode;
    this.clearRectCoords();
    return !!this.fogBrushMode;
  }

  clearRectCoords(): void {
    this.rectStartCol = null;
    this.rectStartRow = null;
    this.rectCurrentCol = null;
    this.rectCurrentRow = null;
  }

  toggleBrushSize(): void {
    this.fogBrushSize = this.fogBrushSize === 1 ? 3 : 1;
  }

  revealAllFog(role: 'dm' | 'player'): void {
    if (role !== 'dm') return;
    if (this.scenePrep.prepScene()) {
      this.scenePrep.prepScene.update((ps) => {
        if (!ps) return ps;
        const w = Math.max(1, ps.grid?.width || 30);
        const h = Math.max(1, ps.grid?.height || 30);
        return {
          ...ps,
          fog: { enabled: ps.fog?.enabled ?? true, revealed: Array.from({ length: w * h }, (_, i) => i) },
        };
      });
      return;
    }
    this.wsService.sendVttFogRevealAll();
  }

  hideAllFog(role: 'dm' | 'player'): void {
    if (role !== 'dm') return;
    if (this.scenePrep.prepScene()) {
      this.scenePrep.prepScene.update((ps) =>
        ps ? { ...ps, fog: { enabled: ps.fog?.enabled ?? true, revealed: [] } } : ps
      );
      return;
    }
    this.wsService.sendVttFogHideAll();
  }

  renderFogCanvas(canvas: HTMLCanvasElement | undefined, role: 'dm' | 'player'): void {
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const state = this.scenePrep.displayState();
    const grid = state?.grid;
    const fog = state?.fog;
    const width = grid?.width || 30;
    const height = grid?.height || 30;
    const cellSize = grid?.cell_size || 50;
    const totalW = width * cellSize;
    const totalH = height * cellSize;

    ctx.clearRect(0, 0, totalW, totalH);
    if (!fog?.enabled) return;

    const deepColor = getThemeColor('--bg-deep', '#09090c');
    const cobaltColor = getThemeColor('--accent-cobalt', '#0a84ff');
    const redColor = getThemeColor('--primary-red', '#df4a55');
    const dmFogFill = hexToRgba(deepColor, 0.72, 'rgba(9, 9, 12, 0.72)');
    const revealTint = hexToRgba(cobaltColor, 0.25, 'rgba(10, 132, 255, 0.25)');
    const hideTint = hexToRgba(redColor, 0.25, 'rgba(223, 74, 85, 0.25)');
    const fogFill = role === 'dm' ? dmFogFill : deepColor;

    ctx.fillStyle = fogFill;
    ctx.fillRect(0, 0, totalW, totalH);

    const revealed = fog.revealed || [];
    for (let i = 0; i < revealed.length; i++) {
      const idx = revealed[i];
      if (idx >= 0 && idx < width * height) {
        const rx = (idx % width) * cellSize;
        const ry = Math.floor(idx / width) * cellSize;
        ctx.clearRect(rx, ry, cellSize, cellSize);
      }
    }

    if (this.isPaintingFog && this.paintedFogCells.size > 0) {
      if (this.fogBrushMode === 'reveal') {
        this.paintedFogCells.forEach((coord) => {
          const [cx, cy] = coord.split(',').map(Number);
          ctx.clearRect(cx * cellSize, cy * cellSize, cellSize, cellSize);
          ctx.fillStyle = revealTint;
          ctx.fillRect(cx * cellSize, cy * cellSize, cellSize, cellSize);
        });
      } else if (this.fogBrushMode === 'hide') {
        ctx.fillStyle = fogFill;
        this.paintedFogCells.forEach((coord) => {
          const [cx, cy] = coord.split(',').map(Number);
          ctx.fillRect(cx * cellSize, cy * cellSize, cellSize, cellSize);
        });
        ctx.fillStyle = hideTint;
        this.paintedFogCells.forEach((coord) => {
          const [cx, cy] = coord.split(',').map(Number);
          ctx.fillRect(cx * cellSize, cy * cellSize, cellSize, cellSize);
        });
      }
    }

    if (
      this.rectStartCol !== null &&
      this.rectCurrentCol !== null &&
      this.rectStartRow !== null &&
      this.rectCurrentRow !== null
    ) {
      const minCol = Math.min(this.rectStartCol, this.rectCurrentCol);
      const maxCol = Math.max(this.rectStartCol, this.rectCurrentCol);
      const minRow = Math.min(this.rectStartRow, this.rectCurrentRow);
      const maxRow = Math.max(this.rectStartRow, this.rectCurrentRow);
      const px = minCol * cellSize;
      const py = minRow * cellSize;
      const pw = (maxCol - minCol + 1) * cellSize;
      const ph = (maxRow - minRow + 1) * cellSize;

      ctx.save();
      ctx.strokeStyle = this.fogBrushMode === 'rect_reveal' ? cobaltColor : redColor;
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 4]);
      ctx.strokeRect(px, py, pw, ph);
      ctx.fillStyle = this.fogBrushMode === 'rect_reveal' ? revealTint : hideTint;
      ctx.fillRect(px, py, pw, ph);
      ctx.restore();
    }
  }

  onFogPointerDown(
    event: PointerEvent | MouseEvent,
    role: 'dm' | 'player',
    canvasRef: ElementRef<HTMLCanvasElement> | undefined,
    zoomLevel: number,
    requestRender: () => void
  ): void {
    if (role !== 'dm' || !this.fogBrushMode) return;
    event.preventDefault();
    if ('pointerId' in event && (event.target as HTMLElement)?.setPointerCapture) {
      try {
        (event.target as HTMLElement).setPointerCapture(event.pointerId);
      } catch {
        // Ignore synthetic test events without active pointer
      }
    }
    this.isPaintingFog = true;

    const canvas = canvasRef?.nativeElement;
    if (canvas) {
      this.cachedCanvasRect = canvas.getBoundingClientRect();
    }

    if (this.fogBrushMode === 'rect_reveal' || this.fogBrushMode === 'rect_hide') {
      const cell = this.getCellCoordsAtMouse(event, canvas, zoomLevel);
      if (cell) {
        this.rectStartCol = cell.cx;
        this.rectStartRow = cell.cy;
        this.rectCurrentCol = cell.cx;
        this.rectCurrentRow = cell.cy;
        requestRender();
      }
    } else {
      this.paintedFogCells.clear();
      this.addCellAtMouse(event, canvas, zoomLevel);
      requestRender();
    }
  }

  onFogPointerMove(
    event: PointerEvent | MouseEvent,
    canvas: HTMLCanvasElement | undefined,
    zoomLevel: number,
    requestRender: () => void
  ): void {
    if (!this.isPaintingFog || !this.fogBrushMode) return;
    if (this.fogBrushMode === 'rect_reveal' || this.fogBrushMode === 'rect_hide') {
      const cell = this.getCellCoordsAtMouse(event, canvas, zoomLevel);
      if (cell && (cell.cx !== this.rectCurrentCol || cell.cy !== this.rectCurrentRow)) {
        this.rectCurrentCol = cell.cx;
        this.rectCurrentRow = cell.cy;
        requestRender();
      }
    } else {
      const prevSize = this.paintedFogCells.size;
      this.addCellAtMouse(event, canvas, zoomLevel);
      if (this.paintedFogCells.size !== prevSize) {
        requestRender();
      }
    }
  }

  onFogPointerUp(event: PointerEvent | MouseEvent | undefined, requestRender: () => void): void {
    if (event && 'pointerId' in event && (event.target as HTMLElement)?.releasePointerCapture) {
      try {
        (event.target as HTMLElement).releasePointerCapture(event.pointerId);
      } catch {
        // Ignore synthetic test events without active pointer
      }
    }
    this.onFogMouseUp(requestRender);
  }

  onFogMouseUp(requestRender: () => void): void {
    if (!this.isPaintingFog || !this.fogBrushMode) return;
    this.isPaintingFog = false;
    this.cachedCanvasRect = null;

    const state = this.scenePrep.displayState();
    const gridW = state?.grid?.width || 30;
    const gridH = state?.grid?.height || 30;

    if (
      (this.fogBrushMode === 'rect_reveal' || this.fogBrushMode === 'rect_hide') &&
      this.rectStartCol !== null &&
      this.rectCurrentCol !== null &&
      this.rectStartRow !== null &&
      this.rectCurrentRow !== null
    ) {
      this.commitRectangleFog(gridW, gridH, requestRender);
      return;
    }

    if (this.paintedFogCells.size > 0) {
      this.commitBrushFog(gridW, gridH, requestRender);
    }
  }

  private commitRectangleFog(gridW: number, gridH: number, requestRender: () => void): void {
    const minCol = Math.min(this.rectStartCol!, this.rectCurrentCol!);
    const maxCol = Math.max(this.rectStartCol!, this.rectCurrentCol!);
    const minRow = Math.min(this.rectStartRow!, this.rectCurrentRow!);
    const maxRow = Math.max(this.rectStartRow!, this.rectCurrentRow!);
    const rectPayload = { x: minCol, y: minRow, w: maxCol - minCol + 1, h: maxRow - minRow + 1 };
    const isReveal = this.fogBrushMode === 'rect_reveal';
    const affectedIndices: number[] = [];
    for (let r = minRow; r <= maxRow; r++) {
      for (let c = minCol; c <= maxCol; c++) {
        if (c >= 0 && c < gridW && r >= 0 && r < gridH) {
          affectedIndices.push(r * gridW + c);
        }
      }
    }

    const isPrep = this.scenePrep.patchFogRevealed(isReveal, affectedIndices);
    this.syncLastRevealedCache();
    if (!isPrep) {
      if (isReveal) this.wsService.sendVttFogReveal(undefined, rectPayload);
      else this.wsService.sendVttFogHide(undefined, rectPayload);
    }
    this.clearRectCoords();
    requestRender();
  }

  private commitBrushFog(gridW: number, gridH: number, requestRender: () => void): void {
    const cells: number[][] = [];
    const affectedIndices: number[] = [];
    const isReveal = this.fogBrushMode === 'reveal';

    this.paintedFogCells.forEach((coord) => {
      const [x, y] = coord.split(',').map(Number);
      cells.push([x, y]);
      if (x >= 0 && x < gridW && y >= 0 && y < gridH) {
        affectedIndices.push(y * gridW + x);
      }
    });

    const isPrep = this.scenePrep.patchFogRevealed(isReveal, affectedIndices);
    this.syncLastRevealedCache();
    if (!isPrep) {
      if (isReveal) this.wsService.sendVttFogReveal(cells);
      else if (this.fogBrushMode === 'hide') this.wsService.sendVttFogHide(cells);
    }
    this.paintedFogCells.clear();
    requestRender();
  }

  private syncLastRevealedCache(): void {
    const updatedRevealed = this.scenePrep.displayState()?.fog?.revealed;
    this.lastFogRevealed = updatedRevealed ? [...updatedRevealed] : undefined;
    this.lastFogRevealedSet = updatedRevealed ? new Set(updatedRevealed) : undefined;
  }

  private getCellCoordsAtMouse(
    event: MouseEvent,
    canvas: HTMLCanvasElement | undefined,
    zoomLevel: number
  ): { cx: number; cy: number } | null {
    if (!canvas) return null;
    const rect = this.cachedCanvasRect || canvas.getBoundingClientRect();
    const grid = this.scenePrep.displayState()?.grid;
    return getClampedCellCoordsFromClient(
      event.clientX,
      event.clientY,
      rect,
      zoomLevel,
      grid?.cell_size || 50,
      grid?.width || 30,
      grid?.height || 30
    );
  }

  private addCellAtMouse(
    event: MouseEvent,
    canvas: HTMLCanvasElement | undefined,
    zoomLevel: number
  ): void {
    if (!canvas) return;
    const rect = this.cachedCanvasRect || canvas.getBoundingClientRect();
    const grid = this.scenePrep.displayState()?.grid;
    const gridW = grid?.width || 30;
    const gridH = grid?.height || 30;
    const { cx, cy } = getRawCellCoordsFromClient(
      event.clientX,
      event.clientY,
      rect,
      zoomLevel,
      grid?.cell_size || 50
    );

    const radius = this.fogBrushSize === 3 ? 1 : 0;
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const targetX = cx + dx;
        const targetY = cy + dy;
        if (targetX >= 0 && targetX < gridW && targetY >= 0 && targetY < gridH) {
          this.paintedFogCells.add(`${targetX},${targetY}`);
        }
      }
    }
  }
}
