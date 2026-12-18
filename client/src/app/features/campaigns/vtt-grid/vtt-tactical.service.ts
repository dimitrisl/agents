import { DestroyRef, Injectable, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { WebSocketService } from '../../../core/services/websocket.service';
import {
  VTTAnnotationPoint,
  VTTAoeShape,
  VTTAoeTemplate,
  VTTPingEvent,
  VTTToken,
  VTTVibeMeta,
  VTTVibePreset,
  VTT_VIBE_PRESETS,
} from '../../../core/models/vtt.model';
import { isTokenAffectedByAoe as tokenHitsAoe } from '../../../core/rules/vtt-aoe';
import { DraftWallLine } from './vtt-lighting-overlay.component';
import { VttLightingTool } from './vtt-lighting-toolbar.component';
import { VttTacticalTool } from './vtt-tactical-toolbar.component';
import { VttScenePrepService } from './vtt-scene-prep.service';
import { findHitAnnotationId, getStagePointFromClient } from './vtt-grid-geometry.utils';

/** Component-scoped handler for AoE templates, freehand drawings, map pings, vibes, and wall drawing pointers. */
@Injectable()
export class VttTacticalService {
  private readonly wsService = inject(WebSocketService);
  private readonly scenePrep = inject(VttScenePrepService);
  private readonly destroyRef = inject(DestroyRef);

  lightingTool: VttLightingTool = 'none';
  draftWall: DraftWallLine | null = null;
  private isDrawingWall = false;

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
  private isErasingAnnotations = false;
  private erasedInGestureIds = new Set<string>();
  private eraseResetTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimers = new Set<ReturnType<typeof setTimeout>>();

  initPingListener(onUpdate: () => void): void {
    this.destroyRef.onDestroy(() => {
      for (const t of this.pingTimers) clearTimeout(t);
      this.pingTimers.clear();
      this.clearEraseResetTimer();
    });

    this.wsService.messages$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((msg) => {
        if (msg.type === 'vtt_ping' && msg.payload) {
          this.pushActivePing(msg.payload as VTTPingEvent, onUpdate);
        }
      });
  }

  get activeVibeMeta(): VTTVibeMeta | null {
    const id = this.wsService.activeVibePreset();
    if (!id) return null;
    return VTT_VIBE_PRESETS.find((v) => v.id === id) ?? null;
  }

  clearActiveToolsAndDrafts(): void {
    this.tacticalTool = 'none';
    this.lightingTool = 'none';
    this.clearDrafts();
  }

  resetContext(): void {
    this.clearActiveToolsAndDrafts();
    for (const t of this.pingTimers) clearTimeout(t);
    this.pingTimers.clear();
    this.activePings = [];
  }

  clearDrafts(): void {
    this.draftAoe = null;
    this.draftStroke = [];
    this.draftWall = null;
    this.isDraggingAoe = false;
    this.isDrawingAnnotation = false;
    this.isErasingAnnotations = false;
    this.clearEraseResetTimer();
    this.erasedInGestureIds.clear();
    this.isDrawingWall = false;
  }

  setTacticalTool(tool: VttTacticalTool): boolean {
    this.tacticalTool = tool;
    if (tool !== 'none') {
      this.lightingTool = 'none';
    }
    this.clearDrafts();
    return tool !== 'none';
  }

  setLightingTool(tool: VttLightingTool): boolean {
    this.lightingTool = tool;
    if (tool !== 'none') {
      this.tacticalTool = 'none';
    }
    this.clearDrafts();
    return tool !== 'none';
  }

  private stageCoordsFromPointer(
    event: PointerEvent,
    stageEl: HTMLElement | undefined,
    zoomLevel: number,
    canvasW: number,
    canvasH: number
  ): { x: number; y: number } | null {
    if (!stageEl) return null;
    return getStagePointFromClient(
      event.clientX,
      event.clientY,
      stageEl.getBoundingClientRect(),
      zoomLevel,
      canvasW,
      canvasH
    );
  }

  onStagePointerDown(
    event: PointerEvent,
    opts: {
      role: 'dm' | 'player';
      currentUserId?: string | null;
      rulerMode: boolean;
      fogActive: boolean;
      stageEl: HTMLElement | undefined;
      zoomLevel: number;
      canvasW: number;
      canvasH: number;
    }
  ): void {
    if (event.button !== 0 || opts.rulerMode || opts.fogActive) return;
    const target = event.target as HTMLElement | null;
    if (
      target?.closest('button, .token-actions') ||
      (target?.closest('[role="button"]') && !target.closest('[data-annotation-erase]'))
    ) {
      return;
    }
    const pt = this.stageCoordsFromPointer(event, opts.stageEl, opts.zoomLevel, opts.canvasW, opts.canvasH);
    if (!pt) return;

    if (event.altKey || this.tacticalTool === 'ping') {
      event.preventDefault();
      if (!this.scenePrep.prepScene()) {
        this.wsService.sendVttPing(pt.x, pt.y, opts.role === 'dm' ? '#f59e0b' : '#38bdf8');
      }
      return;
    }

    if (this.tacticalTool === 'aoe') {
      event.preventDefault();
      this.tryCapturePointer(event);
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

    if (opts.role === 'dm' && this.lightingTool !== 'none') {
      event.preventDefault();
      this.tryCapturePointer(event);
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
      this.tryCapturePointer(event);
      this.isDrawingAnnotation = true;
      this.draftStroke = [pt];
      return;
    }

    if (this.tacticalTool === 'erase') {
      event.preventDefault();
      this.tryCapturePointer(event);
      this.isErasingAnnotations = true;
      this.clearEraseResetTimer();
      this.erasedInGestureIds.clear();
      this.eraseAtPoint(pt, opts.role, opts.currentUserId ?? null);
    }
  }

  onStagePointerMove(
    event: PointerEvent,
    stageEl: HTMLElement | undefined,
    zoomLevel: number,
    canvasW: number,
    canvasH: number,
    role: 'dm' | 'player' = 'dm',
    currentUserId: string | null = null
  ): void {
    if (
      !this.isDraggingAoe &&
      !this.isDrawingAnnotation &&
      !this.isDrawingWall &&
      !this.isErasingAnnotations
    ) {
      return;
    }
    const pt = this.stageCoordsFromPointer(event, stageEl, zoomLevel, canvasW, canvasH);
    if (!pt) return;

    if (this.isErasingAnnotations) {
      this.eraseAtPoint(pt, role, currentUserId);
      return;
    }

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

  onStagePointerUp(role: 'dm' | 'player'): void {
    if (this.isErasingAnnotations) {
      this.isErasingAnnotations = false;
      // Clear dedup set on next macrotask so a trailing synthetic click after pointerup cannot double-send.
      this.clearEraseResetTimer();
      this.eraseResetTimer = setTimeout(() => {
        this.eraseResetTimer = null;
        this.erasedInGestureIds.clear();
      }, 0);
      return;
    }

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
      if (this.scenePrep.prepScene()) {
        const localAoe: VTTAoeTemplate = { id: this.makeLocalId('prep-aoe'), ...toSend };
        this.scenePrep.prepScene.update((ps) =>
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
        this.scenePrep.addWallSegment(
          {
            id: this.makeLocalId('prep-w'),
            x1: w.x1,
            y1: w.y1,
            x2: w.x2,
            y2: w.y2,
            blocks_light: true,
            is_door: w.is_door,
            is_open: false,
          },
          role
        );
      }
      return;
    }

    if (this.isDrawingAnnotation) {
      const points = this.draftStroke;
      this.isDrawingAnnotation = false;
      this.draftStroke = [];
      if (points.length >= 2) {
        if (this.scenePrep.prepScene()) {
          this.scenePrep.prepScene.update((ps) =>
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
    this.clearDrafts();
  }

  isTokenAffectedByAoe(token: VTTToken): boolean {
    const state = this.scenePrep.displayState();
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
    if (this.scenePrep.prepScene()) {
      this.scenePrep.prepScene.update((ps) =>
        ps ? { ...ps, aoe_templates: (ps.aoe_templates || []).filter((a) => a.id !== id) } : ps
      );
      return;
    }
    this.wsService.sendVttAoeRemove(id);
  }

  clearAoeTemplates(): void {
    if (this.scenePrep.prepScene()) {
      this.scenePrep.prepScene.update((ps) => (ps ? { ...ps, aoe_templates: [] } : ps));
      return;
    }
    this.wsService.sendVttAoeClear();
  }

  removeAnnotation(id: string): void {
    if (!id || this.erasedInGestureIds.has(id)) return;
    if (this.isErasingAnnotations) {
      this.erasedInGestureIds.add(id);
    }
    if (this.scenePrep.prepScene()) {
      this.scenePrep.prepScene.update((ps) =>
        ps ? { ...ps, annotations: (ps.annotations || []).filter((a) => a.id !== id) } : ps
      );
      return;
    }
    this.wsService.sendVttAnnotationRemove(id);
  }

  private clearEraseResetTimer(): void {
    if (this.eraseResetTimer !== null) {
      clearTimeout(this.eraseResetTimer);
      this.eraseResetTimer = null;
    }
  }

  private eraseAtPoint(
    pt: { x: number; y: number },
    role: 'dm' | 'player',
    currentUserId: string | null
  ): void {
    const annotations = this.scenePrep.displayState()?.annotations || [];
    if (!annotations.length) return;
    const hitId = findHitAnnotationId(pt, annotations, {
      role,
      currentUserId,
      excludeIds: this.erasedInGestureIds,
    });
    if (hitId) {
      this.removeAnnotation(hitId);
    }
  }

  undoAnnotation(): void {
    if (this.scenePrep.prepScene()) {
      this.scenePrep.prepScene.update((ps) =>
        ps ? { ...ps, annotations: (ps.annotations || []).slice(0, -1) } : ps
      );
      return;
    }
    this.wsService.sendVttAnnotationUndo();
  }

  clearAnnotations(): void {
    if (this.scenePrep.prepScene()) {
      this.scenePrep.prepScene.update((ps) => (ps ? { ...ps, annotations: [] } : ps));
      return;
    }
    this.wsService.sendVttAnnotationClear();
  }

  onVibeShift(preset: VTTVibePreset | null, role: 'dm' | 'player'): void {
    if (role !== 'dm' || this.scenePrep.prepScene()) return;
    this.wsService.sendVibeShift(preset);
  }

  private pushActivePing(ping: VTTPingEvent, onUpdate: () => void): void {
    this.activePings = [...this.activePings, ping];
    onUpdate();
    const timer = setTimeout(() => {
      this.pingTimers.delete(timer);
      this.activePings = this.activePings.filter((p) => p.id !== ping.id);
      onUpdate();
    }, 3000);
    this.pingTimers.add(timer);
  }

  private makeLocalId(prefix: string): string {
    const rand =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().slice(0, 12)
        : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return `${prefix}-${rand}`;
  }

  private tryCapturePointer(event: PointerEvent): void {
    try {
      (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId);
    } catch {
      // Ignore synthetic test events without active pointer
    }
  }
}
