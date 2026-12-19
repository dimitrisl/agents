import {
  AfterViewInit,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  ElementRef,
  OnDestroy,
  OnInit,
  ViewChild,
  inject,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, finalize, takeUntil } from 'rxjs';
import { environment } from '../../../environments/environment';
import {
  MAP_PROPS,
  MAP_TERRAINS,
  MAP_THEMES,
  MapProp,
  MapPropType,
  MapTerrainId,
  MapTheme,
  UserMap,
} from '../../core/models/map-studio.model';
import { Campaign } from '../../core/models/campaign.model';
import { MapStudioService } from '../../core/services/map-studio.service';
import { RollToastService } from '../../core/services/roll-toast.service';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeCardComponent,
  ForgeConfirmService,
  ForgeEmptyStateComponent,
  ForgeIconComponent,
  ForgeInputDirective,
  ForgeModalComponent,
  ForgePageComponent,
  ForgeSelectDirective,
  ForgeSpinnerComponent,
  ForgeTextareaDirective,
} from '../../shared/ui';
import { exportMapToImage, renderUserMapCanvas } from './map-studio-renderer';

export type StudioTool = 'paint' | 'fill' | 'wall' | 'door' | 'light' | 'prop' | 'erase';

@Component({
  selector: 'app-map-studio',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CommonModule,
    FormsModule,
    ForgeBadgeComponent,
    ForgeButtonDirective,
    ForgeCardComponent,
    ForgeEmptyStateComponent,
    ForgeIconComponent,
    ForgeInputDirective,
    ForgeModalComponent,
    ForgePageComponent,
    ForgeSelectDirective,
    ForgeSpinnerComponent,
    ForgeTextareaDirective,
  ],
  templateUrl: './map-studio.component.html',
  styleUrl: './map-studio.component.css',
})
export class MapStudioComponent implements OnInit, AfterViewInit, OnDestroy {
  @ViewChild('mapCanvas') mapCanvasRef?: ElementRef<HTMLCanvasElement>;

  private readonly mapService = inject(MapStudioService);
  private readonly http = inject(HttpClient);
  private readonly router = inject(Router);
  private readonly confirmDialog = inject(ForgeConfirmService);
  private readonly rollToast = inject(RollToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly cdr = inject(ChangeDetectorRef);

  readonly themes = MAP_THEMES;
  readonly terrains = MAP_TERRAINS;
  readonly propsCatalog = MAP_PROPS;
  readonly tools: Array<{ id: StudioTool; label: string; icon: string; title: string }> = [
    { id: 'paint', label: 'Paint', icon: '🖌️', title: 'Paint terrain tiles' },
    { id: 'fill', label: 'Fill', icon: '🪣', title: 'Flood-fill contiguous terrain area' },
    { id: 'wall', label: 'Wall', icon: '🧱', title: 'Draw snap-to-grid light-blocking wall' },
    { id: 'door', label: 'Door', icon: '🚪', title: 'Draw snap-to-grid door' },
    { id: 'light', label: 'Light', icon: '💡', title: 'Place ambient light source' },
    { id: 'prop', label: 'Prop', icon: '🪑', title: 'Place tabletop prop' },
    { id: 'erase', label: 'Erase', icon: '🧽', title: 'Erase tiles, props, walls, or lights' },
  ];

  maps: UserMap[] = [];
  activeMap: UserMap | null = null;
  loadingMaps = false;
  saving = false;
  dirty = false;
  errorMessage: string | null = null;
  uploadingImage = false;
  importingUvtt = false;
  generatingAi = false;
  sendingToCampaign = false;

  activeTool: StudioTool = 'paint';
  activeTerrain: MapTerrainId = 'stone';
  activeProp: MapPropType = 'table';
  brushSize = 1;
  lightRadiusFt = 40;
  lightColor = '#ffcf7a';
  showGrid = true;
  zoomLevel = 1;

  // Undo / Redo snapshots
  private undoStack: string[] = [];
  private redoStack: string[] = [];

  // Pointer interaction state
  private isDragging = false;
  private dragWallStart: { x: number; y: number } | null = null;
  private draftWall: { x1: number; y1: number; x2: number; y2: number; is_door: boolean } | null = null;
  private hoverCell: { col: number; row: number; brushSize: number } | null = null;
  private lastPaintedKey = '';

  // Base background image blob state
  private baseImageEl: HTMLImageElement | null = null;
  private baseImageBlobUrl: string | null = null;
  private loadedImageKey = '';
  loadingBaseImage = false;
  private readonly imageCancel$ = new Subject<void>();
  private editSeq = 0;

  // Modals
  showNewModal = false;
  newMapName = 'Dungeon Chamber';
  newMapTheme: MapTheme = 'dungeon';
  newMapWidth = 24;
  newMapHeight = 18;

  showAiModal = false;
  aiPrompt = '';
  aiTheme: MapTheme = 'dungeon';
  aiWidth = 24;
  aiHeight = 18;

  showSendModal = false;
  dmCampaigns: Campaign[] = [];
  targetCampaignName = '';
  targetSceneName = '';
  loadingCampaigns = false;

  ngOnInit(): void {
    this.loadMaps();
  }

  ngAfterViewInit(): void {
    this.redraw();
  }

  ngOnDestroy(): void {
    this.imageCancel$.next();
    this.imageCancel$.complete();
    this.revokeBaseImageBlob();
  }

  markDirty(): void {
    this.editSeq++;
    this.dirty = true;
  }

  get zoomPercent(): number {
    return Math.round(this.zoomLevel * 100);
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  loadMaps(selectMapId?: string): void {
    this.loadingMaps = true;
    this.errorMessage = null;
    this.mapService
      .listMaps()
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.loadingMaps = false;
          this.cdr.markForCheck();
        })
      )
      .subscribe({
        next: (list) => {
          this.maps = list || [];
          const pick =
            (selectMapId && this.maps.find((m) => m.map_id === selectMapId)) ||
            (this.activeMap && this.maps.find((m) => m.map_id === this.activeMap!.map_id)) ||
            this.maps[0] ||
            null;
          if (pick) {
            this.selectMap(pick, true);
          } else {
            this.imageCancel$.next();
            this.loadedImageKey = '';
            this.loadingBaseImage = false;
            this.revokeBaseImageBlob();
            this.activeMap = null;
          }
        },
        error: () => {
          this.errorMessage = 'Failed to load your saved maps.';
        },
      });
  }

  selectMap(map: UserMap, skipConfirm = false): void {
    const applySelection = () => {
      this.activeMap = JSON.parse(JSON.stringify(map));
      this.dirty = false;
      this.undoStack = [];
      this.redoStack = [];
      this.syncBaseImage();
      this.cdr.markForCheck();
      requestAnimationFrame(() => this.redraw());
    };

    if (!skipConfirm && this.dirty && this.activeMap && this.activeMap.map_id !== map.map_id) {
      if (this.saving) {
        this.rollToast.showMessage('⏳ WAIT A MOMENT', 'Finishing save before switching maps.');
        return;
      }
      this.saveActiveMap(() => applySelection());
      return;
    }
    applySelection();
  }

  openNewMapModal(): void {
    this.newMapName = '';
    this.newMapTheme = 'dungeon';
    this.newMapWidth = 24;
    this.newMapHeight = 18;
    this.showNewModal = true;
    this.cdr.markForCheck();
  }

  createBlankMap(): void {
    const name = (this.newMapName || 'Untitled Map').trim();
    const width = Math.max(5, Math.min(80, Number(this.newMapWidth) || 24));
    const height = Math.max(5, Math.min(80, Number(this.newMapHeight) || 18));
    this.mapService
      .createMap({
        name,
        theme: this.newMapTheme,
        width,
        height,
        cell_size: 50,
        tiles: {},
        walls: [],
        lights: [],
        props: [],
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (created) => {
          this.showNewModal = false;
          this.maps = [created, ...this.maps];
          this.selectMap(created, true);
          this.rollToast.showMessage('🗺️ MAP CREATED', `Created "${created.name}".`);
        },
        error: (err) => {
          this.errorMessage = err?.error?.detail || 'Failed to create map.';
          this.cdr.markForCheck();
        },
      });
  }

  saveActiveMap(
    onSaved?: (saved: UserMap) => void,
    onError?: (err: unknown) => void
  ): void {
    if (!this.activeMap || this.saving) {
      onError?.(new Error('No active map or save already in progress.'));
      return;
    }
    this.saving = true;
    this.errorMessage = null;
    const snap = this.activeMap;
    const savedSeq = this.editSeq;
    this.mapService
      .updateMap(snap.map_id, {
        name: snap.name,
        width: snap.width,
        height: snap.height,
        cell_size: snap.cell_size,
        theme: snap.theme,
        notes: snap.notes,
        tiles: snap.tiles,
        walls: snap.walls,
        lights: snap.lights,
        props: snap.props,
      })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.saving = false;
          this.cdr.markForCheck();
        })
      )
      .subscribe({
        next: (saved) => {
          if (savedSeq === this.editSeq) {
            this.dirty = false;
          }
          this.maps = [saved, ...this.maps.filter((m) => m.map_id !== saved.map_id)];
          if (this.activeMap?.map_id === saved.map_id) {
            this.activeMap = { ...this.activeMap, updated_at: saved.updated_at, name: saved.name };
          }
          this.rollToast.showMessage('💾 MAP SAVED', `Saved "${saved.name}".`);
          onSaved?.(saved);
        },
        error: (err) => {
          this.errorMessage = err?.error?.detail || 'Failed to save map.';
          onError?.(err);
        },
      });
  }

  duplicateMap(map: UserMap): void {
    this.errorMessage = null;
    this.mapService
      .duplicateMap(map.map_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (cloned) => {
          this.maps = [cloned, ...this.maps];
          this.selectMap(cloned, true);
          this.rollToast.showMessage(
            '📑 MAP DUPLICATED',
            `Created "${cloned.name}". Edit or rename it anytime.`
          );
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.errorMessage = err?.error?.detail || 'Failed to duplicate map.';
          this.cdr.markForCheck();
        },
      });
  }

  async deleteActiveMap(map: UserMap): Promise<void> {
    const confirmed = await this.confirmDialog.ask({
      title: 'Delete Map?',
      message: `Delete "${map.name}" from your personal Map Studio library?`,
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!confirmed) return;

    this.mapService
      .deleteMap(map.map_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.maps = this.maps.filter((m) => m.map_id !== map.map_id);
          if (this.activeMap?.map_id === map.map_id) {
            this.activeMap = this.maps[0] ? JSON.parse(JSON.stringify(this.maps[0])) : null;
            this.dirty = false;
            this.undoStack = [];
            this.redoStack = [];
            this.syncBaseImage();
            requestAnimationFrame(() => this.redraw());
          }
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.errorMessage = err?.error?.detail || 'Failed to delete map.';
          this.cdr.markForCheck();
        },
      });
  }

  onUploadBackgroundSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (!file) return;

    if (!this.activeMap) {
      const baseName = file.name.replace(/\.[^.]+$/, '').trim() || 'Uploaded Map';
      this.mapService
        .createMap({ name: baseName.slice(0, 120), theme: 'dungeon', width: 24, height: 18 })
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (created) => {
            this.maps = [created, ...this.maps];
            this.selectMap(created, true);
            this.uploadImageToMap(created.map_id, file, input);
          },
          error: () => {
            this.errorMessage = 'Failed to create map for image upload.';
            if (input) input.value = '';
            this.cdr.markForCheck();
          },
        });
      return;
    }

    this.uploadImageToMap(this.activeMap.map_id, file, input);
  }

  private uploadImageToMap(mapId: string, file: File, input: HTMLInputElement | null): void {
    this.uploadingImage = true;
    this.errorMessage = null;
    this.mapService
      .uploadBaseImage(mapId, file)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.uploadingImage = false;
          if (input) input.value = '';
          this.cdr.markForCheck();
        })
      )
      .subscribe({
        next: (updated) => {
          this.maps = [updated, ...this.maps.filter((m) => m.map_id !== updated.map_id)];
          if (this.activeMap?.map_id === updated.map_id) {
            this.activeMap = { ...this.activeMap, base_image_url: updated.base_image_url };
            this.loadedImageKey = '';
            this.syncBaseImage();
          }
          this.rollToast.showMessage('🖼️ IMAGE LOADED', 'Background image attached to your map.');
        },
        error: (err) => {
          this.errorMessage = err?.error?.detail || 'Failed to upload map image.';
        },
      });
  }

  onImportUvttSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (!file || this.importingUvtt) return;

    this.importingUvtt = true;
    this.errorMessage = null;
    this.mapService
      .importUvtt(file)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.importingUvtt = false;
          if (input) input.value = '';
          this.cdr.markForCheck();
        })
      )
      .subscribe({
        next: (imported) => {
          this.maps = [imported, ...this.maps];
          this.selectMap(imported, true);
          this.rollToast.showMessage('📦 UVTT IMPORTED', `Imported "${imported.name}" with walls & lighting.`);
        },
        error: (err) => {
          this.errorMessage = err?.error?.detail || 'Failed to import .dd2vtt file.';
        },
      });
  }

  openAiModal(): void {
    this.aiTheme = this.activeMap?.theme || 'dungeon';
    this.aiWidth = this.activeMap?.width || 24;
    this.aiHeight = this.activeMap?.height || 18;
    this.showAiModal = true;
    this.cdr.markForCheck();
  }

  runAiGenerate(): void {
    if (this.generatingAi) return;
    this.generatingAi = true;
    this.errorMessage = null;
    const width = Math.max(8, Math.min(60, Number(this.aiWidth) || 24));
    const height = Math.max(8, Math.min(45, Number(this.aiHeight) || 18));

    this.mapService
      .aiGenerate({
        prompt: this.aiPrompt.trim(),
        theme: this.aiTheme,
        width,
        height,
      })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.generatingAi = false;
          this.cdr.markForCheck();
        })
      )
      .subscribe({
        next: (bp) => {
          if (this.activeMap) {
            this.showAiModal = false;
            this.pushUndo();
            this.activeMap = {
              ...this.activeMap,
              name: bp.name || this.activeMap.name,
              theme: bp.theme,
              width: bp.width,
              height: bp.height,
              cell_size: bp.cell_size || 50,
              tiles: bp.tiles || {},
              walls: bp.walls || [],
              lights: bp.lights || [],
              props: bp.props || [],
              notes: bp.description || this.activeMap.notes,
            };
            this.markDirty();
            this.redraw();
            this.rollToast.showMessage(
              bp.source === 'ai' ? '✨ AI MAP GENERATED' : '🎲 MAP GENERATED',
              `${bp.description || 'Editable map loaded onto canvas.'} Click Save to persist.`
            );
          } else {
            this.mapService
              .createMap({
                name: bp.name || 'Generated Map',
                theme: bp.theme,
                width: bp.width,
                height: bp.height,
                cell_size: bp.cell_size || 50,
                tiles: bp.tiles || {},
                walls: bp.walls || [],
                lights: bp.lights || [],
                props: bp.props || [],
                notes: bp.description || '',
              })
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({
                next: (created) => {
                  this.showAiModal = false;
                  this.maps = [created, ...this.maps];
                  this.selectMap(created, true);
                  this.rollToast.showMessage(
                    bp.source === 'ai' ? '✨ AI MAP GENERATED' : '🎲 MAP GENERATED',
                    `Created "${created.name}".`
                  );
                },
                error: (err) => {
                  this.errorMessage = err?.error?.detail || 'Failed to save generated map.';
                  this.cdr.markForCheck();
                },
              });
          }
        },
        error: (err) => {
          this.errorMessage = err?.error?.detail || 'Failed to generate map layout.';
        },
      });
  }

  exportPng(): void {
    if (!this.activeMap || this.loadingBaseImage) return;
    const exported = exportMapToImage(this.activeMap, {
      showGrid: this.showGrid,
      baseImage: this.baseImageEl,
    });
    const link = document.createElement('a');
    link.href = exported.dataUrl;
    const safeName = (this.activeMap.name || 'battlemap').replace(/[^a-zA-Z0-9_-]+/g, '_');
    link.download = `${safeName}.${exported.extension}`;
    link.click();
  }

  openSendToCampaignModal(): void {
    if (!this.activeMap) return;
    this.targetSceneName = this.activeMap.name;
    this.showSendModal = true;
    this.loadingCampaigns = true;
    this.http
      .get<Campaign[]>(`${environment.apiBaseUrl}/campaigns/`)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.loadingCampaigns = false;
          this.cdr.markForCheck();
        })
      )
      .subscribe({
        next: (list) => {
          this.dmCampaigns = (list || []).filter((c) => !c.role || c.role === 'dm');
          if (!this.targetCampaignName && this.dmCampaigns.length > 0) {
            this.targetCampaignName = this.dmCampaigns[0].campaign_name;
          }
        },
        error: () => {
          this.dmCampaigns = [];
        },
      });
  }

  confirmSendToCampaign(): void {
    if (
      !this.activeMap ||
      !this.targetCampaignName ||
      this.sendingToCampaign ||
      this.saving ||
      this.loadingBaseImage
    ) {
      return;
    }
    this.sendingToCampaign = true;
    const doSend = (map: UserMap) => {
      // Never bake grid lines into VTT scene exports — VTT renders its own dynamic grid overlay.
      const exported = exportMapToImage(map, {
        showGrid: false,
        baseImage: this.baseImageEl,
      });
      this.mapService
        .sendToCampaign(map.map_id, {
          campaign_name: this.targetCampaignName,
          scene_name: (this.targetSceneName || map.name).trim(),
          image_data_url: exported.dataUrl,
        })
        .pipe(
          takeUntilDestroyed(this.destroyRef),
          finalize(() => {
            this.sendingToCampaign = false;
            this.cdr.markForCheck();
          })
        )
        .subscribe({
          next: (scene) => {
            this.showSendModal = false;
            this.rollToast.showMessage(
              '🚀 SENT TO CAMPAIGN',
              `"${scene.name}" is ready in ${this.targetCampaignName} (VTT Maps).`
            );
          },
          error: (err) => {
            this.errorMessage = err?.error?.detail || 'Failed to send map to campaign.';
          },
        });
    };

    if (this.dirty) {
      this.saveActiveMap(
        (saved) => doSend({ ...this.activeMap!, ...saved }),
        () => {
          this.sendingToCampaign = false;
          this.cdr.markForCheck();
        }
      );
    } else {
      doSend(this.activeMap);
    }
  }

  goToDmWorkspace(): void {
    this.router.navigate(['/dm']);
  }

  // --- Undo / Redo ---
  private pushUndo(): void {
    if (!this.activeMap) return;
    this.undoStack.push(
      JSON.stringify({
        tiles: this.activeMap.tiles,
        walls: this.activeMap.walls,
        lights: this.activeMap.lights,
        props: this.activeMap.props,
      })
    );
    if (this.undoStack.length > 40) this.undoStack.shift();
    this.redoStack = [];
  }

  undo(): void {
    if (!this.activeMap || this.undoStack.length === 0) return;
    this.redoStack.push(
      JSON.stringify({
        tiles: this.activeMap.tiles,
        walls: this.activeMap.walls,
        lights: this.activeMap.lights,
        props: this.activeMap.props,
      })
    );
    const prev = JSON.parse(this.undoStack.pop()!);
    this.activeMap = { ...this.activeMap, ...prev };
    this.markDirty();
    this.redraw();
    this.cdr.markForCheck();
  }

  redo(): void {
    if (!this.activeMap || this.redoStack.length === 0) return;
    this.undoStack.push(
      JSON.stringify({
        tiles: this.activeMap.tiles,
        walls: this.activeMap.walls,
        lights: this.activeMap.lights,
        props: this.activeMap.props,
      })
    );
    const next = JSON.parse(this.redoStack.pop()!);
    this.activeMap = { ...this.activeMap, ...next };
    this.markDirty();
    this.redraw();
    this.cdr.markForCheck();
  }

  // --- Canvas interactions ---
  setTool(tool: StudioTool): void {
    this.activeTool = tool;
    this.draftWall = null;
    this.dragWallStart = null;
    this.redraw();
  }

  adjustZoom(delta: number): void {
    this.zoomLevel = Math.max(0.5, Math.min(2.0, Math.round((this.zoomLevel + delta) * 100) / 100));
  }

  toggleGrid(): void {
    this.showGrid = !this.showGrid;
    this.redraw();
  }

  clearAllTiles(): void {
    if (!this.activeMap) return;
    this.pushUndo();
    this.activeMap = { ...this.activeMap, tiles: {}, walls: [], lights: [], props: [] };
    this.markDirty();
    this.redraw();
  }

  clearBaseImage(): void {
    if (!this.activeMap || !this.activeMap.base_image_url) return;
    this.mapService
      .updateMap(this.activeMap.map_id, { clear_base_image: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.maps = [updated, ...this.maps.filter((m) => m.map_id !== updated.map_id)];
          if (this.activeMap?.map_id === updated.map_id) {
            this.activeMap = { ...this.activeMap, base_image_url: '' };
            this.loadedImageKey = '';
            this.revokeBaseImageBlob();
            this.redraw();
          }
          this.rollToast.showMessage('🖼️ IMAGE REMOVED', 'Cleared background image from this map.');
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.errorMessage = err?.error?.detail || 'Failed to remove background image.';
          this.cdr.markForCheck();
        },
      });
  }

  private getCanvasCoords(event: PointerEvent | MouseEvent): { x: number; y: number; col: number; row: number } | null {
    const canvas = this.mapCanvasRef?.nativeElement;
    if (!canvas || !this.activeMap) return null;
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const x = Math.max(0, Math.min(canvas.width, (event.clientX - rect.left) * scaleX));
    const y = Math.max(0, Math.min(canvas.height, (event.clientY - rect.top) * scaleY));
    const cs = this.activeMap.cell_size || 50;
    return {
      x,
      y,
      col: Math.max(0, Math.min(this.activeMap.width - 1, Math.floor(x / cs))),
      row: Math.max(0, Math.min(this.activeMap.height - 1, Math.floor(y / cs))),
    };
  }

  private snapCorner(x: number, y: number): { x: number; y: number } {
    const cs = this.activeMap?.cell_size || 50;
    return {
      x: Math.round(x / cs) * cs,
      y: Math.round(y / cs) * cs,
    };
  }

  onCanvasPointerDown(event: PointerEvent): void {
    if (!this.activeMap) return;
    const pt = this.getCanvasCoords(event);
    if (!pt) return;

    // Right-click always performs quick erase
    const effectiveTool: StudioTool = event.button === 2 ? 'erase' : this.activeTool;
    this.isDragging = true;
    this.lastPaintedKey = '';

    if (effectiveTool === 'wall' || effectiveTool === 'door') {
      const snapped = this.snapCorner(pt.x, pt.y);
      this.dragWallStart = snapped;
      this.draftWall = { x1: snapped.x, y1: snapped.y, x2: snapped.x, y2: snapped.y, is_door: effectiveTool === 'door' };
      this.redraw();
      return;
    }

    this.pushUndo();
    if (effectiveTool === 'paint') {
      this.paintAtCell(pt.col, pt.row);
    } else if (effectiveTool === 'fill') {
      this.floodFill(pt.col, pt.row, this.activeTerrain);
    } else if (effectiveTool === 'light') {
      const cs = this.activeMap.cell_size || 50;
      const cx = pt.col * cs + cs / 2;
      const cy = pt.row * cs + cs / 2;
      this.activeMap = {
        ...this.activeMap,
        lights: [
          ...(this.activeMap.lights || []),
          {
            id: `l-${Math.random().toString(36).slice(2, 10)}`,
            x: cx,
            y: cy,
            bright_ft: Math.max(10, Math.round(this.lightRadiusFt / 2)),
            dim_ft: this.lightRadiusFt,
            color: this.lightColor,
          },
        ],
      };
      this.markDirty();
    } else if (effectiveTool === 'prop') {
      const cs = this.activeMap.cell_size || 50;
      const newProp: MapProp = {
        id: `p-${Math.random().toString(36).slice(2, 10)}`,
        type: this.activeProp,
        x: pt.col * cs + cs / 2,
        y: pt.row * cs + cs / 2,
        scale: 1,
      };
      this.activeMap = {
        ...this.activeMap,
        props: [...(this.activeMap.props || []), newProp],
      };
      this.markDirty();
    } else if (effectiveTool === 'erase') {
      this.eraseAt(pt.x, pt.y, pt.col, pt.row);
    }
    this.redraw();
    this.cdr.markForCheck();
  }

  onCanvasPointerMove(event: PointerEvent): void {
    if (!this.activeMap) return;
    const pt = this.getCanvasCoords(event);
    if (!pt) return;

    if (this.activeTool === 'paint' || this.activeTool === 'erase') {
      this.hoverCell = { col: pt.col, row: pt.row, brushSize: this.brushSize };
    } else {
      this.hoverCell = null;
    }

    if (!this.isDragging) {
      this.redraw();
      return;
    }

    if (this.dragWallStart && this.draftWall) {
      const snapped = this.snapCorner(pt.x, pt.y);
      this.draftWall = { ...this.draftWall, x2: snapped.x, y2: snapped.y };
      this.redraw();
      return;
    }

    if (this.activeTool === 'paint') {
      this.paintAtCell(pt.col, pt.row);
      this.redraw();
    } else if (this.activeTool === 'erase') {
      this.eraseAt(pt.x, pt.y, pt.col, pt.row);
      this.redraw();
    }
  }

  onCanvasPointerUp(): void {
    if (this.dragWallStart && this.draftWall && this.activeMap) {
      const d = this.draftWall;
      if (Math.hypot(d.x2 - d.x1, d.y2 - d.y1) >= 10) {
        this.pushUndo();
        this.activeMap = {
          ...this.activeMap,
          walls: [
            ...(this.activeMap.walls || []),
            {
              id: `${d.is_door ? 'd' : 'w'}-${Math.random().toString(36).slice(2, 10)}`,
              x1: d.x1,
              y1: d.y1,
              x2: d.x2,
              y2: d.y2,
              blocks_light: true,
              is_door: d.is_door,
              is_open: false,
            },
          ],
        };
        this.markDirty();
      }
    }
    this.isDragging = false;
    this.dragWallStart = null;
    this.draftWall = null;
    this.redraw();
    this.cdr.markForCheck();
  }

  onCanvasPointerLeave(): void {
    this.hoverCell = null;
    this.onCanvasPointerUp();
  }

  private paintAtCell(col: number, row: number): void {
    if (!this.activeMap) return;
    const key = `${col},${row}`;
    if (key === this.lastPaintedKey) return;
    this.lastPaintedKey = key;

    const half = Math.floor(this.brushSize / 2);
    const nextTiles = { ...this.activeMap.tiles };
    for (let dy = -half; dy < this.brushSize - half; dy++) {
      for (let dx = -half; dx < this.brushSize - half; dx++) {
        const nc = col + dx;
        const nr = row + dy;
        if (nc >= 0 && nc < this.activeMap.width && nr >= 0 && nr < this.activeMap.height) {
          nextTiles[`${nc},${nr}`] = this.activeTerrain;
        }
      }
    }
    this.activeMap = { ...this.activeMap, tiles: nextTiles };
    this.markDirty();
  }

  private floodFill(startCol: number, startRow: number, newTerrain: MapTerrainId): void {
    if (!this.activeMap) return;
    const target = this.activeMap.tiles[`${startCol},${startRow}`] || 'void';
    if (target === newTerrain) return;

    const nextTiles = { ...this.activeMap.tiles };
    const stack: Array<[number, number]> = [[startCol, startRow]];
    const visited = new Set<string>();
    const w = this.activeMap.width;
    const h = this.activeMap.height;
    let count = 0;

    while (stack.length > 0 && count < w * h) {
      const [c, r] = stack.pop()!;
      const k = `${c},${r}`;
      if (visited.has(k) || c < 0 || c >= w || r < 0 || r >= h) continue;
      if ((nextTiles[k] || 'void') !== target) continue;
      visited.add(k);
      if (newTerrain === 'void') delete nextTiles[k];
      else nextTiles[k] = newTerrain;
      count++;
      stack.push([c + 1, r], [c - 1, r], [c, r + 1], [c, r - 1]);
    }
    this.activeMap = { ...this.activeMap, tiles: nextTiles };
    this.markDirty();
  }

  private eraseAt(x: number, y: number, col: number, row: number): void {
    if (!this.activeMap) return;
    // 1. Check lights near pointer
    const hitLight = (this.activeMap.lights || []).find((l) => Math.hypot(l.x - x, l.y - y) <= 18);
    if (hitLight) {
      this.activeMap = {
        ...this.activeMap,
        lights: this.activeMap.lights.filter((l) => l.id !== hitLight.id),
      };
      this.markDirty();
      return;
    }
    // 2. Check props near pointer
    const hitProp = [...(this.activeMap.props || [])]
      .reverse()
      .find((p) => Math.hypot(p.x - x, p.y - y) <= 22);
    if (hitProp) {
      this.activeMap = {
        ...this.activeMap,
        props: this.activeMap.props.filter((p) => p.id !== hitProp.id),
      };
      this.markDirty();
      return;
    }
    // 3. Check walls near pointer
    const hitWall = (this.activeMap.walls || []).find((w) => {
      const dx = w.x2 - w.x1;
      const dy = w.y2 - w.y1;
      const lenSq = dx * dx + dy * dy;
      const t = lenSq > 0 ? Math.max(0, Math.min(1, ((x - w.x1) * dx + (y - w.y1) * dy) / lenSq)) : 0;
      return Math.hypot(x - (w.x1 + t * dx), y - (w.y1 + t * dy)) <= 12;
    });
    if (hitWall) {
      this.activeMap = {
        ...this.activeMap,
        walls: this.activeMap.walls.filter((w) => w.id !== hitWall.id),
      };
      this.markDirty();
      return;
    }
    // 4. Otherwise erase terrain tiles in brush footprint
    const half = Math.floor(this.brushSize / 2);
    const nextTiles = { ...this.activeMap.tiles };
    let changed = false;
    for (let dy = -half; dy < this.brushSize - half; dy++) {
      for (let dx = -half; dx < this.brushSize - half; dx++) {
        const k = `${col + dx},${row + dy}`;
        if (k in nextTiles) {
          delete nextTiles[k];
          changed = true;
        }
      }
    }
    if (changed) {
      this.activeMap = { ...this.activeMap, tiles: nextTiles };
      this.markDirty();
    }
  }

  private revokeBaseImageBlob(): void {
    if (this.baseImageBlobUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(this.baseImageBlobUrl);
    }
    this.baseImageBlobUrl = null;
    this.baseImageEl = null;
  }

  private syncBaseImage(): void {
    this.imageCancel$.next();
    const map = this.activeMap;
    if (!map || !map.base_image_url) {
      this.loadedImageKey = '';
      this.loadingBaseImage = false;
      this.revokeBaseImageBlob();
      this.redraw();
      return;
    }
    const targetMapId = map.map_id;
    const key = `${map.map_id}:${map.base_image_url}`;
    if (key === this.loadedImageKey && this.baseImageEl) {
      this.loadingBaseImage = false;
      return;
    }
    this.loadedImageKey = key;
    this.loadingBaseImage = true;
    this.revokeBaseImageBlob();

    this.mapService
      .fetchProtectedImageBlob(targetMapId)
      .pipe(takeUntil(this.imageCancel$), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blobUrl) => {
          if (!blobUrl) {
            this.loadingBaseImage = false;
            this.cdr.markForCheck();
            return;
          }
          if (this.activeMap?.map_id !== targetMapId || this.loadedImageKey !== key) {
            if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
              URL.revokeObjectURL(blobUrl);
            }
            return;
          }
          this.baseImageBlobUrl = blobUrl;
          this.mapService
            .loadImageElement(blobUrl)
            .pipe(takeUntil(this.imageCancel$), takeUntilDestroyed(this.destroyRef))
            .subscribe({
              next: (img) => {
                if (this.activeMap?.map_id !== targetMapId || this.loadedImageKey !== key) return;
                this.baseImageEl = img;
                this.loadingBaseImage = false;
                this.redraw();
                this.cdr.markForCheck();
              },
              error: () => {
                if (this.loadedImageKey !== key) return;
                this.loadingBaseImage = false;
                this.redraw();
                this.cdr.markForCheck();
              },
            });
        },
        error: () => {
          if (this.loadedImageKey !== key) return;
          this.loadingBaseImage = false;
          this.redraw();
          this.cdr.markForCheck();
        },
      });
  }

  redraw(): void {
    const canvas = this.mapCanvasRef?.nativeElement;
    if (!canvas || !this.activeMap) return;
    renderUserMapCanvas(canvas, this.activeMap, {
      showGrid: this.showGrid,
      showWalls: true,
      showLights: true,
      showLightHalos: true,
      baseImage: this.baseImageEl,
      draftWall: this.draftWall,
      hoverCell: this.hoverCell,
    });
  }
}
