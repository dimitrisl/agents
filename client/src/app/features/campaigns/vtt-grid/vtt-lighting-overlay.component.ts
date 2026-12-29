import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  EventEmitter,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
  ViewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { VTTLightSource, VTTToken, VTTWall } from '../../../core/models/vtt.model';
import { computeVisibilityPolygon, tokenCenterPx } from '../../../core/rules/vtt-lighting';

export interface DraftWallLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  is_door: boolean;
}

@Component({
  selector: 'app-vtt-lighting-overlay',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CommonModule],
  styles: [
    `
      .vtt-lighting-canvas {
        position: absolute;
        inset: 0;
        z-index: 12;
        pointer-events: none;
      }
      .vtt-walls-svg {
        position: absolute;
        inset: 0;
        z-index: 18;
        pointer-events: none;
        overflow: visible;
      }
      .vtt-wall-line {
        stroke: var(--color-accent);
        stroke-width: 5;
        stroke-linecap: square;
        opacity: 0.92;
        filter: drop-shadow(0 0 2px rgba(0, 0, 0, 0.85));
      }
      .vtt-door-closed {
        stroke: var(--color-gold);
        stroke-width: 6;
        stroke-dasharray: 8 3;
        stroke-linecap: butt;
        filter: drop-shadow(0 0 2px rgba(0, 0, 0, 0.9));
      }
      .vtt-door-open {
        stroke: var(--color-emerald);
        stroke-width: 4;
        stroke-dasharray: 4 5;
        stroke-linecap: round;
        opacity: 0.85;
      }
      .vtt-door-handle {
        pointer-events: auto;
      }
      .vtt-door-handle:focus-visible circle {
        stroke: var(--color-accent);
        stroke-width: 3;
      }
      .vtt-door-bg {
        fill: var(--color-obsidian);
        fill-opacity: 0.92;
      }
      .vtt-light-marker {
        fill: var(--color-gold);
        fill-opacity: 0.55;
        stroke: var(--color-obsidian);
        stroke-width: 1.5;
      }
    `,
  ],
  template: `
    <!-- Dynamic Lighting Darkness & Raycast Visibility Mask -->
    @if (dynamicLightingEnabled) {
      <canvas
        #lightCanvas
        class="vtt-lighting-canvas"
        [style.width.px]="widthPx"
        [style.height.px]="heightPx"
      ></canvas>
    }

    <!-- DM Walls, Interactive Doors & Static Lights Overlay -->
    @if (role === 'dm' && (walls.length > 0 || lights.length > 0 || draftWall)) {
      <svg
        class="vtt-walls-svg"
        [attr.width]="widthPx"
        [attr.height]="heightPx"
        [attr.viewBox]="'0 0 ' + widthPx + ' ' + heightPx"
      >
        @for (lt of lights; track lt.id) {
          <circle
            class="vtt-light-marker"
            [attr.cx]="lt.x"
            [attr.cy]="lt.y"
            r="6"
          />
        }

        @for (w of walls; track w.id) {
          <line
            [attr.x1]="w.x1"
            [attr.y1]="w.y1"
            [attr.x2]="w.x2"
            [attr.y2]="w.y2"
            [class.vtt-wall-line]="!w.is_door"
            [class.vtt-door-closed]="w.is_door && !w.is_open"
            [class.vtt-door-open]="w.is_door && w.is_open"
          />
          @if (w.is_door) {
            <g
              class="vtt-door-handle focus-visible:outline-none"
              role="button"
              tabindex="0"
              [attr.aria-label]="w.is_open ? 'Close door' : 'Open door'"
              [attr.transform]="'translate(' + ((w.x1 + w.x2) / 2) + ',' + ((w.y1 + w.y2) / 2) + ')'"
              (pointerdown)="$event.stopPropagation()"
              (pointerup)="$event.stopPropagation()"
              (click)="onToggleDoor($event, w.id)"
              (keydown.enter)="onToggleDoor($event, w.id)"
              (keydown.space)="onToggleDoor($event, w.id)"
            >
              <circle
                r="14"
                class="vtt-door-bg"
                [attr.stroke]="w.is_open ? 'var(--color-emerald)' : 'var(--color-crimson)'"
                stroke-width="2"
              />
              <text
                y="1"
                text-anchor="middle"
                dominant-baseline="central"
                class="text-micro select-none"
              >
                {{ w.is_open ? '🔓' : '🚪' }}
              </text>
            </g>
          } @else if (wallEditMode) {
            <g
              class="vtt-door-handle focus-visible:outline-none"
              role="button"
              tabindex="0"
              aria-label="Remove wall"
              [attr.transform]="'translate(' + ((w.x1 + w.x2) / 2) + ',' + ((w.y1 + w.y2) / 2) + ')'"
              (pointerdown)="$event.stopPropagation()"
              (pointerup)="$event.stopPropagation()"
              (click)="onRemoveWall($event, w.id)"
              (keydown.enter)="onRemoveWall($event, w.id)"
              (keydown.space)="onRemoveWall($event, w.id)"
            >
              <circle r="12" class="vtt-door-bg" stroke="var(--color-crimson)" stroke-width="1.5" />
              <path
                d="M -3.5 -3.5 L 3.5 3.5 M 3.5 -3.5 L -3.5 3.5"
                stroke="var(--color-ink)"
                stroke-width="1.8"
                stroke-linecap="round"
              />
            </g>
          }
        }

        @if (draftWall) {
          <line
            [attr.x1]="draftWall.x1"
            [attr.y1]="draftWall.y1"
            [attr.x2]="draftWall.x2"
            [attr.y2]="draftWall.y2"
            [class.vtt-wall-line]="!draftWall.is_door"
            [class.vtt-door-closed]="draftWall.is_door"
            opacity="0.75"
          />
        }
      </svg>
    }
  `,
})
export class VttLightingOverlayComponent implements AfterViewInit, OnChanges, OnDestroy {
  @Input() widthPx = 1500;
  @Input() heightPx = 1500;
  @Input() cellSize = 50;
  @Input() role: 'dm' | 'player' = 'player';
  @Input() dynamicLightingEnabled = false;
  @Input() globalDarkness = false;
  @Input() tokens: ReadonlyArray<VTTToken> = [];
  @Input() walls: ReadonlyArray<VTTWall> = [];
  @Input() lights: ReadonlyArray<VTTLightSource> = [];
  @Input() wallEditMode = false;
  @Input() draftWall: DraftWallLine | null = null;

  @Output() toggleDoor = new EventEmitter<string>();
  @Output() removeWall = new EventEmitter<string>();

  private canvasEl?: ElementRef<HTMLCanvasElement>;
  private offscreenLightCanvas: HTMLCanvasElement | null = null;
  private offscreenLosCanvas: HTMLCanvasElement | null = null;

  @ViewChild('lightCanvas')
  set lightCanvas(ref: ElementRef<HTMLCanvasElement> | undefined) {
    this.canvasEl = ref;
    if (ref) {
      this.renderLighting();
    }
  }

  private static readonly LIGHTING_INPUT_KEYS = [
    'widthPx',
    'heightPx',
    'cellSize',
    'role',
    'dynamicLightingEnabled',
    'globalDarkness',
    'tokens',
    'walls',
    'lights',
  ] as const;

  ngAfterViewInit(): void {
    this.renderLighting();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (!this.dynamicLightingEnabled) {
      this.releaseOffscreenCanvases();
      return;
    }
    const affectsLighting = VttLightingOverlayComponent.LIGHTING_INPUT_KEYS.some(
      (key) => key in changes
    );
    if (affectsLighting) {
      this.renderLighting();
    }
  }

  ngOnDestroy(): void {
    this.releaseOffscreenCanvases();
  }

  private releaseOffscreenCanvases(): void {
    if (this.offscreenLightCanvas) {
      this.offscreenLightCanvas.width = 0;
      this.offscreenLightCanvas.height = 0;
      this.offscreenLightCanvas = null;
    }
    if (this.offscreenLosCanvas) {
      this.offscreenLosCanvas.width = 0;
      this.offscreenLosCanvas.height = 0;
      this.offscreenLosCanvas = null;
    }
  }

  onToggleDoor(event: Event, wallId: string): void {
    event.preventDefault();
    event.stopPropagation();
    this.toggleDoor.emit(wallId);
  }

  onRemoveWall(event: Event, wallId: string): void {
    event.preventDefault();
    event.stopPropagation();
    this.removeWall.emit(wallId);
  }

  renderLighting(): void {
    if (!this.dynamicLightingEnabled || !this.canvasEl?.nativeElement) return;
    const canvas = this.canvasEl.nativeElement;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = Math.max(1, Math.round(this.widthPx));
    const h = Math.max(1, Math.round(this.heightPx));
    // Imperatively size the bitmap BEFORE drawing so Angular template bindings cannot wipe it after ngOnChanges
    if (canvas.width !== w) {
      canvas.width = w;
    }
    if (canvas.height !== h) {
      canvas.height = h;
    }
    const pxPerFt = Math.max(1, this.cellSize || 50) / 5;
    const mapDiagPx = Math.hypot(w, h);

    ctx.clearRect(0, 0, w, h);

    // Fill darkness veil (opaque for players, translucent preview for DM)
    const veilAlpha = this.role === 'dm' ? (this.globalDarkness ? 0.44 : 0.22) : this.globalDarkness ? 0.93 : 0.72;
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = `rgba(6, 9, 18, ${veilAlpha})`;
    ctx.fillRect(0, 0, w, h);

    const drawLightGradient = (
      targetCtx: CanvasRenderingContext2D,
      ox: number,
      oy: number,
      brightPx: number,
      dimPx: number,
      maxCutAlpha: number,
      compositeOp: GlobalCompositeOperation
    ) => {
      const outer = Math.max(brightPx, dimPx);
      if (outer <= 1) return;
      const poly = computeVisibilityPolygon({ x: ox, y: oy }, outer, this.walls, w, h);
      if (poly.length < 3) return;

      targetCtx.save();
      targetCtx.beginPath();
      targetCtx.moveTo(poly[0].x, poly[0].y);
      for (let i = 1; i < poly.length; i++) {
        targetCtx.lineTo(poly[i].x, poly[i].y);
      }
      targetCtx.closePath();
      targetCtx.clip();

      targetCtx.globalCompositeOperation = compositeOp;
      const grad = targetCtx.createRadialGradient(ox, oy, 0, ox, oy, outer);
      const brightStop = outer > 0 ? Math.min(0.95, Math.max(0, brightPx / outer)) : 0;
      grad.addColorStop(0, `rgba(0, 0, 0, ${maxCutAlpha})`);
      if (brightStop > 0.05) {
        grad.addColorStop(brightStop, `rgba(0, 0, 0, ${maxCutAlpha})`);
      }
      grad.addColorStop(
        Math.min(0.98, brightStop + (1 - brightStop) * 0.65),
        `rgba(0, 0, 0, ${maxCutAlpha * 0.62})`
      );
      grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      targetCtx.fillStyle = grad;
      targetCtx.fillRect(ox - outer, oy - outer, outer * 2, outer * 2);
      targetCtx.restore();
    };

    const playerObservers = this.tokens.filter((t) => !t.is_enemy && !t.is_hidden);

    if (this.role === 'dm') {
      // DM preview: render all static lights + token lights unclipped by player LOS
      for (const lt of this.lights) {
        drawLightGradient(
          ctx,
          lt.x,
          lt.y,
          (lt.bright_ft || 0) * pxPerFt,
          (lt.dim_ft || 0) * pxPerFt,
          1.0,
          'destination-out'
        );
      }
      for (const tok of this.tokens) {
        if (tok.is_hidden) continue;
        const center = tokenCenterPx(tok, this.cellSize);
        const lightBright = (tok.light_bright_ft || 0) * pxPerFt;
        const lightDim = (tok.light_dim_ft || 0) * pxPerFt;
        if (lightBright > 0 || lightDim > 0) {
          drawLightGradient(ctx, center.x, center.y, lightBright, lightDim, 1.0, 'destination-out');
        }
      }
    } else if (playerObservers.length > 0 && typeof document !== 'undefined') {
      // Player POV: clip static & token lights to the union of player observer LOS polygons
      // so lit rooms behind walls or closed doors are NEVER revealed.
      if (!this.offscreenLightCanvas) {
        this.offscreenLightCanvas = document.createElement('canvas');
      }
      if (!this.offscreenLosCanvas) {
        this.offscreenLosCanvas = document.createElement('canvas');
      }
      if (this.offscreenLightCanvas.width !== w || this.offscreenLightCanvas.height !== h) {
        this.offscreenLightCanvas.width = w;
        this.offscreenLightCanvas.height = h;
      }
      if (this.offscreenLosCanvas.width !== w || this.offscreenLosCanvas.height !== h) {
        this.offscreenLosCanvas.width = w;
        this.offscreenLosCanvas.height = h;
      }

      const lightCtx = this.offscreenLightCanvas.getContext('2d');
      const losCtx = this.offscreenLosCanvas.getContext('2d');

      if (lightCtx && losCtx) {
        lightCtx.clearRect(0, 0, w, h);
        losCtx.clearRect(0, 0, w, h);

        // 1. Paint all active lights (static + token-carried) onto lightCtx
        for (const lt of this.lights) {
          drawLightGradient(
            lightCtx,
            lt.x,
            lt.y,
            (lt.bright_ft || 0) * pxPerFt,
            (lt.dim_ft || 0) * pxPerFt,
            1.0,
            'source-over'
          );
        }
        for (const tok of this.tokens) {
          if (tok.is_hidden) continue;
          const center = tokenCenterPx(tok, this.cellSize);
          const lightBright = (tok.light_bright_ft || 0) * pxPerFt;
          const lightDim = (tok.light_dim_ft || 0) * pxPerFt;
          if (lightBright > 0 || lightDim > 0) {
            drawLightGradient(
              lightCtx,
              center.x,
              center.y,
              lightBright,
              lightDim,
              1.0,
              'source-over'
            );
          }
        }

        // 2. Build union of player observer LOS visibility polygons on losCtx
        losCtx.globalCompositeOperation = 'source-over';
        losCtx.fillStyle = '#000000';
        for (const obs of playerObservers) {
          const center = tokenCenterPx(obs, this.cellSize);
          const visionFt = obs.vision_ft ?? 60;
          const ownLightPx = Math.max(obs.light_bright_ft || 0, obs.light_dim_ft || 0) * pxPerFt;
          const maxSightPx =
            visionFt >= 60
              ? mapDiagPx
              : Math.max(
                  visionFt * pxPerFt,
                  (obs.darkvision_ft || 0) * pxPerFt,
                  ownLightPx,
                  this.cellSize * 1.4
                );
          const losPoly = computeVisibilityPolygon(center, maxSightPx, this.walls, w, h);
          if (losPoly.length < 3) continue;
          losCtx.beginPath();
          losCtx.moveTo(losPoly[0].x, losPoly[0].y);
          for (let i = 1; i < losPoly.length; i++) {
            losCtx.lineTo(losPoly[i].x, losPoly[i].y);
          }
          losCtx.closePath();
          losCtx.fill();
        }

        // 3. Intersect light mask with player LOS union, then cut out of main darkness veil
        lightCtx.save();
        lightCtx.globalCompositeOperation = 'destination-in';
        lightCtx.drawImage(this.offscreenLosCanvas, 0, 0);
        lightCtx.restore();

        ctx.save();
        ctx.globalCompositeOperation = 'destination-out';
        ctx.drawImage(this.offscreenLightCanvas, 0, 0);
        ctx.restore();
      }
    }

    // Player observer personal Vision / Darkvision cutouts (always bounded by walls)
    for (const obs of playerObservers) {
      const center = tokenCenterPx(obs, this.cellSize);
      const darkvisionPx = (obs.darkvision_ft || 0) * pxPerFt;
      const visionFt = obs.vision_ft ?? 60;
      const visionPx = visionFt * pxPerFt;
      const ownLightPx = Math.max(obs.light_bright_ft || 0, obs.light_dim_ft || 0) * pxPerFt;
      if (this.globalDarkness) {
        if (darkvisionPx > 0) {
          // Darkvision reveals darkness as dim light (partial veil cut)
          drawLightGradient(
            ctx,
            center.x,
            center.y,
            darkvisionPx * 0.35,
            darkvisionPx,
            0.72,
            'destination-out'
          );
        } else {
          // Tiny personal self-aura (1 cell) so player can always spot their own token
          drawLightGradient(
            ctx,
            center.x,
            center.y,
            this.cellSize * 0.8,
            this.cellSize * 1.4,
            0.85,
            'destination-out'
          );
        }
      } else if (visionFt >= 60) {
        // Lit scene + normal sight: full unobstructed LOS polygon is 100% clear (no artificial corner vignette)
        const poly = computeVisibilityPolygon(center, mapDiagPx, this.walls, w, h);
        if (poly.length >= 3) {
          ctx.save();
          ctx.beginPath();
          ctx.moveTo(poly[0].x, poly[0].y);
          for (let i = 1; i < poly.length; i++) {
            ctx.lineTo(poly[i].x, poly[i].y);
          }
          ctx.closePath();
          ctx.globalCompositeOperation = 'destination-out';
          ctx.fillStyle = 'rgba(0, 0, 0, 1)';
          ctx.fill();
          ctx.restore();
        }
      } else {
        const effVision = Math.max(visionPx, darkvisionPx, ownLightPx);
        if (effVision > 0) {
          drawLightGradient(
            ctx,
            center.x,
            center.y,
            effVision * 0.85,
            effVision,
            1.0,
            'destination-out'
          );
        }
      }
    }
  }
}
