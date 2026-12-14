import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { VTT_LIGHT_PRESETS, VTTLightPreset, VTTToken } from '../../../core/models/vtt.model';
import { ForgeButtonDirective, ForgeSelectDirective } from '../../../shared/ui';

export type VttLightingTool = 'none' | 'wall' | 'door';

@Component({
  selector: 'app-vtt-lighting-toolbar',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CommonModule, FormsModule, ForgeButtonDirective, ForgeSelectDirective],
  template: `
    <div class="flex flex-wrap items-center gap-2 border-l border-hairline pl-2">
      @if (role === 'dm') {
        <button
          forgeButton
          variant="secondary"
          [tone]="dynamicLightingEnabled ? 'accent' : undefined"
          size="sm"
          type="button"
          [attr.aria-pressed]="dynamicLightingEnabled"
          (click)="toggleDynamicLighting.emit()"
          title="Toggle Dynamic Lighting & Line of Sight"
          data-testid="vtt-lighting-toggle"
        >
          🔦 Light: {{ dynamicLightingEnabled ? 'ON' : 'OFF' }}
        </button>

        @if (dynamicLightingEnabled) {
          <button
            forgeButton
            [variant]="globalDarkness ? 'secondary' : 'ghost'"
            [tone]="globalDarkness ? 'accent' : undefined"
            size="sm"
            type="button"
            [attr.aria-pressed]="globalDarkness"
            (click)="toggleDarkness.emit()"
            title="Toggle Global Darkness (requires Light or Darkvision)"
            data-testid="vtt-darkness-toggle"
          >
            🌑 {{ globalDarkness ? 'Dark' : 'Lit' }}
          </button>
        }

        <button
          forgeButton
          [variant]="lightingTool === 'wall' ? 'secondary' : 'ghost'"
          [tone]="lightingTool === 'wall' ? 'accent' : undefined"
          size="sm"
          type="button"
          [attr.aria-pressed]="lightingTool === 'wall'"
          (click)="onToggleTool('wall')"
          title="Draw Light-Blocking Wall (drag on map)"
          data-testid="vtt-tool-wall"
        >
          🧱 Wall
        </button>

        <button
          forgeButton
          [variant]="lightingTool === 'door' ? 'secondary' : 'ghost'"
          [tone]="lightingTool === 'door' ? 'accent' : undefined"
          size="sm"
          type="button"
          [attr.aria-pressed]="lightingTool === 'door'"
          (click)="onToggleTool('door')"
          title="Draw Interactive Door (drag on map, click handle to open/close)"
          data-testid="vtt-tool-door"
        >
          🚪 Door
        </button>

        @if (wallCount > 0) {
          <button
            forgeButton
            variant="ghost"
            size="sm"
            type="button"
            (click)="clearWalls.emit()"
            title="Clear all walls and doors on this scene"
          >
            Clear Walls
          </button>
        }

        @if (isPrepMode) {
          <button
            forgeButton
            [variant]="spawnEnemiesHidden ? 'secondary' : 'ghost'"
            [tone]="spawnEnemiesHidden ? 'accent' : undefined"
            size="sm"
            type="button"
            [attr.aria-pressed]="spawnEnemiesHidden"
            (click)="spawnEnemiesHiddenChange.emit(!spawnEnemiesHidden)"
            title="Spawn newly added enemies hidden during scene prep"
            data-testid="vtt-spawn-hidden-toggle"
          >
            🙈 Spawn Hidden: {{ spawnEnemiesHidden ? 'ON' : 'OFF' }}
          </button>
        }

        <button
          forgeButton
          variant="ghost"
          size="sm"
          type="button"
          (click)="hideAllEnemies.emit(true)"
          title="Hide all enemy tokens on this scene"
        >
          Hide Enemies
        </button>

        <button
          forgeButton
          variant="ghost"
          size="sm"
          type="button"
          (click)="hideAllEnemies.emit(false)"
          title="Reveal all enemy tokens on this scene"
        >
          Reveal Enemies
        </button>
      }

      @if (canSetTokenLight) {
        @if (role === 'dm' && tokens.length > 0) {
          <select
            forgeSelect
            dense
            inline
            [ngModel]="selectedTokenId"
            (ngModelChange)="selectedTokenIdChange.emit($event)"
            aria-label="Target token for light and darkvision"
            data-testid="vtt-light-token-select"
            class="text-micro max-w-[140px]"
          >
            @for (tok of tokens; track tok.id) {
              <option [value]="tok.id">{{ tok.is_enemy ? '👹' : '🛡️' }} {{ tok.name }}</option>
            }
          </select>
        }

        <select
          forgeSelect
          dense
          inline
          [ngModel]="activeLightPresetId"
          (ngModelChange)="onLightPreset($event)"
          aria-label="Carry light source preset"
          data-testid="vtt-light-preset-select"
          class="text-micro"
        >
          @for (p of lightPresets; track p.id) {
            <option [value]="p.id">🕯️ {{ p.label }}</option>
          }
        </select>

        @if (role === 'dm') {
          <select
            forgeSelect
            dense
            inline
            [ngModel]="activeDarkvisionFt"
            (ngModelChange)="onDarkvisionChange($event)"
            aria-label="Selected token darkvision range"
            data-testid="vtt-darkvision-preset-select"
            class="text-micro"
          >
            <option [ngValue]="0">👁️ Normal Vision</option>
            <option [ngValue]="60">👁️ Darkvision 60ft</option>
            <option [ngValue]="120">👁️ Darkvision 120ft</option>
          </select>
        }
      }
    </div>
  `,
})
export class VttLightingToolbarComponent {
  @Input() role: 'dm' | 'player' = 'player';
  @Input() dynamicLightingEnabled = false;
  @Input() globalDarkness = false;
  @Input() lightingTool: VttLightingTool = 'none';
  @Input() wallCount = 0;
  @Input() isPrepMode = false;
  @Input() spawnEnemiesHidden = true;
  @Input() canSetTokenLight = false;
  @Input() tokens: ReadonlyArray<VTTToken> = [];
  @Input() selectedTokenId = '';
  @Input() activeLightPresetId = 'none';
  @Input() activeDarkvisionFt = 0;

  @Output() toggleDynamicLighting = new EventEmitter<void>();
  @Output() toggleDarkness = new EventEmitter<void>();
  @Output() lightingToolChange = new EventEmitter<VttLightingTool>();
  @Output() clearWalls = new EventEmitter<void>();
  @Output() spawnEnemiesHiddenChange = new EventEmitter<boolean>();
  @Output() hideAllEnemies = new EventEmitter<boolean>();
  @Output() selectedTokenIdChange = new EventEmitter<string>();
  @Output() lightPresetSelected = new EventEmitter<VTTLightPreset>();
  @Output() darkvisionSelected = new EventEmitter<number>();

  readonly lightPresets = VTT_LIGHT_PRESETS;

  onToggleTool(tool: VttLightingTool): void {
    this.lightingToolChange.emit(this.lightingTool === tool ? 'none' : tool);
  }

  onLightPreset(id: string): void {
    const preset = this.lightPresets.find((p) => p.id === id);
    if (preset) {
      this.lightPresetSelected.emit(preset);
    }
  }

  onDarkvisionChange(val: number): void {
    const num = Number(val);
    if (Number.isFinite(num)) {
      this.darkvisionSelected.emit(Math.max(0, Math.min(300, Math.round(num))));
    }
  }
}
