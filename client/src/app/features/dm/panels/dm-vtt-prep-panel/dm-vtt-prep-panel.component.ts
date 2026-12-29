import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  EventEmitter,
  Input,
  OnChanges,
  OnDestroy,
  OnInit,
  Output,
  SimpleChanges,
  ViewChild,
  inject,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, concatMap, finalize, from, takeUntil } from 'rxjs';
import { environment } from '../../../../../environments/environment';
import { AssetService, CampaignAssetItem } from '../../../../core/services/asset.service';
import { RollToastService } from '../../../../core/services/roll-toast.service';
import { VTTScene } from '../../../../core/models/vtt.model';
import { InitiativeCombatant } from '../../../../core/models/initiative.model';
import { PartyMember } from '../../../../core/models/party.model';
import { EncounterPreset } from '../../../../core/models/campaign-loot.model';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeCardComponent,
  ForgeConfirmService,
  ForgeEmptyStateComponent,
  ForgeIconComponent,
  ForgeInputDirective,
  ForgeSpinnerComponent,
} from '../../../../shared/ui';
import { VttGridComponent } from '../../../campaigns/vtt-grid/vtt-grid.component';

@Component({
  selector: 'app-dm-vtt-prep-panel',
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
    ForgeSpinnerComponent,
    VttGridComponent,
  ],
  templateUrl: './dm-vtt-prep-panel.component.html',
})
export class DmVttPrepPanelComponent implements OnInit, OnChanges, OnDestroy {
  @Input() campaignName = '';
  @Input() edition = '2014';
  @Input() combatants: InitiativeCombatant[] = [];
  @Input() partyMembers: PartyMember[] = [];
  @Input() encounterPresets: EncounterPreset[] = [];

  @Output() launchLiveScene = new EventEmitter<VTTScene>();

  @ViewChild('prepVttGrid') prepVttGrid?: VttGridComponent;

  private readonly http = inject(HttpClient);
  private readonly assetService = inject(AssetService);
  private readonly confirmDialog = inject(ForgeConfirmService);
  private readonly rollToast = inject(RollToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly cdr = inject(ChangeDetectorRef);

  private readonly reset$ = new Subject<void>();
  private readonly thumbObjectUrls = new Map<string, string>();
  readonly thumbSrcByFilename = new Map<string, string>();

  mapAssets: CampaignAssetItem[] = [];
  scenes: VTTScene[] = [];
  loadingMaps = false;
  loadingScenes = false;
  uploadingMaps = false;
  importingUvtt = false;
  mutatingScene = false;
  errorMessage: string | null = null;

  showCreateForm = false;
  newSceneName = '';
  newSceneMapUrl = '';
  newSceneWidth = 30;
  newSceneHeight = 30;
  newSceneCellSize = 50;

  ngOnInit(): void {
    if (this.campaignName) {
      this.reloadAll();
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['campaignName'] && !changes['campaignName'].firstChange) {
      this.resetState();
      if (this.campaignName) {
        this.reloadAll();
      }
    }
  }

  ngOnDestroy(): void {
    this.reset$.next();
    this.reset$.complete();
    this.revokeAllThumbs();
  }

  get prepCombatants(): InitiativeCombatant[] {
    const existingIds = new Set(this.combatants.map((c) => c.id));
    const existingPlayerNames = new Set(
      this.combatants.filter((c) => c.is_player).map((c) => c.name.toLowerCase())
    );
    const merged: InitiativeCombatant[] = [...this.combatants];
    for (const member of this.partyMembers || []) {
      const id = member.char_id || `party_${member.name.toLowerCase().replace(/\s+/g, '_')}`;
      if (existingIds.has(id) || existingPlayerNames.has(member.name.toLowerCase())) continue;
      merged.push({
        id,
        name: member.name,
        hp: member.hp_current ?? member.hp_max ?? 10,
        max_hp: member.hp_max ?? member.hp_current ?? 10,
        ac: member.ac ?? 10,
        dex: member.stats?.['dex'] ?? 10,
        initiative: 0,
        is_player: true,
        conditions: [],
        portrait: member.portrait || '',
        senses: Array.isArray(member.senses) ? member.senses.join(', ') : '',
      } as InitiativeCombatant);
    }
    return merged;
  }

  get activePrepSceneId(): string | null {
    return this.prepVttGrid?.prepScene()?.scene_id ?? null;
  }

  private resetState(): void {
    this.reset$.next();
    this.revokeAllThumbs();
    this.mapAssets = [];
    this.scenes = [];
    this.loadingMaps = false;
    this.loadingScenes = false;
    this.uploadingMaps = false;
    this.importingUvtt = false;
    this.mutatingScene = false;
    this.errorMessage = null;
    this.showCreateForm = false;
    this.newSceneName = '';
    this.newSceneMapUrl = '';
    this.prepVttGrid?.exitPrepMode();
    this.cdr.markForCheck();
  }

  private revokeAllThumbs(): void {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      for (const blobUrl of this.thumbObjectUrls.values()) {
        URL.revokeObjectURL(blobUrl);
      }
    }
    this.thumbObjectUrls.clear();
    this.thumbSrcByFilename.clear();
  }

  private scenesBaseUrl(): string {
    return `${environment.apiBaseUrl}/campaigns/${encodeURIComponent(this.campaignName)}/scenes`;
  }

  private vttScenesBaseUrl(): string {
    return `${environment.apiBaseUrl}/campaigns/${encodeURIComponent(this.campaignName)}/vtt/scenes`;
  }

  reloadAll(): void {
    this.loadMapLibrary();
    this.loadScenes();
  }

  loadMapLibrary(): void {
    if (!this.campaignName) return;
    this.loadingMaps = true;
    this.assetService
      .listAssets(this.campaignName, 'map')
      .pipe(takeUntil(this.reset$), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (assets) => {
          this.mapAssets = assets || [];
          this.loadingMaps = false;
          this.hydrateThumbnails(this.mapAssets);
          this.cdr.markForCheck();
        },
        error: () => {
          this.loadingMaps = false;
          this.cdr.markForCheck();
        },
      });
  }

  private hydrateThumbnails(assets: CampaignAssetItem[]): void {
    const activeFiles = new Set(assets.map((a) => a.filename));
    for (const [fname, blobUrl] of Array.from(this.thumbObjectUrls.entries())) {
      if (!activeFiles.has(fname)) {
        if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(blobUrl);
        }
        this.thumbObjectUrls.delete(fname);
        this.thumbSrcByFilename.delete(fname);
      }
    }

    for (const asset of assets) {
      if (!asset.filename || this.thumbSrcByFilename.has(asset.filename)) continue;
      this.assetService
        .resolveDisplayImage(asset.url)
        .pipe(takeUntil(this.reset$), takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (resolved) => {
            if (!resolved.src) return;
            if (resolved.isObjectUrl) {
              this.thumbObjectUrls.set(asset.filename, resolved.src);
            }
            this.thumbSrcByFilename.set(asset.filename, resolved.src);
            this.cdr.markForCheck();
          },
          error: () => {
            // Keep placeholder fallback on failed thumbnail fetch
          },
        });
    }
  }

  loadScenes(): void {
    if (!this.campaignName) return;
    this.loadingScenes = true;
    this.errorMessage = null;
    this.http
      .get<VTTScene[]>(this.scenesBaseUrl())
      .pipe(takeUntil(this.reset$), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (list) => {
          this.scenes = list || [];
          this.loadingScenes = false;
          this.cdr.markForCheck();
        },
        error: () => {
          this.errorMessage = 'Failed to load campaign VTT scenes.';
          this.loadingScenes = false;
          this.cdr.markForCheck();
        },
      });
  }

  onUploadMapsSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const files = input?.files ? Array.from(input.files) : [];
    if (!files.length || !this.campaignName || this.uploadingMaps) return;

    this.uploadingMaps = true;
    this.errorMessage = null;
    let uploadedCount = 0;

    from(files)
      .pipe(
        concatMap((file) => this.assetService.uploadAsset(this.campaignName, file, 'map', file.name)),
        takeUntil(this.reset$),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.uploadingMaps = false;
          if (input) input.value = '';
          if (uploadedCount > 0) {
            this.rollToast.showMessage(
              '🗺️ MAPS UPLOADED',
              `Pre-loaded ${uploadedCount} battlemap${uploadedCount > 1 ? 's' : ''} into Campaign Map Library.`
            );
            this.loadMapLibrary();
          }
          this.cdr.markForCheck();
        })
      )
      .subscribe({
        next: () => {
          uploadedCount++;
        },
        error: (err) => {
          this.errorMessage = err?.error?.detail || 'One or more battlemap uploads failed.';
        },
      });
  }

  onUvttFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (!file || !this.campaignName || this.importingUvtt) return;

    this.importingUvtt = true;
    this.errorMessage = null;
    const formData = new FormData();
    formData.append('file', file);

    this.http
      .post<VTTScene>(`${this.vttScenesBaseUrl()}/import-uvtt`, formData)
      .pipe(
        takeUntil(this.reset$),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.importingUvtt = false;
          if (input) input.value = '';
          this.cdr.markForCheck();
        })
      )
      .subscribe({
        next: (scene) => {
          this.rollToast.showMessage('📦 UVTT IMPORTED', `Imported "${scene.name}" offline with walls & lighting.`);
          this.loadScenes();
          this.loadMapLibrary();
          this.openSceneForPrep(scene);
        },
        error: (err) => {
          this.errorMessage = err?.error?.detail || 'Failed to import .dd2vtt file.';
        },
      });
  }

  createSceneFromMap(asset: CampaignAssetItem): void {
    if (!this.campaignName || this.mutatingScene) return;
    const rawName = (asset.original_name || asset.filename).replace(/\.[^.]+$/, '').trim();
    const sceneName = rawName || 'Prepared Map';
    this.createScenePayload({
      name: sceneName.slice(0, 120),
      background_image_url: asset.url,
      width: asset.map_width && asset.map_width >= 5 ? asset.map_width : 30,
      height: asset.map_height && asset.map_height >= 5 ? asset.map_height : 30,
      cell_size: asset.map_cell_size && asset.map_cell_size >= 20 ? asset.map_cell_size : 50,
    });
  }

  createCustomScene(): void {
    const name = this.newSceneName.trim();
    if (!name || !this.campaignName || this.mutatingScene) return;
    this.createScenePayload({
      name,
      background_image_url: this.newSceneMapUrl.trim(),
      width: Math.max(5, Math.min(150, Number(this.newSceneWidth) || 30)),
      height: Math.max(5, Math.min(150, Number(this.newSceneHeight) || 30)),
      cell_size: Math.max(20, Math.min(200, Number(this.newSceneCellSize) || 50)),
    });
  }

  private createScenePayload(body: {
    name: string;
    background_image_url: string;
    width: number;
    height: number;
    cell_size: number;
  }): void {
    this.mutatingScene = true;
    this.errorMessage = null;
    this.http
      .post<VTTScene>(this.scenesBaseUrl(), body)
      .pipe(
        takeUntil(this.reset$),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.mutatingScene = false;
          this.cdr.markForCheck();
        })
      )
      .subscribe({
        next: (created) => {
          this.showCreateForm = false;
          this.newSceneName = '';
          this.newSceneMapUrl = '';
          this.scenes = [...this.scenes, created];
          this.openSceneForPrep(created);
          this.rollToast.showMessage('🗺️ SCENE READY', `Created offline scene "${created.name}".`);
        },
        error: (err) => {
          this.errorMessage = err?.error?.detail || 'Failed to create VTT scene.';
        },
      });
  }

  applyMapToOpenPrep(asset: CampaignAssetItem): void {
    const grid = this.prepVttGrid;
    if (!grid?.prepScene()) return;
    grid.prepScene.update((ps) =>
      ps
        ? {
            ...ps,
            grid: {
              ...ps.grid,
              background_image_url: asset.url,
              ...(asset.map_width && asset.map_width >= 5 ? { width: asset.map_width } : {}),
              ...(asset.map_height && asset.map_height >= 5 ? { height: asset.map_height } : {}),
              ...(asset.map_cell_size && asset.map_cell_size >= 20
                ? { cell_size: asset.map_cell_size }
                : {}),
            },
          }
        : ps
    );
    this.rollToast.showMessage('🖼️ MAP APPLIED', `Updated offline scene map to "${asset.original_name || asset.filename}".`);
    this.cdr.markForCheck();
  }

  async deleteMapAsset(asset: CampaignAssetItem): Promise<void> {
    if (!this.campaignName) return;
    const confirmed = await this.confirmDialog.ask({
      title: 'Delete Map Asset?',
      message: `Remove "${asset.original_name || asset.filename}" from the Campaign Map Library? Existing scenes referencing it will lose this image.`,
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!confirmed) return;

    this.assetService
      .deleteAsset(this.campaignName, asset.filename)
      .pipe(takeUntil(this.reset$), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.mapAssets = this.mapAssets.filter((a) => a.filename !== asset.filename);
          const oldBlob = this.thumbObjectUrls.get(asset.filename);
          if (oldBlob && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
            URL.revokeObjectURL(oldBlob);
          }
          this.thumbObjectUrls.delete(asset.filename);
          this.thumbSrcByFilename.delete(asset.filename);
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.errorMessage = err?.error?.detail || 'Failed to delete map asset.';
          this.cdr.markForCheck();
        },
      });
  }

  openSceneForPrep(scene: VTTScene): void {
    this.prepVttGrid?.openPrepMode(scene);
    this.cdr.markForCheck();
  }

  duplicateScene(scene: VTTScene): void {
    if (!this.campaignName || this.mutatingScene) return;
    this.mutatingScene = true;
    this.http
      .post<VTTScene>(`${this.scenesBaseUrl()}/${encodeURIComponent(scene.scene_id)}/duplicate`, {})
      .pipe(
        takeUntil(this.reset$),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.mutatingScene = false;
          this.cdr.markForCheck();
        })
      )
      .subscribe({
        next: () => this.loadScenes(),
        error: (err) => {
          this.errorMessage = err?.error?.detail || 'Failed to duplicate scene.';
        },
      });
  }

  async deleteScene(scene: VTTScene): Promise<void> {
    if (!this.campaignName || scene.is_active_scene || this.mutatingScene) return;
    const confirmed = await this.confirmDialog.ask({
      title: 'Delete Prepared Scene?',
      message: `Delete "${scene.name}" and all its offline tokens, walls, and lighting?`,
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!confirmed) return;

    this.mutatingScene = true;
    this.http
      .delete(`${this.scenesBaseUrl()}/${encodeURIComponent(scene.scene_id)}`)
      .pipe(
        takeUntil(this.reset$),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.mutatingScene = false;
          this.cdr.markForCheck();
        })
      )
      .subscribe({
        next: () => {
          if (this.activePrepSceneId === scene.scene_id) {
            this.prepVttGrid?.exitPrepMode();
          }
          this.loadScenes();
        },
        error: (err) => {
          this.errorMessage = err?.error?.detail || 'Failed to delete scene.';
        },
      });
  }

  async launchSceneToLive(scene: VTTScene): Promise<void> {
    if (!this.campaignName || this.mutatingScene) return;
    if (this.activePrepSceneId === scene.scene_id) {
      const proceed = await this.confirmDialog.ask({
        title: 'Launch Saved Version?',
        message: `"${scene.name}" is currently open in the offline prep studio. Any unsaved edits will not be included unless you click "Save Prep" first.`,
        confirmLabel: 'Launch Saved Copy',
      });
      if (!proceed) return;
    }
    if (scene.is_active_scene) {
      this.launchLiveScene.emit(scene);
      return;
    }
    this.mutatingScene = true;
    this.http
      .post(`${this.scenesBaseUrl()}/${encodeURIComponent(scene.scene_id)}/activate`, {})
      .pipe(
        takeUntil(this.reset$),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.mutatingScene = false;
          this.cdr.markForCheck();
        })
      )
      .subscribe({
        next: () => {
          this.loadScenes();
          this.launchLiveScene.emit(scene);
        },
        error: (err) => {
          this.errorMessage = err?.error?.detail || 'Failed to activate scene.';
        },
      });
  }

  onPrepSaved(saved: VTTScene): void {
    this.scenes = this.scenes.map((s) => (s.scene_id === saved.scene_id ? saved : s));
    this.rollToast.showMessage('💾 SCENE SAVED', `Saved offline edits for "${saved.name}".`);
    this.cdr.markForCheck();
  }

  onPrepActivated(saved: VTTScene): void {
    this.loadScenes();
    this.launchLiveScene.emit(saved);
  }

  countPartyTokens(scene: VTTScene): number {
    const livePrep = this.prepVttGrid?.prepScene();
    const target = livePrep && livePrep.scene_id === scene.scene_id ? livePrep : scene;
    return (target.tokens || []).filter((t) => !t.is_enemy).length;
  }

  countEnemyTokens(scene: VTTScene): number {
    const livePrep = this.prepVttGrid?.prepScene();
    const target = livePrep && livePrep.scene_id === scene.scene_id ? livePrep : scene;
    return (target.tokens || []).filter((t) => t.is_enemy).length;
  }
}
