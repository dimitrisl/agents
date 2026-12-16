import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  VTTAoeShape,
  VTTVibePreset,
  VTT_VIBE_PRESETS,
} from '../../../core/models/vtt.model';
import { ForgeButtonDirective, ForgeSelectDirective } from '../../../shared/ui';

export type VttTacticalTool = 'none' | 'aoe' | 'ping' | 'draw' | 'erase';

@Component({
  selector: 'app-vtt-tactical-toolbar',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CommonModule, FormsModule, ForgeButtonDirective, ForgeSelectDirective],
  template: `
    <div class="flex flex-wrap items-center gap-1.5 border-l border-hairline pl-2">
      <!-- AoE Spell Templates -->
      <button
        forgeButton
        [variant]="activeTool === 'aoe' ? 'primary' : 'secondary'"
        size="sm"
        type="button"
        [attr.aria-pressed]="activeTool === 'aoe'"
        (click)="toggleTool('aoe')"
        title="Place AoE Spell Template (drag on map to aim)"
        data-testid="vtt-tool-aoe"
      >
        ✨ AoE
      </button>

      @if (activeTool === 'aoe') {
        <div class="flex flex-wrap items-center gap-1 rounded-md border border-hairline bg-surface px-1.5 py-0.5">
          @for (s of aoeShapes; track s.id) {
            <button
              forgeButton
              [variant]="aoeShape === s.id ? 'primary' : 'ghost'"
              size="sm"
              type="button"
              [attr.aria-pressed]="aoeShape === s.id"
              (click)="aoeShapeChange.emit(s.id)"
              [title]="s.label"
            >
              {{ s.icon }} {{ s.label }}
            </button>
          }
          <select
            forgeSelect
            dense
            inline
            [ngModel]="aoeSizeFt"
            (ngModelChange)="aoeSizeFtChange.emit(+$event)"
            aria-label="AoE size in feet"
            class="max-w-24 text-micro"
          >
            @for (sz of aoeSizes; track sz) {
              <option [ngValue]="sz">{{ sz }}ft</option>
            }
          </select>
          <select
            forgeSelect
            dense
            inline
            [ngModel]="aoeColor"
            (ngModelChange)="aoeColorChange.emit($event)"
            aria-label="AoE template color"
            class="max-w-24 text-micro"
          >
            @for (c of colorOptions; track c.hex) {
              <option [ngValue]="c.hex">{{ c.label }}</option>
            }
          </select>
          <button
            forgeButton
            variant="ghost"
            size="sm"
            type="button"
            (click)="clearAoe.emit()"
            [title]="role === 'dm' ? 'Clear all AoE templates' : 'Clear your AoE templates'"
          >
            Clear
          </button>
        </div>
      }

      <!-- Map Ping -->
      <button
        forgeButton
        [variant]="activeTool === 'ping' ? 'primary' : 'secondary'"
        size="sm"
        type="button"
        [attr.aria-pressed]="activeTool === 'ping'"
        (click)="toggleTool('ping')"
        title="Map Ping (or Alt+Click anywhere on the map)"
        data-testid="vtt-tool-ping"
      >
        📍 Ping
      </button>

      <!-- Freehand Tactical Draw -->
      <button
        forgeButton
        [variant]="activeTool === 'draw' ? 'primary' : 'secondary'"
        size="sm"
        type="button"
        [attr.aria-pressed]="activeTool === 'draw'"
        (click)="toggleTool('draw')"
        title="Freehand Tactical Annotations"
        data-testid="vtt-tool-draw"
      >
        ✏️ Draw
      </button>

      <!-- Freehand Drawing Eraser -->
      <button
        forgeButton
        [variant]="activeTool === 'erase' ? 'primary' : 'secondary'"
        size="sm"
        type="button"
        [attr.aria-pressed]="activeTool === 'erase'"
        (click)="toggleTool('erase')"
        title="Erase individual drawings (click or drag across strokes)"
        data-testid="vtt-tool-erase"
      >
        🧹 Erase
      </button>

      @if (activeTool === 'draw') {
        <div class="flex flex-wrap items-center gap-1 rounded-md border border-hairline bg-surface px-1.5 py-0.5">
          <select
            forgeSelect
            dense
            inline
            [ngModel]="drawColor"
            (ngModelChange)="drawColorChange.emit($event)"
            aria-label="Annotation color"
            class="max-w-24 text-micro"
          >
            @for (c of colorOptions; track c.hex) {
              <option [ngValue]="c.hex">{{ c.label }}</option>
            }
          </select>
          <button
            forgeButton
            variant="ghost"
            size="sm"
            type="button"
            (click)="undoAnnotation.emit()"
            title="Undo last annotation"
          >
            ↩ Undo
          </button>
          <button
            forgeButton
            variant="ghost"
            size="sm"
            type="button"
            (click)="clearAnnotations.emit()"
            [title]="role === 'dm' ? 'Clear all annotations' : 'Clear your annotations'"
          >
            Clear
          </button>
        </div>
      }

      @if (activeTool === 'erase') {
        <div class="flex flex-wrap items-center gap-1 rounded-md border border-hairline bg-surface px-1.5 py-0.5">
          <span class="px-1 text-micro text-muted">
            {{ role === 'dm' ? 'Click or drag drawings to erase' : 'Click or drag your drawings to erase' }}
          </span>
          <button
            forgeButton
            variant="ghost"
            size="sm"
            type="button"
            (click)="undoAnnotation.emit()"
            title="Undo last annotation"
          >
            ↩ Undo
          </button>
          <button
            forgeButton
            variant="ghost"
            size="sm"
            type="button"
            (click)="clearAnnotations.emit()"
            [title]="role === 'dm' ? 'Clear all annotations' : 'Clear your annotations'"
          >
            Clear All
          </button>
        </div>
      }

      <!-- DM Vibe Shift Controller -->
      @if (role === 'dm') {
        <div class="flex items-center gap-1 border-l border-hairline pl-2">
          <select
            forgeSelect
            dense
            inline
            [ngModel]="vibePreset || ''"
            (ngModelChange)="onVibeSelect($event)"
            aria-label="DM Ambient Vibe Shift"
            data-testid="vtt-vibe-select"
            class="text-micro"
          >
            <option value="">🎭 Vibe: None</option>
            @for (v of vibePresets; track v.id) {
              <option [value]="v.id">{{ v.icon }} {{ v.label }}</option>
            }
          </select>
        </div>
      }
    </div>
  `,
})
export class VttTacticalToolbarComponent {
  @Input() role: 'dm' | 'player' = 'player';
  @Input() activeTool: VttTacticalTool = 'none';
  @Input() aoeShape: VTTAoeShape = 'sphere';
  @Input() aoeSizeFt = 20;
  @Input() aoeColor = '#f97316';
  @Input() drawColor = '#38bdf8';
  @Input() vibePreset: VTTVibePreset | null = null;

  @Output() activeToolChange = new EventEmitter<VttTacticalTool>();
  @Output() aoeShapeChange = new EventEmitter<VTTAoeShape>();
  @Output() aoeSizeFtChange = new EventEmitter<number>();
  @Output() aoeColorChange = new EventEmitter<string>();
  @Output() drawColorChange = new EventEmitter<string>();
  @Output() clearAoe = new EventEmitter<void>();
  @Output() undoAnnotation = new EventEmitter<void>();
  @Output() clearAnnotations = new EventEmitter<void>();
  @Output() vibeChange = new EventEmitter<VTTVibePreset | null>();

  readonly aoeShapes: ReadonlyArray<{ id: VTTAoeShape; icon: string; label: string }> = [
    { id: 'sphere', icon: '◯', label: 'Sphere' },
    { id: 'cone', icon: '⊿', label: 'Cone' },
    { id: 'cube', icon: '▢', label: 'Cube' },
    { id: 'line', icon: '╱', label: 'Line' },
  ];

  readonly aoeSizes = [10, 15, 20, 30, 60, 100];

  readonly colorOptions = [
    { hex: '#38bdf8', label: 'Cyan' },
    { hex: '#f97316', label: 'Amber' },
    { hex: '#ef4444', label: 'Crimson' },
    { hex: '#22c55e', label: 'Emerald' },
    { hex: '#a855f7', label: 'Violet' },
    { hex: '#f8fafc', label: 'Chalk' },
  ];

  readonly vibePresets = VTT_VIBE_PRESETS;

  toggleTool(tool: VttTacticalTool): void {
    this.activeToolChange.emit(this.activeTool === tool ? 'none' : tool);
  }

  onVibeSelect(val: string): void {
    this.vibeChange.emit(val ? (val as VTTVibePreset) : null);
  }
}
