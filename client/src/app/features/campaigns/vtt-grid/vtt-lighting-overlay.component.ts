import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  EventEmitter,
  Input,
  OnChanges,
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
        stroke-width: 3.5;
        stroke-linecap: round;
        opacity: 0.9;
      }
      .vtt-door-closed {
        stroke: var(--color-crimson);
        stroke-width: 4;
        stroke-dasharray: 6 3;
        stroke-linecap: round;
      }
      .vtt-door-open {
        stroke: var(--color-emerald);
        stroke-width: 3;
        stroke-dasharray: 3 5;
        stroke-linecap: round;
        opacity: 0.8;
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
    <canvas
      #lightCanvas
      *ngIf="dynamicLightingEnabled"
      class="vtt-lighting-canvas"
      [width]="widthPx"
      [height]="heightPx"
      [style.width.px]="widthPx"
      [style.height.px]="heightPx"
    ></canvas>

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
export class VttLightingOverlayComponent implements AfterViewInit, OnChanges {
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
  @ViewChild('lightCanvas')
  set lightCanvas(ref: ElementRef<HTMLCanvasElement> | undefined) {
    this.canvasEl = ref;
    if (ref) {
      this.renderLighting();
    }
  }

  ngAfterViewInit(): void {
    this.renderLighting();
  }

  ngOnChanges(_changes: SimpleChanges): void {
    this.renderLighting();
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

    const w = Math.max(1, this.widthPx);
    const h = Math.max(1, this.heightPx);
    const pxPerFt = Math.max(1, this.cellSize || 50) / 5;

    ctx.clearRect(0, 0, w, h);

    // Fill darkness veil (opaque for players, translucent preview for DM)
    const veilAlpha = this.role === 'dm' ? (this.globalDarkness ? 0.44 : 0.22) : this.globalDarkness ? 0.93 : 0.72;
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = `rgba(6, 9, 18, ${veilAlpha})`;
    ctx.fillRect(0, 0, w, h);

    const punchPolygon = (
      ox: number,
      oy: number,
      brightPx: number,
      dimPx: number,
      maxCutAlpha: number
    ) => {
      const outer = Math.max(brightPx, dimPx);
      if (outer <= 1) return;
      const poly = computeVisibilityPolygon({ x: ox, y: oy }, outer, this.walls, w, h);
      if (poly.length < 3) return;

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(poly[0].x, poly[0].y);
      for (let i = 1; i < poly.length; i++) {
        ctx.lineTo(poly[i].x, poly[i].y);
      }
      ctx.closePath();
      ctx.clip();

      ctx.globalCompositeOperation = 'destination-out';
      const grad = ctx.createRadialGradient(ox, oy, 0, ox, oy, outer);
      const brightStop = outer > 0 ? Math.min(0.95, Math.max(0, brightPx / outer)) : 0;
      grad.addColorStop(0, `rgba(0, 0, 0, ${maxCutAlpha})`);
      if (brightStop > 0.05) {
        grad.addColorStop(brightStop, `rgba(0, 0, 0, ${maxCutAlpha})`);
      }
      grad.addColorStop(Math.min(0.98, brightStop + (1 - brightStop) * 0.65), `rgba(0, 0, 0, ${maxCutAlpha * 0.62})`);
      grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(ox - outer, oy - outer, outer * 2, outer * 2);
      ctx.restore();
    };

    // 1. Static map lights (imported from .dd2vtt or placed by DM)
    for (const lt of this.lights) {
      punchPolygon(lt.x, lt.y, (lt.bright_ft || 0) * pxPerFt, (lt.dim_ft || 0) * pxPerFt, 1.0);
    }

    // 2. Token-carried lights + Player token Vision / Darkvision
    for (const tok of this.tokens) {
      if (tok.is_hidden) continue;
      const center = tokenCenterPx(tok, this.cellSize);

      const lightBright = (tok.light_bright_ft || 0) * pxPerFt;
      const lightDim = (tok.light_dim_ft || 0) * pxPerFt;
      if (lightBright > 0 || lightDim > 0) {
        punchPolygon(center.x, center.y, lightBright, lightDim, 1.0);
      }

      if (!tok.is_enemy) {
        const darkvisionPx = (tok.darkvision_ft || 0) * pxPerFt;
        const visionPx = (tok.vision_ft ?? 60) * pxPerFt;
        if (this.globalDarkness) {
          if (darkvisionPx > 0) {
            // Darkvision reveals darkness as dim light (partial veil cut)
            punchPolygon(center.x, center.y, darkvisionPx * 0.35, darkvisionPx, 0.72);
          } else {
            // Tiny personal self-aura (1 cell) so player can always spot their own token
            punchPolygon(center.x, center.y, this.cellSize * 0.8, this.cellSize * 1.4, 0.85);
          }
        } else if (visionPx > 0) {
          punchPolygon(center.x, center.y, visionPx * 0.8, visionPx, 1.0);
        }
      }
    }
  }
}
