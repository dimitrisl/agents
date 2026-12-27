import {
  AfterViewInit,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  ElementRef,
  EventEmitter,
  HostListener,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
  ViewChild,
  effect,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { SafeStyle } from '@angular/platform-browser';
import { CdkDragEnd, DragDropModule } from '@angular/cdk/drag-drop';
import { WebSocketService } from '../../../core/services/websocket.service';
import { AuthService } from '../../../core/services/auth.service';
import { BestiaryService } from '../../../core/services/bestiary.service';
import { CampaignAssetItem } from '../../../core/services/asset.service';
import { BestiaryMonster } from '../../../core/models/bestiary.model';
import { EncounterPreset } from '../../../core/models/campaign-loot.model';
import {
  VTTLightPreset,
  VTTPingEvent,
  VTTScene,
  VTTSceneHistory,
  VTTToken,
  VTTVibeMeta,
  VTTVibePreset,
  VTTWall,
} from '../../../core/models/vtt.model';
import { InitiativeCombatant } from '../../../core/models/initiative.model';
import {
  ForgeButtonDirective,
  ForgeIconComponent,
  ForgeInputDirective,
  ForgeModalComponent,
  ForgeSelectDirective,
  ForgeSpinnerComponent,
  ForgeTab,
  ForgeTabsComponent,
} from '../../../shared/ui';
import { VttTacticalTool, VttTacticalToolbarComponent } from './vtt-tactical-toolbar.component';
import { VttTacticalOverlayComponent } from './vtt-tactical-overlay.component';
import { VttLightingOverlayComponent } from './vtt-lighting-overlay.component';
import { VttLightingTool, VttLightingToolbarComponent } from './vtt-lighting-toolbar.component';
import { VttSceneManagerModalComponent } from './vtt-scene-manager-modal.component';
import { VttFogBrushMode, VttFogService } from './vtt-fog.service';
import { VttMapAssetsService } from './vtt-map-assets.service';
import { VttScenePrepService } from './vtt-scene-prep.service';
import { VttTacticalService } from './vtt-tactical.service';
import {
  buildCombatantToken,
  calculateGridDistanceFeet,
  clampZoomLevel,
  computeFormationMoves,
  computeGroupDeltaMoves,
  getClampedCellCoordsFromClient,
  getHpPercent,
  getTokenDimension,
  getTokenFontSize,
  getTokenHp,
  getTokenInnerDimension,
  getTokenScale,
  parseCreatureSize,
  snapTokenPosition,
} from './vtt-grid-geometry.utils';

@Component({
  selector: 'app-vtt-grid',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [VttScenePrepService, VttFogService, VttTacticalService, VttMapAssetsService],
  imports: [
    DragDropModule,
    FormsModule,
    ForgeButtonDirective,
    ForgeIconComponent,
    ForgeInputDirective,
    ForgeModalComponent,
    ForgeSelectDirective,
    ForgeSpinnerComponent,
    ForgeTabsComponent,
    VttTacticalToolbarComponent,
    VttTacticalOverlayComponent,
    VttLightingToolbarComponent,
    VttLightingOverlayComponent,
    VttSceneManagerModalComponent,
  ],
  templateUrl: './vtt-grid.component.html',
  styleUrl: './vtt-grid.component.css',
})
export class VttGridComponent implements AfterViewInit, OnChanges, OnDestroy {
  @Input() role: 'dm' | 'player' = 'player';
  @Input() characterName?: string;
  @Input() combatants: InitiativeCombatant[] = [];
  @Input() activeCombatantId: string | null = null;
  @Input() campaignName?: string;
  @Input() fullscreen = false;
  @Input() edition = '2014';
  @Input() encounterPresets: EncounterPreset[] = [];
  @Input() preloadedMapAssets: CampaignAssetItem[] = [];
  @Input() prepOnly = false;

  @Output() prepSaved = new EventEmitter<VTTScene>();
  @Output() sceneActivated = new EventEmitter<VTTScene>();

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
  @ViewChild('vttCanvas') vttCanvasRef?: ElementRef<HTMLDivElement>;

  armedRemoveTokenId: string | null = null;
  selectedCombatantId = '';
  private armRemoveTimer: ReturnType<typeof setTimeout> | null = null;

  readonly wsService = inject(WebSocketService);
  private readonly authService = inject(AuthService);
  private readonly bestiaryService = inject(BestiaryService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly cdr = inject(ChangeDetectorRef);

  // Bestiary & Encounter Preset Spawner Modal state
  showMonsterSpawnerModal = false;
  private lastSearchedEdition: string | null = null;
  private monsterSearchSeq = 0;
  spawnerTab: 'bestiary' | 'presets' = 'bestiary';
  readonly spawnerTabs: ForgeTab[] = [
    { id: 'bestiary', label: '🐉 Bestiary' },
    { id: 'presets', label: '⚔️ Encounter Presets' },
  ];
  monsterSearchQuery = '';
  monsterSpawnQty = 1;
  monsterSpawnHidden = true;
  monsterResults: BestiaryMonster[] = [];
  searchingMonsters = false;
  monsterSearchError: string | null = null;

  readonly scenePrep = inject(VttScenePrepService);
  readonly fog = inject(VttFogService);
  readonly tactical = inject(VttTacticalService);
  readonly mapAssets = inject(VttMapAssetsService);

  readonly vttState = this.wsService.vttState;
  readonly prepScene = this.scenePrep.prepScene;
  readonly displayState = this.scenePrep.displayState;

  private readonly _isMinimized = signal(false);
  get isMinimized(): boolean { return this._isMinimized(); }
  set isMinimized(v: boolean) {
    if (this._isMinimized() === v) return;
    this._isMinimized.set(v);
    this.cdr.markForCheck();
    if (!v) {
      requestAnimationFrame(() => this.renderFogCanvas());
    }
  }
  zoomLevel = 1;
  rulerMode = false;
  gatherPartyMode = false;
  showLightingControls = false;

  get lightingControlsExpanded(): boolean {
    return (
      this.role !== 'dm' ||
      !!this.prepScene() ||
      this.prepOnly ||
      this.showLightingControls ||
      this.tactical.lightingTool !== 'none'
    );
  }

  toggleLightingControls(): void {
    if (this.lightingControlsExpanded) {
      this.showLightingControls = false;
      if (this.tactical.lightingTool !== 'none') {
        this.setLightingTool('none');
      }
    } else {
      this.showLightingControls = true;
    }
    this.cdr.markForCheck();
  }
  rulerResult: {
    startPx: { x: number; y: number };
    endPx: { x: number; y: number };
    cells: number;
    feet: number;
  } | null = null;
  private isMeasuringRuler = false;
  private rulerStartCell: { cx: number; cy: number } | null = null;
  private cachedStageRect: DOMRect | null = null;

  get zoomPercent(): number { return Math.round(this.zoomLevel * 100); }
  get currentUserId(): string | null { return this.authService.currentUser()?.id ?? null; }
  get activeVibeMeta(): VTTVibeMeta | null { return this.tactical.activeVibeMeta; }
  get activePings(): VTTPingEvent[] { return this.tactical.activePings; }

  // Compatibility accessors preserving public API & existing spec expectations
  get showMapModal(): boolean { return this.mapAssets.showMapModal; }
  set showMapModal(v: boolean) { this.mapAssets.showMapModal = v; }
  get mapUrlInput(): string { return this.mapAssets.mapUrlInput; }
  set mapUrlInput(v: string) { this.mapAssets.mapUrlInput = v; }
  get gridSizeInput(): number { return this.mapAssets.gridSizeInput; }
  set gridSizeInput(v: number) { this.mapAssets.gridSizeInput = v; }
  get showSceneModal(): boolean { return this.scenePrep.showSceneModal; }
  set showSceneModal(v: boolean) { this.scenePrep.showSceneModal = v; }
  get sceneModalTab(): 'scenes' | 'history' { return this.scenePrep.sceneModalTab; }
  set sceneModalTab(v: 'scenes' | 'history') { this.scenePrep.sceneModalTab = v; }
  get sceneHistory(): VTTSceneHistory[] { return this.scenePrep.sceneHistory; }
  set sceneHistory(v: VTTSceneHistory[]) { this.scenePrep.sceneHistory = v; }
  get expandedSceneNotesId(): string | null { return this.scenePrep.expandedSceneNotesId; }
  set expandedSceneNotesId(v: string | null) { this.scenePrep.expandedSceneNotesId = v; }
  get fogBrushMode(): VttFogBrushMode { return this.fog.fogBrushMode; }
  set fogBrushMode(v: VttFogBrushMode) { this.fog.fogBrushMode = v; }
  get fogBrushSize(): number { return this.fog.fogBrushSize; }
  set fogBrushSize(v: number) { this.fog.fogBrushSize = v; }
  get rectStartCol(): number | null { return this.fog.rectStartCol; }
  set rectStartCol(v: number | null) { this.fog.rectStartCol = v; }
  get rectStartRow(): number | null { return this.fog.rectStartRow; }
  set rectStartRow(v: number | null) { this.fog.rectStartRow = v; }
  get rectCurrentCol(): number | null { return this.fog.rectCurrentCol; }
  set rectCurrentCol(v: number | null) { this.fog.rectCurrentCol = v; }
  get rectCurrentRow(): number | null { return this.fog.rectCurrentRow; }
  set rectCurrentRow(v: number | null) { this.fog.rectCurrentRow = v; }

  // Maintained for unit tests asserting drag internals via `(component as any)`
  private get isPaintingFog(): boolean { return this.fog.isPaintingFog; }
  private set isPaintingFog(v: boolean) { this.fog.isPaintingFog = v; }
  private get paintedFogCells(): Set<string> { return this.fog.paintedFogCells; }
  private get cachedCanvasRect(): DOMRect | null { return this.fog.cachedCanvasRect; }
  private set cachedCanvasRect(v: DOMRect | null) { this.fog.cachedCanvasRect = v; }

  constructor() {
    this.tactical.initPingListener(() => this.cdr.markForCheck());

    effect(() => {
      const state = this.displayState();
      const fogEnabled = state?.fog?.enabled;
      const fogRevealed = state?.fog?.revealed;
      const gridW = state?.grid?.width;
      const gridH = state?.grid?.height;
      const cellSize = state?.grid?.cell_size;

      this.mapAssets.syncMapBackgroundUrl(state?.grid?.background_image_url, () => this.cdr.markForCheck());

      if (
        fogEnabled !== this.fog.lastFogEnabled ||
        this.fog.hasFogRevealedChanged(fogRevealed) ||
        gridW !== this.fog.lastGridWidth ||
        gridH !== this.fog.lastGridHeight ||
        cellSize !== this.fog.lastGridCellSize
      ) {
        this.fog.lastFogEnabled = fogEnabled;
        this.fog.lastFogRevealed = fogRevealed ? [...fogRevealed] : undefined;
        this.fog.lastFogRevealedSet = fogRevealed ? new Set(fogRevealed) : undefined;
        this.fog.lastGridWidth = gridW;
        this.fog.lastGridHeight = gridH;
        this.fog.lastGridCellSize = cellSize;
        requestAnimationFrame(() => this.renderFogCanvas());
      }
    });
  }

  ngAfterViewInit(): void {
    this.renderFogCanvas();
  }

  ngOnDestroy(): void {
    if (this.armRemoveTimer) {
      clearTimeout(this.armRemoveTimer);
      this.armRemoveTimer = null;
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    const campaignChanged = !!(changes['campaignName'] && !changes['campaignName'].firstChange);
    const roleChanged = !!(changes['role'] && !changes['role'].firstChange);
    const editionChanged = !!(changes['edition'] && !changes['edition'].firstChange);
    if (campaignChanged || roleChanged) {
      this.resetForContextChange(campaignChanged);
    } else if (editionChanged) {
      this.monsterResults = [];
      this.lastSearchedEdition = null;
      if (this.showMonsterSpawnerModal && this.role === 'dm') {
        this.searchBestiaryMonsters();
      }
    }
    if (
      changes['combatants'] &&
      this.selectedCombatantId &&
      !(this.combatants || []).some((c) => c.id === this.selectedCombatantId)
    ) {
      this.selectedCombatantId = '';
    }
  }

  private resetForContextChange(campaignChanged: boolean): void {
    this.armedRemoveTokenId = null;
    this.selectedCombatantId = '';
    if (this.armRemoveTimer) {
      clearTimeout(this.armRemoveTimer);
      this.armRemoveTimer = null;
    }
    this.scenePrep.resetContext();
    this.fog.resetContext();
    this.mapAssets.resetContext();
    this.tactical.resetContext();
    this.rulerMode = false;
    this.gatherPartyMode = false;
    this.showLightingControls = false;
    this.showMonsterSpawnerModal = false;
    this.monsterResults = [];
    this.lastSearchedEdition = null;
    this.monsterSearchSeq++;
    this.monsterSearchError = null;
    this.rulerResult = null;
    this.isMeasuringRuler = false;
    this.rulerStartCell = null;
    this.cachedStageRect = null;
    if (!campaignChanged) {
      this.mapAssets.syncMapBackgroundUrl(
        this.displayState()?.grid?.background_image_url,
        () => this.cdr.markForCheck()
      );
    }
    this.cdr.markForCheck();
    requestAnimationFrame(() => this.renderFogCanvas());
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
    return this.mapAssets.getBackgroundImageStyle();
  }

  toggleMinimize(): void {
    this.isMinimized = !this.isMinimized;
  }

  canMoveToken(token: VTTToken): boolean {
    if (this.role === 'dm') return true;
    return !!this.characterName && token.name.toLowerCase() === this.characterName.toLowerCase();
  }

  onDragEnded(event: CdkDragEnd, token: VTTToken): void {
    const position = event.source.getFreeDragPosition();
    const scale = this.zoomLevel || 1;
    const scaledX = token.x + (position.x - token.x) / scale;
    const scaledY = token.y + (position.y - token.y) / scale;
    const grid = this.displayState()?.grid;
    const { x: snappedX, y: snappedY } = snapTokenPosition(
      scaledX,
      scaledY,
      this.getTokenScale(token),
      grid?.cell_size || 50,
      grid?.width || 30,
      grid?.height || 30
    );

    const prevX = token.x;
    const prevY = token.y;
    const selectedGroup = this.selectedTokens;
    if (
      this.role === 'dm' &&
      selectedGroup.length > 1 &&
      this.scenePrep.isTokenSelected(token.id)
    ) {
      const deltaX = snappedX - prevX;
      const deltaY = snappedY - prevY;
      const moves = computeGroupDeltaMoves(selectedGroup, deltaX, deltaY, grid);
      const moveMap = new Map(moves.map((m) => [m.token_id, m]));
      const selfMove = moveMap.get(token.id) ?? { x: snappedX, y: snappedY };
      event.source.setFreeDragPosition({ x: selfMove.x, y: selfMove.y });
      token.x = selfMove.x;
      token.y = selfMove.y;
      const isPrep = this.scenePrep.updateActiveTokens((tokens) =>
        tokens.map((t) => {
          const moved = moveMap.get(t.id);
          return moved ? { ...t, x: moved.x, y: moved.y } : t;
        })
      );
      if (!isPrep) {
        this.wsService.sendVttMoveBatch(moves);
      }
      this.cdr.markForCheck();
      return;
    }

    event.source.setFreeDragPosition({ x: snappedX, y: snappedY });
    token.x = snappedX;
    token.y = snappedY;
    const isPrep = this.scenePrep.updateActiveTokens((tokens) =>
      tokens.map((t) => (t.id === token.id ? { ...t, x: snappedX, y: snappedY } : t))
    );
    if (!isPrep) {
      this.wsService.sendVttMove(token.id, snappedX, snappedY);
    }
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

  parseCreatureSize(rawSize: unknown): number { return parseCreatureSize(rawSize); }
  getTokenScale(token: VTTToken): number { return getTokenScale(token); }
  getTokenDimension(token: VTTToken): number { return getTokenDimension(token, this.displayState()?.grid?.cell_size || 50); }
  getTokenInnerDimension(token: VTTToken): number { return getTokenInnerDimension(token, this.displayState()?.grid?.cell_size || 50); }
  getTokenFontSize(token: VTTToken): number { return getTokenFontSize(token); }
  adjustZoom(delta: number): void { this.setZoom(this.zoomLevel + delta); }
  setZoom(level: number): void { this.zoomLevel = clampZoomLevel(level); }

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
      this.gatherPartyMode = false;
      this.fog.fogBrushMode = null;
      this.tactical.clearActiveToolsAndDrafts();
    }
  }

  calculateGridDistanceFeet(c1: number, r1: number, c2: number, r2: number): { cells: number; feet: number } {
    return calculateGridDistanceFeet(c1, r1, c2, r2);
  }

  onRulerPointerDown(event: PointerEvent | MouseEvent): void {
    if (!this.rulerMode) return;
    event.preventDefault();
    if ('pointerId' in event && (event.target as HTMLElement)?.setPointerCapture) {
      try {
        (event.target as HTMLElement).setPointerCapture(event.pointerId);
      } catch {
        // Ignore synthetic test events without active pointer
      }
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
      } catch {
        // Ignore synthetic test events without active pointer
      }
    }
    this.isMeasuringRuler = false;
    this.cachedStageRect = null;
  }

  private getStageCoordsAtMouse(event: MouseEvent): { cx: number; cy: number; cellSize: number } | null {
    const stageEl = this.vttStageRef?.nativeElement;
    const rect = this.cachedStageRect || stageEl?.getBoundingClientRect();
    if (!rect) return null;
    const grid = this.displayState()?.grid;
    const cellSize = grid?.cell_size || 50;
    const { cx, cy } = getClampedCellCoordsFromClient(
      event.clientX,
      event.clientY,
      rect,
      this.zoomLevel,
      cellSize,
      grid?.width || 30,
      grid?.height || 30
    );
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
    const isPrep = this.scenePrep.updateActiveTokens((tokens) =>
      tokens.map((t) => (t.id === token.id ? updated : t))
    );
    if (!isPrep) {
      this.wsService.sendVttAddToken(updated);
    }
  }

  getTokenHp(token: VTTToken): { hp: number; max_hp: number } | null {
    return getTokenHp(token, this.combatants);
  }

  getHpPercent(hpInfo: { hp: number; max_hp: number }): number {
    return getHpPercent(hpInfo);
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
    const isPrep = this.scenePrep.updateActiveTokens((tokens) =>
      tokens.map((t) => (t.id === token.id ? updated : t))
    );
    if (!isPrep) {
      this.wsService.sendVttAddToken(updated);
    }
  }

  get unplacedCombatants(): InitiativeCombatant[] {
    const tokens = this.displayState()?.tokens || [];
    const placedIds = new Set(tokens.map((t) => t.id));
    const combatantIds = new Set(this.combatants.map((c) => c.id));
    const placedLegacyPlayerNames = new Set(
      tokens
        .filter((t) => !t.is_enemy && t.name && !combatantIds.has(t.id))
        .map((t) => t.name.toLowerCase())
    );
    return this.combatants.filter(
      (c) => !placedIds.has(c.id) && !(c.is_player && placedLegacyPlayerNames.has(c.name.toLowerCase()))
    );
  }

  get selectedToken(): VTTToken | null {
    const id = this.scenePrep.selectedTokenId;
    if (!id) return null;
    return (this.displayState()?.tokens || []).find((t) => t.id === id) || null;
  }

  get selectedTokens(): VTTToken[] {
    return this.scenePrep.getSelectedTokens();
  }

  get partyTokens(): VTTToken[] {
    return (this.displayState()?.tokens || []).filter((t) => !t.is_enemy);
  }

  get areAllPartyTokensSelected(): boolean {
    const party = this.partyTokens;
    if (party.length === 0) return false;
    const sel = this.selectedTokens;
    return sel.length === party.length && party.every((p) => this.scenePrep.isTokenSelected(p.id));
  }

  get showFogLightingConflictWarning(): boolean {
    if (this.role !== 'dm') return false;
    const state = this.displayState();
    return !!(
      state?.dynamic_lighting_enabled &&
      state?.fog?.enabled &&
      (state.fog.revealed?.length || 0) === 0
    );
  }

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    if (this.gatherPartyMode) {
      this.gatherPartyMode = false;
      this.cdr.markForCheck();
      return;
    }
    if (this.role === 'dm' && this.selectedTokens.length > 1) {
      this.scenePrep.clearSelection();
      this.cdr.markForCheck();
    }
  }

  isTokenSelected(tokenId: string): boolean {
    return this.scenePrep.isTokenSelected(tokenId);
  }

  onTokenClick(tokenId: string, event: MouseEvent): void {
    if (this.gatherPartyMode) return;
    event.stopPropagation();
    const additive = event.shiftKey || event.ctrlKey || event.metaKey;
    this.scenePrep.selectToken(tokenId, this.role, additive);
    this.cdr.markForCheck();
  }

  toggleSelectParty(): void {
    if (this.role !== 'dm') return;
    this.scenePrep.selectAllPartyTokens(this.role);
    this.cdr.markForCheck();
  }

  clearTokenSelection(): void {
    this.scenePrep.clearSelection();
    this.gatherPartyMode = false;
    this.cdr.markForCheck();
  }

  toggleGatherPartyMode(): void {
    if (this.role !== 'dm') return;
    this.gatherPartyMode = !this.gatherPartyMode;
    if (this.gatherPartyMode) {
      this.fog.fogBrushMode = null;
      this.rulerMode = false;
      this.isMeasuringRuler = false;
      this.tactical.clearActiveToolsAndDrafts();
    }
    this.cdr.markForCheck();
  }

  gatherTokensAtCell(col: number, row: number): void {
    if (this.role !== 'dm') return;
    const state = this.displayState();
    if (!state) return;
    const targets = this.selectedTokens.length > 1 ? this.selectedTokens : this.partyTokens;
    if (targets.length === 0) {
      this.gatherPartyMode = false;
      return;
    }
    const moves = computeFormationMoves(targets, { col, row }, state.grid);
    if (moves.length === 0) {
      this.gatherPartyMode = false;
      return;
    }
    const moveMap = new Map(moves.map((m) => [m.token_id, m]));
    const isPrep = this.scenePrep.updateActiveTokens((tokens) =>
      tokens.map((t) => {
        const moved = moveMap.get(t.id);
        return moved ? { ...t, x: moved.x, y: moved.y } : t;
      })
    );
    if (!isPrep) {
      this.wsService.sendVttMoveBatch(moves);
    }
    this.scenePrep.selectedTokenIds = targets.map((t) => t.id);
    this.scenePrep.selectedTokenId = targets[0]?.id ?? null;
    this.gatherPartyMode = false;
    this.cdr.markForCheck();
  }

  private getViewportCenterCell(): { col: number; row: number } | undefined {
    const canvas = this.vttCanvasRef?.nativeElement;
    if (!canvas || !canvas.clientWidth || !canvas.clientHeight) return undefined;
    const cellSize = this.displayState()?.grid?.cell_size || 50;
    const scale = this.zoomLevel || 1;
    const centerX = (canvas.scrollLeft + canvas.clientWidth / 2) / scale;
    const centerY = (canvas.scrollTop + canvas.clientHeight / 2) / scale;
    return {
      col: Math.floor(centerX / cellSize),
      row: Math.floor(centerY / cellSize),
    };
  }

  addCombatantToken(combatantId: string): void {
    if (!combatantId) return;
    const combatant = this.combatants.find((c) => c.id === combatantId);
    if (!combatant) return;
    const state = this.displayState();
    const isPrep = !!this.prepScene();
    const token = buildCombatantToken(
      combatant,
      state?.tokens || [],
      state?.grid,
      isPrep ? this.scenePrep.spawnEnemiesHidden : false,
      this.getViewportCenterCell()
    );
    if (!token) return;
    if (!this.scenePrep.updateActiveTokens((tokens) => [...tokens, token])) {
      this.wsService.sendVttAddToken(token);
    }
    if (this.selectedCombatantId === combatantId) {
      this.selectedCombatantId = '';
    }
  }

  placeAllUnplacedCombatants(): void {
    if (this.role !== 'dm') return;
    const state = this.displayState();
    if (!state) return;
    const pending = this.unplacedCombatants;
    if (pending.length === 0) return;

    const isPrep = !!this.prepScene();
    const spawnHidden = isPrep ? this.scenePrep.spawnEnemiesHidden : false;
    const center = this.getViewportCenterCell();
    const added: VTTToken[] = [];
    let runningTokens = [...(state.tokens || [])];

    for (const combatant of pending) {
      const token = buildCombatantToken(combatant, runningTokens, state.grid, spawnHidden, center);
      if (token) {
        added.push(token);
        runningTokens = [...runningTokens, token];
      }
    }
    if (added.length === 0) return;

    const updatedPrep = this.scenePrep.updateActiveTokens((tokens) => [...tokens, ...added]);
    if (!updatedPrep) {
      for (const token of added) {
        this.wsService.sendVttAddToken(token);
      }
    }
  }

  removeToken(tokenId: string, event?: Event): void {
    if (event) {
      event.stopPropagation();
      if (this.armedRemoveTokenId !== tokenId) {
        this.armedRemoveTokenId = tokenId;
        if (this.armRemoveTimer) clearTimeout(this.armRemoveTimer);
        this.armRemoveTimer = setTimeout(() => {
          if (this.armedRemoveTokenId === tokenId) {
            this.armedRemoveTokenId = null;
            this.cdr.markForCheck();
          }
        }, 3000);
        return;
      }
    }
    this.armedRemoveTokenId = null;
    if (this.armRemoveTimer) {
      clearTimeout(this.armRemoveTimer);
      this.armRemoveTimer = null;
    }
    this.scenePrep.removeFromSelection(tokenId);
    if (!this.scenePrep.updateActiveTokens((tokens) => tokens.filter((t) => t.id !== tokenId))) {
      this.wsService.sendVttRemoveToken(tokenId);
    }
  }

  get availableMapAssets(): CampaignAssetItem[] {
    const seen = new Set<string>();
    const combined: CampaignAssetItem[] = [];
    for (const item of [...this.preloadedMapAssets, ...this.mapAssets.campaignMapAssets]) {
      if (!item?.filename || seen.has(item.filename)) continue;
      seen.add(item.filename);
      combined.push(item);
    }
    return combined;
  }

  get editionShort(): string {
    return (this.edition || '').includes('2024') ? '2024' : '2014';
  }

  openMonsterSpawnerModal(): void {
    if (this.role !== 'dm') return;
    this.gatherPartyMode = false;
    this.monsterSpawnHidden = this.prepScene() ? this.scenePrep.spawnEnemiesHidden : false;
    this.monsterSpawnQty = 1;
    this.monsterSearchError = null;
    this.showMonsterSpawnerModal = true;
    if (this.monsterResults.length === 0 || this.lastSearchedEdition !== this.editionShort) {
      this.searchBestiaryMonsters();
    }
    this.cdr.markForCheck();
  }

  onSpawnerTabChange(tabId: string): void {
    this.spawnerTab = tabId === 'presets' ? 'presets' : 'bestiary';
    this.cdr.markForCheck();
  }

  searchBestiaryMonsters(): void {
    const seq = ++this.monsterSearchSeq;
    const ed = this.editionShort;
    this.searchingMonsters = true;
    this.monsterSearchError = null;
    this.bestiaryService
      .getMonsters(
        {
          search: this.monsterSearchQuery.trim() || undefined,
          edition: ed,
        },
        false
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (list) => {
          if (seq !== this.monsterSearchSeq) return;
          this.monsterResults = (list || []).slice(0, 40);
          this.lastSearchedEdition = ed;
          this.searchingMonsters = false;
          this.cdr.markForCheck();
        },
        error: () => {
          if (seq !== this.monsterSearchSeq) return;
          this.monsterSearchError = 'Failed to search bestiary.';
          this.searchingMonsters = false;
          this.cdr.markForCheck();
        },
      });
  }

  spawnBestiaryMonster(monster: BestiaryMonster): void {
    if (this.role !== 'dm') return;
    const state = this.displayState();
    if (!state) return;
    const qty = Math.max(1, Math.min(8, Math.round(Number(this.monsterSpawnQty) || 1)));
    const center = this.getViewportCenterCell();
    const added: VTTToken[] = [];
    let runningTokens = [...(state.tokens || [])];

    const synthetic: InitiativeCombatant & { senses?: string } = {
      id: `bestiary_${monster.id || monster.name.toLowerCase().replace(/\s+/g, '_')}`,
      name: monster.name,
      hp: monster.hp || monster.max_hp || 10,
      max_hp: monster.max_hp || monster.hp || 10,
      ac: monster.ac || 10,
      dex: monster.stats?.dex ?? 10,
      initiative: 0,
      is_player: false,
      conditions: [],
      size: monster.size || 'Medium',
      senses: monster.senses || '',
    };

    for (let i = 0; i < qty; i++) {
      const tok = buildCombatantToken(
        synthetic,
        runningTokens,
        state.grid,
        this.monsterSpawnHidden,
        center
      );
      if (tok) {
        added.push(tok);
        runningTokens = [...runningTokens, tok];
      }
    }
    if (added.length === 0) return;

    const isPrep = this.scenePrep.updateActiveTokens((tokens) => [...tokens, ...added]);
    if (!isPrep) {
      for (const tok of added) {
        this.wsService.sendVttAddToken(tok);
      }
    }
    this.cdr.markForCheck();
  }

  spawnEncounterPresetTokens(preset: EncounterPreset): void {
    if (this.role !== 'dm') return;
    const state = this.displayState();
    if (!state || !preset?.combatants?.length) return;
    const center = this.getViewportCenterCell();
    const added: VTTToken[] = [];
    let runningTokens = [...(state.tokens || [])];

    for (let i = 0; i < preset.combatants.length; i++) {
      const c = preset.combatants[i];
      const synthetic: InitiativeCombatant = {
        id: `preset_${preset.preset_id}_${i}`,
        name: c.name,
        hp: c.hp || c.max_hp || 10,
        max_hp: c.max_hp || c.hp || 10,
        ac: c.ac || 10,
        dex: c.dex ?? 10,
        initiative: c.initiative ?? 0,
        is_player: false,
        conditions: [],
        size: c.size || 'Medium',
        portrait: c.portrait || '',
      };
      const tok = buildCombatantToken(
        synthetic,
        runningTokens,
        state.grid,
        this.monsterSpawnHidden,
        center
      );
      if (tok) {
        added.push(tok);
        runningTokens = [...runningTokens, tok];
      }
    }
    if (added.length === 0) return;

    const isPrep = this.scenePrep.updateActiveTokens((tokens) => [...tokens, ...added]);
    if (!isPrep) {
      for (const tok of added) {
        this.wsService.sendVttAddToken(tok);
      }
    }
    this.showMonsterSpawnerModal = false;
    this.cdr.markForCheck();
  }

  // --- Map Modal & Asset Delegation ---
  changeBackground(): void {
    this.mapAssets.openMapModal(
      this.role,
      this.preloadedMapAssets.length === 0 ? this.campaignName : undefined,
      () => this.cdr.markForCheck()
    );
  }
  onMapFileSelected(event: Event): void { this.mapAssets.onMapFileSelected(event, this.campaignName, () => this.cdr.markForCheck()); }
  applyMapBackground(): void { this.mapAssets.applyMapBackground(); }

  // --- Fog Delegation (#157) ---
  toggleFog(): void { this.fog.toggleFog(this.role); }

  setFogBrush(mode: VttFogBrushMode): void {
    if (this.fog.setFogBrush(mode)) {
      this.gatherPartyMode = false;
      this.rulerMode = false;
      this.isMeasuringRuler = false;
      this.rulerStartCell = null;
      this.rulerResult = null;
      this.tactical.clearActiveToolsAndDrafts();
    }
  }

  toggleBrushSize(): void { this.fog.toggleBrushSize(); }
  revealAllFog(): void { this.fog.revealAllFog(this.role); }
  hideAllFog(): void { this.fog.hideAllFog(this.role); }
  renderFogCanvas(): void { this.fog.renderFogCanvas(this.fogCanvasRef?.nativeElement, this.role); }
  onFogPointerDown(event: PointerEvent | MouseEvent): void { this.fog.onFogPointerDown(event, this.role, this.fogCanvasRef, this.zoomLevel, () => this.renderFogCanvas()); }
  onFogPointerMove(event: PointerEvent | MouseEvent): void { this.fog.onFogPointerMove(event, this.fogCanvasRef?.nativeElement, this.zoomLevel, () => this.renderFogCanvas()); }
  onFogPointerUp(event?: PointerEvent | MouseEvent): void { this.fog.onFogPointerUp(event, () => this.renderFogCanvas()); }
  onFogMouseDown(event: MouseEvent): void { this.onFogPointerDown(event); }
  onFogMouseMove(event: MouseEvent): void { this.onFogPointerMove(event); }
  onFogMouseUp(): void { this.fog.onFogMouseUp(() => this.renderFogCanvas()); }

  // --- Scene Management & Prep Delegation (#156 / #279) ---
  openSceneModal(): void {
    this.scenePrep.openSceneModal(this.campaignName, this.role, () => this.cdr.markForCheck());
    if (this.role === 'dm' && this.campaignName && this.preloadedMapAssets.length === 0) {
      this.mapAssets.loadCampaignMapAssets(this.campaignName, () => this.cdr.markForCheck());
    }
  }
  setSceneModalTab(tab: 'scenes' | 'history'): void { this.scenePrep.setSceneModalTab(tab, this.campaignName, () => this.cdr.markForCheck()); }
  toggleSceneNotes(scene: VTTScene): void { this.scenePrep.toggleSceneNotes(scene); }
  loadSceneHistory(): void { this.scenePrep.loadSceneHistory(this.campaignName, () => this.cdr.markForCheck()); }
  saveSceneNotes(scene: VTTScene): void { this.scenePrep.saveSceneNotes(scene, this.campaignName, () => this.cdr.markForCheck()); }
  loadScenes(): void { this.scenePrep.loadScenes(this.campaignName, () => this.cdr.markForCheck()); }
  createScene(): void { this.scenePrep.createScene(this.campaignName, () => this.cdr.markForCheck()); }
  activateScene(scene: VTTScene, onActivated?: () => void): void { this.scenePrep.activateScene(scene, this.campaignName, () => this.cdr.markForCheck(), () => this.exitPrepMode(), onActivated); }
  duplicateScene(scene: VTTScene): void { this.scenePrep.duplicateScene(scene, this.campaignName, () => this.cdr.markForCheck()); }
  deleteScene(scene: VTTScene): Promise<void> { return this.scenePrep.deleteScene(scene, this.campaignName, () => this.cdr.markForCheck(), () => this.exitPrepMode()); }

  openPrepMode(scene: VTTScene): void {
    if (this.scenePrep.openPrepMode(scene, this.role)) {
      this.isMinimized = false;
      this.cdr.markForCheck();
      requestAnimationFrame(() => this.renderFogCanvas());
    }
  }

  exitPrepMode(): void {
    this.gatherPartyMode = false;
    this.scenePrep.exitPrepMode();
    this.tactical.clearActiveToolsAndDrafts();
    this.cdr.markForCheck();
  }

  savePrepScene(andActivate: boolean): void {
    this.scenePrep.savePrepScene(
      andActivate,
      this.campaignName,
      () => this.cdr.markForCheck(),
      () => this.exitPrepMode(),
      (saved, activated) => {
        this.prepSaved.emit(saved);
        if (activated) {
          this.sceneActivated.emit(saved);
        }
      }
    );
  }
  onUvttFileSelected(event: Event): void { this.scenePrep.onUvttFileSelected(event, this.campaignName, () => this.cdr.markForCheck()); }
  addWallSegment(wall: VTTWall): void { this.scenePrep.addWallSegment(wall, this.role); }
  removeWall(wallId: string): void { this.scenePrep.removeWall(wallId, this.role); }
  toggleDoor(wallId: string): void { this.scenePrep.toggleDoor(wallId, this.role); }
  clearWalls(): Promise<void> { return this.scenePrep.clearWalls(this.role); }
  toggleDynamicLighting(): void { this.scenePrep.toggleDynamicLighting(this.role); }
  toggleGlobalDarkness(): void { this.scenePrep.toggleGlobalDarkness(this.role); }
  setAllEnemiesHidden(hidden: boolean): void { this.scenePrep.setAllEnemiesHidden(hidden, this.role); }
  selectToken(tokenId: string): void { this.scenePrep.selectToken(tokenId, this.role); }
  getControlledLightToken(): VTTToken | null { return this.scenePrep.getControlledLightToken(this.role, this.characterName); }
  getActiveLightPresetId(): string { return this.scenePrep.getActiveLightPresetId(this.role, this.characterName); }
  applyLightPreset(preset: VTTLightPreset): void { this.scenePrep.applyLightPreset(preset, this.role, this.characterName); }
  getActiveDarkvisionFt(): number { return this.scenePrep.getActiveDarkvisionFt(this.role, this.characterName); }
  applyDarkvisionPreset(darkvisionFt: number): void { this.scenePrep.applyDarkvisionPreset(darkvisionFt, this.role, this.characterName); }
  isTokenVisibleByLighting(token: VTTToken): boolean { return this.scenePrep.isTokenVisibleByLighting(token, this.role); }

  // --- Tactical & Lighting Tool Delegation (#265 / #279) ---
  setTacticalTool(tool: VttTacticalTool): void {
    if (this.tactical.setTacticalTool(tool)) {
      this.gatherPartyMode = false;
      this.fog.fogBrushMode = null;
      this.rulerMode = false;
      this.isMeasuringRuler = false;
    }
  }

  setLightingTool(tool: VttLightingTool): void {
    if (this.tactical.setLightingTool(tool)) {
      this.gatherPartyMode = false;
      this.fog.fogBrushMode = null;
      this.rulerMode = false;
      this.isMeasuringRuler = false;
    }
  }

  onStagePointerDown(event: PointerEvent): void {
    if (this.role === 'dm' && this.gatherPartyMode) {
      event.preventDefault();
      event.stopPropagation();
      const pt = this.getStageCoordsAtMouse(event);
      if (pt) {
        this.gatherTokensAtCell(pt.cx, pt.cy);
      }
      return;
    }
    this.tactical.onStagePointerDown(event, {
      role: this.role,
      currentUserId: this.currentUserId,
      rulerMode: this.rulerMode,
      fogActive: !!this.fog.fogBrushMode,
      stageEl: this.vttStageRef?.nativeElement,
      zoomLevel: this.zoomLevel,
      canvasW: this.getCanvasWidth(),
      canvasH: this.getCanvasHeight(),
    });
  }

  onStagePointerMove(event: PointerEvent): void {
    this.tactical.onStagePointerMove(
      event,
      this.vttStageRef?.nativeElement,
      this.zoomLevel,
      this.getCanvasWidth(),
      this.getCanvasHeight(),
      this.role,
      this.currentUserId
    );
  }

  onStagePointerUp(_event: PointerEvent): void { this.tactical.onStagePointerUp(this.role); }
  onStagePointerCancel(): void { this.tactical.onStagePointerCancel(); }
  isTokenAffectedByAoe(token: VTTToken): boolean { return this.tactical.isTokenAffectedByAoe(token); }
  removeAoeTemplate(id: string): void { this.tactical.removeAoeTemplate(id); }
  clearAoeTemplates(): void { this.tactical.clearAoeTemplates(); }
  removeAnnotation(id: string): void { this.tactical.removeAnnotation(id); }
  undoAnnotation(): void { this.tactical.undoAnnotation(); }
  clearAnnotations(): void { this.tactical.clearAnnotations(); }
  onVibeShift(preset: VTTVibePreset | null): void { this.tactical.onVibeShift(preset, this.role); }
}
