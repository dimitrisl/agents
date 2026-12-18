import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  VTTAnnotation,
  VTTAnnotationPoint,
  VTTAoeTemplate,
  VTTPingEvent,
} from '../../../core/models/vtt.model';
import { AoeSvgGeometry, buildAoeSvgGeometry, buildPolylinePoints } from '../../../core/rules/vtt-aoe';

@Component({
  selector: 'app-vtt-tactical-overlay',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CommonModule],
  styles: [
    `
      .vtt-ping-ring {
        transform-box: fill-box;
        transform-origin: center;
        animation: vttPingExpand 1.5s cubic-bezier(0, 0, 0.2, 1) infinite;
      }
      @keyframes vttPingExpand {
        0% {
          transform: scale(0.35);
          opacity: 0.95;
        }
        100% {
          transform: scale(2.2);
          opacity: 0;
        }
      }
      .vtt-svg-label {
        paint-order: stroke;
        stroke: var(--color-obsidian);
        stroke-width: 3px;
        fill: var(--color-ink);
      }
      .vtt-aoe-close-bg {
        fill: var(--color-obsidian);
        fill-opacity: 0.92;
      }
      .vtt-aoe-close:focus-visible circle {
        stroke: var(--color-accent);
        stroke-width: 3;
      }
      .vtt-ping-dot {
        stroke: var(--color-obsidian);
      }
      .vtt-ann-erasable {
        cursor: pointer;
      }
      .vtt-ann-erasable:hover .vtt-ann-stroke,
      .vtt-ann-erasable:focus-visible .vtt-ann-stroke {
        stroke: var(--color-red);
        stroke-dasharray: 6 4;
        opacity: 1;
      }
      .vtt-ann-erasable:focus-visible {
        outline: none;
      }
      @media (prefers-reduced-motion: reduce) {
        .vtt-ping-ring {
          animation: none;
        }
      }
    `,
  ],
  template: `
    <svg
      class="pointer-events-none absolute inset-0 z-15 overflow-visible"
      [attr.width]="widthPx"
      [attr.height]="heightPx"
      [attr.viewBox]="'0 0 ' + widthPx + ' ' + heightPx"
    >
      <!-- Persisted AoE Templates -->
      @for (tpl of aoeTemplates; track tpl.id) {
        @let geom = geometryFor(tpl);
        <g [attr.data-aoe-id]="tpl.id">
          @if (geom.kind === 'circle') {
            <circle
              [attr.cx]="geom.cx"
              [attr.cy]="geom.cy"
              [attr.r]="geom.r"
              [attr.fill]="tpl.color"
              fill-opacity="0.22"
              [attr.stroke]="tpl.color"
              stroke-width="2.5"
              stroke-dasharray="6 4"
            />
          } @else {
            <polygon
              [attr.points]="geom.points"
              [attr.fill]="tpl.color"
              fill-opacity="0.22"
              [attr.stroke]="tpl.color"
              stroke-width="2.5"
              stroke-dasharray="6 4"
            />
          }
          <text
            [attr.x]="geom.labelX"
            [attr.y]="geom.labelY"
            text-anchor="middle"
            dominant-baseline="central"
            class="vtt-svg-label text-micro font-bold"
          >
            {{ tpl.label || (tpl.size_ft + 'ft ' + tpl.shape) }}
          </text>
          @if (canRemoveAoe(tpl)) {
            <g
              class="vtt-aoe-close pointer-events-auto focus-visible:outline-none"
              role="button"
              tabindex="0"
              [attr.aria-label]="'Remove ' + (tpl.label || tpl.shape) + ' AoE'"
              (pointerdown)="$event.stopPropagation()"
              (pointerup)="$event.stopPropagation()"
              (click)="onRemoveAoe($event, tpl.id)"
              (keydown.enter)="onRemoveAoe($event, tpl.id)"
              (keydown.space)="onRemoveAoe($event, tpl.id)"
              [attr.transform]="'translate(' + tpl.origin_x + ',' + tpl.origin_y + ')'"
            >
              <circle r="14" class="vtt-aoe-close-bg" [attr.stroke]="tpl.color" stroke-width="1.5" />
              <path
                d="M -4 -4 L 4 4 M 4 -4 L -4 4"
                stroke="var(--color-ink)"
                stroke-width="2"
                stroke-linecap="round"
              />
            </g>
          }
        </g>
      }

      <!-- Live AoE Drag Preview -->
      @if (draftAoe) {
        @let dGeom = geometryFor(draftAoe);
        <g opacity="0.85">
          @if (dGeom.kind === 'circle') {
            <circle
              [attr.cx]="dGeom.cx"
              [attr.cy]="dGeom.cy"
              [attr.r]="dGeom.r"
              [attr.fill]="draftAoe.color"
              fill-opacity="0.28"
              [attr.stroke]="draftAoe.color"
              stroke-width="2"
            />
          } @else {
            <polygon
              [attr.points]="dGeom.points"
              [attr.fill]="draftAoe.color"
              fill-opacity="0.28"
              [attr.stroke]="draftAoe.color"
              stroke-width="2"
            />
          }
        </g>
      }

      <!-- Persisted Freehand Annotations -->
      @for (ann of annotations; track ann.id) {
        @if (eraseMode && canRemoveAnnotation(ann)) {
          <g
            class="vtt-ann-erasable"
            data-annotation-erase="true"
            [attr.data-annotation-id]="ann.id"
            role="button"
            tabindex="0"
            [attr.aria-label]="'Erase freehand drawing' + (ann.author_name ? ' by ' + ann.author_name : '')"
            (click)="onRemoveAnnotation($event, ann.id)"
            (keydown.enter)="onRemoveAnnotation($event, ann.id)"
            (keydown.space)="onRemoveAnnotation($event, ann.id)"
          >
            <polyline
              class="vtt-ann-stroke"
              [attr.points]="polylineFor(ann.points)"
              fill="none"
              [attr.stroke]="ann.color"
              [attr.stroke-width]="ann.stroke_width || 3"
              stroke-linecap="round"
              stroke-linejoin="round"
              opacity="0.9"
            />
            <!-- Wide transparent stroke makes thin freehand lines effortless to click or tap -->
            <polyline
              class="pointer-events-auto"
              [attr.points]="polylineFor(ann.points)"
              fill="none"
              stroke="transparent"
              stroke-width="18"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </g>
        } @else {
          <polyline
            [attr.data-annotation-id]="ann.id"
            [attr.points]="polylineFor(ann.points)"
            fill="none"
            [attr.stroke]="ann.color"
            [attr.stroke-width]="ann.stroke_width || 3"
            stroke-linecap="round"
            stroke-linejoin="round"
            opacity="0.9"
          />
        }
      }

      <!-- Active Freehand Draft Stroke -->
      @if (draftStroke.length >= 2) {
        <polyline
          [attr.points]="polylineFor(draftStroke)"
          fill="none"
          [attr.stroke]="draftStrokeColor"
          stroke-width="3"
          stroke-linecap="round"
          stroke-linejoin="round"
          stroke-dasharray="4 2"
        />
      }

      <!-- Ephemeral Live Map Pings (3s concentric pulse) -->
      @for (ping of pings; track ping.id) {
        <g [attr.data-ping-id]="ping.id">
          <circle
            class="vtt-ping-ring"
            [attr.cx]="ping.x"
            [attr.cy]="ping.y"
            r="22"
            fill="none"
            [attr.stroke]="ping.color"
            stroke-width="3"
          />
          <circle
            class="vtt-ping-dot"
            [attr.cx]="ping.x"
            [attr.cy]="ping.y"
            r="6"
            [attr.fill]="ping.color"
            stroke-width="1.5"
          />
          <text
            [attr.x]="ping.x"
            [attr.y]="ping.y - 14"
            text-anchor="middle"
            class="vtt-svg-label text-micro font-bold"
          >
            {{ ping.sender }}
          </text>
        </g>
      }
    </svg>
  `,
})
export class VttTacticalOverlayComponent {
  @Input() widthPx = 1500;
  @Input() heightPx = 1500;
  @Input() cellSize = 50;
  @Input() role: 'dm' | 'player' = 'player';
  @Input() currentUserId: string | null = null;
  @Input() aoeTemplates: ReadonlyArray<VTTAoeTemplate> = [];
  @Input() draftAoe: VTTAoeTemplate | null = null;
  @Input() annotations: ReadonlyArray<VTTAnnotation> = [];
  @Input() eraseMode = false;
  @Input() draftStroke: ReadonlyArray<VTTAnnotationPoint> = [];
  @Input() draftStrokeColor = '#38bdf8';
  @Input() pings: ReadonlyArray<VTTPingEvent> = [];

  @Output() removeAoe = new EventEmitter<string>();
  @Output() removeAnnotation = new EventEmitter<string>();

  geometryFor(tpl: VTTAoeTemplate): AoeSvgGeometry {
    return buildAoeSvgGeometry(tpl, this.cellSize);
  }

  polylineFor(pts: ReadonlyArray<VTTAnnotationPoint>): string {
    return buildPolylinePoints(pts);
  }

  canRemoveAoe(tpl: VTTAoeTemplate): boolean {
    if (this.role === 'dm') return true;
    return !!this.currentUserId && tpl.owner_id === this.currentUserId;
  }

  canRemoveAnnotation(ann: VTTAnnotation): boolean {
    if (this.role === 'dm') return true;
    return !!this.currentUserId && ann.author_id === this.currentUserId;
  }

  onRemoveAoe(event: Event, id: string): void {
    event.preventDefault();
    event.stopPropagation();
    this.removeAoe.emit(id);
  }

  onRemoveAnnotation(event: Event, id: string): void {
    event.preventDefault();
    event.stopPropagation();
    this.removeAnnotation.emit(id);
  }
}
