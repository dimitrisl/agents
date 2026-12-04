import {
  AfterViewInit,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  ElementRef,
  Input,
  OnChanges,
  OnInit,
  SimpleChanges,
  ViewChild,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { DomSanitizer, SafeStyle } from '@angular/platform-browser';
import { Subscription } from 'rxjs';
import { CdkDragEnd, DragDropModule } from '@angular/cdk/drag-drop';
import { WebSocketService } from '../../../core/services/websocket.service';
import { AssetService } from '../../../core/services/asset.service';
import { AuthService } from '../../../core/services/auth.service';
import {
  VTTAnnotationPoint,
  VTTAoeShape,
  VTTAoeTemplate,
  VTTLightPreset,
  VTTPingEvent,
  VTTScene,
  VTTSceneHistory,
  VTTState,
  VTTToken,
  VTTVibeMeta,
  VTTVibePreset,
  VTTWall,
  VTT_LIGHT_PRESETS,
  VTT_VIBE_PRESETS,
} from '../../../core/models/vtt.model';
import { isTokenAffectedByAoe as tokenHitsAoe } from '../../../core/rules/vtt-aoe';
import {
  extractDarkvisionFromSenses,
  isTokenVisibleUnderLighting,
} from '../../../core/rules/vtt-lighting';
import {
  VttTacticalTool,
  VttTacticalToolbarComponent,
} from './vtt-tactical-toolbar.component';
import { VttTacticalOverlayComponent } from './vtt-tactical-overlay.component';
import {
  DraftWallLine,
  VttLightingOverlayComponent,
} from './vtt-lighting-overlay.component';
import {
  VttLightingTool,
  VttLightingToolbarComponent,
} from './vtt-lighting-toolbar.component';
import { InitiativeCombatant } from '../../../core/models/initiative.model';
import { FormsModule } from '@angular/forms';
import {
  ForgeButtonDirective,
  ForgeIconComponent,
  ForgeInputDirective,
  ForgeModalComponent,
  ForgeSelectDirective,
  ForgeSpinnerComponent,
  ForgeConfirmService,
} from '../../../shared/ui';
import { environment } from '../../../../environments/environment';

@Component({
  selector: 'app-vtt-grid',
  standalone: true,
  imports: [
    CommonModule,
    DragDropModule,
    FormsModule,
    ForgeButtonDirective,
    ForgeIconComponent,
    ForgeInputDirective,
    ForgeModalComponent,
    ForgeSelectDirective,
    ForgeSpinnerComponent,
    VttTacticalToolbarComponent,
    VttTacticalOverlayComponent,
    VttLightingToolbarComponent,
    VttLightingOverlayComponent,
  ],
  template: `
    <div
      class="vtt-container"
      *ngIf="displayState()?.is_active"
      [class.minimized]="isMinimized && !fullscreen"
      [class.vtt-fullscreen]="fullscreen"
    >
      <!-- Offline Scene Prep Banner (#279) -->
      @if (prepScene(); as ps) {
        <div
          class="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-surface px-3 py-2 text-micro"
          data-testid="vtt-prep-mode-banner"
          role="status"
        >
          <div class="flex items-center gap-2">
            <span class="font-bold uppercase tracking-wide text-accent">🛠️ Scene Prep Mode (Offline)</span>
            <span class="text-ink font-semibold">{{ ps.name }}</span>
            <span class="text-muted">— Players do not see these edits until you Activate Scene.</span>
          </div>
          <div class="flex items-center gap-2">
            <button
              forgeButton
              variant="primary"
              size="sm"
              type="button"
              [loading]="isSavingPrep"
              (click)="savePrepScene(false)"
            >
              💾 Save Prep
            </button>
            <button
              forgeButton
              variant="secondary"
              size="sm"
              type="button"
              [loading]="isSavingPrep"
              (click)="savePrepScene(true)"
            >
              🚀 Save &amp; Activate
            </button>
            <button
              forgeButton
              variant="ghost"
              size="sm"
              type="button"
              (click)="exitPrepMode()"
            >
              Exit Prep
            </button>
          </div>
          @if (sceneError) {
            <div
              class="w-full rounded border border-crimson/40 bg-crimson/10 px-2.5 py-1.5 text-micro text-crimson"
              role="alert"
            >
              ⚠️ {{ sceneError }}
            </div>
          }
        </div>
      }

      <!-- Controls -->
      <div class="vtt-controls bg-panel border-b border-hairline p-2 flex gap-2 justify-between items-center z-10 relative">
        <div class="flex gap-4 items-center flex-wrap">
          <div class="flex items-center gap-2">
            <h3 class="text-ink font-bold tracking-wider">VTT Grid</h3>
            <span *ngIf="displayState()?.scene_name" class="text-micro font-medium px-2 py-0.5 rounded bg-surface border border-hairline text-accent">
              🎬 {{ displayState()?.scene_name }}
            </span>
            <span
              *ngIf="activeVibeMeta as vibe"
              class="text-micro font-semibold px-2 py-0.5 rounded-full bg-surface border border-hairline text-accent"
              [title]="vibe.tagline"
              data-testid="vtt-active-vibe-badge"
            >
              {{ vibe.icon }} {{ vibe.label }}
            </span>
          </div>

          <ng-container *ngIf="role === 'dm'">
            <div class="flex items-center gap-2">
              <select #combatantSelect forgeSelect>
                <option value="">-- Select Combatant --</option>
                <option *ngFor="let c of combatants" [value]="c.id">{{ c.name }}</option>
              </select>
              <button forgeButton variant="primary" size="sm" (click)="addCombatantToken(combatantSelect.value)">Add Token</button>
            </div>
            <button forgeButton variant="secondary" size="sm" (click)="changeBackground()">Set Map</button>
            <button forgeButton variant="secondary" size="sm" (click)="openSceneModal()">🗺️ Scenes</button>

            <!-- Fog DM Toolbar (#157) -->
            <div class="flex items-center gap-2 border-l border-hairline pl-3">
              <button
                forgeButton
                [variant]="displayState()?.fog?.enabled ? 'primary' : 'secondary'"
                size="sm"
                (click)="toggleFog()"
                [title]="displayState()?.fog?.enabled ? 'Disable Fog of War' : 'Enable Fog of War'"
              >
                🌫️ Fog: {{ displayState()?.fog?.enabled ? 'ON' : 'OFF' }}
              </button>

              <ng-container *ngIf="displayState()?.fog?.enabled">
                <button
                  forgeButton
                  [variant]="fogBrushMode === 'reveal' ? 'primary' : 'ghost'"
                  size="sm"
                  (click)="setFogBrush('reveal')"
                  title="Reveal Fog Brush (drag on canvas to clear fog)"
                >
                  👁️ Reveal
                </button>
                <button
                  forgeButton
                  [variant]="fogBrushMode === 'hide' ? 'primary' : 'ghost'"
                  size="sm"
                  (click)="setFogBrush('hide')"
                  title="Hide Fog Brush (drag on canvas to conceal fog)"
                >
                  🔒 Hide
                </button>
                <button
                  forgeButton
                  [variant]="fogBrushMode === 'rect_reveal' ? 'primary' : 'ghost'"
                  size="sm"
                  (click)="setFogBrush('rect_reveal')"
                  title="Box Reveal Fog (drag rectangle to clear fog)"
                >
                  🔲 Box Reveal
                </button>
                <button
                  forgeButton
                  [variant]="fogBrushMode === 'rect_hide' ? 'primary' : 'ghost'"
                  size="sm"
                  (click)="setFogBrush('rect_hide')"
                  title="Box Hide Fog (drag rectangle to conceal fog)"
                >
                  ⬛ Box Hide
                </button>
                <button
                  *ngIf="fogBrushMode === 'reveal' || fogBrushMode === 'hide'"
                  forgeButton
                  variant="ghost"
                  size="sm"
                  (click)="toggleBrushSize()"
                  title="Toggle Brush Size (1x1 or 3x3)"
                >
                  {{ fogBrushSize }}x{{ fogBrushSize }}
                </button>
                <button
                  forgeButton
                  variant="ghost"
                  size="sm"
                  (click)="revealAllFog()"
                  title="Reveal entire map to players"
                >
                  Reveal All
                </button>
                <button
                  forgeButton
                  variant="ghost"
                  size="sm"
                  (click)="hideAllFog()"
                  title="Conceal entire map from players"
                >
                  Hide All
                </button>
              </ng-container>
            </div>
          </ng-container>
        </div>

        <div class="flex gap-2 items-center flex-wrap">
          <!-- Tactical Upgrades Toolbar (#265): AoE, Ping, Draw, Vibe Shift -->
          <app-vtt-tactical-toolbar
            [role]="role"
            [activeTool]="tacticalTool"
            [aoeShape]="aoeShape"
            [aoeSizeFt]="aoeSizeFt"
            [aoeColor]="aoeColor"
            [drawColor]="drawColor"
            [vibePreset]="wsService.activeVibePreset()"
            (activeToolChange)="setTacticalTool($event)"
            (aoeShapeChange)="aoeShape = $event"
            (aoeSizeFtChange)="aoeSizeFt = $event"
            (aoeColorChange)="aoeColor = $event"
            (drawColorChange)="drawColor = $event"
            (clearAoe)="clearAoeTemplates()"
            (undoAnnotation)="undoAnnotation()"
            (clearAnnotations)="clearAnnotations()"
            (vibeChange)="onVibeShift($event)"
          />

          <!-- Dynamic Lighting, Walls/Doors & Prep Controls (#279) -->
          <app-vtt-lighting-toolbar
            [role]="role"
            [dynamicLightingEnabled]="!!displayState()?.dynamic_lighting_enabled"
            [globalDarkness]="!!displayState()?.global_darkness"
            [lightingTool]="lightingTool"
            [wallCount]="(displayState()?.walls || []).length"
            [spawnEnemiesHidden]="spawnEnemiesHidden"
            [canSetTokenLight]="!!getControlledLightToken()"
            [tokens]="displayState()?.tokens || []"
            [selectedTokenId]="getControlledLightToken()?.id || ''"
            [activeLightPresetId]="getActiveLightPresetId()"
            [activeDarkvisionFt]="getActiveDarkvisionFt()"
            (toggleDynamicLighting)="toggleDynamicLighting()"
            (toggleDarkness)="toggleGlobalDarkness()"
            (lightingToolChange)="setLightingTool($event)"
            (clearWalls)="clearWalls()"
            (spawnEnemiesHiddenChange)="spawnEnemiesHidden = $event"
            (hideAllEnemies)="setAllEnemiesHidden($event)"
            (selectedTokenIdChange)="selectToken($event)"
            (lightPresetSelected)="applyLightPreset($event)"
            (darkvisionSelected)="applyDarkvisionPreset($event)"
          />

          <!-- Zoom & Ruler Tools (#200) -->
          <div class="flex items-center gap-1 border-r border-hairline pr-2">
            <button
              forgeButton
              [variant]="rulerMode ? 'primary' : 'secondary'"
              size="sm"
              type="button"
              (click)="toggleRuler()"
              title="Measure distance in 5ft grid squares"
            >
              📏 Ruler
            </button>
            <span *ngIf="rulerResult as r" class="text-micro font-semibold text-gold px-1.5">
              {{ r.feet }} ft ({{ r.cells }} sq)
            </span>
          </div>

          <div class="flex items-center gap-1 border-r border-hairline pr-2">
            <button forgeButton variant="ghost" size="sm" type="button" (click)="adjustZoom(-0.25)" title="Zoom Out" aria-label="Zoom out">
              −
            </button>
            <button forgeButton variant="ghost" size="sm" type="button" (click)="setZoom(1)" title="Reset Zoom (100%)" aria-label="Reset zoom">
              {{ zoomPercent }}%
            </button>
            <button forgeButton variant="ghost" size="sm" type="button" (click)="adjustZoom(0.25)" title="Zoom In" aria-label="Zoom in">
              +
            </button>
          </div>

          @if (!fullscreen && campaignName) {
            <button
              forgeButton
              variant="secondary"
              size="sm"
              type="button"
              (click)="openInNewTab()"
              title="Open tactical map with all utilities in a dedicated fullscreen browser tab"
              data-testid="vtt-popout-btn"
            >
              ↗️ New Tab
            </button>
          }

          <button *ngIf="!fullscreen" forgeButton variant="secondary" size="sm" type="button" (click)="toggleMinimize()">
            {{ isMinimized ? 'Expand' : 'Minimize' }}
          </button>
          <button *ngIf="role === 'dm'" forgeButton variant="danger" size="sm" type="button" (click)="closeGrid()">Close Grid</button>
        </div>
      </div>

      <!-- The Grid Canvas -->
      <div class="vtt-canvas" *ngIf="!isMinimized || fullscreen" (wheel)="onCanvasWheel($event)">
        <div
          class="vtt-stage-wrapper"
          [style.width.px]="getCanvasWidth() * zoomLevel"
          [style.height.px]="getCanvasHeight() * zoomLevel"
        >
          <div
            #vttStage
            class="vtt-stage"
            [class.touch-none]="tacticalTool === 'aoe' || tacticalTool === 'draw' || lightingTool !== 'none'"
            [class.cursor-crosshair]="tacticalTool !== 'none' || lightingTool !== 'none'"
            [style.width.px]="getCanvasWidth()"
            [style.height.px]="getCanvasHeight()"
            [style.transform]="'scale(' + zoomLevel + ')'"
            [style.backgroundImage]="getBackgroundImageStyle()"
            (pointerdown)="onStagePointerDown($event)"
            (pointermove)="onStagePointerMove($event)"
            (pointerup)="onStagePointerUp($event)"
            (pointercancel)="onStagePointerCancel()"
          >
            <div class="grid-overlay"
                 [style.backgroundSize]="(displayState()?.grid?.cell_size || 50) + 'px ' + (displayState()?.grid?.cell_size || 50) + 'px'">
            </div>

            <!-- Dynamic Lighting & Walls/Doors Overlay (#279) -->
            <app-vtt-lighting-overlay
              [widthPx]="getCanvasWidth()"
              [heightPx]="getCanvasHeight()"
              [cellSize]="displayState()?.grid?.cell_size || 50"
              [role]="role"
              [dynamicLightingEnabled]="!!displayState()?.dynamic_lighting_enabled"
              [globalDarkness]="!!displayState()?.global_darkness"
              [tokens]="displayState()?.tokens || []"
              [walls]="displayState()?.walls || []"
              [lights]="displayState()?.lights || []"
              [wallEditMode]="lightingTool !== 'none'"
              [draftWall]="draftWall"
              (toggleDoor)="toggleDoor($event)"
              (removeWall)="removeWall($event)"
            />

            <!-- Tactical Overlays (#265): AoE Templates, Freehand Annotations & Map Pings -->
            <app-vtt-tactical-overlay
              [widthPx]="getCanvasWidth()"
              [heightPx]="getCanvasHeight()"
              [cellSize]="displayState()?.grid?.cell_size || 50"
              [role]="role"
              [currentUserId]="currentUserId"
              [aoeTemplates]="displayState()?.aoe_templates || []"
              [draftAoe]="draftAoe"
              [annotations]="displayState()?.annotations || []"
              [draftStroke]="draftStroke"
              [draftStrokeColor]="drawColor"
              [pings]="activePings"
              (removeAoe)="removeAoeTemplate($event)"
            />

            <!-- Fog of War HTML5 Canvas Overlay (#157) -->
            <canvas
              #fogCanvas
              class="fog-canvas"
              [class.paint-mode]="role === 'dm' && !!fogBrushMode && !rulerMode"
              [width]="getCanvasWidth()"
              [height]="getCanvasHeight()"
              [style.width.px]="getCanvasWidth()"
              [style.height.px]="getCanvasHeight()"
              (pointerdown)="onFogPointerDown($event)"
              (pointermove)="onFogPointerMove($event)"
              (pointerup)="onFogPointerUp($event)"
              (pointercancel)="onFogPointerUp($event)"
              (pointerleave)="onFogPointerUp($event)"
            ></canvas>

            <!-- Distance Ruler Overlay (#200) -->
            <svg
              *ngIf="rulerMode || rulerResult"
              class="ruler-overlay"
              [class.ruler-active]="rulerMode"
              [attr.viewBox]="'0 0 ' + getCanvasWidth() + ' ' + getCanvasHeight()"
              [style.width.px]="getCanvasWidth()"
              [style.height.px]="getCanvasHeight()"
              (pointerdown)="onRulerPointerDown($event)"
              (pointermove)="onRulerPointerMove($event)"
              (pointerup)="onRulerPointerUp($event)"
              (pointercancel)="onRulerPointerUp($event)"
            >
              <g *ngIf="rulerResult as r">
                <line
                  [attr.x1]="r.startPx.x"
                  [attr.y1]="r.startPx.y"
                  [attr.x2]="r.endPx.x"
                  [attr.y2]="r.endPx.y"
                  class="ruler-line"
                />
                <circle [attr.cx]="r.startPx.x" [attr.cy]="r.startPx.y" r="4" class="ruler-endpoint" />
                <circle [attr.cx]="r.endPx.x" [attr.cy]="r.endPx.y" r="4" class="ruler-endpoint" />
              </g>
            </svg>
            <div
              *ngIf="rulerResult as r"
              class="ruler-badge"
              [style.left.px]="(r.startPx.x + r.endPx.x) / 2"
              [style.top.px]="(r.startPx.y + r.endPx.y) / 2"
              [style.transform]="'translate(-50%, -120%) scale(' + (1 / (zoomLevel || 1)) + ')'"
            >
              {{ r.feet }} ft ({{ r.cells }} sq)
            </div>

            <!-- Tokens -->
            <div *ngFor="let token of displayState()?.tokens"
                 class="vtt-token"
                 [class.hidden-token]="(token.is_hidden && role !== 'dm') || !isTokenVisibleByLighting(token)"
                 [class.active-turn-token]="isTokenActiveTurn(token)"
                 [class.aoe-affected-token]="isTokenAffectedByAoe(token)"
                 [class.ring-2]="role === 'dm' && selectedTokenId === token.id"
                 [class.ring-accent]="role === 'dm' && selectedTokenId === token.id"
                 [style.opacity]="token.is_hidden ? 0.5 : 1"
                 [style.width.px]="getTokenDimension(token)"
                 [style.height.px]="getTokenDimension(token)"
                 (click)="selectToken(token.id)"
                 cdkDrag
                 [cdkDragFreeDragPosition]="{x: token.x, y: token.y}"
                 (cdkDragEnded)="onDragEnded($event, token)"
                 [cdkDragDisabled]="!canMoveToken(token) || rulerMode || tacticalTool !== 'none' || lightingTool !== 'none'">

              <img *ngIf="token.image_url" [src]="token.image_url" class="token-img"
                   [style.width.px]="getTokenInnerDimension(token)"
                   [style.height.px]="getTokenInnerDimension(token)"
                   [class.enemy-border]="token.is_enemy" [class.player-border]="!token.is_enemy">
              <div *ngIf="!token.image_url" class="token-fallback"
                   [style.width.px]="getTokenInnerDimension(token)"
                   [style.height.px]="getTokenInnerDimension(token)"
                   [style.fontSize.px]="getTokenFontSize(token)"
                   [class.enemy-fallback]="token.is_enemy" [class.player-fallback]="!token.is_enemy">
                {{ token.name.charAt(0) }}
              </div>

              <div class="token-label">
                {{ token.name }}
                <span *ngIf="getTokenScale(token) > 1" class="text-micro opacity-75">({{ getTokenScale(token) }}x{{ getTokenScale(token) }})</span>
              </div>

              <div *ngIf="role === 'dm'" class="token-actions">
                <button
                  (click)="toggleTokenHidden(token, $event)"
                  class="hide-token-btn"
                  type="button"
                  [title]="token.is_hidden ? 'Reveal Token to Players' : 'Hide Token from Players'"
                  [attr.aria-label]="token.is_hidden ? 'Reveal token' : 'Hide token'"
                >
                  {{ token.is_hidden ? '👁️' : '🙈' }}
                </button>
                <button (click)="cycleTokenSize(token, $event)" class="size-token-btn" type="button" title="Cycle Size (Medium/Large/Huge/Gargantuan)" aria-label="Cycle token size">
                  {{ getTokenScale(token) }}x
                </button>
                <button (click)="removeToken(token.id)" class="remove-token-btn" type="button" title="Remove Token" aria-label="Remove token">
                  <forge-icon name="close" size="xs" />
                </button>
              </div>

              <ng-container *ngIf="getTokenHp(token) as hpInfo">
                <div class="token-hp-bar" *ngIf="role === 'dm' || !token.is_enemy"
                     [style.width.px]="getTokenInnerDimension(token)"
                     role="meter" aria-label="Hit points" aria-valuemin="0" [attr.aria-valuemax]="hpInfo.max_hp" [attr.aria-valuenow]="hpInfo.hp">
                  <div class="hp-fill" [style.width.%]="getHpPercent(hpInfo)"></div>
                </div>
              </ng-container>
            </div>
          </div>
        </div>
      </div>
    </div>

      <!-- Map Background Modal -->
      <forge-modal
        [open]="showMapModal"
        (openChange)="showMapModal = $event"
        title="Configure VTT Map"
        maxWidth="480px">
        <div class="flex flex-col gap-4 p-4">
          <div>
            <label class="block text-label font-semibold text-muted mb-1">Map Image URL</label>
            <input
              forgeInput
              type="text"
              placeholder="https://..."
              [(ngModel)]="mapUrlInput"
              class="w-full text-body"
            />
          </div>
          <div>
            <label class="block text-label font-semibold text-muted mb-1">Or Upload Battlemap Image</label>
            <input
              type="file"
              accept="image/*"
              [disabled]="uploadingMap || !campaignName"
              (change)="onMapFileSelected($event)"
              class="block w-full text-label text-muted file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border file:border-hairline file:bg-surface file:text-ink hover:file:border-accent"
            />
            <p *ngIf="uploadingMap" class="text-micro text-gold mt-1">Uploading map asset...</p>
            <p *ngIf="mapUploadError" class="text-micro text-crimson mt-1">{{ mapUploadError }}</p>
          </div>
          <div>
            <label class="block text-label font-semibold text-muted mb-1">Grid Cell Size (px)</label>
            <input
              forgeInput
              type="number"
              min="20"
              max="200"
              [(ngModel)]="gridSizeInput"
              class="w-32 text-body"
            />
          </div>
          <div class="flex justify-end gap-2 mt-4">
            <button forgeButton variant="secondary" size="sm" type="button" (click)="showMapModal = false">Cancel</button>
            <button forgeButton variant="primary" size="sm" type="button" (click)="applyMapBackground()">Apply Map</button>
          </div>
        </div>
      </forge-modal>

      <!-- Scene Manager Modal (#156) -->
      <forge-modal
        [open]="showSceneModal"
        (openChange)="showSceneModal = $event"
        title="🗺️ Campaign Scenes & Maps"
        maxWidth="680px">
        <div class="flex flex-col gap-4 p-2">
          <!-- Error banner -->
          <div *ngIf="sceneError" class="rounded-lg border border-crimson/40 bg-crimson/10 p-3 text-body text-crimson">
            ⚠️ {{ sceneError }}
          </div>

          <!-- Tab Selector -->
          <div class="flex gap-2 border-b border-hairline pb-2">
            <button
              forgeButton
              [variant]="sceneModalTab === 'scenes' ? 'primary' : 'ghost'"
              size="sm"
              type="button"
              (click)="setSceneModalTab('scenes')"
            >
              🗺️ Scenes ({{ scenes.length }})
            </button>
            <button
              forgeButton
              [variant]="sceneModalTab === 'history' ? 'primary' : 'ghost'"
              size="sm"
              type="button"
              (click)="setSceneModalTab('history')"
            >
              📜 Scene History
            </button>
          </div>

          <!-- Scenes Tab Content -->
          <ng-container *ngIf="sceneModalTab === 'scenes'">
            <!-- Loading state -->
            <div *ngIf="loadingScenes" class="flex justify-center py-6">
              <forge-spinner size="md" label="Loading scenes" />
            </div>

            <!-- Scene List -->
            <div *ngIf="!loadingScenes" class="flex flex-col gap-2 max-h-70 overflow-y-auto">
              <div
                *ngFor="let scene of scenes"
                class="flex flex-col p-3 rounded-lg border border-hairline bg-surface/40 hover:bg-surface/70 transition-colors"
                [class.border-gold]="scene.is_active_scene"
              >
                <div class="flex items-center justify-between">
                  <div class="flex flex-col gap-1 min-w-0">
                    <div class="flex items-center gap-2">
                      <span class="font-semibold text-ink truncate">{{ scene.name }}</span>
                      <span *ngIf="scene.is_active_scene" class="text-micro font-bold px-1.5 py-0.5 rounded bg-gold/20 text-gold border border-gold/40">
                        ACTIVE
                      </span>
                    </div>
                    <div class="text-micro text-muted">
                      Grid: {{ scene.grid.width }}x{{ scene.grid.height }} ({{ scene.grid.cell_size }}px) · Tokens: {{ scene.tokens.length || 0 }} · Fog: {{ scene.fog.enabled ? 'Enabled' : 'Disabled' }}
                    </div>
                  </div>

                  <div class="flex items-center gap-1.5 shrink-0">
                    <button
                      *ngIf="!scene.is_active_scene"
                      forgeButton
                      variant="secondary"
                      size="sm"
                      type="button"
                      (click)="openPrepMode(scene)"
                      title="Edit this scene offline (walls, hidden creatures, lighting) without showing players"
                    >
                      🛠️ Prep
                    </button>
                    <button
                      *ngIf="!scene.is_active_scene"
                      forgeButton
                      variant="primary"
                      size="sm"
                      (click)="activateScene(scene)"
                      title="Activate this scene for players"
                    >
                      Activate
                    </button>
                    <button
                      forgeButton
                      [variant]="expandedSceneNotesId === scene.scene_id ? 'primary' : 'ghost'"
                      size="sm"
                      type="button"
                      (click)="toggleSceneNotes(scene)"
                      title="Edit Scene Name & DM Notes"
                    >
                      📝 Notes
                    </button>
                    <button
                      forgeButton
                      variant="ghost"
                      size="sm"
                      (click)="duplicateScene(scene)"
                      title="Duplicate scene"
                    >
                      📑 Clone
                    </button>
                    <button
                      *ngIf="!scene.is_active_scene"
                      forgeButton
                      variant="danger"
                      size="sm"
                      (click)="deleteScene(scene)"
                      title="Delete scene"
                    >
                      🗑️
                    </button>
                  </div>
                </div>

                <!-- Inline DM Notes Editor -->
                <div *ngIf="expandedSceneNotesId === scene.scene_id" class="mt-3 pt-3 border-t border-hairline flex flex-col gap-2">
                  <div>
                    <label class="block text-micro font-semibold text-muted mb-1">Scene Name</label>
                    <input
                      forgeInput
                      type="text"
                      [(ngModel)]="scene.name"
                      class="w-full text-body"
                    />
                  </div>
                  <div>
                    <label class="block text-micro font-semibold text-muted mb-1">DM Notes (Secret)</label>
                    <textarea
                      forgeInput
                      rows="3"
                      [(ngModel)]="scene.dm_notes"
                      placeholder="DM notes, secrets, monster tactics, traps..."
                      class="w-full text-body font-sans"
                    ></textarea>
                  </div>
                  <div class="flex justify-end gap-2 mt-1">
                    <button
                      forgeButton
                      variant="secondary"
                      size="sm"
                      type="button"
                      (click)="expandedSceneNotesId = null"
                    >
                      Cancel
                    </button>
                    <button
                      forgeButton
                      variant="primary"
                      size="sm"
                      type="button"
                      (click)="saveSceneNotes(scene)"
                    >
                      💾 Save Notes
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <!-- Import Universal VTT (.dd2vtt / .uvtt) (#279) -->
            <div class="border-t border-hairline pt-3 mt-1 flex flex-wrap items-center justify-between gap-2">
              <div class="min-w-0">
                <h4 class="font-semibold text-label text-ink">📦 Import Universal VTT (.dd2vtt / .uvtt)</h4>
                <p class="text-micro text-muted">
                  Import Dungeon Alchemist or Dungeondraft maps with auto-grid, walls, doors &amp; lights as an offline prep scene.
                </p>
              </div>
              <div class="inline-flex items-center">
                <input
                  #uvttFileInput
                  type="file"
                  accept=".dd2vtt,.uvtt,.json"
                  class="sr-only"
                  [disabled]="importingUvtt"
                  (change)="onUvttFileSelected($event)"
                />
                <button
                  forgeButton
                  variant="secondary"
                  size="sm"
                  type="button"
                  [loading]="importingUvtt"
                  (click)="uvttFileInput.click()"
                >
                  📦 Upload .dd2vtt
                </button>
              </div>
            </div>

            <!-- Create New Scene Form -->
            <div class="border-t border-hairline pt-3 mt-1 flex flex-col gap-3">
              <h4 class="font-semibold text-title text-ink">Create New Scene</h4>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label class="block text-label text-muted font-semibold mb-1">Scene Name</label>
                  <input
                    forgeInput
                    type="text"
                    placeholder="e.g. Dungeon Level 2"
                    [(ngModel)]="newSceneName"
                    class="w-full text-body"
                  />
                </div>
                <div>
                  <label class="block text-label text-muted font-semibold mb-1">Map Image URL (Optional)</label>
                  <input
                    forgeInput
                    type="text"
                    placeholder="https://..."
                    [(ngModel)]="newSceneMapUrl"
                    class="w-full text-body"
                  />
                </div>
              </div>
              <div class="grid grid-cols-3 gap-3">
                <div>
                  <label class="block text-label text-muted font-semibold mb-1">Width (Cells)</label>
                  <input
                    forgeInput
                    type="number"
                    min="5"
                    max="150"
                    [(ngModel)]="newSceneWidth"
                    class="w-full text-body"
                  />
                </div>
                <div>
                  <label class="block text-label text-muted font-semibold mb-1">Height (Cells)</label>
                  <input
                    forgeInput
                    type="number"
                    min="5"
                    max="150"
                    [(ngModel)]="newSceneHeight"
                    class="w-full text-body"
                  />
                </div>
                <div>
                  <label class="block text-label text-muted font-semibold mb-1">Cell Size (px)</label>
                  <input
                    forgeInput
                    type="number"
                    min="20"
                    max="200"
                    [(ngModel)]="newSceneCellSize"
                    class="w-full text-body"
                  />
                </div>
              </div>
              <div class="flex justify-end gap-2 mt-1">
                <button
                  forgeButton
                  variant="primary"
                  size="sm"
                  type="button"
                  [disabled]="!newSceneName.trim()"
                  (click)="createScene()"
                >
                  + Create Scene
                </button>
              </div>
            </div>
          </ng-container>

          <!-- Scene History Tab Content -->
          <ng-container *ngIf="sceneModalTab === 'history'">
            <div class="flex flex-col gap-2 max-h-87.5 overflow-y-auto">
              <div *ngIf="loadingHistory" class="flex justify-center py-6">
                <forge-spinner size="md" label="Loading scene history" />
              </div>
              <div *ngIf="!loadingHistory && sceneHistory.length === 0" class="text-micro text-muted p-4 text-center">
                No scene activation history recorded yet.
              </div>
              <div
                *ngFor="let h of sceneHistory"
                class="flex items-center justify-between p-2.5 rounded-lg border border-hairline bg-surface/30 text-body"
              >
                <div class="flex flex-col gap-0.5">
                  <span class="font-semibold text-ink">🎬 {{ h.scene_name }}</span>
                  <span class="text-micro text-muted">Scene ID: {{ h.scene_id }}</span>
                </div>
                <div class="text-right text-micro text-muted">
                  <div>{{ h.activated_at | date:'medium' }}</div>
                  <div class="text-micro opacity-75">by user: {{ h.activated_by_user_id }}</div>
                </div>
              </div>
            </div>
          </ng-container>

          <div class="flex justify-end border-t border-hairline pt-3 mt-2">
            <button forgeButton variant="secondary" size="sm" type="button" (click)="showSceneModal = false">
              Close
            </button>
          </div>
        </div>
      </forge-modal>
  `,
  styles: [`
    .vtt-container {
      width: 100%;
      height: 600px;
      background: var(--color-deep);
      border: 1px solid var(--color-hairline);
      border-radius: 8px;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      margin-top: 24px;
      transition: height 0.3s ease;
    }
    @media (prefers-reduced-motion: reduce) {
      .vtt-container { transition: none; }
    }
    .vtt-container.minimized {
      height: 48px;
    }
    .vtt-container.vtt-fullscreen {
      height: 100vh;
      height: 100dvh;
      margin-top: 0;
      border: none;
      border-radius: 0;
    }
    .vtt-controls {
      min-height: 48px;
      box-sizing: border-box;
      flex-wrap: wrap;
    }
    .vtt-canvas {
      flex: 1;
      position: relative;
      overflow: auto;
      background-color: var(--color-deep);
    }
    .vtt-stage-wrapper {
      position: relative;
    }
    .vtt-stage {
      position: relative;
      transform-origin: top left;
      background-color: var(--color-deep);
      background-repeat: no-repeat;
      background-position: top left;
      background-size: 100% 100%;
    }
    .grid-overlay {
      position: absolute;
      inset: 0;
      pointer-events: none;
      background-image: linear-gradient(to right, color-mix(in srgb, var(--color-ink) 10%, transparent) 1px, transparent 1px),
                        linear-gradient(to bottom, color-mix(in srgb, var(--color-ink) 10%, transparent) 1px, transparent 1px);
    }
    .fog-canvas {
      position: absolute;
      top: 0;
      left: 0;
      z-index: 5;
      pointer-events: none;
    }
    .fog-canvas.paint-mode {
      pointer-events: auto;
      cursor: crosshair;
      z-index: 25;
      touch-action: none;
    }
    .ruler-overlay {
      position: absolute;
      top: 0;
      left: 0;
      z-index: 28;
      pointer-events: none;
    }
    .ruler-overlay.ruler-active {
      pointer-events: auto;
      cursor: crosshair;
      touch-action: none;
    }
    .ruler-line {
      stroke: var(--color-gold);
      stroke-width: 3;
      stroke-dasharray: 6 4;
    }
    .ruler-endpoint {
      fill: var(--color-gold);
      stroke: var(--color-deep);
      stroke-width: 1.5;
    }
    .ruler-badge {
      position: absolute;
      transform: translate(-50%, -120%);
      z-index: 29;
      pointer-events: none;
      background: color-mix(in srgb, var(--color-surface) 92%, transparent);
      color: var(--color-gold);
      border: 1px solid color-mix(in srgb, var(--color-gold) 55%, transparent);
      border-radius: 999px;
      padding: 2px 8px;
      font-size: var(--text-micro);
      font-weight: 700;
      white-space: nowrap;
      box-shadow: var(--shadow-card);
    }
    .vtt-token {
      position: absolute;
      cursor: grab;
      z-index: 10;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
    }
    .vtt-token:active { cursor: grabbing; }
    .hidden-token { display: none !important; }
    .aoe-affected-token {
      outline: 2.5px dashed var(--color-crimson);
      outline-offset: 2px;
      border-radius: 999px;
      box-shadow: 0 0 12px color-mix(in srgb, var(--color-crimson) 65%, transparent);
    }
    .active-turn-token {
      z-index: 15;
    }
    .active-turn-token .token-img,
    .active-turn-token .token-fallback {
      box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-gold) 80%, transparent),
                  0 0 18px color-mix(in srgb, var(--color-gold) 65%, transparent);
    }

    .token-img {
      border-radius: 50%;
      object-fit: cover;
      border: 2px solid;
    }
    .enemy-border { border-color: var(--color-red); }
    .player-border { border-color: var(--color-cobalt); }

    .token-fallback {
      border-radius: 50%;
      display: flex; align-items: center; justify-content: center;
      color: var(--color-ink); font-weight: bold;
      border: 2px solid var(--color-hairline-hover);
    }
    .enemy-fallback { background: color-mix(in srgb, var(--color-red) 35%, var(--color-surface)); }
    .player-fallback { background: color-mix(in srgb, var(--color-cobalt) 35%, var(--color-surface)); }

    .token-label {
      position: absolute;
      bottom: -15px;
      max-width: calc(100% + 14px);
      overflow: hidden;
      text-overflow: ellipsis;
      background: color-mix(in srgb, var(--color-surface) 85%, transparent);
      color: var(--color-ink);
      font-size: var(--text-micro);
      padding: 1px 4px;
      border-radius: 4px;
      white-space: nowrap;
      pointer-events: none;
    }

    .token-actions {
      position: absolute;
      top: -12px;
      right: -12px;
      display: none;
      align-items: center;
      gap: 3px;
      z-index: 20;
    }
    .vtt-token:hover .token-actions,
    .vtt-token:focus-within .token-actions {
      display: flex;
    }
    @media (hover: none) {
      .vtt-token .token-actions {
        display: flex;
      }
    }

    .size-token-btn,
    .hide-token-btn {
      background: var(--color-surface);
      color: var(--color-accent);
      border: 1px solid var(--color-accent);
      border-radius: 4px;
      padding: 0 4px;
      min-width: 28px;
      min-height: 28px;
      height: 28px;
      font-size: var(--text-micro);
      font-weight: bold;
      cursor: pointer;
    }
    .hide-token-btn {
      color: var(--color-gold);
      border-color: var(--color-gold);
    }
    .size-token-btn:focus-visible,
    .hide-token-btn:focus-visible {
      outline: 2px solid var(--color-accent);
    }

    .remove-token-btn {
      background: var(--color-surface);
      color: var(--color-red);
      border: 1px solid var(--color-red);
      border-radius: 50%;
      min-width: 28px;
      min-height: 28px;
      width: 28px;
      height: 28px;
      font-size: 14px;
      line-height: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
    }
    .remove-token-btn:focus-visible {
      outline: 2px solid var(--color-accent);
      outline-offset: 2px;
    }

    .token-hp-bar {
      position: absolute;
      top: -5px;
      width: 40px;
      height: 4px;
      background: var(--color-surface);
      border-radius: 2px;
      overflow: hidden;
    }
    .hp-fill {
      height: 100%;
      background: var(--color-emerald);
    }
  `]
})
export class VttGridComponent implements OnInit, AfterViewInit, OnChanges {
  @Input() role: 'dm' | 'player' = 'player';
  @Input() characterName?: string;
  @Input() combatants: InitiativeCombatant[] = [];
  @Input() activeCombatantId: string | null = null;
  @Input() campaignName?: string;
  @Input() fullscreen = false;

  private _fogCanvasRef?: ElementRef<HTMLCanvasElement>;
  @ViewChild('fogCanvas')
  set fogCanvasRef(ref: ElementRef<HTMLCanvasElement> | undefined) {
    this._fogCanvasRef = ref;
    if (ref) {
      requestAnimationFrame(() => this.renderFogCanvas());
    }
  }
  get fogCanvasRef(): ElementRef<HTMLCanvasElement> | undefined {
    return this._fogCanvasRef;
  }
  @ViewChild('vttStage') vttStageRef?: ElementRef<HTMLDivElement>;

  wsService = inject(WebSocketService);
  http = inject(HttpClient);
  private readonly assetService = inject(AssetService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly confirmDialog = inject(ForgeConfirmService);
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly sanitizer = inject(DomSanitizer);
  readonly vttState = this.wsService.vttState;

  private mapBlobUrl: string | null = null;
  private loadedMapSourceUrl: string | null = null;
  private mapLoadSub?: Subscription;

  isMinimized = false;
  showMapModal = false;
  mapUrlInput = '';
  gridSizeInput = 50;
  uploadingMap = false;
  mapUploadError: string | null = null;

  // Zoom & Ruler state (#200)
  zoomLevel = 1;
  rulerMode = false;
  rulerResult: {
    startPx: { x: number; y: number };
    endPx: { x: number; y: number };
    cells: number;
    feet: number;
  } | null = null;
  private isMeasuringRuler = false;
  private rulerStartCell: { cx: number; cy: number } | null = null;
  private cachedStageRect: DOMRect | null = null;

  get zoomPercent(): number {
    return Math.round(this.zoomLevel * 100);
  }

  // Scene management state (#156)
  showSceneModal = false;
  sceneModalTab: 'scenes' | 'history' = 'scenes';
  scenes: VTTScene[] = [];
  sceneHistory: VTTSceneHistory[] = [];
  loadingScenes = false;
  loadingHistory = false;
  isMutatingScene = false;
  sceneError: string | null = null;
  expandedSceneNotesId: string | null = null;
  newSceneName = '';
  newSceneMapUrl = '';
  newSceneCellSize = 50;
  newSceneWidth = 30;
  newSceneHeight = 30;

  // Fog of war state (#157)
  fogBrushMode: 'reveal' | 'hide' | 'rect_reveal' | 'rect_hide' | null = null;
  fogBrushSize = 1; // 1 or 3
  private isPaintingFog = false;
  private paintedFogCells = new Set<string>();
  rectStartCol: number | null = null;
  rectStartRow: number | null = null;
  rectCurrentCol: number | null = null;
  rectCurrentRow: number | null = null;

  // Cached bounding rect on mousedown to avoid layout thrashing during mousemove
  private cachedCanvasRect: DOMRect | null = null;

  // Guard effect cache to prevent redraws on token moves/HP changes
  private lastFogEnabled?: boolean;
  private lastFogRevealed?: number[];
  private lastFogRevealedSet?: Set<number>;
  private lastGridWidth?: number;
  private lastGridHeight?: number;
  private lastGridCellSize?: number;

  private hasFogRevealedChanged(current?: number[]): boolean {
    if (!current && !this.lastFogRevealed) return false;
    if (!current || !this.lastFogRevealed) return true;
    if (current === this.lastFogRevealed) return false;
    if (current.length !== this.lastFogRevealed.length) return true;

    // Fast check: element-by-element equality in order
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

    // Fallback: check set membership in case array order changed
    const lastSet = this.lastFogRevealedSet || new Set(last);
    for (let i = 0; i < len; i++) {
      if (!lastSet.has(current[i])) {
        return true;
      }
    }
    return false;
  }

  private authService = inject(AuthService);

  // Scene Prep & Dynamic Lighting State (#279)
  readonly prepScene = signal<VTTScene | null>(null);
  isSavingPrep = false;
  importingUvtt = false;
  spawnEnemiesHidden = true;
  selectedTokenId: string | null = null;
  lightingTool: VttLightingTool = 'none';
  draftWall: DraftWallLine | null = null;
  private isDrawingWall = false;

  readonly displayState = computed<VTTState | null>(() => {
    const prep = this.prepScene();
    if (prep) {
      return {
        is_active: true,
        active_scene_id: prep.scene_id,
        scene_name: prep.name,
        grid: prep.grid,
        tokens: prep.tokens || [],
        fog: prep.fog || { enabled: false, revealed: [] },
        aoe_templates: prep.aoe_templates || [],
        annotations: prep.annotations || [],
        walls: prep.walls || [],
        lights: prep.lights || [],
        dynamic_lighting_enabled: !!prep.dynamic_lighting_enabled,
        global_darkness: !!prep.global_darkness,
        vibe_preset: this.wsService.activeVibePreset?.() ?? null,
      };
    }
    return this.vttState();
  });

  // Tactical Upgrades State (#265)
  tacticalTool: VttTacticalTool = 'none';
  aoeShape: VTTAoeShape = 'sphere';
  aoeSizeFt = 20;
  aoeColor = '#f97316';
  drawColor = '#38bdf8';
  draftAoe: VTTAoeTemplate | null = null;
  draftStroke: VTTAnnotationPoint[] = [];
  activePings: VTTPingEvent[] = [];
  private isDraggingAoe = false;
  private isDrawingAnnotation = false;
  private pingTimers = new Set<ReturnType<typeof setTimeout>>();

  get currentUserId(): string | null {
    return this.authService.currentUser()?.id ?? null;
  }

  get activeVibeMeta(): VTTVibeMeta | null {
    const id = this.wsService.activeVibePreset();
    if (!id) return null;
    return VTT_VIBE_PRESETS.find((v) => v.id === id) ?? null;
  }

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.mapLoadSub?.unsubscribe();
      this.revokeMapBlob();
      for (const t of this.pingTimers) clearTimeout(t);
      this.pingTimers.clear();
    });

    this.wsService.messages$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((msg) => {
        if (msg.type === 'vtt_ping' && msg.payload) {
          this.pushActivePing(msg.payload as VTTPingEvent);
        }
      });

    effect(() => {
      // Guard component effect: Only trigger renderFogCanvas when fog or grid dimensions change
      const state = this.displayState();
      const fogEnabled = state?.fog?.enabled;
      const fogRevealed = state?.fog?.revealed;
      const gridW = state?.grid?.width;
      const gridH = state?.grid?.height;
      const cellSize = state?.grid?.cell_size;
      const bgUrl = state?.grid?.background_image_url;

      this.syncMapBackgroundUrl(bgUrl);

      const revealedChanged = this.hasFogRevealedChanged(fogRevealed);

      if (
        fogEnabled !== this.lastFogEnabled ||
        revealedChanged ||
        gridW !== this.lastGridWidth ||
        gridH !== this.lastGridHeight ||
        cellSize !== this.lastGridCellSize
      ) {
        this.lastFogEnabled = fogEnabled;
        this.lastFogRevealed = fogRevealed ? [...fogRevealed] : undefined;
        this.lastFogRevealedSet = fogRevealed ? new Set(fogRevealed) : undefined;
        this.lastGridWidth = gridW;
        this.lastGridHeight = gridH;
        this.lastGridCellSize = cellSize;
        requestAnimationFrame(() => this.renderFogCanvas());
      }
    });
  }

  private revokeMapBlob(): void {
    if (this.mapBlobUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(this.mapBlobUrl);
    }
    this.mapBlobUrl = null;
  }

  private isProtectedAssetUrl(url: string): boolean {
    return /\/api\/v1\/campaigns\/[^/]+\/assets\//.test(url);
  }

  private resolveAssetRequestUrl(url: string): string {
    if (url.startsWith('/api/v1/') && environment.apiBaseUrl !== '/api/v1') {
      return `${environment.apiBaseUrl}${url.slice('/api/v1'.length)}`;
    }
    return url;
  }

  private syncMapBackgroundUrl(url?: string): void {
    const clean = (url || '').trim();
    if (!clean || !this.isProtectedAssetUrl(clean)) {
      if (this.loadedMapSourceUrl !== null || this.mapBlobUrl !== null) {
        this.mapLoadSub?.unsubscribe();
        this.loadedMapSourceUrl = null;
        this.revokeMapBlob();
        this.cdr.markForCheck();
      }
      return;
    }
    if (clean === this.loadedMapSourceUrl) return;

    this.loadedMapSourceUrl = clean;
    this.mapLoadSub?.unsubscribe();
    this.revokeMapBlob();

    const requestUrl = this.resolveAssetRequestUrl(clean);
    this.mapLoadSub = this.http
      .get(requestUrl, { responseType: 'blob' })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blob) => {
          if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
          this.revokeMapBlob();
          this.mapBlobUrl = URL.createObjectURL(blob);
          this.cdr.markForCheck();
        },
        error: () => {
          this.revokeMapBlob();
          this.cdr.markForCheck();
        },
      });
  }

  ngOnInit(): void {}

  ngAfterViewInit(): void {
    this.renderFogCanvas();
  }

  getCanvasWidth(): number {
    const grid = this.displayState()?.grid;
    return (grid?.width || 30) * (grid?.cell_size || 50);
  }

  getCanvasHeight(): number {
    const grid = this.displayState()?.grid;
    return (grid?.height || 30) * (grid?.cell_size || 50);
  }

  getBackgroundImageStyle(): SafeStyle | string {
    const url = (this.displayState()?.grid?.background_image_url || '').trim();
    if (!url) return 'none';
    if (this.isProtectedAssetUrl(url)) {
      return this.mapBlobUrl
        ? this.sanitizer.bypassSecurityTrustStyle(`url("${this.mapBlobUrl}")`)
        : 'none';
    }
    if (!this.isSafeCssImageUrl(url)) {
      return 'none';
    }
    const safeUrl = url.replace(/["\\()\n\r]/g, '');
    return `url("${safeUrl}")`;
  }

  private isSafeCssImageUrl(url: string): boolean {
    if (/[\n\r"\\()]/.test(url)) return false;
    if (url.startsWith('/') || url.startsWith('assets/')) return true;
    try {
      const parsed = new URL(url, 'http://localhost');
      return ['http:', 'https:', 'blob:'].includes(parsed.protocol);
    } catch {
      return false;
    }
  }

  toggleMinimize(): void {
    this.isMinimized = !this.isMinimized;
    if (!this.isMinimized) {
      requestAnimationFrame(() => this.renderFogCanvas());
    }
  }

  canMoveToken(token: VTTToken): boolean {
    if (this.role === 'dm') return true;
    if (this.characterName && token.name.toLowerCase() === this.characterName.toLowerCase()) return true;
    return false;
  }

  onDragEnded(event: CdkDragEnd, token: VTTToken): void {
    const position = event.source.getFreeDragPosition();
    const scale = this.zoomLevel || 1;
    const scaledX = token.x + (position.x - token.x) / scale;
    const scaledY = token.y + (position.y - token.y) / scale;
    const state = this.displayState();
    // Snap to grid (cell_size) and clamp to canvas boundaries
    const cellSize = state?.grid?.cell_size || 50;
    const gridCols = state?.grid?.width || 30;
    const gridRows = state?.grid?.height || 30;
    const tokenCells = this.getTokenScale(token);
    const maxX = Math.max(0, (gridCols - tokenCells) * cellSize);
    const maxY = Math.max(0, (gridRows - tokenCells) * cellSize);

    const rawSnappedX = Math.round(scaledX / cellSize) * cellSize;
    const rawSnappedY = Math.round(scaledY / cellSize) * cellSize;
    const snappedX = Math.max(0, Math.min(rawSnappedX, maxX));
    const snappedY = Math.max(0, Math.min(rawSnappedY, maxY));

    // Update local immediately for responsiveness
    event.source.setFreeDragPosition({x: snappedX, y: snappedY});
    token.x = snappedX;
    token.y = snappedY;
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps
          ? {
              ...ps,
              tokens: (ps.tokens || []).map((t) =>
                t.id === token.id ? { ...t, x: snappedX, y: snappedY } : t
              ),
            }
          : ps
      );
      return;
    }
    this.wsService.vttState.update((s) => {
      if (!s) return s;
      return {
        ...s,
        tokens: s.tokens.map((t) =>
          t.id === token.id ? { ...t, x: snappedX, y: snappedY } : t
        ),
      };
    });

    // Broadcast
    this.wsService.sendVttMove(token.id, snappedX, snappedY);
  }

  openInNewTab(): void {
    if (!this.campaignName || typeof window === 'undefined') return;
    const base = `/vtt/${encodeURIComponent(this.campaignName)}`;
    const query =
      this.role === 'player' && this.characterName
        ? `?character=${encodeURIComponent(this.characterName)}`
        : '';
    window.open(`${base}${query}`, '_blank', 'noopener');
  }

  closeGrid(): void {
    if (this.prepScene()) {
      this.exitPrepMode();
      return;
    }
    if (this.role === 'dm') {
      this.wsService.sendVttToggle(false);
    }
  }

  parseCreatureSize(rawSize: any): number {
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

  getTokenScale(token: VTTToken): number {
    const s = Number(token?.size);
    return Number.isFinite(s) && s >= 1 ? s : 1;
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (
      (changes['campaignName'] && !changes['campaignName'].firstChange) ||
      (changes['role'] && !changes['role'].firstChange)
    ) {
      this.exitPrepMode();
    }
  }

  getTokenDimension(token: VTTToken): number {
    const cellSize = this.displayState()?.grid?.cell_size || 50;
    return cellSize * this.getTokenScale(token);
  }

  getTokenInnerDimension(token: VTTToken): number {
    const dim = this.getTokenDimension(token);
    return Math.max(30, dim - 10);
  }

  getTokenFontSize(token: VTTToken): number {
    const scale = this.getTokenScale(token);
    return Math.max(16, 14 * scale);
  }

  adjustZoom(delta: number): void {
    this.setZoom(this.zoomLevel + delta);
  }

  setZoom(level: number): void {
    const clamped = Math.max(0.5, Math.min(2.5, Math.round(level * 100) / 100));
    this.zoomLevel = clamped;
  }

  onCanvasWheel(event: WheelEvent): void {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    this.adjustZoom(event.deltaY < 0 ? 0.1 : -0.1);
  }

  toggleRuler(): void {
    this.rulerMode = !this.rulerMode;
    if (!this.rulerMode) {
      this.isMeasuringRuler = false;
      this.rulerStartCell = null;
      this.rulerResult = null;
      this.cachedStageRect = null;
    } else {
      this.fogBrushMode = null;
      this.tacticalTool = 'none';
      this.lightingTool = 'none';
      this.draftAoe = null;
      this.draftStroke = [];
      this.draftWall = null;
      this.isDraggingAoe = false;
      this.isDrawingAnnotation = false;
      this.isDrawingWall = false;
    }
  }

  calculateGridDistanceFeet(c1: number, r1: number, c2: number, r2: number): { cells: number; feet: number } {
    const cells = Math.max(Math.abs(c2 - c1), Math.abs(r2 - r1));
    return { cells, feet: cells * 5 };
  }

  onRulerPointerDown(event: PointerEvent | MouseEvent): void {
    if (!this.rulerMode) return;
    event.preventDefault();
    if ('pointerId' in event && (event.target as HTMLElement)?.setPointerCapture) {
      try {
        (event.target as HTMLElement).setPointerCapture(event.pointerId);
      } catch (_) {}
    }
    const stageEl = this.vttStageRef?.nativeElement;
    this.cachedStageRect = stageEl ? stageEl.getBoundingClientRect() : null;
    const pt = this.getStageCoordsAtMouse(event);
    if (!pt) return;
    this.isMeasuringRuler = true;
    this.rulerStartCell = { cx: pt.cx, cy: pt.cy };
    this.updateRulerResult(pt.cx, pt.cy, pt.cx, pt.cy, pt.cellSize);
  }

  onRulerPointerMove(event: PointerEvent | MouseEvent): void {
    if (!this.isMeasuringRuler || !this.rulerStartCell) return;
    const pt = this.getStageCoordsAtMouse(event);
    if (!pt) return;
    this.updateRulerResult(this.rulerStartCell.cx, this.rulerStartCell.cy, pt.cx, pt.cy, pt.cellSize);
  }

  onRulerPointerUp(event?: PointerEvent | MouseEvent): void {
    if (event && 'pointerId' in event && (event.target as HTMLElement)?.releasePointerCapture) {
      try {
        (event.target as HTMLElement).releasePointerCapture(event.pointerId);
      } catch (_) {}
    }
    this.isMeasuringRuler = false;
    this.cachedStageRect = null;
  }

  private getStageCoordsAtMouse(event: MouseEvent): { cx: number; cy: number; cellSize: number } | null {
    const stageEl = this.vttStageRef?.nativeElement;
    const rect = this.cachedStageRect || stageEl?.getBoundingClientRect();
    if (!rect) return null;
    const cellSize = this.displayState()?.grid?.cell_size || 50;
    const gridW = this.displayState()?.grid?.width || 30;
    const gridH = this.displayState()?.grid?.height || 30;
    const scale = this.zoomLevel || 1;
    const localX = (event.clientX - rect.left) / scale;
    const localY = (event.clientY - rect.top) / scale;
    const cx = Math.max(0, Math.min(gridW - 1, Math.floor(localX / cellSize)));
    const cy = Math.max(0, Math.min(gridH - 1, Math.floor(localY / cellSize)));
    return { cx, cy, cellSize };
  }

  private updateRulerResult(c1: number, r1: number, c2: number, r2: number, cellSize: number): void {
    const { cells, feet } = this.calculateGridDistanceFeet(c1, r1, c2, r2);
    const half = cellSize / 2;
    this.rulerResult = {
      startPx: { x: c1 * cellSize + half, y: r1 * cellSize + half },
      endPx: { x: c2 * cellSize + half, y: r2 * cellSize + half },
      cells,
      feet,
    };
  }

  toggleTokenHidden(token: VTTToken, event: MouseEvent): void {
    event.stopPropagation();
    if (this.role !== 'dm') return;
    const updated: VTTToken = { ...token, is_hidden: !token.is_hidden };
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps ? { ...ps, tokens: (ps.tokens || []).map((t) => (t.id === token.id ? updated : t)) } : ps
      );
      return;
    }
    this.wsService.vttState.update((s) => {
      if (!s) return s;
      return {
        ...s,
        tokens: s.tokens.map((t) => (t.id === token.id ? updated : t)),
      };
    });
    this.wsService.sendVttAddToken(updated);
  }

  getTokenHp(token: VTTToken): { hp: number; max_hp: number } | null {
    const exact = this.combatants.find((c) => c.id === token.id);
    if (exact && exact.max_hp) {
      return { hp: exact.hp, max_hp: exact.max_hp };
    }
    if (!token.is_enemy && token.name) {
      const byName = this.combatants.find(
        (c) => c.name.toLowerCase() === token.name.toLowerCase() && c.max_hp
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

  getHpPercent(hpInfo: { hp: number; max_hp: number }): number {
    if (!hpInfo.max_hp || hpInfo.max_hp <= 0) return 0;
    return Math.max(0, Math.min(100, (hpInfo.hp / hpInfo.max_hp) * 100));
  }

  isTokenActiveTurn(token: VTTToken): boolean {
    if (!this.activeCombatantId) return false;
    if (token.id === this.activeCombatantId) return true;
    const activeCombatant = this.combatants.find((c) => c.id === this.activeCombatantId);
    return !!activeCombatant && activeCombatant.name.toLowerCase() === token.name.toLowerCase();
  }

  cycleTokenSize(token: VTTToken, event: MouseEvent): void {
    event.stopPropagation();
    if (this.role !== 'dm') return;
    const current = this.getTokenScale(token);
    const nextSize = current >= 4 ? 1 : current + 1;
    const updated = { ...token, size: nextSize };
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps ? { ...ps, tokens: (ps.tokens || []).map((t) => (t.id === token.id ? updated : t)) } : ps
      );
      return;
    }
    this.wsService.vttState.update((s) => {
      if (!s) return s;
      return {
        ...s,
        tokens: s.tokens.map((t) => (t.id === token.id ? updated : t)),
      };
    });
    this.wsService.sendVttAddToken(updated);
  }

  addCombatantToken(combatantId: string) {
    if (!combatantId) return;
    const combatant = this.combatants.find(c => c.id === combatantId);
    if (!combatant) return;

    const state = this.displayState();
    const existingTokens = state?.tokens || [];
    const alreadyExists = existingTokens.some((t: VTTToken) => t.id === combatant.id);
    // Check if player token already exists to avoid duplicate hero tokens
    if (alreadyExists && combatant.is_player) {
      return;
    }

    let tokenName = combatant.name;
    const sameNameTokens = existingTokens.filter(t =>
      t.name.toLowerCase() === combatant.name.toLowerCase() ||
      new RegExp(`^${combatant.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*#\\d+$`, 'i').test(t.name)
    );
    if (sameNameTokens.length > 0 && !/(\s+\d+|\s*#\d+)$/.test(combatant.name)) {
      tokenName = `${combatant.name} #${sameNameTokens.length + 1}`;
    }

    const tokenId = alreadyExists
      ? `${combatant.id}_${sameNameTokens.length + 1}`
      : combatant.id;

    const cellSize = state?.grid?.cell_size || 50;
    const gridCols = state?.grid?.width || 30;
    const gridRows = state?.grid?.height || 30;
    const spanCols = Math.max(1, Math.min(8, gridCols - 2));
    const slot = existingTokens.length;
    const col = 2 + (slot % spanCols);
    const row = 2 + (Math.floor(slot / spanCols) % Math.max(1, gridRows - 2));

    const isEnemy = !combatant.is_player;
    const darkvisionFt = extractDarkvisionFromSenses((combatant as any).senses);
    const token: VTTToken = {
      id: tokenId,
      name: tokenName,
      x: col * cellSize,
      y: row * cellSize,
      size: this.parseCreatureSize(combatant.size || (combatant as any).creature_size),
      is_enemy: isEnemy,
      is_hidden: isEnemy && this.spawnEnemiesHidden,
      hp: combatant.hp,
      max_hp: combatant.max_hp,
      image_url: combatant.portrait || '',
      vision_ft: 60,
      darkvision_ft: darkvisionFt,
      light_bright_ft: 0,
      light_dim_ft: 0,
    };

    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps ? { ...ps, tokens: [...(ps.tokens || []), token] } : ps
      );
      return;
    }

    // Optimistic update
    this.wsService.vttState.update(s => {
      if (!s) return s;
      return { ...s, tokens: [...s.tokens, token] };
    });

    this.wsService.sendVttAddToken(token);
  }

  removeToken(tokenId: string) {
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps ? { ...ps, tokens: (ps.tokens || []).filter((t) => t.id !== tokenId) } : ps
      );
      return;
    }
    // Optimistic update
    this.wsService.vttState.update(s => {
      if (!s) return s;
      return { ...s, tokens: s.tokens.filter(t => t.id !== tokenId) };
    });
    this.wsService.sendVttRemoveToken(tokenId);
  }

  changeBackground() {
    if (this.role !== 'dm') return;
    this.mapUrlInput = this.displayState()?.grid?.background_image_url || 'https://i.imgur.com/G4hXqD7.jpg';
    this.gridSizeInput = this.displayState()?.grid?.cell_size || 50;
    this.mapUploadError = null;
    this.showMapModal = true;
  }

  onMapFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (!file || !this.campaignName) return;
    this.uploadingMap = true;
    this.mapUploadError = null;
    this.assetService
      .uploadAsset(this.campaignName, file)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.mapUrlInput = res.url;
          this.uploadingMap = false;
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.mapUploadError = err.error?.detail || 'Failed to upload map image.';
          this.uploadingMap = false;
          this.cdr.markForCheck();
        },
      });
  }

  applyMapBackground() {
    const url = this.mapUrlInput.trim();
    const cellSize = Math.max(20, Math.min(200, Number(this.gridSizeInput) || 50));
    if (url) {
      if (this.prepScene()) {
        this.prepScene.update((ps) =>
          ps ? { ...ps, grid: { ...ps.grid, background_image_url: url, cell_size: cellSize } } : ps
        );
        this.showMapModal = false;
        return;
      }
      // Optimistic update
      this.wsService.vttState.update(s => {
        if (!s) return s;
        return { ...s, grid: { ...s.grid, background_image_url: url, cell_size: cellSize } };
      });
      this.wsService.sendVttUpdateGrid({ background_image_url: url, cell_size: cellSize });
    }
    this.showMapModal = false;
  }

  // --- Fog of War (#157) ---

  toggleFog(): void {
    if (this.role !== 'dm') return;
    const current = !!this.displayState()?.fog?.enabled;
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps ? { ...ps, fog: { enabled: !current, revealed: ps.fog?.revealed || [] } } : ps
      );
      return;
    }
    this.wsService.sendVttFogToggle(!current);
  }

  setFogBrush(mode: 'reveal' | 'hide' | 'rect_reveal' | 'rect_hide' | null): void {
    this.fogBrushMode = this.fogBrushMode === mode ? null : mode;
    if (this.fogBrushMode) {
      this.rulerMode = false;
      this.tacticalTool = 'none';
      this.lightingTool = 'none';
      this.draftWall = null;
      this.isDrawingWall = false;
      this.isMeasuringRuler = false;
      this.rulerStartCell = null;
      this.rulerResult = null;
    }
    this.rectStartCol = null;
    this.rectStartRow = null;
    this.rectCurrentCol = null;
    this.rectCurrentRow = null;
  }

  toggleBrushSize(): void {
    this.fogBrushSize = this.fogBrushSize === 1 ? 3 : 1;
  }

  revealAllFog(): void {
    if (this.role !== 'dm') return;
    if (this.prepScene()) {
      this.prepScene.update((ps) => {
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

  hideAllFog(): void {
    if (this.role !== 'dm') return;
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps ? { ...ps, fog: { enabled: ps.fog?.enabled ?? true, revealed: [] } } : ps
      );
      return;
    }
    this.wsService.sendVttFogHideAll();
  }

  private getThemeColor(varName: string, fallback: string): string {
    if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
      return fallback;
    }
    const raw = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
    return raw || fallback;
  }

  private hexToRgba(hexColor: string, alpha: number, fallback: string): string {
    const clean = hexColor.replace('#', '').trim();
    if (clean.length !== 6) return fallback;
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    if ([r, g, b].some((n) => Number.isNaN(n))) return fallback;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  renderFogCanvas(): void {
    const canvas = this.fogCanvasRef?.nativeElement;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const state = this.displayState();
    const grid = state?.grid;
    const fog = state?.fog;
    const width = grid?.width || 30;
    const height = grid?.height || 30;
    const cellSize = grid?.cell_size || 50;
    const totalW = width * cellSize;
    const totalH = height * cellSize;

    ctx.clearRect(0, 0, totalW, totalH);

    if (!fog?.enabled) {
      return;
    }

    const deepColor = this.getThemeColor('--bg-deep', '#09090c');
    const cobaltColor = this.getThemeColor('--accent-cobalt', '#0a84ff');
    const redColor = this.getThemeColor('--primary-red', '#df4a55');
    const dmFogFill = this.hexToRgba(deepColor, 0.72, 'rgba(9, 9, 12, 0.72)');
    const revealTint = this.hexToRgba(cobaltColor, 0.25, 'rgba(10, 132, 255, 0.25)');
    const hideTint = this.hexToRgba(redColor, 0.25, 'rgba(223, 74, 85, 0.25)');
    const fogFill = this.role === 'dm' ? dmFogFill : deepColor;

    // Punch-Out rendering: Fill entire canvas once with fog color
    ctx.fillStyle = fogFill;
    ctx.fillRect(0, 0, totalW, totalH);

    // Punch out transparent holes for revealed cells (no redundant strokeRect calls)
    const revealed = fog.revealed || [];
    for (let i = 0; i < revealed.length; i++) {
      const idx = revealed[i];
      if (idx >= 0 && idx < width * height) {
        const rx = (idx % width) * cellSize;
        const ry = Math.floor(idx / width) * cellSize;
        ctx.clearRect(rx, ry, cellSize, cellSize);
      }
    }

    // Live brush drag preview: render transient painted cells while dragging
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

    // Render interactive rectangle fog selection preview (#157)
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

  onFogPointerDown(event: PointerEvent | MouseEvent): void {
    if (this.role !== 'dm' || !this.fogBrushMode) return;
    event.preventDefault();
    if ('pointerId' in event && (event.target as HTMLElement)?.setPointerCapture) {
      try {
        (event.target as HTMLElement).setPointerCapture(event.pointerId);
      } catch (_) {}
    }
    this.isPaintingFog = true;

    // Cache canvas.getBoundingClientRect() on pointerdown to avoid layout thrashing during pointermove
    const canvas = this.fogCanvasRef?.nativeElement;
    if (canvas) {
      this.cachedCanvasRect = canvas.getBoundingClientRect();
    }

    if (this.fogBrushMode === 'rect_reveal' || this.fogBrushMode === 'rect_hide') {
      const cell = this.getCellCoordsAtMouse(event);
      if (cell) {
        this.rectStartCol = cell.cx;
        this.rectStartRow = cell.cy;
        this.rectCurrentCol = cell.cx;
        this.rectCurrentRow = cell.cy;
        this.renderFogCanvas();
      }
    } else {
      this.paintedFogCells.clear();
      this.addCellAtMouse(event);
      this.renderFogCanvas();
    }
  }

  onFogPointerMove(event: PointerEvent | MouseEvent): void {
    if (!this.isPaintingFog || !this.fogBrushMode) return;
    if (this.fogBrushMode === 'rect_reveal' || this.fogBrushMode === 'rect_hide') {
      const cell = this.getCellCoordsAtMouse(event);
      if (cell && (cell.cx !== this.rectCurrentCol || cell.cy !== this.rectCurrentRow)) {
        this.rectCurrentCol = cell.cx;
        this.rectCurrentRow = cell.cy;
        this.renderFogCanvas();
      }
    } else {
      const prevSize = this.paintedFogCells.size;
      this.addCellAtMouse(event);
      if (this.paintedFogCells.size !== prevSize) {
        // Live brush drag preview
        this.renderFogCanvas();
      }
    }
  }

  onFogPointerUp(event?: PointerEvent | MouseEvent): void {
    if (event && 'pointerId' in event && (event.target as HTMLElement)?.releasePointerCapture) {
      try {
        (event.target as HTMLElement).releasePointerCapture(event.pointerId);
      } catch (_) {}
    }
    this.onFogMouseUp();
  }

  onFogMouseDown(event: MouseEvent): void {
    this.onFogPointerDown(event);
  }

  onFogMouseMove(event: MouseEvent): void {
    this.onFogPointerMove(event);
  }

  onFogMouseUp(): void {
    if (!this.isPaintingFog || !this.fogBrushMode) return;
    this.isPaintingFog = false;
    this.cachedCanvasRect = null;

    const state = this.displayState();
    const gridW = state?.grid?.width || 30;
    const gridH = state?.grid?.height || 30;

    if (
      (this.fogBrushMode === 'rect_reveal' || this.fogBrushMode === 'rect_hide') &&
      this.rectStartCol !== null &&
      this.rectCurrentCol !== null &&
      this.rectStartRow !== null &&
      this.rectCurrentRow !== null
    ) {
      const minCol = Math.min(this.rectStartCol, this.rectCurrentCol);
      const maxCol = Math.max(this.rectStartCol, this.rectCurrentCol);
      const minRow = Math.min(this.rectStartRow, this.rectCurrentRow);
      const maxRow = Math.max(this.rectStartRow, this.rectCurrentRow);
      const rectPayload = {
        x: minCol,
        y: minRow,
        w: maxCol - minCol + 1,
        h: maxRow - minRow + 1,
      };

      const isReveal = this.fogBrushMode === 'rect_reveal';
      const affectedIndices: number[] = [];
      for (let r = minRow; r <= maxRow; r++) {
        for (let c = minCol; c <= maxCol; c++) {
          if (c >= 0 && c < gridW && r >= 0 && r < gridH) {
            affectedIndices.push(r * gridW + c);
          }
        }
      }

      if (this.prepScene()) {
        this.prepScene.update((ps) => {
          if (!ps) return ps;
          const currentRevealed = new Set(ps.fog?.revealed || []);
          if (isReveal) {
            affectedIndices.forEach((idx) => currentRevealed.add(idx));
          } else {
            affectedIndices.forEach((idx) => currentRevealed.delete(idx));
          }
          return {
            ...ps,
            fog: { enabled: ps.fog?.enabled ?? true, revealed: Array.from(currentRevealed) },
          };
        });
        const updatedRevealed = this.displayState()?.fog?.revealed;
        this.lastFogRevealed = updatedRevealed ? [...updatedRevealed] : undefined;
        this.lastFogRevealedSet = updatedRevealed ? new Set(updatedRevealed) : undefined;
        this.rectStartCol = null;
        this.rectStartRow = null;
        this.rectCurrentCol = null;
        this.rectCurrentRow = null;
        this.renderFogCanvas();
        return;
      }

      // Optimistic update on mouseup: 0 ms perceived latency
      this.wsService.vttState.update((s) => {
        if (!s) return s;
        const currentRevealed = new Set(s.fog?.revealed || []);
        if (isReveal) {
          affectedIndices.forEach((idx) => currentRevealed.add(idx));
        } else {
          affectedIndices.forEach((idx) => currentRevealed.delete(idx));
        }
        return {
          ...s,
          fog: {
            enabled: s.fog?.enabled ?? true,
            revealed: Array.from(currentRevealed),
          },
        };
      });

      const updatedRevealed = this.displayState()?.fog?.revealed;
      this.lastFogRevealed = updatedRevealed ? [...updatedRevealed] : undefined;
      this.lastFogRevealedSet = updatedRevealed ? new Set(updatedRevealed) : undefined;

      if (isReveal) {
        this.wsService.sendVttFogReveal(undefined, rectPayload);
      } else {
        this.wsService.sendVttFogHide(undefined, rectPayload);
      }

      this.rectStartCol = null;
      this.rectStartRow = null;
      this.rectCurrentCol = null;
      this.rectCurrentRow = null;
      this.renderFogCanvas();
      return;
    }

    if (this.paintedFogCells.size > 0) {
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

      if (this.prepScene()) {
        this.prepScene.update((ps) => {
          if (!ps) return ps;
          const currentRevealed = new Set(ps.fog?.revealed || []);
          if (isReveal) {
            affectedIndices.forEach((idx) => currentRevealed.add(idx));
          } else {
            affectedIndices.forEach((idx) => currentRevealed.delete(idx));
          }
          return {
            ...ps,
            fog: { enabled: ps.fog?.enabled ?? true, revealed: Array.from(currentRevealed) },
          };
        });
        const updatedRevealed = this.displayState()?.fog?.revealed;
        this.lastFogRevealed = updatedRevealed ? [...updatedRevealed] : undefined;
        this.lastFogRevealedSet = updatedRevealed ? new Set(updatedRevealed) : undefined;
        this.paintedFogCells.clear();
        this.renderFogCanvas();
        return;
      }

      // Optimistic update on mouseup: 0 ms perceived latency
      this.wsService.vttState.update((s) => {
        if (!s) return s;
        const currentRevealed = new Set(s.fog?.revealed || []);
        if (isReveal) {
          affectedIndices.forEach((idx) => currentRevealed.add(idx));
        } else {
          affectedIndices.forEach((idx) => currentRevealed.delete(idx));
        }
        return {
          ...s,
          fog: {
            enabled: s.fog?.enabled ?? true,
            revealed: Array.from(currentRevealed),
          },
        };
      });

      const updatedRevealed = this.displayState()?.fog?.revealed;
      this.lastFogRevealed = updatedRevealed ? [...updatedRevealed] : undefined;
      this.lastFogRevealedSet = updatedRevealed ? new Set(updatedRevealed) : undefined;

      if (isReveal) {
        this.wsService.sendVttFogReveal(cells);
      } else if (this.fogBrushMode === 'hide') {
        this.wsService.sendVttFogHide(cells);
      }
      this.paintedFogCells.clear();
      this.renderFogCanvas();
    }
  }

  private getCellCoordsAtMouse(event: MouseEvent): { cx: number; cy: number } | null {
    const canvas = this.fogCanvasRef?.nativeElement;
    if (!canvas) return null;
    const rect = this.cachedCanvasRect || canvas.getBoundingClientRect();
    const cellSize = this.displayState()?.grid?.cell_size || 50;
    const gridW = this.displayState()?.grid?.width || 30;
    const gridH = this.displayState()?.grid?.height || 30;
    const scale = this.zoomLevel || 1;

    const mouseX = (event.clientX - rect.left) / scale;
    const mouseY = (event.clientY - rect.top) / scale;
    const cx = Math.max(0, Math.min(gridW - 1, Math.floor(mouseX / cellSize)));
    const cy = Math.max(0, Math.min(gridH - 1, Math.floor(mouseY / cellSize)));
    return { cx, cy };
  }

  private addCellAtMouse(event: MouseEvent): void {
    const canvas = this.fogCanvasRef?.nativeElement;
    if (!canvas) return;
    const rect = this.cachedCanvasRect || canvas.getBoundingClientRect();
    const cellSize = this.displayState()?.grid?.cell_size || 50;
    const gridW = this.displayState()?.grid?.width || 30;
    const gridH = this.displayState()?.grid?.height || 30;
    const scale = this.zoomLevel || 1;

    const mouseX = (event.clientX - rect.left) / scale;
    const mouseY = (event.clientY - rect.top) / scale;
    const cx = Math.floor(mouseX / cellSize);
    const cy = Math.floor(mouseY / cellSize);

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

  // --- Scene Management (#156) ---

  openSceneModal(): void {
    if (this.role !== 'dm') return;
    this.sceneError = null;
    this.sceneModalTab = 'scenes';
    this.expandedSceneNotesId = null;
    this.loadScenes();
    this.showSceneModal = true;
    this.cdr.markForCheck();
  }

  setSceneModalTab(tab: 'scenes' | 'history'): void {
    this.sceneModalTab = tab;
    this.sceneError = null;
    if (tab === 'history') {
      this.loadSceneHistory();
    } else {
      this.loadScenes();
    }
  }

  toggleSceneNotes(scene: VTTScene): void {
    this.expandedSceneNotesId =
      this.expandedSceneNotesId === scene.scene_id ? null : scene.scene_id;
  }

  private sceneBaseUrl(): string {
    return `${environment.apiBaseUrl}/campaigns/${encodeURIComponent(this.campaignName || '')}/scenes`;
  }

  loadSceneHistory(): void {
    if (!this.campaignName) return;
    this.loadingHistory = true;
    this.http
      .get<VTTSceneHistory[]>(`${this.sceneBaseUrl()}/history`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (history) => {
          this.sceneHistory = history;
          this.loadingHistory = false;
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.sceneError = err.error?.detail || 'Failed to load scene history.';
          this.loadingHistory = false;
          this.cdr.markForCheck();
        },
      });
  }

  saveSceneNotes(scene: VTTScene): void {
    if (!this.campaignName || this.isMutatingScene) return;
    this.isMutatingScene = true;
    const body = {
      name: scene.name,
      dm_notes: scene.dm_notes,
    };
    this.http
      .put<VTTScene>(`${this.sceneBaseUrl()}/${encodeURIComponent(scene.scene_id)}`, body)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.isMutatingScene = false;
          scene.name = updated.name;
          scene.dm_notes = updated.dm_notes;
          this.expandedSceneNotesId = null;
          this.loadScenes();
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.isMutatingScene = false;
          this.sceneError = err.error?.detail || 'Failed to update scene notes.';
          this.cdr.markForCheck();
        },
      });
  }

  loadScenes(): void {
    if (!this.campaignName) return;
    this.loadingScenes = true;
    this.http
      .get<VTTScene[]>(this.sceneBaseUrl())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (scenes) => {
          this.scenes = scenes;
          this.loadingScenes = false;
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.sceneError = err.error?.detail || 'Failed to load scenes.';
          this.loadingScenes = false;
          this.cdr.markForCheck();
        }
      });
  }

  createScene(): void {
    if (!this.campaignName || !this.newSceneName.trim() || this.isMutatingScene) return;
    this.isMutatingScene = true;
    const body = {
      name: this.newSceneName.trim(),
      grid: {
        background_image_url: this.newSceneMapUrl.trim() || undefined,
        cell_size: Number(this.newSceneCellSize) || 50,
        width: Number(this.newSceneWidth) || 30,
        height: Number(this.newSceneHeight) || 30,
      },
    };
    this.http
      .post<VTTScene>(this.sceneBaseUrl(), body)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isMutatingScene = false;
          this.newSceneName = '';
          this.newSceneMapUrl = '';
          this.loadScenes();
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.isMutatingScene = false;
          this.sceneError = err.error?.detail || 'Failed to create scene.';
          this.cdr.markForCheck();
        }
      });
  }

  activateScene(scene: VTTScene, onActivated?: () => void): void {
    if (!this.campaignName || scene.is_active_scene || this.isMutatingScene) return;
    this.isMutatingScene = true;
    this.http
      .post(`${this.sceneBaseUrl()}/${encodeURIComponent(scene.scene_id)}/activate`, {})
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isMutatingScene = false;
          if (this.prepScene()?.scene_id === scene.scene_id) {
            this.exitPrepMode();
          }
          onActivated?.();
          this.loadScenes();
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.isMutatingScene = false;
          this.sceneError = err.error?.detail || 'Failed to activate scene.';
          this.cdr.markForCheck();
        }
      });
  }

  duplicateScene(scene: VTTScene): void {
    if (!this.campaignName || this.isMutatingScene) return;
    this.isMutatingScene = true;
    this.http
      .post(`${this.sceneBaseUrl()}/${encodeURIComponent(scene.scene_id)}/duplicate`, {})
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isMutatingScene = false;
          this.loadScenes();
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.isMutatingScene = false;
          this.sceneError = err.error?.detail || 'Failed to duplicate scene.';
          this.cdr.markForCheck();
        }
      });
  }

  async deleteScene(scene: VTTScene): Promise<void> {
    if (!this.campaignName) return;
    if (scene.is_active_scene) {
      this.sceneError = 'Cannot delete active scene. Switch to another scene first.';
      return;
    }
    const confirmed = await this.confirmDialog.ask({
      title: 'Delete scene?',
      message: `"${scene.name}" and its map, tokens and fog will be removed.`,
      confirmLabel: 'Delete scene',
      tone: 'danger',
    });
    if (!confirmed) return;

    this.http
      .delete(`${this.sceneBaseUrl()}/${encodeURIComponent(scene.scene_id)}`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.prepScene()?.scene_id === scene.scene_id) {
            this.exitPrepMode();
          }
          this.loadScenes();
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.sceneError = err.error?.detail || 'Failed to delete scene.';
          this.cdr.markForCheck();
        },
      });
  }

  // --- Tactical Upgrades (#265): AoE, Map Pings, Freehand Annotations & Vibe Shift ---

  setTacticalTool(tool: VttTacticalTool): void {
    this.tacticalTool = tool;
    if (tool !== 'none') {
      this.fogBrushMode = null;
      this.lightingTool = 'none';
      this.rulerMode = false;
      this.isMeasuringRuler = false;
    }
    this.draftAoe = null;
    this.draftStroke = [];
    this.draftWall = null;
    this.isDraggingAoe = false;
    this.isDrawingAnnotation = false;
    this.isDrawingWall = false;
  }

  setLightingTool(tool: VttLightingTool): void {
    this.lightingTool = tool;
    if (tool !== 'none') {
      this.fogBrushMode = null;
      this.tacticalTool = 'none';
      this.rulerMode = false;
      this.isMeasuringRuler = false;
    }
    this.draftWall = null;
    this.draftAoe = null;
    this.draftStroke = [];
    this.isDrawingWall = false;
    this.isDraggingAoe = false;
    this.isDrawingAnnotation = false;
  }

  private stageCoordsFromPointer(event: PointerEvent): { x: number; y: number } | null {
    const stageEl = this.vttStageRef?.nativeElement;
    if (!stageEl) return null;
    const rect = stageEl.getBoundingClientRect();
    const scale = this.zoomLevel || 1;
    const x = Math.max(0, Math.min(this.getCanvasWidth(), (event.clientX - rect.left) / scale));
    const y = Math.max(0, Math.min(this.getCanvasHeight(), (event.clientY - rect.top) / scale));
    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
  }

  onStagePointerDown(event: PointerEvent): void {
    if (event.button !== 0 || this.rulerMode || this.fogBrushMode) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, [role="button"], .token-actions')) return;
    const pt = this.stageCoordsFromPointer(event);
    if (!pt) return;

    // Alt+Click anywhere on stage or active Ping tool -> emit Map Ping (live scenes only)
    if (event.altKey || this.tacticalTool === 'ping') {
      event.preventDefault();
      if (!this.prepScene()) {
        this.wsService.sendVttPing(pt.x, pt.y, this.role === 'dm' ? '#f59e0b' : '#38bdf8');
      }
      return;
    }

    if (this.tacticalTool === 'aoe') {
      event.preventDefault();
      try {
        (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId);
      } catch {
        // Ignore synthetic test events without active pointer
      }
      this.isDraggingAoe = true;
      this.draftAoe = {
        id: 'draft-aoe',
        shape: this.aoeShape,
        size_ft: this.aoeSizeFt,
        origin_x: pt.x,
        origin_y: pt.y,
        angle_deg: 0,
        color: this.aoeColor,
      };
      return;
    }

    if (this.role === 'dm' && this.lightingTool !== 'none') {
      event.preventDefault();
      try {
        (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId);
      } catch {
        // Ignore synthetic test events
      }
      this.isDrawingWall = true;
      this.draftWall = {
        x1: pt.x,
        y1: pt.y,
        x2: pt.x,
        y2: pt.y,
        is_door: this.lightingTool === 'door',
      };
      return;
    }

    if (this.tacticalTool === 'draw') {
      event.preventDefault();
      try {
        (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId);
      } catch {
        // Ignore synthetic test events without active pointer
      }
      this.isDrawingAnnotation = true;
      this.draftStroke = [pt];
    }
  }

  onStagePointerMove(event: PointerEvent): void {
    if (!this.isDraggingAoe && !this.isDrawingAnnotation && !this.isDrawingWall) return;
    const pt = this.stageCoordsFromPointer(event);
    if (!pt) return;

    if (this.isDrawingWall && this.draftWall) {
      this.draftWall = { ...this.draftWall, x2: pt.x, y2: pt.y };
      return;
    }

    if (this.isDraggingAoe && this.draftAoe) {
      const dx = pt.x - this.draftAoe.origin_x;
      const dy = pt.y - this.draftAoe.origin_y;
      const angle = Math.hypot(dx, dy) > 4 ? (Math.atan2(dy, dx) * 180) / Math.PI : 0;
      this.draftAoe = { ...this.draftAoe, angle_deg: Math.round(angle * 10) / 10 };
      return;
    }

    if (this.isDrawingAnnotation) {
      const last = this.draftStroke[this.draftStroke.length - 1];
      if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 6) {
        if (this.draftStroke.length < 120) {
          this.draftStroke = [...this.draftStroke, pt];
        }
      }
    }
  }

  private makeLocalId(prefix: string): string {
    const rand =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().slice(0, 12)
        : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return `${prefix}-${rand}`;
  }

  onStagePointerUp(_event: PointerEvent): void {
    if (this.isDraggingAoe && this.draftAoe) {
      const toSend = {
        shape: this.draftAoe.shape,
        size_ft: this.draftAoe.size_ft,
        origin_x: this.draftAoe.origin_x,
        origin_y: this.draftAoe.origin_y,
        angle_deg: this.draftAoe.angle_deg,
        color: this.draftAoe.color,
      };
      this.isDraggingAoe = false;
      this.draftAoe = null;
      if (this.prepScene()) {
        const localAoe: VTTAoeTemplate = { id: this.makeLocalId('prep-aoe'), ...toSend };
        this.prepScene.update((ps) =>
          ps ? { ...ps, aoe_templates: [...(ps.aoe_templates || []), localAoe] } : ps
        );
        return;
      }
      this.wsService.sendVttAoeAdd(toSend);
      return;
    }

    if (this.isDrawingWall && this.draftWall) {
      const w = this.draftWall;
      this.isDrawingWall = false;
      this.draftWall = null;
      if (Math.hypot(w.x2 - w.x1, w.y2 - w.y1) >= 8) {
        this.addWallSegment({
          id: this.makeLocalId('prep-w'),
          x1: w.x1,
          y1: w.y1,
          x2: w.x2,
          y2: w.y2,
          blocks_light: true,
          is_door: w.is_door,
          is_open: false,
        });
      }
      return;
    }

    if (this.isDrawingAnnotation) {
      const points = this.draftStroke;
      this.isDrawingAnnotation = false;
      this.draftStroke = [];
      if (points.length >= 2) {
        if (this.prepScene()) {
          this.prepScene.update((ps) =>
            ps
              ? {
                  ...ps,
                  annotations: [
                    ...(ps.annotations || []),
                    {
                      id: this.makeLocalId('prep-ann'),
                      points,
                      color: this.drawColor,
                      stroke_width: 3,
                    },
                  ],
                }
              : ps
          );
          return;
        }
        this.wsService.sendVttAnnotationAdd({
          points,
          color: this.drawColor,
          stroke_width: 3,
        });
      }
    }
  }

  onStagePointerCancel(): void {
    this.isDraggingAoe = false;
    this.draftAoe = null;
    this.isDrawingAnnotation = false;
    this.draftStroke = [];
    this.isDrawingWall = false;
    this.draftWall = null;
  }

  // --- Scene Prep Mode, Walls/Doors, Dynamic Lighting & .dd2vtt Import (#279) ---

  private vttScenesBaseUrl(): string {
    return `${environment.apiBaseUrl}/campaigns/${encodeURIComponent(this.campaignName || '')}/vtt/scenes`;
  }

  openPrepMode(scene: VTTScene): void {
    if (this.role !== 'dm') return;
    this.prepScene.set(JSON.parse(JSON.stringify(scene)));
    this.showSceneModal = false;
    this.isMinimized = false;
    this.cdr.markForCheck();
    requestAnimationFrame(() => this.renderFogCanvas());
  }

  exitPrepMode(): void {
    this.prepScene.set(null);
    this.lightingTool = 'none';
    this.draftWall = null;
    this.isDrawingWall = false;
    this.sceneError = null;
    this.cdr.markForCheck();
  }

  savePrepScene(andActivate: boolean): void {
    const ps = this.prepScene();
    if (!ps || !this.campaignName || this.isSavingPrep) return;
    this.isSavingPrep = true;
    this.sceneError = null;
    const body = {
      name: ps.name,
      dm_notes: ps.dm_notes,
      grid: ps.grid,
      tokens: ps.tokens || [],
      fog: ps.fog || { enabled: false, revealed: [] },
      aoe_templates: ps.aoe_templates || [],
      annotations: ps.annotations || [],
      walls: ps.walls || [],
      lights: ps.lights || [],
      dynamic_lighting_enabled: !!ps.dynamic_lighting_enabled,
      global_darkness: !!ps.global_darkness,
    };
    this.http
      .put<VTTScene>(`${this.vttScenesBaseUrl()}/${encodeURIComponent(ps.scene_id)}/prep`, body)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (saved) => {
          this.isSavingPrep = false;
          if (andActivate) {
            if (saved.is_active_scene) {
              this.exitPrepMode();
              this.loadScenes();
            } else {
              this.prepScene.set(saved);
              this.activateScene(saved, () => this.exitPrepMode());
            }
          } else {
            this.prepScene.set(saved);
            this.loadScenes();
          }
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.isSavingPrep = false;
          this.sceneError = err.error?.detail || 'Failed to save scene prep.';
          this.cdr.markForCheck();
        },
      });
  }

  onUvttFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (!file || !this.campaignName || this.importingUvtt) return;
    this.importingUvtt = true;
    this.sceneError = null;
    const formData = new FormData();
    formData.append('file', file);
    this.http
      .post<VTTScene>(`${this.vttScenesBaseUrl()}/import-uvtt`, formData)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.importingUvtt = false;
          if (input) input.value = '';
          this.loadScenes();
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.importingUvtt = false;
          if (input) input.value = '';
          this.sceneError = err.error?.detail || 'Failed to import Universal VTT file.';
          this.cdr.markForCheck();
        },
      });
  }

  addWallSegment(wall: VTTWall): void {
    if (this.role !== 'dm') return;
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps ? { ...ps, walls: [...(ps.walls || []), wall] } : ps
      );
      return;
    }
    this.wsService.vttState.update((s) =>
      s ? { ...s, walls: [...(s.walls || []), wall] } : s
    );
    this.wsService.sendVttWallAdd(wall);
  }

  removeWall(wallId: string): void {
    if (this.role !== 'dm') return;
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps ? { ...ps, walls: (ps.walls || []).filter((w) => w.id !== wallId) } : ps
      );
      return;
    }
    this.wsService.vttState.update((s) =>
      s ? { ...s, walls: (s.walls || []).filter((w) => w.id !== wallId) } : s
    );
    this.wsService.sendVttWallRemove(wallId);
  }

  toggleDoor(wallId: string): void {
    if (this.role !== 'dm') return;
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps
          ? {
              ...ps,
              walls: (ps.walls || []).map((w) =>
                w.id === wallId && w.is_door ? { ...w, is_open: !w.is_open } : w
              ),
            }
          : ps
      );
      return;
    }
    this.wsService.vttState.update((s) =>
      s
        ? {
            ...s,
            walls: (s.walls || []).map((w) =>
              w.id === wallId && w.is_door ? { ...w, is_open: !w.is_open } : w
            ),
          }
        : s
    );
    this.wsService.sendVttDoorToggle(wallId);
  }

  async clearWalls(): Promise<void> {
    if (this.role !== 'dm') return;
    const confirmed = await this.confirmDialog.ask({
      title: 'Clear all walls & doors?',
      message: 'This removes every wall and door segment from the current scene.',
      confirmLabel: 'Clear Walls',
      tone: 'danger',
    });
    if (!confirmed) return;
    if (this.prepScene()) {
      this.prepScene.update((ps) => (ps ? { ...ps, walls: [] } : ps));
      return;
    }
    this.wsService.vttState.update((s) => (s ? { ...s, walls: [] } : s));
    this.wsService.sendVttWallsClear();
  }

  toggleDynamicLighting(): void {
    if (this.role !== 'dm') return;
    const next = !this.displayState()?.dynamic_lighting_enabled;
    if (this.prepScene()) {
      this.prepScene.update((ps) => (ps ? { ...ps, dynamic_lighting_enabled: next } : ps));
      return;
    }
    this.wsService.vttState.update((s) => (s ? { ...s, dynamic_lighting_enabled: next } : s));
    this.wsService.sendVttLightingConfig({ dynamic_lighting_enabled: next });
  }

  toggleGlobalDarkness(): void {
    if (this.role !== 'dm') return;
    const next = !this.displayState()?.global_darkness;
    if (this.prepScene()) {
      this.prepScene.update((ps) => (ps ? { ...ps, global_darkness: next } : ps));
      return;
    }
    this.wsService.vttState.update((s) => (s ? { ...s, global_darkness: next } : s));
    this.wsService.sendVttLightingConfig({ global_darkness: next });
  }

  setAllEnemiesHidden(hidden: boolean): void {
    if (this.role !== 'dm') return;
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps
          ? {
              ...ps,
              tokens: (ps.tokens || []).map((t) => (t.is_enemy ? { ...t, is_hidden: hidden } : t)),
            }
          : ps
      );
      return;
    }
    this.wsService.vttState.update((s) =>
      s
        ? {
            ...s,
            tokens: (s.tokens || []).map((t) => (t.is_enemy ? { ...t, is_hidden: hidden } : t)),
          }
        : s
    );
    this.wsService.sendVttEnemiesHideAll(hidden);
  }

  selectToken(tokenId: string): void {
    if (this.role !== 'dm') return;
    this.selectedTokenId = tokenId || null;
  }

  getControlledLightToken(): VTTToken | null {
    const tokens = this.displayState()?.tokens || [];
    if (this.role === 'player' && this.characterName) {
      const target = this.characterName.trim().toLowerCase();
      return tokens.find((t) => !t.is_enemy && t.name.trim().toLowerCase() === target) || null;
    }
    if (this.role === 'dm') {
      if (this.selectedTokenId) {
        const selected = tokens.find((t) => t.id === this.selectedTokenId);
        if (selected) return selected;
      }
      return tokens.find((t) => !t.is_enemy) || tokens[0] || null;
    }
    return null;
  }

  getActiveLightPresetId(): string {
    const tok = this.getControlledLightToken();
    if (!tok) return 'none';
    const match = VTT_LIGHT_PRESETS.find(
      (p) => p.bright_ft === (tok.light_bright_ft || 0) && p.dim_ft === (tok.light_dim_ft || 0)
    );
    return match ? match.id : 'none';
  }

  applyLightPreset(preset: VTTLightPreset): void {
    const tok = this.getControlledLightToken();
    if (!tok) return;
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps
          ? {
              ...ps,
              tokens: (ps.tokens || []).map((t) =>
                t.id === tok.id
                  ? { ...t, light_bright_ft: preset.bright_ft, light_dim_ft: preset.dim_ft }
                  : t
              ),
            }
          : ps
      );
      return;
    }
    this.wsService.vttState.update((s) =>
      s
        ? {
            ...s,
            tokens: (s.tokens || []).map((t) =>
              t.id === tok.id
                ? { ...t, light_bright_ft: preset.bright_ft, light_dim_ft: preset.dim_ft }
                : t
            ),
          }
        : s
    );
    this.wsService.sendVttTokenVision(tok.id, {
      light_bright_ft: preset.bright_ft,
      light_dim_ft: preset.dim_ft,
    });
  }

  getActiveDarkvisionFt(): number {
    const tok = this.getControlledLightToken();
    const dv = tok?.darkvision_ft || 0;
    if (dv >= 120) return 120;
    if (dv >= 60) return 60;
    return 0;
  }

  applyDarkvisionPreset(darkvisionFt: number): void {
    if (this.role !== 'dm') return;
    const tok = this.getControlledLightToken();
    if (!tok) return;
    const clamped = Math.max(0, Math.min(300, Math.round(darkvisionFt)));
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps
          ? {
              ...ps,
              tokens: (ps.tokens || []).map((t) =>
                t.id === tok.id ? { ...t, darkvision_ft: clamped } : t
              ),
            }
          : ps
      );
      return;
    }
    this.wsService.vttState.update((s) =>
      s
        ? {
            ...s,
            tokens: (s.tokens || []).map((t) =>
              t.id === tok.id ? { ...t, darkvision_ft: clamped } : t
            ),
          }
        : s
    );
    this.wsService.sendVttTokenVision(tok.id, { darkvision_ft: clamped });
  }

  isTokenVisibleByLighting(token: VTTToken): boolean {
    if (this.role === 'dm') return true;
    const state = this.displayState();
    if (!state?.dynamic_lighting_enabled) return true;
    return isTokenVisibleUnderLighting(
      token,
      state.tokens || [],
      state.walls || [],
      state.lights || [],
      state.grid?.cell_size || 50,
      !!state.global_darkness
    );
  }

  isTokenAffectedByAoe(token: VTTToken): boolean {
    const state = this.displayState();
    const cellSize = state?.grid?.cell_size || 50;
    if (this.draftAoe && tokenHitsAoe(token, this.draftAoe, cellSize)) {
      return true;
    }
    const templates = state?.aoe_templates;
    if (!templates || templates.length === 0) return false;
    for (let i = 0; i < templates.length; i++) {
      if (tokenHitsAoe(token, templates[i], cellSize)) return true;
    }
    return false;
  }

  removeAoeTemplate(id: string): void {
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps ? { ...ps, aoe_templates: (ps.aoe_templates || []).filter((a) => a.id !== id) } : ps
      );
      return;
    }
    this.wsService.sendVttAoeRemove(id);
  }

  clearAoeTemplates(): void {
    if (this.prepScene()) {
      this.prepScene.update((ps) => (ps ? { ...ps, aoe_templates: [] } : ps));
      return;
    }
    this.wsService.sendVttAoeClear();
  }

  undoAnnotation(): void {
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps ? { ...ps, annotations: (ps.annotations || []).slice(0, -1) } : ps
      );
      return;
    }
    this.wsService.sendVttAnnotationUndo();
  }

  clearAnnotations(): void {
    if (this.prepScene()) {
      this.prepScene.update((ps) => (ps ? { ...ps, annotations: [] } : ps));
      return;
    }
    this.wsService.sendVttAnnotationClear();
  }

  onVibeShift(preset: VTTVibePreset | null): void {
    if (this.role !== 'dm' || this.prepScene()) return;
    this.wsService.sendVibeShift(preset);
  }

  private pushActivePing(ping: VTTPingEvent): void {
    this.activePings = [...this.activePings, ping];
    this.cdr.markForCheck();
    const timer = setTimeout(() => {
      this.pingTimers.delete(timer);
      this.activePings = this.activePings.filter((p) => p.id !== ping.id);
      this.cdr.markForCheck();
    }, 3000);
    this.pingTimers.add(timer);
  }
}
