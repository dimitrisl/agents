import {
  AfterViewChecked,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  ElementRef,
  OnDestroy,
  OnInit,
  QueryList,
  ViewChildren,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { Subscription } from 'rxjs';
import { VTTVibeMeta, VTT_VIBE_PRESETS } from '../../core/models/vtt.model';
import { CharacterSchema, Companion, EquipmentItem, LevelUpAnalysis } from '../../core/models/character.model';
import {
  CampaignRollLog,
  RollRequest,
  SheetRollVisibility,
  Whisper,
} from '../../core/models/campaign.model';
import type { InboxEntry } from '../../core/models/campaign-inbox';
import type { LootContainer, LootStashItem } from '../../core/models/campaign-loot.model';
import type {
  ChronicleNoteCreateRequest,
  ChronicleNoteUpdateRequest,
} from '../../core/models/chronicle.model';
import type { HealRollRequest } from '../../core/models/heal-roll.model';
import { resolvePortraitUrl } from '../../core/utils/portrait';
import type { PhotoImportPayload } from '../../core/services/character-import.service';
import { CharacterStateService } from '../../core/services/character-state.service';
import { CampaignLootService } from '../../core/services/campaign-loot.service';
import { ChronicleService } from '../../core/services/chronicle.service';
import { AuthService } from '../../core/services/auth.service';
import { RollMode } from '../../core/services/dice.service';
import { SpellRulesService } from '../../core/services/spell-rules.service';
import { RollToastService } from '../../core/services/roll-toast.service';
import { WebSocketService, WsMessage } from '../../core/services/websocket.service';
import { WakeLockService } from '../../core/services/wake-lock.service';
import { HapticsService } from '../../core/services/haptics.service';
import {
  ALL_SKILLS,
  DamageMitigationMode,
  HitDieOption,
  SkillDefinition,
  SpellCastProfile,
  UtilityConsumableAction,
  abilityCheckModifier,
  abilityModifier,
  abilityModifierOf,
  availableHitDice,
  availableHitDieOptions,
  classLevelFor,
  conModifier,
  describeDmModifiers,
  formatClassSummary,
  formatModifier,
  harnessDivinePowerMaxSlotLevel,
  hasConditionAdvantage,
  hasConditionDisadvantage,
  hasExhaustionDisadvantage,
  hasExpertiseIn,
  hasInitiativeAdvantage,
  hasReliableTalent,
  hitDieSize,
  is2024Edition,
  isDeceasedByExhaustion,
  isProficientIn,
  passiveInsightOf,
  passiveInvestigationOf,
  shortRestRecoveryBudget,
  songOfRestDie,
  spellSlotMax,
  spellSlotUsed,
  warlockPactDetails,
} from '../../core/rules';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeCardComponent,
  ForgeEmptyStateComponent,
  ForgeIconComponent,
  ForgeInputDirective,
  ForgeModalComponent,
  ForgePageComponent,
  ForgeSkeletonComponent,
  ForgeSpinnerComponent,
  ForgeTab,
  ForgeTextareaDirective,
} from '../../shared/ui';
import { CharacterImportPanelComponent } from '../../shared/components/character-import-panel/character-import-panel.component';
import { PlayerDashboardHeaderComponent } from './player-dashboard-header/player-dashboard-header.component';
import { HeroSwitcherComponent } from './hero-switcher/hero-switcher.component';
import { CharacterOverviewCardComponent } from './character-overview-card/character-overview-card.component';
import { HitPointsControlComponent } from './hit-points-control/hit-points-control.component';
import { MobileHeroViewComponent } from './mobile-hero-view/mobile-hero-view.component';
import { PartyChroniclePanelComponent } from './tabs/party-chronicle-panel/party-chronicle-panel.component';
import { CharacterTabsComponent } from './character-tabs/character-tabs.component';
import { RollModeSelectorComponent } from './roll-mode-selector/roll-mode-selector.component';
import { SkillsPanelComponent } from './tabs/skills-panel/skills-panel.component';
import { ActionDockComponent } from './action-dock/action-dock.component';
import { CombatPanelComponent } from './tabs/combat-panel/combat-panel.component';
import { SpellsPanelComponent } from './tabs/spells-panel/spells-panel.component';
import { RoleplayPanelComponent } from './tabs/roleplay-panel/roleplay-panel.component';
import { PdfPreviewModalComponent } from './modals/pdf-preview-modal/pdf-preview-modal.component';
import { ValidationModalComponent } from './modals/validation-modal/validation-modal.component';
import { LevelUpModalComponent } from './modals/level-up-modal/level-up-modal.component';
import { ShortRestModalComponent } from './modals/short-rest-modal/short-rest-modal.component';
import { JoinCampaignModalComponent } from './modals/join-campaign-modal/join-campaign-modal.component';
import { RollRequestModalComponent } from './modals/roll-request-modal/roll-request-modal.component';
import { PortraitModalComponent } from './modals/portrait-modal/portrait-modal.component';
import { StrategyGuideModalComponent } from './modals/strategy-guide-modal/strategy-guide-modal.component';
import { EditSheetModalComponent } from './modals/edit-sheet-modal/edit-sheet-modal.component';
import { ConditionsModalComponent } from './modals/conditions-modal/conditions-modal.component';
import { PlayerHomebrewModalComponent } from './modals/player-homebrew-modal/player-homebrew-modal.component';
import { VttGridComponent } from '../campaigns/vtt-grid/vtt-grid.component';
import { QuickDiceDrawerComponent } from './quick-dice-drawer/quick-dice-drawer.component';
import { ScenePopupModalComponent } from './modals/scene-popup-modal/scene-popup-modal.component';
import type { PlayerDepositEvent, PlayerWithdrawEvent } from './tabs/party-loot-panel/party-loot-panel.component';
import { PlayerSaveCoordinatorService } from './services/player-save-coordinator.service';
import { PlayerCombatRollService } from './services/player-combat-roll.service';
import { PlayerCampaignSyncService } from './services/player-campaign-sync.service';
import { PlayerRestLevelService } from './services/player-rest-level.service';
import { PlayerLootChronicleService } from './services/player-loot-chronicle.service';
import {
  describeConflictPatch as describeConflictPatchPure,
  formatWhisperTime as formatWhisperTimePure,
  isOwnRollLog as isOwnRollLogPure,
  isOwnWhisper as isOwnWhisperPure,
  senderInitials as senderInitialsPure,
} from './services/player-sheet.utils';

// Panels and modals under `features/player/` still import this from here.
export type { SkillDefinition } from '../../core/rules';

@Component({
  selector: 'app-player',
  standalone: true,
  providers: [
    PlayerSaveCoordinatorService,
    PlayerLootChronicleService,
    PlayerCombatRollService,
    PlayerCampaignSyncService,
    PlayerRestLevelService,
  ],
  imports: [
    CharacterImportPanelComponent,
    CommonModule,
    FormsModule,
    ForgeBadgeComponent,
    ForgeButtonDirective,
    ForgeIconComponent,
    ForgeInputDirective,
    ForgeSpinnerComponent,
    ForgeSkeletonComponent,
    ForgeCardComponent,
    ForgeEmptyStateComponent,
    ForgeModalComponent,
    ForgePageComponent,
    ForgeTextareaDirective,
    PlayerDashboardHeaderComponent,
    HeroSwitcherComponent,
    CharacterOverviewCardComponent,
    HitPointsControlComponent,
    MobileHeroViewComponent,
    CharacterTabsComponent,
    RollModeSelectorComponent,
    SkillsPanelComponent,
    ActionDockComponent,
    CombatPanelComponent,
    SpellsPanelComponent,
    RoleplayPanelComponent,
    PdfPreviewModalComponent,
    ValidationModalComponent,
    LevelUpModalComponent,
    ShortRestModalComponent,
    JoinCampaignModalComponent,
    RollRequestModalComponent,
    PortraitModalComponent,
    StrategyGuideModalComponent,
    EditSheetModalComponent,
    ConditionsModalComponent,
    PlayerHomebrewModalComponent,
    VttGridComponent,
    QuickDiceDrawerComponent,
    ScenePopupModalComponent,
    PartyChroniclePanelComponent,
  ],
  templateUrl: './player.component.html',
  styleUrl: './player.component.css',
})
export class PlayerComponent implements OnInit, OnDestroy, AfterViewChecked {
  private readonly destroyRef = inject(DestroyRef);
  private readonly cdr = inject(ChangeDetectorRef);
  readonly campaignLootService = inject(CampaignLootService);
  readonly chronicleService = inject(ChronicleService);
  readonly auth = inject(AuthService);

  readonly saveCoord = inject(PlayerSaveCoordinatorService);
  readonly combatRoll = inject(PlayerCombatRollService);
  readonly campaignSync = inject(PlayerCampaignSyncService);
  readonly restLevel = inject(PlayerRestLevelService);
  readonly lootChronicle = inject(PlayerLootChronicleService);

  @ViewChildren('whisperFeed') private whisperFeeds?: QueryList<ElementRef<HTMLElement>>;

  // --- Tabs & Companion Layout State ---
  sheetSubTab = signal<'skills' | 'combat' | 'spells' | 'roleplay' | 'chronicle'>('skills');
  readonly sheetTabs: ForgeTab[] = [
    { id: 'skills', label: '📜 Skills & Checks' },
    { id: 'combat', label: '⚔️ Combat & Inventory' },
    { id: 'spells', label: '✨ Spells & Features' },
    { id: 'roleplay', label: '📖 Lore & Roleplay' },
  ];
  readonly activeSheetTabs = computed<ForgeTab[]>(() => {
    const inCampaign = !!this.charState.activeCharacter()?.active_campaign;
    return inCampaign
      ? [...this.sheetTabs, { id: 'chronicle', label: '📜 Chronicle' }]
      : this.sheetTabs;
  });

  isMobileViewport = signal(false);
  companionModeOverride = signal<boolean | null>(null);
  isCompanionMode = computed(() =>
    this.companionModeOverride() !== null ? !!this.companionModeOverride() : this.isMobileViewport()
  );
  mobileActiveTab = signal<'hero' | 'combat' | 'skills' | 'spells' | 'table'>('hero');
  mobileHeroSubTab = signal<'abilities' | 'senses'>('abilities');
  mobileTableSubTab = signal<'chat' | 'chronicle' | 'lore'>('chat');
  mobileTableFeedFilter = signal<'all' | 'whispers' | 'rolls'>('all');
  desktopFeedFilter = signal<'all' | 'whispers' | 'rolls'>('all');
  showMobileQuickWhispers = signal(false);
  showMobileHeaderActions = signal(false);
  showMobileHpSheet = signal(false);
  showMobileRestSheet = signal(false);
  showMobileAcSheet = signal(false);
  stickyPortraitError = signal(false);
  showQuickDiceDrawer = signal(false);
  showConditionsModal = signal(false);
  showHomebrewModal = signal(false);
  showProficientOnly = signal(false);

  openGroups: { [key: string]: boolean } = { STR: true, DEX: true, INT: false, WIS: false, CHA: false };
  readonly skillAttributes = ['STR', 'DEX', 'INT', 'WIS', 'CHA'];
  private openGroupsBeforeFilter: { [key: string]: boolean } | null = null;
  allSkills: SkillDefinition[] = [...ALL_SKILLS];

  readonly activeVibeMeta = computed<VTTVibeMeta | null>(() => {
    const id = this.wsService?.activeVibePreset?.();
    if (!id) return null;
    return VTT_VIBE_PRESETS.find((v) => v.id === id) ?? null;
  });

  // --- Shared Signals Forwarded from Domain Services ---
  readonly editMode = this.saveCoord.editMode;
  readonly showEditModal = this.saveCoord.showEditModal;
  readonly showSyncConflictModal = this.saveCoord.showSyncConflictModal;
  readonly isSyncingVault = this.saveCoord.isSyncingVault;
  readonly resolvingSyncConflict = this.saveCoord.resolvingSyncConflict;

  readonly rollVisibility = this.combatRoll.rollVisibility;
  readonly rollSyncWarning = this.combatRoll.rollSyncWarning;
  readonly showConcentrationPrompt = this.combatRoll.showConcentrationPrompt;
  readonly concentrationDc = this.combatRoll.concentrationDc;
  readonly spellCastPreview = this.combatRoll.spellCastPreview;

  readonly showJoinModal = this.campaignSync.showJoinModal;
  readonly isJoining = this.campaignSync.isJoining;
  readonly showWhisperInbox = this.campaignSync.showWhisperInbox;
  readonly latestUnreadWhisper = this.campaignSync.latestUnreadWhisper;
  readonly unreadWhisperCount = this.campaignSync.unreadWhisperCount;
  readonly activeScenePopup = this.campaignSync.activeScenePopup;

  readonly showShortRestModal = this.restLevel.showShortRestModal;
  readonly showLevelUpModal = this.restLevel.showLevelUpModal;
  readonly levelUpLoading = this.restLevel.levelUpLoading;
  readonly isApplyingLevelUp = this.restLevel.isApplyingLevelUp;
  readonly levelUpApplyError = this.restLevel.levelUpApplyError;
  readonly showValidationModal = this.restLevel.showValidationModal;
  readonly isGeneratingStrategy = this.restLevel.isGeneratingStrategy;
  readonly showImportModal = this.restLevel.showImportModal;
  readonly isImporting = this.restLevel.isImporting;
  readonly importError = this.restLevel.importError;
  readonly importWarnings = this.restLevel.importWarnings;
  readonly importResetSeq = this.restLevel.importResetSeq;
  readonly showPortraitModal = this.restLevel.showPortraitModal;
  readonly isUpdatingPortrait = this.restLevel.isUpdatingPortrait;
  readonly exportingPdfKey = this.restLevel.exportingPdfKey;
  readonly wildShapeBeasts = this.restLevel.wildShapeBeasts;
  readonly bestiaryCreatures = this.restLevel.bestiaryCreatures;
  readonly sidekickCatalog = this.restLevel.sidekickCatalog;
  readonly dbCompanionTemplates = this.restLevel.dbCompanionTemplates;
  readonly beastsLoading = this.restLevel.beastsLoading;
  readonly bestiaryLoading = this.restLevel.bestiaryLoading;
  readonly companionCatalogLoading = this.restLevel.companionCatalogLoading;

  readonly partyLootBusyKey = this.lootChronicle.partyLootBusyKey;
  readonly partyLootSaveSuccessSeq = this.lootChronicle.partyLootSaveSuccessSeq;
  readonly chronicleBusyKeys = this.lootChronicle.chronicleBusyKeys;
  readonly chronicleSaveSuccessSeq = this.lootChronicle.chronicleSaveSuccessSeq;
  readonly resolvedChronicleEntityImages = this.lootChronicle.resolvedChronicleEntityImages;

  private wsSub: Subscription | null = null;
  private openedSub: Subscription | null = null;
  private queryParamsSub?: Subscription;
  private campaignInitialLoad = new Set<string>();
  private mq?: MediaQueryList;
  private readonly mqListener = (e: MediaQueryListEvent) => this.isMobileViewport.set(e.matches);
  private readonly visibilityListener = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      const char = this.charState.activeCharacter();
      if (char && char.active_campaign) {
        this.wsService.connect(char.active_campaign, { character: char.char_name });
        this.campaignSync.loadCampaignMessageHistory(char.active_campaign, char, true);
        this.campaignSync.loadActiveEncounter(char.active_campaign);
        this.lootChronicle.refreshCampaignLootForPlayer(char.active_campaign);
      }
    }
  };

  constructor(
    public charState: CharacterStateService,
    private spellRules: SpellRulesService,
    private rollToast: RollToastService,
    private router: Router,
    private route: ActivatedRoute,
    private wsService: WebSocketService,
    public wakeLock: WakeLockService,
    public haptics: HapticsService
  ) {
    this.combatRoll.bindHost({
      onRollLogPublished: (rollLog) => this.campaignSync.addRollLog(rollLog),
      closeConditionsModal: () => this.showConditionsModal.set(false),
    });
    this.campaignSync.bindHost({
      isCompanionMode: () => this.isCompanionMode(),
      isViewingMobileWhisperChat: () =>
        this.isCompanionMode() &&
        this.mobileActiveTab() === 'table' &&
        this.mobileTableSubTab() === 'chat',
      onCampaignJoined: () => this.mobileTableSubTab.set('chat'),
      markForCheck: () => this.cdr.markForCheck(),
    });

    this.rollToast.rollEvents$
      .pipe(takeUntilDestroyed())
      .subscribe((event) => this.combatRoll.broadcastRollEvent(event));

    effect(() => {
      const char = this.charState.activeCharacter();
      this.stickyPortraitError.set(false);
      const hasSpells = Object.values(char?.spells || {}).some((list) => Array.isArray(list) && list.length > 0);
      if (char && hasSpells) {
        this.spellRules
          .load(char.dnd_edition || this.charState.dndEdition())
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe(() => {
            this.combatRoll.refreshSpellProfileLookup();
            this.cdr.markForCheck();
          });
      }
    });

    const activeHeroKey = computed(() => {
      const char = this.charState.activeCharacter();
      return char ? char.char_id || char.char_name : null;
    });
    const wildShapeCacheKey = computed(() => {
      const char = this.charState.activeCharacter();
      const ed = char ? (is2024Edition(char) ? '2024' : '2014') : this.charState.dndEdition();
      const druidEntry = (char?.classes || []).find((c) => (c.class_name || '').toLowerCase() === 'druid');
      const druidLvl = classLevelFor(char, 'druid');
      const sub = druidEntry
        ? druidEntry.subclass || ''
        : (char?.char_class || '').toLowerCase() === 'druid'
          ? char?.subclass || ''
          : '';
      return `${char?.char_id || ''}|${ed}|${druidLvl}|${sub}`;
    });
    const bestiaryCacheKey = computed(() => {
      const char = this.charState.activeCharacter();
      return char ? (is2024Edition(char) ? '2024' : '2014') : this.charState.dndEdition();
    });
    const companionCatalogCacheKey = computed(() => {
      const char = this.charState.activeCharacter();
      const ed = char ? (is2024Edition(char) ? '2024' : '2014') : this.charState.dndEdition();
      const classSig = (char?.classes || [])
        .map((c) => `${c.class_name}:${c.level}:${c.subclass || ''}`)
        .join(',');
      return [
        char?.char_id || '',
        ed,
        char?.char_class || '',
        char?.subclass || '',
        char?.char_level || 1,
        classSig,
        char?.stats?.['INT'] || 10,
        char?.stats?.['WIS'] || 10,
        char?.stats?.['CHA'] || 10,
      ].join('|');
    });

    let prevWildShapeCacheKey: string | undefined;
    effect(() => {
      const nextKey = wildShapeCacheKey();
      if (prevWildShapeCacheKey !== undefined && nextKey !== prevWildShapeCacheKey) {
        this.restLevel.resetWildShapeCache();
      }
      prevWildShapeCacheKey = nextKey;
    });

    let prevBestiaryCacheKey: string | undefined;
    effect(() => {
      const nextKey = bestiaryCacheKey();
      if (prevBestiaryCacheKey !== undefined && nextKey !== prevBestiaryCacheKey) {
        this.restLevel.resetBestiaryCache();
      }
      prevBestiaryCacheKey = nextKey;
    });

    let prevCompanionCatalogKey: string | undefined;
    effect(() => {
      const nextKey = companionCatalogCacheKey();
      if (prevCompanionCatalogKey !== undefined && nextKey !== prevCompanionCatalogKey) {
        this.restLevel.resetCompanionCatalogCache();
      }
      prevCompanionCatalogKey = nextKey;
    });

    let prevCharKey: string | null | undefined;
    effect(() => {
      const charKey = activeHeroKey();
      const char = untracked(() => this.charState.activeCharacter());
      if (prevCharKey !== undefined && charKey !== prevCharKey) {
        this.saveCoord.bumpLocalSaveVersion();
        this.campaignSync.resetCommsState();
        this.showMobileHpSheet.set(false);
        this.showMobileAcSheet.set(false);
        this.showMobileRestSheet.set(false);
        this.showMobileQuickWhispers.set(false);
        this.showQuickDiceDrawer.set(false);
        this.showMobileHeaderActions.set(false);
        this.combatRoll.showConcentrationPrompt.set(false);
        this.restLevel.resetForHeroSwitch();
        this.lootChronicle.resetForHeroSwitch();
        this.saveCoord.editMode.set(false);
        this.mobileTableSubTab.set(char?.active_campaign ? 'chat' : 'lore');
        if (!char?.active_campaign && untracked(() => this.sheetSubTab()) === 'chronicle') {
          this.sheetSubTab.set('roleplay');
        }
      }
      prevCharKey = charKey;
    });

    effect(() => {
      if (this.charState.activeSyncConflict()) {
        this.saveCoord.showSyncConflictModal.set(true);
      }
    });

    const wsConnectionKey = computed(() => {
      const char = this.charState.activeCharacter();
      return char && char.active_campaign
        ? `${char.active_campaign}::${char.char_id || char.char_name}`
        : null;
    });
    effect((onCleanup) => {
      const key = wsConnectionKey();
      const char = untracked(() => this.charState.activeCharacter());

      if (key && char && char.active_campaign) {
        this.wsService.connect(char.active_campaign, { character: char.char_name });
        this.lootChronicle.loadCampaignLootForPlayer(char.active_campaign);
        const isOnChronicle = untracked(
          () => this.sheetSubTab() === 'chronicle' || this.mobileTableSubTab() === 'chronicle'
        );
        this.lootChronicle.resetChronicleForCampaign(char.active_campaign, isOnChronicle);
      } else {
        this.wsService.disconnect();
        this.lootChronicle.resetAll();
        this.campaignSync.resetCommsState();
      }
      onCleanup(() => {
        this.wsService.disconnect();
      });
    });
  }

  // --- Delegated Property Accessors (Template & Spec Compatibility) ---

  get editDraftChar(): CharacterSchema | null { return this.saveCoord.editDraftChar; }
  set editDraftChar(v: CharacterSchema | null) { this.saveCoord.editDraftChar = v; }
  get retryingVault(): boolean { return this.saveCoord.retryingVault; }
  set retryingVault(v: boolean) { this.saveCoord.retryingVault = v; }

  get rollMode(): RollMode { return this.combatRoll.rollMode; }
  set rollMode(v: RollMode) { this.combatRoll.rollMode = v; }
  get getSpellProfile(): (spellName: string) => SpellCastProfile | null { return this.combatRoll.getSpellProfile; }

  get encounterState(): any { return this.campaignSync.encounterState; }
  set encounterState(v: any) { this.campaignSync.encounterState = v; }
  get whisperHistory(): Whisper[] { return this.campaignSync.whisperHistory; }
  set whisperHistory(v: Whisper[]) { this.campaignSync.whisperHistory = v; }
  get rollRequestHistory(): RollRequest[] { return this.campaignSync.rollRequestHistory; }
  set rollRequestHistory(v: RollRequest[]) { this.campaignSync.rollRequestHistory = v; }
  get rollLogHistory(): CampaignRollLog[] { return this.campaignSync.rollLogHistory; }
  set rollLogHistory(v: CampaignRollLog[]) { this.campaignSync.rollLogHistory = v; }
  get inboxFeed(): InboxEntry[] { return this.campaignSync.inboxFeed; }
  set inboxFeed(v: InboxEntry[]) { this.campaignSync.inboxFeed = v; }
  get unreadMessages(): number { return this.campaignSync.unreadMessages; }
  set unreadMessages(v: number) { this.campaignSync.unreadMessages = v; }
  get whisperReply(): string { return this.campaignSync.whisperReply; }
  set whisperReply(v: string) { this.campaignSync.whisperReply = v; }
  get isSendingWhisperReply(): boolean { return this.campaignSync.isSendingWhisperReply; }
  set isSendingWhisperReply(v: boolean) { this.campaignSync.isSendingWhisperReply = v; }
  get joinInviteCode(): string { return this.campaignSync.joinInviteCode; }
  set joinInviteCode(v: string) { this.campaignSync.joinInviteCode = v; }
  get activeRollPrompt(): RollRequest | null { return this.campaignSync.activeRollPrompt; }
  set activeRollPrompt(v: RollRequest | null) { this.campaignSync.activeRollPrompt = v; }
  get promptRollMode(): RollMode { return this.campaignSync.promptRollMode; }
  set promptRollMode(v: RollMode) { this.campaignSync.promptRollMode = v; }
  get promptSituationalBonus(): number { return this.campaignSync.promptSituationalBonus; }
  set promptSituationalBonus(v: number) { this.campaignSync.promptSituationalBonus = v; }
  get promptManualRoll(): number | null { return this.campaignSync.promptManualRoll; }
  set promptManualRoll(v: number | null) { this.campaignSync.promptManualRoll = v; }
  get promptSecondsRemaining(): number { return this.campaignSync.promptSecondsRemaining; }
  set promptSecondsRemaining(v: number) { this.campaignSync.promptSecondsRemaining = v; }
  get queuedRollPromptCount(): number { return this.campaignSync.queuedRollPromptCount; }
  get activeRollPromptLabel(): string { return this.campaignSync.activeRollPromptLabel; }
  get activeRollPromptModifier(): number { return this.campaignSync.activeRollPromptModifier; }
  get activeRollPromptAutoFailReason(): string | null { return this.campaignSync.activeRollPromptAutoFailReason; }
  get isMyTurn(): boolean { return this.campaignSync.isMyTurn; }
  get isOnDeck(): boolean { return this.campaignSync.isOnDeck; }

  get isValidating(): boolean { return this.restLevel.isValidating; }
  set isValidating(v: boolean) { this.restLevel.isValidating = v; }
  get isAutoFixing(): boolean { return this.restLevel.isAutoFixing; }
  set isAutoFixing(v: boolean) { this.restLevel.isAutoFixing = v; }
  get validationResult(): any { return this.restLevel.validationResult; }
  set validationResult(v: any) { this.restLevel.validationResult = v; }
  get levelUpAnalysis(): LevelUpAnalysis | null { return this.restLevel.levelUpAnalysis; }
  set levelUpAnalysis(v: LevelUpAnalysis | null) { this.restLevel.levelUpAnalysis = v; }
  get levelUpUserChoices(): Record<string, any> { return this.restLevel.levelUpUserChoices; }
  set levelUpUserChoices(v: Record<string, any>) { this.restLevel.levelUpUserChoices = v; }
  get shortRestDiceToSpend(): number { return this.restLevel.shortRestDiceToSpend; }
  set shortRestDiceToSpend(v: number) { this.restLevel.shortRestDiceToSpend = v; }
  get shortRestDieSize(): number { return this.restLevel.shortRestDieSize; }
  set shortRestDieSize(v: number) { this.restLevel.shortRestDieSize = v; }
  get shortRestManualHp(): number | null { return this.restLevel.shortRestManualHp; }
  set shortRestManualHp(v: number | null) { this.restLevel.shortRestManualHp = v; }
  get shortRestArcaneRecovery(): Record<number, number> { return this.restLevel.shortRestArcaneRecovery; }
  set shortRestArcaneRecovery(v: Record<number, number>) { this.restLevel.shortRestArcaneRecovery = v; }
  get shortRestNaturalRecovery(): Record<number, number> { return this.restLevel.shortRestNaturalRecovery; }
  set shortRestNaturalRecovery(v: Record<number, number>) { this.restLevel.shortRestNaturalRecovery = v; }
  get shortRestHarnessSlot(): number | null { return this.restLevel.shortRestHarnessSlot; }
  set shortRestHarnessSlot(v: number | null) { this.restLevel.shortRestHarnessSlot = v; }
  get portraitPrompt(): string { return this.restLevel.portraitPrompt; }
  set portraitPrompt(v: string) { this.restLevel.portraitPrompt = v; }
  get strategyGuideText(): string | null { return this.restLevel.strategyGuideText; }
  set strategyGuideText(v: string | null) { this.restLevel.strategyGuideText = v; }
  get pdfPreviewUrl(): string | null { return this.restLevel.pdfPreviewUrl; }
  set pdfPreviewUrl(v: string | null) { this.restLevel.pdfPreviewUrl = v; }
  get pdfPreviewBlobUrl(): string | null { return this.restLevel.pdfPreviewBlobUrl; }
  set pdfPreviewBlobUrl(v: string | null) { this.restLevel.pdfPreviewBlobUrl = v; }

  private pendingCampaignQuery: string | null = null;

  // --- Lifecycle Hooks ---

  ngOnInit(): void {
    this.charState
      .ensureLoaded()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.pendingCampaignQuery) {
            this.selectHeroForCampaignQuery(this.pendingCampaignQuery);
            this.pendingCampaignQuery = null;
          }
        },
        error: () => {},
      });

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.mq = window.matchMedia('(max-width: 1023px)');
      this.isMobileViewport.set(this.mq.matches);
      this.mq.addEventListener('change', this.mqListener);
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.visibilityListener);
    }

    this.queryParamsSub = this.route.queryParams.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      if (params['import'] === '1') {
        this.openImportModal();
      }
      const campaignParam = typeof params['campaign'] === 'string' ? params['campaign'].trim() : '';
      if (campaignParam) {
        this.pendingCampaignQuery = campaignParam;
        if (this.charState.characters().length > 0) {
          this.selectHeroForCampaignQuery(campaignParam);
          this.pendingCampaignQuery = null;
        }
      }
    });

    this.openedSub = this.wsService.opened$.subscribe((campaignName) => {
      const char = this.charState.activeCharacter();
      if (char?.active_campaign === campaignName) {
        const cacheKey = `${campaignName}::${char.char_id || char.char_name}`;
        const isCatchUp = this.campaignInitialLoad.has(cacheKey);
        this.campaignInitialLoad.add(cacheKey);
        this.campaignSync.loadCampaignMessageHistory(campaignName, char, isCatchUp);
        this.loadActiveEncounter(campaignName);
        if (isCatchUp) {
          this.lootChronicle.refreshCampaignLootForPlayer(campaignName);
          if (this.sheetSubTab() === 'chronicle' || this.mobileTableSubTab() === 'chronicle') {
            this.ensurePlayerChronicleLoaded(campaignName, true);
          } else {
            this.lootChronicle.invalidateChronicleIfLoaded(campaignName);
          }
        }
      }
    });

    this.wsSub = this.wsService.messages$.subscribe((msg: WsMessage) =>
      this.campaignSync.handleWsMessage(msg)
    );
  }

  ngAfterViewChecked(): void {
    if (!this.campaignSync.pendingFeedScroll || !this.whisperFeeds?.length) return;
    this.campaignSync.pendingFeedScroll = false;
    this.whisperFeeds.forEach((feedRef) => {
      const element = feedRef.nativeElement;
      element.scrollTop = element.scrollHeight;
    });
  }

  ngOnDestroy(): void {
    this.mq?.removeEventListener('change', this.mqListener);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityListener);
    }
    this.queryParamsSub?.unsubscribe();
    this.wsSub?.unsubscribe();
    this.openedSub?.unsubscribe();
    this.campaignSync.clearPromptCountdown();
    this.restLevel.closePdfPreview();
    this.lootChronicle.resetAll();
  }

  // --- Navigation, Tabs & Mobile Companion Layout ---

  selectSheetSubTab(tabId: string): void {
    if (
      tabId === 'skills' ||
      tabId === 'combat' ||
      tabId === 'spells' ||
      tabId === 'roleplay' ||
      tabId === 'chronicle'
    ) {
      this.sheetSubTab.set(tabId);
      if (tabId === 'chronicle') {
        const camp = this.charState.activeCharacter()?.active_campaign;
        if (camp) this.ensurePlayerChronicleLoaded(camp);
      }
    }
  }

  goToForge(): void {
    this.router.navigate(['/forge']);
  }

  private selectHeroForCampaignQuery(campaignName: string): void {
    const target = campaignName.trim();
    if (!target) return;
    const match = this.charState
      .characters()
      .find((c) => (c.active_campaign || '').trim() === target);
    if (!match?.char_id) return;

    const matchIs2024 = (match.dnd_edition || '2014 Edition').includes('2024');
    const activeIs2024 = this.charState.dndEdition().includes('2024');
    if (matchIs2024 !== activeIs2024) {
      this.charState.toggleEdition();
    }
    this.onSelectCharacter(match.char_id);
  }

  onSelectCharacter(charId: string): void {
    if (!charId) return;
    const success = this.charState.selectCharacter(charId);
    if (!success) {
      this.rollToast.showMessage('⚠️ EDITION MISMATCH', 'You can only select characters matching the active edition mode!');
    } else {
      this.restLevel.resetWildShapeCache();
      this.restLevel.resetBestiaryCache();
      this.restLevel.resetCompanionCatalogCache();
    }
  }

  toggleCompanionMode(): void {
    this.haptics.lightTap();
    if (this.companionModeOverride() === null) {
      this.companionModeOverride.set(!this.isMobileViewport());
    } else {
      this.companionModeOverride.set(!this.companionModeOverride());
    }
  }

  selectMobileTab(tab: 'hero' | 'combat' | 'skills' | 'spells' | 'table'): void {
    this.haptics.lightTap();
    this.mobileActiveTab.set(tab);
    if (tab === 'combat') this.selectSheetSubTab('combat');
    else if (tab === 'skills') this.selectSheetSubTab('skills');
    else if (tab === 'spells') this.selectSheetSubTab('spells');
    else if (tab === 'table') {
      this.selectSheetSubTab('roleplay');
      const hasCampaign = !!this.charState.activeCharacter()?.active_campaign;
      this.mobileTableSubTab.set(hasCampaign ? 'chat' : 'lore');
      if (hasCampaign) {
        this.campaignSync.clearMobileUnreadWhispers();
      }
    }
  }

  selectMobileTableSubTab(subTab: 'chat' | 'chronicle' | 'lore'): void {
    this.mobileTableSubTab.set(subTab);
    if (subTab === 'chat') {
      this.campaignSync.clearMobileUnreadWhispers();
    } else if (subTab === 'chronicle') {
      const camp = this.charState.activeCharacter()?.active_campaign;
      if (camp) this.ensurePlayerChronicleLoaded(camp);
    }
  }

  openMobileWhisperChat(): void {
    this.haptics.lightTap();
    this.mobileActiveTab.set('table');
    this.selectSheetSubTab('roleplay');
    this.mobileTableSubTab.set('chat');
    if (this.mobileTableFeedFilter() === 'rolls') {
      this.mobileTableFeedFilter.set('all');
    }
    this.campaignSync.clearMobileUnreadWhispers();
  }

  dismissMobileWhisperBanner(event?: Event): void {
    event?.stopPropagation();
    this.latestUnreadWhisper.set(null);
    this.unreadWhisperCount.set(0);
  }

  get filteredMobileInboxFeed(): InboxEntry[] {
    return this.filterInboxFeed(this.mobileTableFeedFilter());
  }

  get filteredDesktopInboxFeed(): InboxEntry[] {
    return this.filterInboxFeed(this.desktopFeedFilter());
  }

  private filterInboxFeed(filter: 'all' | 'whispers' | 'rolls'): InboxEntry[] {
    if (filter === 'all') return this.inboxFeed;
    if (filter === 'whispers') {
      return this.inboxFeed.filter((e) => e.kind === 'whisper');
    }
    return this.inboxFeed.filter((e) => e.kind === 'campaign_roll' || e.kind === 'roll');
  }

  toggleGroup(attr: string): void {
    this.openGroups = { ...this.openGroups, [attr]: !this.openGroups[attr] };
  }

  onShowProficientOnlyChange(showProficientOnly: boolean): void {
    if (showProficientOnly === this.showProficientOnly()) return;
    this.showProficientOnly.set(showProficientOnly);

    if (showProficientOnly) {
      this.openGroupsBeforeFilter = { ...this.openGroups };
      const filtered: { [key: string]: boolean } = { ...this.openGroups };
      for (const attr of this.skillAttributes) {
        filtered[attr] = this.getSkillsByAttribute(attr).some((skill) => this.isProficient(skill.name));
      }
      this.openGroups = filtered;
      return;
    }

    if (this.openGroupsBeforeFilter) {
      this.openGroups = { ...this.openGroupsBeforeFilter };
      this.openGroupsBeforeFilter = null;
    }
  }

  openConditionsModal(): void {
    this.showConditionsModal.set(true);
  }

  // --- Presentation & Pure Rule Helpers ---

  isHeroDeceased(char: CharacterSchema | null | undefined): boolean { return isDeceasedByExhaustion(char); }
  hasCheckDisadvantage(char: CharacterSchema | null | undefined): boolean {
    return hasExhaustionDisadvantage(char, 'check') || hasConditionDisadvantage(char, 'check');
  }
  getSkillsByAttribute = (attr: string): SkillDefinition[] => this.allSkills.filter((s) => s.ability === attr);
  getAttributeFullName = (attr: string): string => {
    const names: Record<string, string> = {
      STR: 'Strength', DEX: 'Dexterity', INT: 'Intelligence', WIS: 'Wisdom', CHA: 'Charisma',
    };
    return names[attr] || attr;
  };
  getAttributeModifier = (attr: string): string => formatModifier(abilityModifierOf(this.charState.activeCharacter(), attr));
  getClassHitDieSize(): number { return hitDieSize(this.charState.activeCharacter()); }
  getHitDieOptions(): HitDieOption[] { return availableHitDieOptions(this.charState.activeCharacter()); }
  getConModifier(): number { return conModifier(this.charState.activeCharacter()); }
  getAvailableHitDice(): number { return availableHitDice(this.charState.activeCharacter()); }
  getWarlockPactDetails() { return warlockPactDetails(this.charState.activeCharacter()); }
  getSongOfRestDie(): string | null { return songOfRestDie(this.charState.activeCharacter()); }
  getArcaneRecoveryBudget(): number { return shortRestRecoveryBudget(this.charState.activeCharacter(), 'arcane_recovery'); }
  getNaturalRecoveryBudget(): number { return shortRestRecoveryBudget(this.charState.activeCharacter(), 'natural_recovery'); }
  getHarnessDivinePowerMaxLevel(): number { return harnessDivinePowerMaxSlotLevel(this.charState.activeCharacter()); }
  hasReliableTalent(char: CharacterSchema | null | undefined): boolean { return hasReliableTalent(char); }
  classSummary(char: CharacterSchema | null | undefined, variant: 'long' | 'compact' = 'compact'): string {
    return formatClassSummary(char, variant);
  }
  getSpellSlotMax = (lvl: number): number => spellSlotMax(this.charState.activeCharacter(), lvl);
  getSpellSlotUsed = (lvl: number): number => spellSlotUsed(this.charState.activeCharacter(), lvl);
  isProficient = (skillName: string): boolean => isProficientIn(this.charState.activeCharacter(), skillName);
  isExpertise = (skillName: string): boolean => hasExpertiseIn(this.charState.activeCharacter(), skillName);
  getSkillModifier(skill: SkillDefinition): number { return this.combatRoll.getSkillModifier(skill); }
  getSkillModString = (skill: SkillDefinition): string => this.combatRoll.getSkillModString(skill);
  formatWhisperTime(timestamp?: string): string { return formatWhisperTimePure(timestamp); }
  formatRollRequestTime(timestamp?: string): string { return formatWhisperTimePure(timestamp); }
  formatRollLogTime(timestamp?: string): string { return formatWhisperTimePure(timestamp); }
  isOwnWhisper(whisper: Whisper): boolean { return isOwnWhisperPure(whisper, this.charState.activeCharacter()); }
  isOwnRollLog(roll: CampaignRollLog): boolean { return isOwnRollLogPure(roll, this.charState.activeCharacter()); }
  senderInitials(name?: string): string { return senderInitialsPure(name); }
  getInitiativeModString(char: CharacterSchema | null | undefined): string {
    if (!char) return '+0';
    return formatModifier(char.initiative_modifier ?? abilityCheckModifier(char, 'DEX'));
  }
  hasHeroInitiativeAdvantage(char: CharacterSchema | null | undefined): boolean {
    return hasInitiativeAdvantage(char) || hasConditionAdvantage(char, 'initiative');
  }
  getPassiveInvestigation(char: CharacterSchema | null | undefined): number { return passiveInvestigationOf(char); }
  getPassiveInsight(char: CharacterSchema | null | undefined): number { return passiveInsightOf(char); }
  canMobileShortRest(char: CharacterSchema | null | undefined): boolean {
    return !!char && !this.isHeroDeceased(char) && (!char.active_campaign || !!char.dm_short_rest_unlocked);
  }
  canMobileLongRest(char: CharacterSchema | null | undefined): boolean {
    return !!char && !this.isHeroDeceased(char) && (!char.active_campaign || !!char.dm_long_rest_unlocked);
  }
  canMobileLevelUp(char: CharacterSchema | null | undefined): boolean {
    return !!char && char.char_level < 20 && !this.isHeroDeceased(char) && (!char.active_campaign || !!char.dm_level_up_unlocked);
  }
  dmModifiersPartsOf(char: CharacterSchema | null | undefined): string[] { return describeDmModifiers(char?.dm_modifiers); }
  getPortraitUrl(char: any): string { return resolvePortraitUrl(char); }
  getStatsArray(stats: any) { return stats ? Object.keys(stats).map((key) => ({ key, value: stats[key] })) : []; }
  getModifierString = (val: number): string => formatModifier(abilityModifier(val));
  describeConflictPatch(patch: Partial<CharacterSchema>): string[] { return describeConflictPatchPure(patch); }

  // --- Delegated Domain Actions ---

  saveCurrentChar(showToast = false, onError?: (err: any) => void): void { this.saveCoord.saveCurrentChar(showToast, onError); }
  queueCharSave(): void { this.saveCoord.queueCharSave(); }
  openEditModal(): void { this.saveCoord.openEditModal(); }
  saveEditModal(): void { this.saveCoord.saveEditModal(); }
  toggleEditMode(): void { this.saveCoord.toggleEditMode(); }
  onMobileHeroPatch(patch: Partial<CharacterSchema>): void { this.saveCoord.onMobileHeroPatch(patch); }
  onDeleteHero(): Promise<void> { return this.saveCoord.onDeleteHero(); }
  retryLoadVault(): void { this.saveCoord.retryLoadVault(); }
  syncOfflineVault(): void { this.saveCoord.syncOfflineVault(); }
  onResolveSyncConflict(choice: 'local' | 'server'): void { this.saveCoord.onResolveSyncConflict(choice); }

  setRollMode(mode: RollMode): void { this.combatRoll.setRollMode(mode); }
  setRollVisibility(visibility: SheetRollVisibility): void { this.combatRoll.setRollVisibility(visibility); }
  toggleRollVisibility(): void { this.combatRoll.toggleRollVisibility(); }
  dismissRollSyncWarning(): void { this.combatRoll.dismissRollSyncWarning(); }
  rollSkillCheck(skill: SkillDefinition) { return this.combatRoll.rollSkillCheck(skill); }
  rollAbilityCheck(stat: string) { return this.combatRoll.rollAbilityCheck(stat); }
  rollSavingThrow(stat: string) { return this.combatRoll.rollSavingThrow(stat); }
  rollInitiative() { return this.combatRoll.rollInitiative(); }
  onCustomRoll(event: any): void { this.combatRoll.onCustomRoll(event); }
  applyDamage(amount: number): void { this.combatRoll.applyDamage(amount); }
  onDamageImmuneApplied(event: { raw: number; label?: string | null; mode?: DamageMitigationMode }): void {
    this.combatRoll.onDamageImmuneApplied(event);
  }
  applyHeal(amount: number): void { this.combatRoll.applyHeal(amount); }
  rollAndApplyHeal(request: HealRollRequest): void { this.combatRoll.rollAndApplyHeal(request); }
  setTempHp(amount: number): void { this.combatRoll.setTempHp(amount); }
  adjustHp(delta: number): void { this.combatRoll.adjustHp(delta); }
  adjustTempHp(delta: number): void { this.combatRoll.adjustTempHp(delta); }
  setDeathSave(type: 'successes' | 'failures', value: number): void { this.combatRoll.setDeathSave(type, value); }
  rollDeathSave(): void { this.combatRoll.rollDeathSave(); }
  rollConcentrationSave(): void { this.combatRoll.rollConcentrationSave(); }
  dropConcentration(): void { this.combatRoll.dropConcentration(); }
  keepConcentration(): void { this.combatRoll.keepConcentration(); }
  saveConditions(data: { conditions: string[]; concentratingOn: string }): void { this.combatRoll.saveConditions(data); }
  removeCondition(condition: string): void { this.combatRoll.removeCondition(condition); }
  endConcentration(): void { this.combatRoll.endConcentration(); }
  onCombatAction(action: 'Dodge' | 'Dash' | 'Disengage' | 'Help'): void { this.combatRoll.onCombatAction(action); }
  onUpdateHeroStatus(patch: { inspiration?: boolean; exhaustion_level?: number }): void { this.combatRoll.onUpdateHeroStatus(patch); }
  toggleMobileInspiration(): void { this.combatRoll.toggleMobileInspiration(); }
  adjustMobileExhaustion(delta: number): void { this.combatRoll.adjustMobileExhaustion(delta); }
  useSpellSlot(lvl: number): void { this.combatRoll.useSpellSlot(lvl); }
  restoreSpellSlot(lvl: number): void { this.combatRoll.restoreSpellSlot(lvl); }
  onFlexibleCasting(event: { direction: 'create' | 'points'; level: number }): void { this.combatRoll.onFlexibleCasting(event); }
  onMetamagic(event: { optionId: string; spellLevel: number }): void { this.combatRoll.onMetamagic(event); }
  onCastSpell(event: { spellName: string; level: number; isRitual: boolean; metamagic?: string[] }): void { this.combatRoll.onCastSpell(event); }
  onConsumePotion(event: { item: EquipmentItem; dice: string; bonus: number; name: string }): void { this.combatRoll.onConsumePotion(event); }
  onUseConsumable(event: { item: EquipmentItem; action: UtilityConsumableAction }): void { this.combatRoll.onUseConsumable(event); }
  toggleSkillProficiency(skillName: string): void { this.combatRoll.toggleSkillProficiency(skillName); }
  toggleSkillExpertise(skillName: string): void { this.combatRoll.toggleSkillExpertise(skillName); }
  addWeapon(): void { this.combatRoll.addWeapon(); }
  deleteWeapon(index: number): void { this.combatRoll.deleteWeapon(index); }
  addEquipment(): void { this.combatRoll.addEquipment(); }
  deleteEquipment(index: number): void { this.combatRoll.deleteEquipment(index); }
  toggleEquipped(item: EquipmentItem): void { this.combatRoll.toggleEquipped(item); }

  loadActiveEncounter(campaignName: string): void { this.campaignSync.loadActiveEncounter(campaignName); }
  openRollPrompt(request: RollRequest): void { this.campaignSync.openRollPrompt(request); }
  confirmRollPrompt(): void { this.campaignSync.confirmRollPrompt(); }
  dismissRollPrompt(): void { this.campaignSync.dismissRollPrompt(); }
  onRollPromptOpenChange(open: boolean): void { this.campaignSync.onRollPromptOpenChange(open); }
  toggleWhisperInbox(): void { this.campaignSync.toggleWhisperInbox(); }
  closeWhisperInbox(): void { this.campaignSync.closeWhisperInbox(); }
  sendWhisperReply(): void { this.campaignSync.sendWhisperReply(); }
  onDesktopWhisperKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      if (!this.whisperReply.trim() || this.isSendingWhisperReply) return;
      this.sendWhisperReply();
    }
  }
  sendQuickWhisper(text: string): void { this.campaignSync.sendQuickWhisper(text); }
  reportWhisper(whisper: Whisper): Promise<void> { return this.campaignSync.reportWhisper(whisper); }
  joinCampaign(): void { this.campaignSync.joinCampaign(); }
  private addWhisper(whisper: Whisper, markUnread: boolean): void { this.campaignSync.addWhisper(whisper, markUnread); }
  private addRollRequest(request: RollRequest, markUnread: boolean): void { this.campaignSync.addRollRequest(request, markUnread); }
  private rebuildInboxFeed(): void { this.campaignSync.rebuildInboxFeed(); }

  openShortRestModal(): void { this.restLevel.openShortRestModal(); }
  executeShortRest(): void { this.restLevel.executeShortRest(); }
  triggerLongRest(): Promise<void> { return this.restLevel.triggerLongRest(); }
  onLevelUp(): void { this.restLevel.onLevelUp(); }
  onLevelUpChoicesChange(choices: Record<string, any>): void { this.restLevel.onLevelUpChoicesChange(choices); }
  applyLevelUp(): void { this.restLevel.applyLevelUp(); }
  onValidateCharacter(): void { this.restLevel.onValidateCharacter(); }
  applyAutoFix(): void { this.restLevel.applyAutoFix(); }
  onGenerateStrategy(): void { this.restLevel.onGenerateStrategy(); }
  openImportModal(): void { this.restLevel.openImportModal(); }
  closeImportModal(): void { this.restLevel.closeImportModal(); }
  onImportPdf(file: File): void { this.restLevel.onImportPdf(file); }
  onImportPhotos(payload: PhotoImportPayload): void { this.restLevel.onImportPhotos(payload); }
  onImportDndBeyond(urlOrId: string): void { this.restLevel.onImportDndBeyond(urlOrId); }
  onImportFoundry(file: File): void { this.restLevel.onImportFoundry(file); }
  generateAiPortrait(): void { this.restLevel.generateAiPortrait(); }
  onSavePortraitUrl(url: string): void { this.restLevel.onSavePortraitUrl(url); }
  onUploadPortraitFile(file: File): void { this.restLevel.onUploadPortraitFile(file); }
  onExportPdf(): void { this.restLevel.onExportPdf(); }
  onExportCompanionPdf(comp: Companion): void { this.restLevel.onExportCompanionPdf(comp); }
  onExportWildShapePdf(): void { this.restLevel.onExportWildShapePdf(); }
  closePdfPreview(): void { this.restLevel.closePdfPreview(); }
  onCompanionCharPatch(patch: Partial<CharacterSchema>): void { this.restLevel.onCompanionCharPatch(patch); }
  onCompanionCharPatchDebounced(patch: Partial<CharacterSchema>): void { this.restLevel.onCompanionCharPatchDebounced(patch); }
  onDeleteCompanion(comp: Companion): Promise<void> { return this.restLevel.onDeleteCompanion(comp); }
  loadWildShapeBeasts(): void { this.restLevel.loadWildShapeBeasts(); }
  loadBestiaryCreatures(): void { this.restLevel.loadBestiaryCreatures(); }
  loadCompanionCatalog(): void { this.restLevel.loadCompanionCatalog(); }

  onPlayerDepositTreasury(event: PlayerDepositEvent): void { this.lootChronicle.onPlayerDepositTreasury(event); }
  onPlayerWithdrawTreasury(event: PlayerWithdrawEvent): void { this.lootChronicle.onPlayerWithdrawTreasury(event); }
  onPlayerClaimTreasuryItem(item: LootStashItem): void { this.lootChronicle.onPlayerClaimTreasuryItem(item); }
  onPlayerClaimContainerItem(event: { container: LootContainer; item: LootStashItem; target: 'character' | 'treasury' }): void {
    this.lootChronicle.onPlayerClaimContainerItem(event);
  }
  onPlayerClaimContainerCoins(event: { container: LootContainer; target: 'character' | 'treasury' }): void {
    this.lootChronicle.onPlayerClaimContainerCoins(event);
  }
  ensurePlayerChronicleLoaded(campaignName: string, force = false): void {
    this.lootChronicle.ensurePlayerChronicleLoaded(campaignName, force);
  }
  onPlayerCreateChronicleNote(payload: ChronicleNoteCreateRequest): void { this.lootChronicle.onPlayerCreateChronicleNote(payload); }
  onPlayerUpdateChronicleNote(event: { noteId: string; payload: ChronicleNoteUpdateRequest }): void {
    this.lootChronicle.onPlayerUpdateChronicleNote(event);
  }
  onPlayerDeleteChronicleNote(noteId: string): Promise<void> { return this.lootChronicle.onPlayerDeleteChronicleNote(noteId); }
}
