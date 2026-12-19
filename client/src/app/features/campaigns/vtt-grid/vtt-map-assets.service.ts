import { DestroyRef, Injectable, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { HttpClient } from '@angular/common/http';
import { DomSanitizer, SafeStyle } from '@angular/platform-browser';
import { Subject, Subscription, finalize, takeUntil } from 'rxjs';
import { AssetService, CampaignAssetItem } from '../../../core/services/asset.service';
import { WebSocketService } from '../../../core/services/websocket.service';
import { VttScenePrepService } from './vtt-scene-prep.service';
import {
  isProtectedAssetUrl,
  isSafeCssImageUrl,
  resolveAssetRequestUrl,
} from './vtt-grid-geometry.utils';
import { environment } from '../../../../environments/environment';

/** Component-scoped manager for battlemap image URLs, authenticated blob loading, and map upload modal state. */
@Injectable()
export class VttMapAssetsService {
  private readonly http = inject(HttpClient);
  private readonly assetService = inject(AssetService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly wsService = inject(WebSocketService);
  private readonly scenePrep = inject(VttScenePrepService);
  private readonly destroyRef = inject(DestroyRef);

  private readonly contextReset$ = new Subject<void>();
  private mapBlobUrl: string | null = null;
  private cachedSafeStyleUrl: string | null = null;
  private cachedSafeStyle: SafeStyle | null = null;
  private loadedMapSourceUrl: string | null = null;
  private mapLoadSub?: Subscription;

  showMapModal = false;
  mapUrlInput = '';
  gridSizeInput = 50;
  selectedGridDims: { width: number; height: number } | null = null;
  private selectedGridUrl: string | null = null;
  uploadingMap = false;
  mapUploadError: string | null = null;
  campaignMapAssets: CampaignAssetItem[] = [];
  loadingMapAssets = false;

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.contextReset$.next();
      this.contextReset$.complete();
      this.mapLoadSub?.unsubscribe();
      this.mapLoadSub = undefined;
      this.revokeMapBlob();
    });
  }

  resetContext(): void {
    this.contextReset$.next();
    this.mapLoadSub?.unsubscribe();
    this.mapLoadSub = undefined;
    this.loadedMapSourceUrl = null;
    this.selectedGridDims = null;
    this.selectedGridUrl = null;
    this.revokeMapBlob();
    this.showMapModal = false;
    this.mapUrlInput = '';
    this.gridSizeInput = 50;
    this.selectedGridDims = null;
    this.uploadingMap = false;
    this.mapUploadError = null;
    this.campaignMapAssets = [];
    this.loadingMapAssets = false;
  }

  revokeMapBlob(): void {
    if (this.mapBlobUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(this.mapBlobUrl);
    }
    this.mapBlobUrl = null;
    this.cachedSafeStyleUrl = null;
    this.cachedSafeStyle = null;
  }

  syncMapBackgroundUrl(url: string | undefined, onLoaded: () => void): void {
    const clean = (url || '').trim();
    if (!clean || !isProtectedAssetUrl(clean)) {
      if (this.loadedMapSourceUrl !== null || this.mapBlobUrl !== null) {
        this.mapLoadSub?.unsubscribe();
        this.loadedMapSourceUrl = null;
        this.revokeMapBlob();
        onLoaded();
      }
      return;
    }
    if (clean === this.loadedMapSourceUrl) return;

    this.loadedMapSourceUrl = clean;
    this.mapLoadSub?.unsubscribe();
    this.revokeMapBlob();

    const requestUrl = resolveAssetRequestUrl(clean, environment.apiBaseUrl);
    this.mapLoadSub = this.http
      .get(requestUrl, { responseType: 'blob' })
      .pipe(takeUntil(this.contextReset$), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blob) => {
          if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
          this.revokeMapBlob();
          this.mapBlobUrl = URL.createObjectURL(blob);
          onLoaded();
        },
        error: () => {
          this.revokeMapBlob();
          onLoaded();
        },
      });
  }

  getBackgroundImageStyle(): SafeStyle | string {
    const url = (this.scenePrep.displayState()?.grid?.background_image_url || '').trim();
    if (!url) return 'none';
    if (isProtectedAssetUrl(url)) {
      if (!this.mapBlobUrl) return 'none';
      if (this.cachedSafeStyleUrl !== this.mapBlobUrl || !this.cachedSafeStyle) {
        this.cachedSafeStyleUrl = this.mapBlobUrl;
        this.cachedSafeStyle = this.sanitizer.bypassSecurityTrustStyle(`url("${this.mapBlobUrl}")`);
      }
      return this.cachedSafeStyle;
    }
    if (!isSafeCssImageUrl(url)) {
      return 'none';
    }
    const safeUrl = url.replace(/["\\()\n\r]/g, '');
    return `url("${safeUrl}")`;
  }

  openMapModal(role: 'dm' | 'player', campaignName?: string, onDone?: () => void): void {
    if (role !== 'dm') return;
    const grid = this.scenePrep.displayState()?.grid;
    this.mapUrlInput = grid?.background_image_url || 'https://i.imgur.com/G4hXqD7.jpg';
    this.gridSizeInput = grid?.cell_size || 50;
    this.selectedGridDims = null;
    this.mapUploadError = null;
    this.showMapModal = true;
    if (campaignName && onDone) {
      this.loadCampaignMapAssets(campaignName, onDone);
    }
  }

  loadCampaignMapAssets(campaignName: string | undefined, onDone: () => void): void {
    if (!campaignName) return;
    this.loadingMapAssets = true;
    this.assetService
      .listAssets(campaignName, 'map')
      .pipe(takeUntil(this.contextReset$), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (assets) => {
          this.campaignMapAssets = assets || [];
          this.loadingMapAssets = false;
          onDone();
        },
        error: () => {
          this.loadingMapAssets = false;
          onDone();
        },
      });
  }

  onMapUrlManualEdit(nextUrl: string): void {
    if (nextUrl.trim() !== this.selectedGridUrl) {
      this.selectedGridDims = null;
      this.selectedGridUrl = null;
    }
  }

  selectLibraryMap(asset: CampaignAssetItem | string): void {
    if (typeof asset === 'string') {
      this.mapUrlInput = asset;
      this.selectedGridDims = null;
      this.selectedGridUrl = null;
      return;
    }
    this.mapUrlInput = asset.url;
    if (asset.map_cell_size && asset.map_cell_size >= 20 && asset.map_cell_size <= 200) {
      this.gridSizeInput = asset.map_cell_size;
    }
    if (asset.map_width && asset.map_height) {
      this.selectedGridDims = {
        width: asset.map_width,
        height: asset.map_height,
      };
      this.selectedGridUrl = asset.url.trim();
    } else {
      this.selectedGridDims = null;
      this.selectedGridUrl = null;
    }
  }

  onMapFileSelected(event: Event, campaignName: string | undefined, onDone: () => void): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (!file || !campaignName) return;
    this.uploadingMap = true;
    this.mapUploadError = null;
    this.assetService
      .uploadAsset(campaignName, file)
      .pipe(
        takeUntil(this.contextReset$),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          if (input) input.value = '';
        })
      )
      .subscribe({
        next: (res) => {
          this.mapUrlInput = res.url;
          this.selectedGridDims = null;
          this.selectedGridUrl = null;
          this.uploadingMap = false;
          if (res.filename) {
            const added: CampaignAssetItem = {
              filename: res.filename,
              original_name: res.original_name || file.name,
              campaign_name: campaignName,
              kind: 'map',
              created_at: new Date().toISOString(),
              url: res.url,
            };
            this.campaignMapAssets = [
              added,
              ...this.campaignMapAssets.filter((a) => a.filename !== added.filename),
            ];
          }
          onDone();
        },
        error: (err) => {
          this.mapUploadError = err.error?.detail || 'Failed to upload map image.';
          this.uploadingMap = false;
          onDone();
        },
      });
  }

  applyMapBackground(): void {
    const url = this.mapUrlInput.trim();
    const cellSize = Math.max(20, Math.min(200, Number(this.gridSizeInput) || 50));
    if (url) {
      const matched = this.selectedGridUrl === url ? this.selectedGridDims : null;
      const gridPatch = {
        background_image_url: url,
        cell_size: cellSize,
        ...(matched ? { width: matched.width, height: matched.height } : {}),
      };
      if (this.scenePrep.prepScene()) {
        this.scenePrep.prepScene.update((ps) =>
          ps ? { ...ps, grid: { ...ps.grid, ...gridPatch } } : ps
        );
        this.showMapModal = false;
        this.selectedGridDims = null;
        this.selectedGridUrl = null;
        return;
      }
      this.wsService.vttState.update((s) =>
        s ? { ...s, grid: { ...s.grid, ...gridPatch } } : s
      );
      this.wsService.sendVttUpdateGrid(gridPatch);
    }
    this.selectedGridDims = null;
    this.selectedGridUrl = null;
    this.showMapModal = false;
  }
}
