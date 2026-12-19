import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { HttpClient } from '@angular/common/http';
import { Subject, finalize, takeUntil } from 'rxjs';
import { WebSocketService } from '../../../core/services/websocket.service';
import {
  VTTLightPreset,
  VTTScene,
  VTTSceneHistory,
  VTTState,
  VTTToken,
  VTTWall,
  VTT_LIGHT_PRESETS,
} from '../../../core/models/vtt.model';
import { isTokenVisibleUnderLighting } from '../../../core/rules/vtt-lighting';
import { ForgeConfirmService } from '../../../shared/ui';
import { environment } from '../../../../environments/environment';

/** Component-scoped coordinator for VTT scenes, Offline Scene Prep, and dynamic lighting/walls. */
@Injectable()
export class VttScenePrepService {
  private readonly wsService = inject(WebSocketService);
  private readonly http = inject(HttpClient);
  private readonly confirmDialog = inject(ForgeConfirmService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly contextReset$ = new Subject<void>();
  private contextVersion = 0;

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.contextVersion++;
      this.contextReset$.next();
      this.contextReset$.complete();
    });
  }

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

  readonly prepScene = signal<VTTScene | null>(null);
  isSavingPrep = false;
  importingUvtt = false;
  spawnEnemiesHidden = true;
  selectedTokenId: string | null = null;
  selectedTokenIds: string[] = [];

  /** Unified VTT state reflecting either the offline prep buffer or the live WebSocket stage. */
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
    return this.wsService.vttState();
  });

  private sceneBaseUrl(campaignName: string): string {
    return `${environment.apiBaseUrl}/campaigns/${encodeURIComponent(campaignName || '')}/scenes`;
  }

  private vttScenesBaseUrl(campaignName: string): string {
    return `${environment.apiBaseUrl}/campaigns/${encodeURIComponent(campaignName || '')}/vtt/scenes`;
  }

  /** Applies a token array transformation to either `prepScene` or live `vttState`. Returns true when in prep mode. */
  updateActiveTokens(updater: (tokens: VTTToken[]) => VTTToken[]): boolean {
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps ? { ...ps, tokens: updater(ps.tokens || []) } : ps
      );
      return true;
    }
    this.wsService.vttState.update((s) =>
      s ? { ...s, tokens: updater(s.tokens || []) } : s
    );
    return false;
  }

  /** Applies a wall array transformation to either `prepScene` or live `vttState`. Returns true when in prep mode. */
  private updateActiveWalls(updater: (walls: VTTWall[]) => VTTWall[]): boolean {
    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps ? { ...ps, walls: updater(ps.walls || []) } : ps
      );
      return true;
    }
    this.wsService.vttState.update((s) =>
      s ? { ...s, walls: updater(s.walls || []) } : s
    );
    return false;
  }

  /** Reveals or hides the specified flat fog indices in `prepScene` or live `vttState`. */
  patchFogRevealed(isReveal: boolean, affectedIndices: number[]): boolean {
    const mutate = (existing?: number[]): { enabled: boolean; revealed: number[] } => {
      const next = new Set(existing || []);
      for (const idx of affectedIndices) {
        if (isReveal) next.add(idx);
        else next.delete(idx);
      }
      return { enabled: true, revealed: Array.from(next) };
    };

    if (this.prepScene()) {
      this.prepScene.update((ps) =>
        ps ? { ...ps, fog: { enabled: ps.fog?.enabled ?? true, revealed: mutate(ps.fog?.revealed).revealed } } : ps
      );
      return true;
    }
    this.wsService.vttState.update((s) =>
      s ? { ...s, fog: { enabled: s.fog?.enabled ?? true, revealed: mutate(s.fog?.revealed).revealed } } : s
    );
    return false;
  }

  openSceneModal(campaignName: string | undefined, role: 'dm' | 'player', onDone: () => void): void {
    if (role !== 'dm') return;
    this.sceneError = null;
    this.sceneModalTab = 'scenes';
    this.expandedSceneNotesId = null;
    this.loadScenes(campaignName, onDone);
    this.showSceneModal = true;
    onDone();
  }

  setSceneModalTab(tab: 'scenes' | 'history', campaignName: string | undefined, onDone: () => void): void {
    this.sceneModalTab = tab;
    this.sceneError = null;
    if (tab === 'history') {
      this.loadSceneHistory(campaignName, onDone);
    } else {
      this.loadScenes(campaignName, onDone);
    }
  }

  toggleSceneNotes(scene: VTTScene): void {
    this.expandedSceneNotesId =
      this.expandedSceneNotesId === scene.scene_id ? null : scene.scene_id;
  }

  loadSceneHistory(campaignName: string | undefined, onDone: () => void): void {
    if (!campaignName) return;
    this.loadingHistory = true;
    this.http
      .get<VTTSceneHistory[]>(`${this.sceneBaseUrl(campaignName)}/history`)
      .pipe(takeUntil(this.contextReset$), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (history) => {
          this.sceneHistory = history;
          this.loadingHistory = false;
          onDone();
        },
        error: (err) => {
          this.sceneError = err.error?.detail || 'Failed to load scene history.';
          this.loadingHistory = false;
          onDone();
        },
      });
  }

  saveSceneNotes(scene: VTTScene, campaignName: string | undefined, onDone: () => void): void {
    if (!campaignName || this.isMutatingScene) return;
    this.isMutatingScene = true;
    const body = { name: scene.name, dm_notes: scene.dm_notes };
    this.http
      .put<VTTScene>(`${this.sceneBaseUrl(campaignName)}/${encodeURIComponent(scene.scene_id)}`, body)
      .pipe(takeUntil(this.contextReset$), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.isMutatingScene = false;
          this.scenes = this.scenes.map((s) =>
            s.scene_id === updated.scene_id
              ? { ...s, name: updated.name, dm_notes: updated.dm_notes }
              : s
          );
          scene.name = updated.name;
          scene.dm_notes = updated.dm_notes;
          this.expandedSceneNotesId = null;
          this.loadScenes(campaignName, onDone);
          onDone();
        },
        error: (err) => {
          this.isMutatingScene = false;
          this.sceneError = err.error?.detail || 'Failed to update scene notes.';
          onDone();
        },
      });
  }

  loadScenes(campaignName: string | undefined, onDone: () => void): void {
    if (!campaignName) return;
    this.loadingScenes = true;
    this.http
      .get<VTTScene[]>(this.sceneBaseUrl(campaignName))
      .pipe(takeUntil(this.contextReset$), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (scenes) => {
          this.scenes = scenes;
          this.loadingScenes = false;
          onDone();
        },
        error: (err) => {
          this.sceneError = err.error?.detail || 'Failed to load scenes.';
          this.loadingScenes = false;
          onDone();
        },
      });
  }

  createScene(campaignName: string | undefined, onDone: () => void): void {
    if (!campaignName || !this.newSceneName.trim() || this.isMutatingScene) return;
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
      .post<VTTScene>(this.sceneBaseUrl(campaignName), body)
      .pipe(takeUntil(this.contextReset$), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isMutatingScene = false;
          this.newSceneName = '';
          this.newSceneMapUrl = '';
          this.loadScenes(campaignName, onDone);
          onDone();
        },
        error: (err) => {
          this.isMutatingScene = false;
          this.sceneError = err.error?.detail || 'Failed to create scene.';
          onDone();
        },
      });
  }

  activateScene(
    scene: VTTScene,
    campaignName: string | undefined,
    onDone: () => void,
    onClearPrep: () => void,
    onActivated?: () => void
  ): void {
    if (!campaignName || scene.is_active_scene || this.isMutatingScene) return;
    this.isMutatingScene = true;
    this.http
      .post(`${this.sceneBaseUrl(campaignName)}/${encodeURIComponent(scene.scene_id)}/activate`, {})
      .pipe(takeUntil(this.contextReset$), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isMutatingScene = false;
          if (this.prepScene()?.scene_id === scene.scene_id) {
            onClearPrep();
          }
          onActivated?.();
          this.loadScenes(campaignName, onDone);
          onDone();
        },
        error: (err) => {
          this.isMutatingScene = false;
          this.sceneError = err.error?.detail || 'Failed to activate scene.';
          onDone();
        },
      });
  }

  duplicateScene(scene: VTTScene, campaignName: string | undefined, onDone: () => void): void {
    if (!campaignName || this.isMutatingScene) return;
    this.isMutatingScene = true;
    this.http
      .post(`${this.sceneBaseUrl(campaignName)}/${encodeURIComponent(scene.scene_id)}/duplicate`, {})
      .pipe(takeUntil(this.contextReset$), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isMutatingScene = false;
          this.loadScenes(campaignName, onDone);
          onDone();
        },
        error: (err) => {
          this.isMutatingScene = false;
          this.sceneError = err.error?.detail || 'Failed to duplicate scene.';
          onDone();
        },
      });
  }

  async deleteScene(
    scene: VTTScene,
    campaignName: string | undefined,
    onDone: () => void,
    onClearPrep: () => void
  ): Promise<void> {
    if (!campaignName || this.isMutatingScene) return;
    if (scene.is_active_scene) {
      this.sceneError = 'Cannot delete active scene. Switch to another scene first.';
      onDone();
      return;
    }
    const version = this.contextVersion;
    this.isMutatingScene = true;
    try {
      const confirmed = await this.confirmDialog.ask({
        title: 'Delete scene?',
        message: `"${scene.name}" and its map, tokens and fog will be removed.`,
        confirmLabel: 'Delete scene',
        tone: 'danger',
      });
      if (version !== this.contextVersion) {
        return;
      }
      if (!confirmed) {
        this.isMutatingScene = false;
        return;
      }
    } catch {
      if (version === this.contextVersion) {
        this.isMutatingScene = false;
      }
      return;
    }

    this.http
      .delete(`${this.sceneBaseUrl(campaignName)}/${encodeURIComponent(scene.scene_id)}`)
      .pipe(takeUntil(this.contextReset$), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isMutatingScene = false;
          if (this.prepScene()?.scene_id === scene.scene_id) {
            onClearPrep();
          }
          this.loadScenes(campaignName, onDone);
          onDone();
        },
        error: (err) => {
          this.isMutatingScene = false;
          this.sceneError = err.error?.detail || 'Failed to delete scene.';
          onDone();
        },
      });
  }

  resetContext(): void {
    this.contextVersion++;
    this.contextReset$.next();
    this.prepScene.set(null);
    this.showSceneModal = false;
    this.sceneModalTab = 'scenes';
    this.scenes = [];
    this.sceneHistory = [];
    this.loadingScenes = false;
    this.loadingHistory = false;
    this.isMutatingScene = false;
    this.isSavingPrep = false;
    this.importingUvtt = false;
    this.sceneError = null;
    this.expandedSceneNotesId = null;
    this.selectedTokenId = null;
    this.selectedTokenIds = [];
    this.newSceneName = '';
    this.newSceneMapUrl = '';
    this.newSceneCellSize = 50;
    this.newSceneWidth = 30;
    this.newSceneHeight = 30;
  }

  openPrepMode(scene: VTTScene, role: 'dm' | 'player'): boolean {
    if (role !== 'dm') return false;
    this.prepScene.set(JSON.parse(JSON.stringify(scene)));
    this.showSceneModal = false;
    return true;
  }

  exitPrepMode(): void {
    this.prepScene.set(null);
    this.sceneError = null;
    this.selectedTokenId = null;
    this.selectedTokenIds = [];
  }

  savePrepScene(
    andActivate: boolean,
    campaignName: string | undefined,
    onDone: () => void,
    onClearPrep: () => void,
    onSaved?: (saved: VTTScene, activated: boolean) => void
  ): void {
    const ps = this.prepScene();
    if (!ps || !campaignName || this.isSavingPrep) return;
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
      .put<VTTScene>(`${this.vttScenesBaseUrl(campaignName)}/${encodeURIComponent(ps.scene_id)}/prep`, body)
      .pipe(takeUntil(this.contextReset$), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (saved) => {
          this.isSavingPrep = false;
          if (andActivate) {
            if (saved.is_active_scene) {
              onClearPrep();
              this.loadScenes(campaignName, onDone);
              onSaved?.(saved, true);
            } else {
              this.prepScene.set(saved);
              this.activateScene(saved, campaignName, onDone, onClearPrep, () => {
                onClearPrep();
                onSaved?.(saved, true);
              });
            }
          } else {
            this.prepScene.set(saved);
            this.loadScenes(campaignName, onDone);
            onSaved?.(saved, false);
          }
          onDone();
        },
        error: (err) => {
          this.isSavingPrep = false;
          this.sceneError = err.error?.detail || 'Failed to save scene prep.';
          onDone();
        },
      });
  }

  onUvttFileSelected(event: Event, campaignName: string | undefined, onDone: () => void): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (!file || !campaignName || this.importingUvtt) return;
    this.importingUvtt = true;
    this.sceneError = null;
    const formData = new FormData();
    formData.append('file', file);
    this.http
      .post<VTTScene>(`${this.vttScenesBaseUrl(campaignName)}/import-uvtt`, formData)
      .pipe(
        takeUntil(this.contextReset$),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          if (input) input.value = '';
        })
      )
      .subscribe({
        next: () => {
          this.importingUvtt = false;
          this.loadScenes(campaignName, onDone);
          onDone();
        },
        error: (err) => {
          this.importingUvtt = false;
          this.sceneError = err.error?.detail || 'Failed to import Universal VTT file.';
          onDone();
        },
      });
  }

  addWallSegment(wall: VTTWall, role: 'dm' | 'player'): void {
    if (role !== 'dm') return;
    if (!this.updateActiveWalls((walls) => [...walls, wall])) {
      this.wsService.sendVttWallAdd(wall);
    }
  }

  removeWall(wallId: string, role: 'dm' | 'player'): void {
    if (role !== 'dm') return;
    if (!this.updateActiveWalls((walls) => walls.filter((w) => w.id !== wallId))) {
      this.wsService.sendVttWallRemove(wallId);
    }
  }

  toggleDoor(wallId: string, role: 'dm' | 'player'): void {
    if (role !== 'dm') return;
    const isPrep = this.updateActiveWalls((walls) =>
      walls.map((w) => (w.id === wallId && w.is_door ? { ...w, is_open: !w.is_open } : w))
    );
    if (!isPrep) {
      this.wsService.sendVttDoorToggle(wallId);
    }
  }

  async clearWalls(role: 'dm' | 'player'): Promise<void> {
    if (role !== 'dm') return;
    const version = this.contextVersion;
    try {
      const confirmed = await this.confirmDialog.ask({
        title: 'Clear all walls & doors?',
        message: 'This removes every wall and door segment from the current scene.',
        confirmLabel: 'Clear Walls',
        tone: 'danger',
      });
      if (!confirmed || version !== this.contextVersion) return;
    } catch {
      return;
    }
    if (!this.updateActiveWalls(() => [])) {
      this.wsService.sendVttWallsClear();
    }
  }

  toggleDynamicLighting(role: 'dm' | 'player'): void {
    if (role !== 'dm') return;
    const next = !this.displayState()?.dynamic_lighting_enabled;
    if (this.prepScene()) {
      this.prepScene.update((ps) => (ps ? { ...ps, dynamic_lighting_enabled: next } : ps));
      return;
    }
    this.wsService.vttState.update((s) => (s ? { ...s, dynamic_lighting_enabled: next } : s));
    this.wsService.sendVttLightingConfig({ dynamic_lighting_enabled: next });
  }

  toggleGlobalDarkness(role: 'dm' | 'player'): void {
    if (role !== 'dm') return;
    const next = !this.displayState()?.global_darkness;
    if (this.prepScene()) {
      this.prepScene.update((ps) => (ps ? { ...ps, global_darkness: next } : ps));
      return;
    }
    this.wsService.vttState.update((s) => (s ? { ...s, global_darkness: next } : s));
    this.wsService.sendVttLightingConfig({ global_darkness: next });
  }

  setAllEnemiesHidden(hidden: boolean, role: 'dm' | 'player'): void {
    if (role !== 'dm') return;
    const isPrep = this.updateActiveTokens((tokens) =>
      tokens.map((t) => (t.is_enemy ? { ...t, is_hidden: hidden } : t))
    );
    if (!isPrep) {
      this.wsService.sendVttEnemiesHideAll(hidden);
    }
  }

  selectToken(tokenId: string, role: 'dm' | 'player', additive = false): void {
    if (role !== 'dm') return;
    if (!tokenId) {
      this.clearSelection();
      return;
    }
    if (additive) {
      const current = this.getEffectiveSelectedIds();
      if (current.includes(tokenId)) {
        const remaining = current.filter((id) => id !== tokenId);
        this.selectedTokenIds = remaining;
        this.selectedTokenId = remaining.length > 0 ? remaining[remaining.length - 1] : null;
      } else {
        this.selectedTokenIds = [...current, tokenId];
        this.selectedTokenId = tokenId;
      }
      return;
    }
    this.selectedTokenId = tokenId;
    this.selectedTokenIds = [tokenId];
  }

  selectAllPartyTokens(role: 'dm' | 'player'): string[] {
    if (role !== 'dm') return [];
    const partyIds = (this.displayState()?.tokens || [])
      .filter((t) => !t.is_enemy)
      .map((t) => t.id);
    if (partyIds.length === 0) {
      this.clearSelection();
      return [];
    }
    const current = this.getEffectiveSelectedIds();
    const alreadyAllParty =
      current.length === partyIds.length && partyIds.every((id) => current.includes(id));
    if (alreadyAllParty) {
      this.clearSelection();
      return [];
    }
    this.selectedTokenIds = partyIds;
    this.selectedTokenId = partyIds[0];
    return partyIds;
  }

  clearSelection(): void {
    this.selectedTokenId = null;
    this.selectedTokenIds = [];
  }

  removeFromSelection(tokenId: string): void {
    const next = this.getEffectiveSelectedIds().filter((id) => id !== tokenId);
    this.selectedTokenIds = next;
    this.selectedTokenId =
      this.selectedTokenId === tokenId ? (next[0] ?? null) : this.selectedTokenId;
  }

  private getEffectiveSelectedIds(): string[] {
    if (this.selectedTokenIds.length > 0) return this.selectedTokenIds;
    return this.selectedTokenId ? [this.selectedTokenId] : [];
  }

  isTokenSelected(tokenId: string): boolean {
    if (!tokenId) return false;
    return this.selectedTokenIds.includes(tokenId) || this.selectedTokenId === tokenId;
  }

  getSelectedTokens(): VTTToken[] {
    const tokens = this.displayState()?.tokens || [];
    const ids = new Set(this.getEffectiveSelectedIds());
    if (ids.size === 0) return [];
    return tokens.filter((t) => ids.has(t.id));
  }

  getControlledLightToken(role: 'dm' | 'player', characterName?: string): VTTToken | null {
    const tokens = this.displayState()?.tokens || [];
    if (role === 'player' && characterName) {
      const target = characterName.trim().toLowerCase();
      return tokens.find((t) => !t.is_enemy && t.name.trim().toLowerCase() === target) || null;
    }
    if (role === 'dm') {
      if (this.selectedTokenId) {
        const selected = tokens.find((t) => t.id === this.selectedTokenId);
        if (selected) return selected;
      }
      return tokens.find((t) => !t.is_enemy) || tokens[0] || null;
    }
    return null;
  }

  getActiveLightPresetId(role: 'dm' | 'player', characterName?: string): string {
    const tok = this.getControlledLightToken(role, characterName);
    if (!tok) return 'none';
    const match = VTT_LIGHT_PRESETS.find(
      (p) => p.bright_ft === (tok.light_bright_ft || 0) && p.dim_ft === (tok.light_dim_ft || 0)
    );
    return match ? match.id : 'none';
  }

  applyLightPreset(preset: VTTLightPreset, role: 'dm' | 'player', characterName?: string): void {
    const tok = this.getControlledLightToken(role, characterName);
    if (!tok) return;
    const isPrep = this.updateActiveTokens((tokens) =>
      tokens.map((t) =>
        t.id === tok.id ? { ...t, light_bright_ft: preset.bright_ft, light_dim_ft: preset.dim_ft } : t
      )
    );
    if (!isPrep) {
      this.wsService.sendVttTokenVision(tok.id, {
        light_bright_ft: preset.bright_ft,
        light_dim_ft: preset.dim_ft,
      });
    }
  }

  getActiveDarkvisionFt(role: 'dm' | 'player', characterName?: string): number {
    const tok = this.getControlledLightToken(role, characterName);
    const dv = tok?.darkvision_ft || 0;
    if (dv >= 120) return 120;
    if (dv >= 60) return 60;
    return 0;
  }

  applyDarkvisionPreset(darkvisionFt: number, role: 'dm' | 'player', characterName?: string): void {
    if (role !== 'dm') return;
    const tok = this.getControlledLightToken(role, characterName);
    if (!tok) return;
    const clamped = Math.max(0, Math.min(300, Math.round(darkvisionFt)));
    const isPrep = this.updateActiveTokens((tokens) =>
      tokens.map((t) => (t.id === tok.id ? { ...t, darkvision_ft: clamped } : t))
    );
    if (!isPrep) {
      this.wsService.sendVttTokenVision(tok.id, { darkvision_ft: clamped });
    }
  }

  isTokenVisibleByLighting(token: VTTToken, role: 'dm' | 'player'): boolean {
    if (role === 'dm') return true;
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
}
