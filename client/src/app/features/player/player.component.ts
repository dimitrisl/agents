import { LevelUpAnalysis, LevelUpApplyRequest, LevelUpChoice } from '../../core/models/character.model';
import { VTTVibeMeta, VTT_VIBE_PRESETS } from '../../core/models/vtt.model';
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
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { ActivatedRoute, Router } from '@angular/router';
import { EMPTY, Observable, Subject, Subscription, catchError, concatMap, debounceTime, defer, filter, finalize, map, merge, of, switchMap, tap } from 'rxjs';
import { isReportedGlobally } from '../../core/interceptors/error.interceptor';
import { resolvePortraitUrl } from '../../core/utils/portrait';
import {
  CharacterImportService,
  ImportedCharacter,
  PhotoImportPayload,
} from '../../core/services/character-import.service';
import { CharacterImportPanelComponent } from '../../shared/components/character-import-panel/character-import-panel.component';
import { CharacterStateService } from '../../core/services/character-state.service';
import { CampaignLootService } from '../../core/services/campaign-loot.service';
import type {
  LootContainer,
  LootStashItem,
  PartyTreasury,
} from '../../core/models/campaign-loot.model';
import type {
  PlayerDepositEvent,
  PlayerWithdrawEvent,
} from './tabs/party-loot-panel/party-loot-panel.component';
import { HomebrewService } from '../../core/services/homebrew.service';
import { DamagePart, DiceRoll, DiceService, RollMode } from '../../core/services/dice.service';
import { SpellRulesService } from '../../core/services/spell-rules.service';
import { ActiveRollEvent, RollToastService, SheetRollCategory } from '../../core/services/roll-toast.service';
import { WebSocketService, WsMessage } from '../../core/services/websocket.service';
import { WakeLockService } from '../../core/services/wake-lock.service';
import { HapticsService } from '../../core/services/haptics.service';
import { CharacterSchema, Companion, EquipmentItem } from '../../core/models/character.model';
import type { HealRollRequest } from '../../core/models/heal-roll.model';
import {
  CampaignMessages,
  CampaignRollLog,
  RollRequest,
  SheetRollVisibility,
  Whisper,
  campaignUrl,
} from '../../core/models/campaign.model';
import { buildInboxFeed, type InboxEntry } from '../../core/models/campaign-inbox';
import {
  ROLL_PROMPT_TIMEOUT_SECONDS,
  dropStalePrompts,
  isAwaitingPlayer,
  shouldPrompt,
} from '../../core/models/roll-prompt';
import {
  ALL_SKILLS,
  AUTO_FAIL_STR_DEX_CONDITIONS,
  BeastPreset,
  SkillDefinition,
  abilityCheckModifier,
  abilityModifier,
  abilityModifierOf,
  adjustedHp,
  applyWildShapeDamage,
  availableHitDice,
  availableHitDieOptions,
  classLevelFor,
  conModifier,
  DamageMitigationMode,
  describeDmModifiers,
  diceForCast,
  effectiveExhaustionLevel,
  effectiveSpeed,
  evaluateConditionEffects,
  exhaustionD20Penalty,
  findSkill,
  formatClassSummary,
  formatModifier,
  hasConditionAdvantage,
  hasConditionDisadvantage,
  hasExhaustionDisadvantage,
  hasReliableTalent,
  hasSpellSlotLevel,
  HitDieOption,
  hitDieSize,
  is2024Edition,
  isAutoFailSave,
  isDeceasedByExhaustion,
  isProficientIn,
  hasExpertiseIn,
  hasInitiativeAdvantage,
  hasAthleticsAdvantage,
  isIncapacitated,
  levelUp,
  passiveInsightOf,
  passiveInvestigationOf,
  passivePerceptionOf,
  planShortRest,
  proficiencyBonus,
  rechargeShortRestResources,
  SpellCastProfile,
  regainSpellSlot,
  resolveLongRest,
  resolveRollMode,
  resolveShortRest,
  restoreAllSpellSlots,
  restorePactSpellSlots,
  savingThrowModifier,
  shortRestRecoveryBudget,
  harnessDivinePowerMaxSlotLevel,
  applyShortRestSlotRecovery,
  skillModifier,
  skillModifierString,
  songOfRestDie,
  spellSlotMax,
  spellSlotUsed,
  spendSpellSlot,
  warlockPactDetails,
  convertPointsToSlot,
  convertSlotToPoints,
  SLOT_CREATION_COST,
  sorceryPointsPool,
  metamagicCost,
  metamagicEdition,
  metamagicOptions,
  spendMetamagic,
  UtilityConsumableAction,
} from '../../core/rules';
import {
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
  ForgeTab,
  ForgeTextareaDirective,
  ForgeConfirmService,
} from '../../shared/ui';
import { PlayerDashboardHeaderComponent } from './player-dashboard-header/player-dashboard-header.component';
import { HeroSwitcherComponent } from './hero-switcher/hero-switcher.component';
import { CharacterOverviewCardComponent } from './character-overview-card/character-overview-card.component';
import { HitPointsControlComponent } from './hit-points-control/hit-points-control.component';
import { MobileHeroViewComponent } from './mobile-hero-view/mobile-hero-view.component';
import { PartyChroniclePanelComponent } from './tabs/party-chronicle-panel/party-chronicle-panel.component';
import { ChronicleService } from '../../core/services/chronicle.service';
import { AuthService } from '../../core/services/auth.service';
import { AssetService } from '../../core/services/asset.service';
import type {
  ChronicleNoteCreateRequest,
  ChronicleNoteUpdateRequest,
} from '../../core/models/chronicle.model';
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
import type { ScenePopupDismissPayload, ScenePopupPayload } from '../../core/models/story-scene.model';
import { environment } from '../../../environments/environment';

// The panels and modals under `features/player/` still import this from here.
// It lives in `core/rules` now, next to the maths that consumes it.
export type { SkillDefinition } from '../../core/rules';

/** What the DM's `roll_type` + `stat` pair actually means on this hero's sheet. */
interface RollTarget {
  /** Toast heading, e.g. `🎲 PERCEPTION CHECK`. */
  title: string;
  /** Prose for the prompt, e.g. `Perception check`. */
  label: string;
  /** The modifier read off the sheet, before anything the player adds. */
  modifier: number;
}

@Component({
  selector: 'app-player',
  standalone: true,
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
  @ViewChildren('whisperFeed') private whisperFeeds?: QueryList<ElementRef<HTMLElement>>;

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

  // --- Companion Mode State (#170, #175) ---
  isMobileViewport = signal(false);
  companionModeOverride = signal<boolean | null>(null);
  isCompanionMode = computed(() => {
    if (this.companionModeOverride() !== null) {
      return !!this.companionModeOverride();
    }
    return this.isMobileViewport();
  });
  mobileActiveTab = signal<'hero' | 'combat' | 'skills' | 'spells' | 'table'>('hero');
  mobileHeroSubTab = signal<'abilities' | 'senses'>('abilities');
  mobileTableSubTab = signal<'chat' | 'chronicle' | 'lore'>('chat');
  mobileTableFeedFilter = signal<'all' | 'whispers' | 'rolls'>('all');
  showMobileQuickWhispers = signal(false);
  latestUnreadWhisper = signal<Whisper | null>(null);
  unreadWhisperCount = signal<number>(0);
  showMobileHeaderActions = signal(false);
  showMobileHpSheet = signal(false);
  showMobileRestSheet = signal(false);
  showMobileAcSheet = signal(false);
  stickyPortraitError = signal(false);
  showQuickDiceDrawer = signal(false);
  showConcentrationPrompt = signal(false);
  concentrationDc = signal(10);
  editMode = signal(false);
  showEditModal = signal(false);
  showConditionsModal = signal(false);
  showPortraitModal = signal(false);
  isUpdatingPortrait = signal(false);
  showJoinModal = signal(false);
  showHomebrewModal = signal(false);
  showShortRestModal = signal(false);
  showProficientOnly = signal(false);
  showLevelUpModal = signal(false);
  levelUpLoading = signal(false);
  isApplyingLevelUp = signal(false);
  retryingVault = false;
  showValidationModal = signal(false);
  showWhisperInbox = signal(false);
  showImportModal = signal(false);
  isImporting = signal(false);
  importError = signal<string | null>(null);
  importWarnings = signal<string[]>([]);
  wildShapeBeasts = signal<BeastPreset[]>([]);
  bestiaryCreatures = signal<BeastPreset[]>([]);
  beastsLoading = signal(false);
  bestiaryLoading = signal(false);
  exportingPdfKey = signal<string | null>(null);
  readonly campaignLootService = inject(CampaignLootService);
  readonly chronicleService = inject(ChronicleService);
  readonly auth = inject(AuthService);
  private readonly assetService = inject(AssetService);
  partyLootBusyKey = signal<string | null>(null);
  partyLootSaveSuccessSeq = signal(0);
  chronicleBusyKeys = signal<ReadonlySet<string>>(new Set());
  chronicleSaveSuccessSeq = signal(0);
  resolvedChronicleEntityImages = signal<Record<string, string>>({});
  importResetSeq = signal(0);
  showSyncConflictModal = signal(false);
  readonly activeVibeMeta = computed<VTTVibeMeta | null>(() => {
    const id = this.wsService?.activeVibePreset?.();
    if (!id) return null;
    return VTT_VIBE_PRESETS.find((v) => v.id === id) ?? null;
  });
  private chronicleEntityObjectUrls: string[] = [];
  private chronicleEntityImgSubs: Subscription[] = [];
  private loadedPlayerChronicleCampaign: string | null = null;
  private recentLocalClaim: { charId: string; at: number } | null = null;
  private wildShapeReqSeq = 0;
  private bestiaryReqSeq = 0;
  editDraftChar: CharacterSchema | null = null;
  isValidating = false;
  isAutoFixing = false;
  validationResult: any = null;
  levelUpAnalysis: LevelUpAnalysis | null = null;
  levelUpUserChoices: Record<string, any> = {};
  shortRestDiceToSpend = 1;
  shortRestDieSize = 8;
  shortRestManualHp: number | null = null;
  shortRestArcaneRecovery: Record<number, number> = {};
  shortRestNaturalRecovery: Record<number, number> = {};
  shortRestHarnessSlot: number | null = null;
  promptManualRoll: number | null = null;
  joinInviteCode = '';
  rollMode: RollMode = 'normal';
  rollVisibility = signal<SheetRollVisibility>('public');
  rollSyncWarning = signal<string | null>(null);
  readonly isSyncingVault = signal(false);
  encounterState: any = null;

  portraitPrompt = '';
  strategyGuideText: string | null = null;

  openGroups: { [key: string]: boolean } = {
    STR: true,
    DEX: true,
    INT: false,
    WIS: false,
    CHA: false
  };

  readonly skillAttributes = ['STR', 'DEX', 'INT', 'WIS', 'CHA'];
  private readonly cdr = inject(ChangeDetectorRef);

  // Snapshot of `openGroups` taken when the proficiency filter is switched on,
  // so switching it back off returns the sheet to the user's own layout.
  private openGroupsBeforeFilter: { [key: string]: boolean } | null = null;

  allSkills: SkillDefinition[] = [...ALL_SKILLS];

  private wsSub: Subscription | null = null;
  private openedSub: Subscription | null = null;
  pdfPreviewUrl: string | null = null;
  pdfPreviewBlobUrl: string | null = null;
  whisperHistory: Whisper[] = [];
  rollRequestHistory: RollRequest[] = [];
  rollLogHistory: CampaignRollLog[] = [];
  activeScenePopup = signal<ScenePopupPayload | null>(null);
  /** Whispers, roll requests, and party sheet rolls in one chronological thread. */
  inboxFeed: InboxEntry[] = [];
  unreadMessages = 0;
  whisperReply = '';
  isSendingWhisperReply = false;
  private loadedCampaignMessageKey: string | null = null;
  private pendingFeedScroll = false;
  private resolvedRollRequestIds = new Set<string>();

  // --- DM roll requests (#26) ---
  // The DM's request is a question, not an order to the dice: it opens a prompt and
  // waits. Requests that arrive while one is open queue behind it, so a reconnect
  // that replays four missed requests asks four times instead of rolling four times.
  activeRollPrompt: RollRequest | null = null;
  promptRollMode: RollMode = 'normal';
  promptSituationalBonus = 0;
  promptSecondsRemaining = 0;
  private rollPromptQueue: RollRequest[] = [];
  private promptTimer: ReturnType<typeof setInterval> | null = null;

  // The HP steppers fire once per click and the weapon editor once per keystroke;
  // only the value the user settles on is worth a round trip, so writes are
  // collapsed into a single trailing save.
  private readonly hpSave$ = new Subject<{ char: CharacterSchema; version: number }>();
  private readonly immediateSave$ = new Subject<{
    char: CharacterSchema;
    version: number;
    showToast: boolean;
    onError?: (err: any) => void;
  }>();
  private readonly levelUpAnalysis$ = new Subject<{
    char: CharacterSchema;
    choices: Record<string, any>;
    openModalOnSuccess: boolean;
    rollbackChoices?: Record<string, any>;
    failedClassLabel?: string;
  }>();
  private localSaveVersion = 0;
  /**
   * Last `version` the server returned per character. The API rejects a PUT whose
   * version is behind the stored one (409), and a response we chose not to apply
   * (newer local edits) still bumped it — so every save sends the newest we know.
   */
  private readonly serverVersions = new Map<string, number>();

  constructor(
    private confirmDialog: ForgeConfirmService,
    private importer: CharacterImportService,
    public charState: CharacterStateService,
    private dice: DiceService,
    private spellRules: SpellRulesService,
    private rollToast: RollToastService,
    private http: HttpClient,
    private router: Router,
    private route: ActivatedRoute,
    private wsService: WebSocketService,
    private homebrewService: HomebrewService,
    public wakeLock: WakeLockService,
    public haptics: HapticsService
  ) {
    merge(
      this.hpSave$.pipe(
        debounceTime(1000),
        // Drop queued snapshots superseded by a newer queued or immediate save.
        filter(({ version }) => version >= this.localSaveVersion),
        map((req) => ({ ...req, showToast: false, onError: undefined, isImmediate: false }))
      ),
      this.immediateSave$.pipe(map((req) => ({ ...req, isImmediate: true })))
    )
      .pipe(
        // Serialize both debounced and immediate PUTs so versions never race into 409s
        // or let an older debounced payload overwrite a newer immediate save.
        concatMap(({ char, version, showToast, onError, isImmediate }) =>
          defer(() =>
            this.http.put<CharacterSchema>(`${environment.apiBaseUrl}/characters/${char.char_id!}`, {
              ...char,
              version: this.knownVersion(char),
            })
          ).pipe(
            tap((updated) => {
              this.rememberVersion(updated);
              this.charState.upsertCharacter(updated);
              // Only replace the live sheet when no newer local edits or hero switch happened meanwhile.
              if (
                this.localSaveVersion === version &&
                this.charState.activeCharacter()?.char_id === updated.char_id
              ) {
                this.charState.activeCharacter.set(updated);
              }
              if (showToast) {
                this.rollToast.showMessage('💾 SHEET SAVED', `Saved changes for ${char.char_name}.`);
              }
            }),
            catchError((err) => {
              if (!this.charState.isOnline() || err?.status === 0) {
                const queueStatus = this.charState.queueOfflineMutation(
                  char,
                  this.knownVersion(char)
                );
                if (queueStatus === 'queued') {
                  this.rollToast.showMessage(
                    '📡 SAVED OFFLINE',
                    `Queued changes for ${char.char_name} — will sync automatically when reconnected.`
                  );
                  return EMPTY;
                }
                if (queueStatus === 'unsupported') {
                  this.rollToast.showMessage(
                    '📡 RECONNECT TO SAVE',
                    'Reconnect to save equipment, currency, or condition edits — offline mode queues HP, slots, resources & notes.'
                  );
                  if (onError) onError(err);
                  return EMPTY;
                }
              }
              if (isImmediate) {
                if (err?.status === 404) {
                  this.createInVault(char, showToast, '💾 SHEET SAVED');
                  return EMPTY;
                }
                if (err?.status === 409) {
                  this.reportSaveFailure(char, err);
                } else {
                  this.rollToast.showMessage(
                    '⚠️ SAVE FAILED',
                    `Could not save ${char.char_name}. Your changes are still on screen — try again.`
                  );
                }
                if (onError) onError(err);
              } else {
                this.reportSaveFailure(char, err);
              }
              return EMPTY;
            })
          )
        ),
        takeUntilDestroyed()
      )
      .subscribe();

    this.levelUpAnalysis$
      .pipe(
        switchMap((req) => {
          const prevBonus = this.levelUpAnalysis?.hp_bonus_per_level ?? 0;
          return this.http
            .post<LevelUpAnalysis>(`${environment.apiBaseUrl}/forge/level-up-analysis`, {
              character: req.char,
              user_choices: req.choices,
            })
            .pipe(
              tap((analysis) => {
                this.levelUpLoading.set(false);
                this.levelUpAnalysis = analysis;
                const choicesReq = analysis?.choices_required || [];
                const syncedChoices: Record<string, any> = { ...this.levelUpUserChoices };
                let choicesUpdated = false;
                for (const orderType of ['divine_order', 'primal_order'] as const) {
                  const existingOrderKeys = Object.keys(syncedChoices).filter(
                    (k) => k === orderType || k.startsWith(`${orderType}_`)
                  );
                  if (!existingOrderKeys.length) continue;
                  const targetIdx = choicesReq.findIndex((c) => c.type === orderType);
                  if (targetIdx === -1) {
                    for (const k of existingOrderKeys) {
                      delete syncedChoices[k];
                      choicesUpdated = true;
                    }
                  } else {
                    const targetKey = `${orderType}_${targetIdx}`;
                    const preservedVal =
                      syncedChoices[targetKey] ??
                      syncedChoices[existingOrderKeys[existingOrderKeys.length - 1]];
                    for (const k of existingOrderKeys) {
                      if (k !== targetKey) {
                        delete syncedChoices[k];
                        choicesUpdated = true;
                      }
                    }
                    if (preservedVal && syncedChoices[targetKey] !== preservedVal) {
                      syncedChoices[targetKey] = preservedVal;
                      choicesUpdated = true;
                    }
                  }
                }
                const bareStructuredTypes = new Set([
                  'maneuver',
                  'hunter_choice',
                  'fighting_style',
                  'pact_boon',
                  'eldritch_invocation',
                  'metamagic',
                  'infusion',
                ]);
                for (const k of Object.keys(syncedChoices)) {
                  if (bareStructuredTypes.has(k)) {
                    if (!choicesReq.some((c) => c.type === k)) {
                      delete syncedChoices[k];
                      choicesUpdated = true;
                    }
                    continue;
                  }
                  const statSubMatch = /^(.+)_stat[12]_(\d+)$/.exec(k);
                  if (statSubMatch) {
                    const [, parentType, idxStr] = statSubMatch;
                    const slot = choicesReq[Number(idxStr)];
                    if (!slot || slot.type !== parentType) {
                      delete syncedChoices[k];
                      choicesUpdated = true;
                    }
                    continue;
                  }
                  const indexedMatch = /^(.+)_(\d+)$/.exec(k);
                  if (indexedMatch) {
                    const [, choiceType, idxStr] = indexedMatch;
                    const slot = choicesReq[Number(idxStr)];
                    const val = syncedChoices[k];
                    const optionInvalid =
                      slot &&
                      Array.isArray(slot.options) &&
                      slot.options.length > 0 &&
                      val !== undefined &&
                      val !== '' &&
                      !slot.options.includes(String(val));
                    if (!slot || slot.type !== choiceType || optionInvalid) {
                      delete syncedChoices[k];
                      choicesUpdated = true;
                    }
                  }
                }
                if (choicesUpdated) {
                  this.levelUpUserChoices = syncedChoices;
                }
                if (this.levelUpUserChoices['hp_method'] === 'average' && analysis?.hp_increase) {
                  this.levelUpUserChoices = {
                    ...this.levelUpUserChoices,
                    custom_hp_increase: String(analysis.hp_increase),
                  };
                } else if (
                  this.levelUpUserChoices['hp_method'] === 'roll' &&
                  this.levelUpUserChoices['custom_hp_increase'] !== undefined
                ) {
                  const nextBonus = analysis?.hp_bonus_per_level ?? 0;
                  const included =
                    this.levelUpUserChoices['hp_bonus_included'] !== undefined
                      ? Number(this.levelUpUserChoices['hp_bonus_included'])
                      : prevBonus;
                  const prevCustom = Number(this.levelUpUserChoices['custom_hp_increase']);
                  if (Number.isFinite(included) && Number.isFinite(prevCustom) && nextBonus !== included) {
                    this.levelUpUserChoices = {
                      ...this.levelUpUserChoices,
                      custom_hp_increase: String(Math.max(1, prevCustom + (nextBonus - included))),
                      hp_bonus_included: String(nextBonus),
                    };
                  }
                }
                if (req.openModalOnSuccess) {
                  this.showLevelUpModal.set(true);
                }
              }),
              catchError((err) => {
                this.levelUpLoading.set(false);
                if (req.rollbackChoices) {
                  this.levelUpUserChoices = req.rollbackChoices;
                }
                if (!isReportedGlobally(err)) {
                  const fallbackMsg = req.failedClassLabel
                    ? `Could not analyse a ${req.failedClassLabel} level. Try again.`
                    : 'Could not analyse the level up. Try again.';
                  this.rollToast.showMessage('✦ LEVEL UP UNAVAILABLE', err?.error?.detail || fallbackMsg);
                }
                return EMPTY;
              })
            );
        }),
        takeUntilDestroyed()
      )
      .subscribe();

    // Forward player character-sheet rolls to the active online campaign roll log (#197).
    this.rollToast.rollEvents$
      .pipe(takeUntilDestroyed())
      .subscribe((event) => this.broadcastRollEvent(event));

    // Casters get the spell list loaded in the background (one request, cached),
    // so Cast can roll at once and the upcast menu can show each level's dice.
    effect(() => {
      const char = this.charState.activeCharacter();
      this.stickyPortraitError.set(false);
      const hasSpells = Object.values(char?.spells || {}).some((list) => Array.isArray(list) && list.length > 0);
      if (char && hasSpells) {
        this.spellRules.load(char.dnd_edition || this.charState.dndEdition()).subscribe(() => {
          this.getSpellProfile = this.createSpellProfileLookup();
          this.cdr.markForCheck();
        });
      }
    });

    const activeHeroKey = computed(() => {
      const char = this.charState.activeCharacter();
      return char ? (char.char_id || char.char_name) : null;
    });
    const wildShapeCacheKey = computed(() => {
      const char = this.charState.activeCharacter();
      const ed = char ? (is2024Edition(char) ? '2024' : '2014') : this.charState.dndEdition();
      const druidEntry = (char?.classes || []).find(
        (c) => (c.class_name || '').toLowerCase() === 'druid'
      );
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
    let prevWildShapeCacheKey: string | undefined;
    effect(() => {
      const nextKey = wildShapeCacheKey();
      if (prevWildShapeCacheKey !== undefined && nextKey !== prevWildShapeCacheKey) {
        this.wildShapeReqSeq++;
        this.beastsLoading.set(false);
        this.wildShapeBeasts.set([]);
      }
      prevWildShapeCacheKey = nextKey;
    });
    let prevBestiaryCacheKey: string | undefined;
    effect(() => {
      const nextKey = bestiaryCacheKey();
      if (prevBestiaryCacheKey !== undefined && nextKey !== prevBestiaryCacheKey) {
        this.bestiaryReqSeq++;
        this.bestiaryLoading.set(false);
        this.bestiaryCreatures.set([]);
      }
      prevBestiaryCacheKey = nextKey;
    });
    let prevCharKey: string | null | undefined;
    effect(() => {
      const charKey = activeHeroKey();
      const char = untracked(() => this.charState.activeCharacter());
      if (prevCharKey !== undefined && charKey !== prevCharKey) {
        this.localSaveVersion++;
        this.whisperHistory = [];
        this.rollRequestHistory = [];
        this.rollLogHistory = [];
        this.unreadMessages = 0;
        this.unreadWhisperCount.set(0);
        this.latestUnreadWhisper.set(null);
        this.whisperReply = '';
        this.showWhisperInbox.set(false);
        this.loadedCampaignMessageKey = null;
        this.encounterState = null;
        this.activeScenePopup.set(null);
        this.clearRollPrompts();
        this.rebuildInboxFeed();
        this.showMobileHpSheet.set(false);
        this.showMobileAcSheet.set(false);
        this.showMobileRestSheet.set(false);
        this.showMobileQuickWhispers.set(false);
        this.showQuickDiceDrawer.set(false);
        this.showMobileHeaderActions.set(false);
        this.showConcentrationPrompt.set(false);
        this.showShortRestModal.set(false);
        this.shortRestArcaneRecovery = {};
        this.shortRestNaturalRecovery = {};
        this.shortRestHarnessSlot = null;
        this.shortRestManualHp = null;
        this.partyLootBusyKey.set(null);
        this.recentLocalClaim = null;
        this.editMode.set(false);
        this.mobileTableSubTab.set(char?.active_campaign ? 'chat' : 'lore');
        if (!char?.active_campaign && this.sheetSubTab() === 'chronicle') {
          this.sheetSubTab.set('roleplay');
        }
      }
      prevCharKey = charKey;
    });

    effect(() => {
      if (this.charState.activeSyncConflict()) {
        this.showSyncConflictModal.set(true);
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
        // The character rides along on the handshake so the server can route
        // private whispers and roll requests to this hero alone.
        this.wsService.connect(char.active_campaign, {
          character: char.char_name,
        });
        this.loadCampaignLootForPlayer(char.active_campaign);
        if (this.loadedPlayerChronicleCampaign !== char.active_campaign) {
          this.loadedPlayerChronicleCampaign = null;
          this.chronicleBusyKeys.set(new Set());
          this.chronicleService.reset(char.active_campaign);
          this.clearResolvedChronicleEntityImages();
          if (this.sheetSubTab() === 'chronicle' || this.mobileTableSubTab() === 'chronicle') {
            this.ensurePlayerChronicleLoaded(char.active_campaign, true);
          }
        }
      } else {
        this.wsService.disconnect();
        this.campaignLootService.reset(null);
        this.loadedPlayerChronicleCampaign = null;
        this.chronicleBusyKeys.set(new Set());
        this.chronicleService.reset(null);
        this.clearResolvedChronicleEntityImages();
        this.whisperHistory = [];
        this.rollRequestHistory = [];
        this.rollLogHistory = [];
        this.unreadMessages = 0;
        this.unreadWhisperCount.set(0);
        this.latestUnreadWhisper.set(null);
        this.whisperReply = '';
        this.showWhisperInbox.set(false);
        this.loadedCampaignMessageKey = null;
        this.encounterState = null;
        this.activeScenePopup.set(null);
        this.clearRollPrompts();
        this.rebuildInboxFeed();
      }
      onCleanup(() => { this.wsService.disconnect(); });
    });
  }

  loadActiveEncounter(campaignName: string): void {
    if (!campaignName) {
      this.encounterState = null;
      return;
    }
    this.http.get<any>(campaignUrl(campaignName, 'encounter')).subscribe({
      next: (enc) => {
        this.encounterState = enc;
      },
      error: () => {
        // Safe fallback if encounter endpoint errors or no active encounter
      }
    });
  }

  private campaignInitialLoad = new Set<string>();
  private mq?: MediaQueryList;
  private readonly mqListener = (e: MediaQueryListEvent) => this.isMobileViewport.set(e.matches);
  private readonly visibilityListener = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      const char = this.charState.activeCharacter();
      if (char && char.active_campaign) {
        this.wsService.connect(char.active_campaign, { character: char.char_name });
        this.loadCampaignMessageHistory(char.active_campaign, char, true);
        this.loadActiveEncounter(char.active_campaign);
        this.refreshCampaignLootForPlayer(char.active_campaign);
      }
    }
  };
  private queryParamsSub?: Subscription;

  ngOnInit() {
    this.charState
      .ensureLoaded()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ error: () => {} });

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
    });

    // Every (re)connect re-reads the thread, so a dropped socket costs nothing
    // and the hero never has to reload the page to see what the DM sent.
    this.openedSub = this.wsService.opened$.subscribe((campaignName) => {
      const char = this.charState.activeCharacter();
      if (char?.active_campaign === campaignName) {
        const cacheKey = `${campaignName}::${char.char_id || char.char_name}`;
        const isCatchUp = this.campaignInitialLoad.has(cacheKey);
        this.campaignInitialLoad.add(cacheKey);
        this.loadCampaignMessageHistory(campaignName, char, isCatchUp);
        this.loadActiveEncounter(campaignName);
        if (isCatchUp) {
          this.refreshCampaignLootForPlayer(campaignName);
          if (this.sheetSubTab() === 'chronicle' || this.mobileTableSubTab() === 'chronicle') {
            this.ensurePlayerChronicleLoaded(campaignName, true);
          } else if (this.loadedPlayerChronicleCampaign === campaignName) {
            this.loadedPlayerChronicleCampaign = null;
          }
        }
      }
    });

    this.wsSub = this.wsService.messages$.subscribe((msg: WsMessage) => {
      const char = this.charState.activeCharacter();
      if (!char) return;

      if (msg.type === 'roll_request') {
        const req = msg['payload'] as RollRequest | undefined;
        if (!req) return;
        // Check if this request is for the active character
        if (this.isRollRequestForCharacter(req, char)) {
          this.addRollRequest(req, true);
          // The prompt itself is the notification — a toast on top of a modal that
          // says the same thing is just noise. Queued requests do get one, because
          // those are the ones the player cannot see yet.
          this.enqueueRollPrompt(req);
        } else if (char.active_campaign) {
          const sibling = this.findOtherOwnedCampaignCharacter(
            char.active_campaign,
            char,
            req.target_char_id
          );
          if (sibling) {
            this.rollToast.showMessage(
              `🎲 ROLL REQUEST → ${sibling.char_name}`,
              `Switch sheet to ${sibling.char_name} for ${req.stat || req.roll_type}${req.reason ? ' · ' + req.reason : ''}.`
            );
          }
        }
      } else if (msg.type === 'encounter_update') {
        const wasMyTurn = this.isMyTurn;
        this.encounterState = msg['payload'];
        if (!wasMyTurn && this.isMyTurn) {
          this.haptics.turnAlert();
          this.rollToast.showMessage('⚔️ IT\'S YOUR TURN!', 'The DM advanced initiative to your turn!');
        }

      } else if (msg.type === 'party_update') {
        const payload = msg['payload'];
        if (payload && payload.action === 'removed' && payload.char_id === char.char_id) {
          this.charState.loadCharacters().subscribe(() => {
            this.router.navigate(['/']);
          });
          return;
        }
        this.applyDmPartyUpdate(payload, char);
      } else if (msg.type === 'campaign_deleted') {
        this.charState.loadCharacters().subscribe(() => {
          this.router.navigate(['/']);
        });
      } else if (msg.type === 'homebrew_created') {
        if (char.active_campaign) {
          this.homebrewService.loadHomebrew(char.active_campaign).subscribe();
        }
      } else if (msg.type === 'loot_distributed') {
        const payload = msg['payload'];
        const formatLootSummary = (curr: any, items: any[] | undefined): string => {
          const details: string[] = [];
          if (curr) {
            const currParts: string[] = [];
            if (curr.pp) currParts.push(`${curr.pp}pp`);
            if (curr.gp) currParts.push(`${curr.gp}gp`);
            if (curr.ep) currParts.push(`${curr.ep}ep`);
            if (curr.sp) currParts.push(`${curr.sp}sp`);
            if (curr.cp) currParts.push(`${curr.cp}cp`);
            if (currParts.length) details.push(currParts.join(', '));
          }
          if (Array.isArray(items) && items.length) {
            details.push(items.length === 1 ? String(items[0]) : `${items.length} item(s)`);
          }
          return details.length ? `: ${details.join(' & ')}` : '';
        };

        if (payload?.to_treasury) {
          const summary = formatLootSummary(payload.currency, payload.items);
          this.rollToast.showMessage(
            '🏦 PARTY TREASURY',
            `The DM added loot to the Shared Party Treasury${summary}!`
          );
        } else if (char.char_id && payload?.character_ids?.includes(char.char_id)) {
          this.charState.loadCharacters().subscribe();
          const mine = payload.per_character?.[char.char_id];
          const summary = formatLootSummary(
            mine ? mine.currency : payload.currency,
            mine ? mine.items : payload.items
          );
          this.rollToast.showMessage('💰 LOOT RECEIVED', `The DM awarded loot${summary}!`);
        } else if (char.active_campaign && Array.isArray(payload?.character_ids)) {
          const sibling = payload.character_ids
            .map((cid: string) => this.findOtherOwnedCampaignCharacter(char.active_campaign!, char, cid))
            .find((other: CharacterSchema | null) => !!other);
          if (sibling?.char_id) {
            this.charState.loadCharacters().subscribe();
            const theirs = payload.per_character?.[sibling.char_id];
            const summary = formatLootSummary(
              theirs ? theirs.currency : payload.currency,
              theirs ? theirs.items : payload.items
            );
            this.rollToast.showMessage(
              `💰 LOOT → ${sibling.char_name}`,
              `The DM awarded loot to ${sibling.char_name}${summary}!`
            );
          }
        }
      } else if (msg.type === 'treasury_update') {
        this.campaignLootService.applyTreasuryUpdate(msg['payload'] as PartyTreasury);
      } else if (msg.type === 'loot_containers_update') {
        this.campaignLootService.applyContainersUpdate(
          msg['payload'] as LootContainer[],
          msg['campaign_name'] as string | undefined
        );
      } else if (msg.type === 'loot_claimed') {
        const p = msg['payload'];
        const isOwnRecentClaim =
          !!p?.char_id &&
          char.char_id === p.char_id &&
          !!this.recentLocalClaim &&
          this.recentLocalClaim.charId === char.char_id &&
          Date.now() - this.recentLocalClaim.at < 3000;
        if (!isOwnRecentClaim) {
          if (p?.claimant_name && p?.summary) {
            const dest = p.target === 'treasury' ? ' → Party Treasury' : '';
            this.rollToast.showMessage(
              '🎁 LOOT CLAIMED',
              `${p.claimant_name} looted ${p.summary} from ${p.container_name || 'container'}${dest}.`
            );
          }
          if (p?.char_id && p.target === 'character') {
            const isActiveChar = char.char_id === p.char_id;
            const isSiblingChar =
              !isActiveChar &&
              !!char.active_campaign &&
              !!this.findOtherOwnedCampaignCharacter(char.active_campaign, char, p.char_id);
            if (isActiveChar || isSiblingChar) {
              this.charState
                .loadCharacters()
                .pipe(takeUntilDestroyed(this.destroyRef))
                .subscribe();
            }
          }
        }
      } else if (msg.type === 'whisper') {
        const whisper = msg['payload'] as Whisper | undefined;
        if (!whisper) return;
        if (!this.isWhisperForCharacter(whisper, char)) {
          if (char.active_campaign) {
            const sibling = this.findOtherOwnedCampaignCharacter(
              char.active_campaign,
              char,
              whisper.recipient_character_id
            );
            if (sibling) {
              this.rollToast.showMessage(
                `💬 WHISPER → ${sibling.char_name}`,
                `From ${whisper.sender}: ${whisper.message}`
              );
            }
          }
          return;
        }

        // The hero's own reply comes back down the socket too; it belongs in the
        // thread, but it is not news worth a toast or an unread badge.
        const isOwnReply = this.isOwnWhisper(whisper);
        this.addWhisper(whisper, !isOwnReply);
        if (!isOwnReply) {
          if (this.isCompanionMode()) {
            this.haptics.lightTap();
          } else {
            this.rollToast.showMessage(`💬 WHISPER FROM ${whisper.sender}`, whisper.message);
          }
        }
      } else if (msg.type === 'campaign_roll') {
        const rollLog = msg['payload'] as CampaignRollLog | undefined;
        if (!rollLog) return;
        this.addRollLog(rollLog);
      } else if (msg.type === 'scene_popup') {
        if (!char.active_campaign) return;
        const popup = msg['payload'] as ScenePopupPayload | undefined;
        if (!popup || !popup.image_url) return;
        const isTargetedToOthers =
          popup.target_mode === 'selected' &&
          Array.isArray(popup.target_char_ids) &&
          (!char.char_id || !popup.target_char_ids.includes(char.char_id));
        if (isTargetedToOthers) {
          const targetSibling = popup.target_char_ids
            .map((cid) => this.findOtherOwnedCampaignCharacter(char.active_campaign!, char, cid))
            .find((sibling) => !!sibling);
          if (targetSibling) {
            this.rollToast.showMessage(
              `🎭 SCENE REVEAL → ${targetSibling.char_name}`,
              `Private reveal "${popup.title}" was sent to ${targetSibling.char_name}. Switch sheets and ask the DM to re-cast if needed.`
            );
          }
          return;
        }
        this.activeScenePopup.set(popup);
        if (this.isCompanionMode()) {
          this.haptics.lightTap();
        }
        this.cdr.markForCheck();
      } else if (msg.type === 'scene_popup_dismiss') {
        if (!char.active_campaign) return;
        const payload = msg['payload'] as ScenePopupDismissPayload | undefined;
        if (!this.activeScenePopup()) return;
        const appliesToMe =
          !payload ||
          payload.target_mode !== 'selected' ||
          !Array.isArray(payload.target_char_ids) ||
          (!!char.char_id && payload.target_char_ids.includes(char.char_id));
        if (appliesToMe) {
          this.activeScenePopup.set(null);
          this.cdr.markForCheck();
        }
      } else if (msg.type === 'chronicle_update') {
        const payload = msg['payload'];
        if (
          char.active_campaign &&
          (!payload?.campaign_name || payload.campaign_name === char.active_campaign)
        ) {
          this.refreshPlayerChronicleSection(char.active_campaign, payload?.section);
        }
      }
    });
  }

  ngOnDestroy() {
    this.mq?.removeEventListener('change', this.mqListener);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityListener);
    }
    this.queryParamsSub?.unsubscribe();
    if (this.wsSub) {
      this.wsSub.unsubscribe();
    }
    this.openedSub?.unsubscribe();
    this.clearPromptCountdown();
    this.closePdfPreview();
    this.campaignLootService.reset(null);
    this.chronicleService.reset(null);
    this.clearResolvedChronicleEntityImages();
  }

  /**
   * The DM tracked a hit or a condition at the table. The sheet is already
   * written server-side, so this only catches the open page up — saving from
   * here would race the DM with a stale copy of the hero.
   */
  isHeroDeceased(char: CharacterSchema | null | undefined): boolean {
    return isDeceasedByExhaustion(char);
  }

  hasCheckDisadvantage(char: CharacterSchema | null | undefined): boolean {
    return hasExhaustionDisadvantage(char, 'check') || hasConditionDisadvantage(char, 'check');
  }

  private applyExhaustionDelta(char: CharacterSchema, nextLevel: number): CharacterSchema {
    const prevLevel = Math.max(0, Math.min(6, Math.floor(Number(char.exhaustion_level) || 0)));
    const clampedNext = Math.max(0, Math.min(6, Math.floor(Number(nextLevel) || 0)));
    if (prevLevel === clampedNext) return char;

    const prevEff = char.exhaustion_bypass ? 0 : prevLevel;
    const nextEff = char.exhaustion_bypass ? 0 : clampedNext;
    let next: CharacterSchema = { ...char, exhaustion_level: clampedNext };

    if (prevEff === nextEff) {
      return next;
    }

    const armorPenalty = next.heavy_armor_speed_penalty ?? 0;
    const dmSpeed = next.dm_modifiers?.speed_bonus ?? 0;
    const inferRawSpeed = () => {
      if (typeof next.base_speed === 'number') {
        return Math.max(0, next.base_speed - armorPenalty + dmSpeed);
      }
      if (is2024Edition(next)) {
        return prevEff >= 6 ? 30 : Math.max(0, (next.speed ?? 30) + prevEff * 5);
      }
      return prevEff >= 5 ? 30 : prevEff >= 2 ? (next.speed ?? 15) * 2 : (next.speed ?? 30);
    };
    const rawSpeed = inferRawSpeed();

    if (is2024Edition(next)) {
      const d20Delta = (nextEff - prevEff) * 2;
      next.speed = nextEff >= 6 ? 0 : Math.max(0, rawSpeed - nextEff * 5);
      if (typeof next.initiative_modifier === 'number') {
        next.initiative_modifier -= d20Delta;
      }
      if (typeof next.passive_perception === 'number') {
        next.passive_perception -= d20Delta;
      }
      if (next.spell_attack_bonus !== undefined && next.spell_attack_bonus !== null) {
        const parsedAtk = parseInt(String(next.spell_attack_bonus).replace('+', ''), 10);
        if (!Number.isNaN(parsedAtk)) {
          const nextAtk = parsedAtk - d20Delta;
          next.spell_attack_bonus = nextAtk >= 0 ? `+${nextAtk}` : `${nextAtk}`;
        }
      }
      if (next.saving_throw_values) {
        const updatedSaves: Record<string, number> = {};
        for (const [k, v] of Object.entries(next.saving_throw_values)) {
          updatedSaves[k] = v - d20Delta;
        }
        next.saving_throw_values = updatedSaves;
      }
      if (next.skills) {
        const updatedSkills: Record<string, number> = {};
        for (const [k, v] of Object.entries(next.skills)) {
          updatedSkills[k] = v - d20Delta;
        }
        next.skills = updatedSkills;
      }
    } else {
      next.speed = nextEff >= 5 ? 0 : nextEff >= 2 ? Math.floor(rawSpeed / 2) : rawSpeed;
      if (typeof next.passive_perception === 'number') {
        if (prevEff === 0 && nextEff >= 1) {
          next.passive_perception -= 5;
        } else if (prevEff >= 1 && nextEff === 0) {
          next.passive_perception += 5;
        }
      }
      if (prevEff < 4 && nextEff >= 4) {
        const fullHp = next.hp_max;
        next.base_hp_max = fullHp;
        const halved = Math.max(1, Math.floor(fullHp / 2));
        next.hp_max = halved;
        if (typeof next.hp_current === 'number') {
          next.hp_current = Math.min(halved, next.hp_current);
        }
      } else if (prevEff >= 4 && nextEff < 4 && next.base_hp_max) {
        next.hp_max = next.base_hp_max;
        next.base_hp_max = undefined;
      }
    }

    if (nextEff >= 6) {
      next.speed = 0;
      next.hp_current = 0;
      next.concentrating_on = undefined;
    }

    return next;
  }

  private mergePartyUpdateFields(target: CharacterSchema, payload: any, allowDirectExhaustion: boolean): void {
    if (typeof payload.exhaustion_bypass === 'boolean') {
      target.exhaustion_bypass = payload.exhaustion_bypass;
    }
    if (typeof payload.magic_items_suppressed === 'boolean') {
      target.magic_items_suppressed = payload.magic_items_suppressed;
    }
    if (payload.dm_modifiers !== undefined) {
      target.dm_modifiers = payload.dm_modifiers ? { ...payload.dm_modifiers } : undefined;
    }
    if (typeof payload.dm_short_rest_unlocked === 'boolean') {
      target.dm_short_rest_unlocked = payload.dm_short_rest_unlocked;
    }
    if (typeof payload.dm_long_rest_unlocked === 'boolean') {
      target.dm_long_rest_unlocked = payload.dm_long_rest_unlocked;
    }
    if (typeof payload.dm_level_up_unlocked === 'boolean') {
      target.dm_level_up_unlocked = payload.dm_level_up_unlocked;
    }
    if (allowDirectExhaustion && typeof payload.exhaustion_level === 'number') {
      target.exhaustion_level = payload.exhaustion_level;
    }
    if (typeof payload.hp_max === 'number' && payload.hp_max > 0) target.hp_max = payload.hp_max;
    if (typeof payload.hp_current === 'number') target.hp_current = payload.hp_current;
    if (typeof payload.hp_temp === 'number') target.hp_temp = payload.hp_temp;
    if (typeof payload.ac === 'number' && payload.ac > 0) target.armor_class = payload.ac;
    if (payload.ac_breakdown !== undefined) target.ac_breakdown = payload.ac_breakdown;
    if (typeof payload.level === 'number') target.char_level = payload.level;
    if (typeof payload.speed === 'number') target.speed = payload.speed;
    if (typeof payload.base_speed === 'number') target.base_speed = payload.base_speed;
    if (typeof payload.heavy_armor_speed_penalty === 'number') {
      target.heavy_armor_speed_penalty = payload.heavy_armor_speed_penalty;
    }
    if (payload.base_hp_max !== undefined) target.base_hp_max = payload.base_hp_max ?? undefined;
    if (payload.pre_dm_hp_max !== undefined) {
      target.pre_dm_hp_max = payload.pre_dm_hp_max ?? undefined;
    }
    if (typeof payload.passive_perception === 'number') {
      target.passive_perception = payload.passive_perception;
    }
    if (payload.skills && typeof payload.skills === 'object') target.skills = { ...payload.skills };
    if (payload.saving_throw_values && typeof payload.saving_throw_values === 'object') {
      target.saving_throw_values = { ...payload.saving_throw_values };
    }
    if (typeof payload.initiative_modifier === 'number') {
      target.initiative_modifier = payload.initiative_modifier;
    }
    if (typeof payload.initiative_bonus === 'number') {
      target.initiative_bonus = payload.initiative_bonus;
    }
    if (typeof payload.initiative_advantage === 'boolean') {
      target.initiative_advantage = payload.initiative_advantage;
    }
    if (typeof payload.spell_save_dc === 'number') target.spell_save_dc = payload.spell_save_dc;
    if (payload.spell_attack_bonus !== undefined && payload.spell_attack_bonus !== null) {
      target.spell_attack_bonus = String(payload.spell_attack_bonus);
    }
    if (typeof payload.global_attack_bonus === 'number') {
      target.global_attack_bonus = payload.global_attack_bonus;
    }
    if (typeof payload.global_damage_bonus === 'number') {
      target.global_damage_bonus = payload.global_damage_bonus;
    }
    if (payload.equip_stat_bonuses && typeof payload.equip_stat_bonuses === 'object') {
      target.equip_stat_bonuses = { ...payload.equip_stat_bonuses };
    }
    if (typeof payload.equip_hp_bonus === 'number') target.equip_hp_bonus = payload.equip_hp_bonus;
    if (payload.stats && typeof payload.stats === 'object') target.stats = { ...payload.stats };
    if (payload.base_stats && typeof payload.base_stats === 'object') {
      target.base_stats = { ...payload.base_stats };
    }
    if (Array.isArray(payload.weapons)) target.weapons = payload.weapons.map((w: any) => ({ ...w }));
    if (Array.isArray(payload.conditions)) target.conditions = [...payload.conditions];
    if (Array.isArray(payload.damage_resistances)) {
      target.damage_resistances = [...payload.damage_resistances];
    }
    if (Array.isArray(payload.damage_immunities)) {
      target.damage_immunities = [...payload.damage_immunities];
    }
    if (Array.isArray(payload.damage_vulnerabilities)) {
      target.damage_vulnerabilities = [...payload.damage_vulnerabilities];
    }
    if (Array.isArray(payload.derived_damage_resistances)) {
      target.derived_damage_resistances = [...payload.derived_damage_resistances];
    }
    if (Array.isArray(payload.derived_damage_immunities)) {
      target.derived_damage_immunities = [...payload.derived_damage_immunities];
    }
    if (Array.isArray(payload.save_advantages)) {
      target.save_advantages = [...payload.save_advantages];
    }
    if (payload.concentrating_on !== undefined) {
      target.concentrating_on = payload.concentrating_on ?? undefined;
    }
    if (payload.death_saves && typeof payload.death_saves === 'object') {
      target.death_saves = { ...payload.death_saves };
    }
    if (typeof payload.inspiration === 'boolean') target.inspiration = payload.inspiration;
    if (typeof payload.hit_dice_used === 'number') target.hit_dice_used = payload.hit_dice_used;
    if (payload.spell_slots && typeof payload.spell_slots === 'object') {
      target.spell_slots = JSON.parse(JSON.stringify(payload.spell_slots));
    }
    if (Array.isArray(payload.class_resources)) {
      target.class_resources = payload.class_resources.map((r: any) => ({ ...r }));
    }
    if (Array.isArray(payload.companions)) {
      target.companions = JSON.parse(JSON.stringify(payload.companions));
    }
    if (payload.wild_shape !== undefined) {
      target.wild_shape = payload.wild_shape ? JSON.parse(JSON.stringify(payload.wild_shape)) : null;
    }
    if (typeof payload.total_weight_lb === 'number') {
      target.total_weight_lb = payload.total_weight_lb;
    }
    if (typeof payload.carrying_capacity_lb === 'number') {
      target.carrying_capacity_lb = payload.carrying_capacity_lb;
    }
    if (typeof payload.encumbrance_status === 'string') {
      target.encumbrance_status = payload.encumbrance_status;
    }
    if (payload.weight_breakdown && typeof payload.weight_breakdown === 'object') {
      target.weight_breakdown = { ...payload.weight_breakdown };
    }
    if (payload.currency && typeof payload.currency === 'object') {
      target.currency = { ...payload.currency };
    }
    if (Array.isArray(payload.equipment)) {
      target.equipment = JSON.parse(JSON.stringify(payload.equipment));
    }
    if (typeof payload.version === 'number') target.version = payload.version;
  }

  private applyDmPartyUpdate(payload: any, char: CharacterSchema) {
    if (!payload || payload.char_id !== char.char_id) return;

    const hasServerDerived = payload.skills !== undefined || payload.saving_throw_values !== undefined;

    if (payload.source === 'player') {
      if (typeof payload.version === 'number' && payload.version > this.knownVersion(char)) {
        let synced: CharacterSchema = { ...char };
        if (typeof payload.exhaustion_level === 'number' && !hasServerDerived) {
          synced = this.applyExhaustionDelta(synced, payload.exhaustion_level);
        }
        this.mergePartyUpdateFields(synced, payload, hasServerDerived || typeof payload.exhaustion_level !== 'number');
        this.rememberVersion(synced);
        this.charState.activeCharacter.set(synced);
        this.charState.upsertCharacter(synced);
        if (payload.action === 'level_up') {
          this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
        }
      }
      return;
    }

    const previousHp = char.hp_current ?? char.hp_max;
    const prevShortUnlocked = !!char.dm_short_rest_unlocked;
    const prevLongUnlocked = !!char.dm_long_rest_unlocked;
    const prevLevelUpUnlocked = !!char.dm_level_up_unlocked;
    const prevMagicSuppressed = !!char.magic_items_suppressed;
    const prevDeceased = isDeceasedByExhaustion(char);

    let updated: CharacterSchema = { ...char };
    if (typeof payload.exhaustion_level === 'number' && !hasServerDerived) {
      if (typeof payload.exhaustion_bypass === 'boolean') {
        updated.exhaustion_bypass = payload.exhaustion_bypass;
      }
      updated = this.applyExhaustionDelta(updated, payload.exhaustion_level);
    }
    this.mergePartyUpdateFields(updated, payload, hasServerDerived);

    // When healed from 0 HP, automatically reset death saves to 0
    if (previousHp === 0 && (updated.hp_current ?? 0) > 0) {
      updated.death_saves = { successes: 0, failures: 0 };
    }

    const hp = updated.hp_current ?? updated.hp_max;
    const nextDeceased = isDeceasedByExhaustion(updated);

    if (payload.action === 'long_rest') {
      this.showConcentrationPrompt.set(false);
      this.rollToast.showMessage(
        '🌙 DM GRANTED LONG REST',
        `${updated.char_name} recovered HP (${hp}/${updated.hp_max}), spell slots, and resources.`
      );
    } else if (!prevDeceased && nextDeceased) {
      this.showConcentrationPrompt.set(false);
      this.rollToast.showMessage(
        '💀 EXHAUSTION LEVEL 6 — DECEASED',
        `${updated.char_name} reached Exhaustion Level 6 (HP 0, Speed 0).`
      );
    } else if (hp !== previousHp) {
      const delta = hp - previousHp;
      const verb = delta < 0 ? `took ${Math.abs(delta)} damage` : `healed ${delta}`;
      this.rollToast.showMessage('❤️ DM UPDATED YOUR HP', `You ${verb} — now ${hp}/${updated.hp_max}.`);

      if (delta < 0) {
        if (hp === 0) {
          // Reaching 0 HP drops concentration automatically
          updated.concentrating_on = undefined;
          this.showConcentrationPrompt.set(false);
          this.rollToast.showMessage('💥 CONCENTRATION BROKEN', 'You dropped to 0 HP and lost concentration.');
        } else if (updated.concentrating_on) {
          const damage = Math.abs(delta);
          const dc = Math.max(10, Math.floor(damage / 2));
          this.concentrationDc.set(dc);
          this.showConcentrationPrompt.set(true);
        }
      }
    }

    if (!prevShortUnlocked && updated.dm_short_rest_unlocked) {
      this.rollToast.showMessage('🔓 SHORT REST UNLOCKED', 'The DM granted your party a Short Rest.');
    }
    if (!prevLongUnlocked && updated.dm_long_rest_unlocked) {
      this.rollToast.showMessage('🔓 LONG REST UNLOCKED', 'The DM granted your party a Long Rest.');
    }
    if (!prevLevelUpUnlocked && updated.dm_level_up_unlocked) {
      this.rollToast.showMessage('🔓 LEVEL UP UNLOCKED', 'The DM unlocked Level Up for your hero!');
    }
    if (prevMagicSuppressed !== !!updated.magic_items_suppressed) {
      this.rollToast.showMessage(
        updated.magic_items_suppressed ? '🏜️ MAGIC ITEMS SUPPRESSED' : '✨ MAGIC ITEMS RESTORED',
        updated.magic_items_suppressed
          ? 'The DM suppressed magic item properties (Athas / Antimagic).'
          : 'Your magic item bonuses are active again.'
      );
    }

    this.rememberVersion(updated);
    this.charState.activeCharacter.set(updated);
    this.charState.upsertCharacter(updated);
  }

  /** A chat thread is only useful if it lands on the newest message. */
  ngAfterViewChecked() {
    if (!this.pendingFeedScroll || !this.whisperFeeds?.length) return;
    this.pendingFeedScroll = false;
    this.whisperFeeds.forEach((feedRef) => {
      const element = feedRef.nativeElement;
      element.scrollTop = element.scrollHeight;
    });
  }

  private rebuildInboxFeed() {
    this.inboxFeed = buildInboxFeed(
      this.whisperHistory,
      this.rollRequestHistory,
      this.rollLogHistory
    );
    this.pendingFeedScroll = true;
  }

  setRollVisibility(visibility: SheetRollVisibility): void {
    this.rollVisibility.set(visibility);
  }

  toggleRollVisibility(): void {
    this.rollVisibility.update((current) => (current === 'public' ? 'dm' : 'public'));
  }

  dismissRollSyncWarning(): void {
    this.rollSyncWarning.set(null);
  }

  toggleGroup(attr: string) {
    this.openGroups = { ...this.openGroups, [attr]: !this.openGroups[attr] };
  }

  // Turning the proficiency filter on collapses every ability group that has no
  // proficient skill and expands the ones that do, so the filtered sheet opens
  // straight onto what is actually rollable. Turning it off restores whatever
  // the user had expanded beforehand.
  onShowProficientOnlyChange(showProficientOnly: boolean): void {
    if (showProficientOnly === this.showProficientOnly()) return;
    this.showProficientOnly.set(showProficientOnly);

    if (showProficientOnly) {
      this.openGroupsBeforeFilter = { ...this.openGroups };

      const filtered: { [key: string]: boolean } = { ...this.openGroups };
      for (const attr of this.skillAttributes) {
        filtered[attr] = this.hasProficientSkill(attr);
      }
      this.openGroups = filtered;
      return;
    }

    if (this.openGroupsBeforeFilter) {
      this.openGroups = { ...this.openGroupsBeforeFilter };
      this.openGroupsBeforeFilter = null;
    }
  }

  private hasProficientSkill(attr: string): boolean {
    return this.getSkillsByAttribute(attr).some((skill) => this.isProficient(skill.name));
  }

  getSkillsByAttribute = (attr: string): SkillDefinition[] => {
    return this.allSkills.filter((s) => s.ability === attr);
  }

  getAttributeFullName = (attr: string): string => {
    const names: { [key: string]: string } = {
      STR: 'Strength',
      DEX: 'Dexterity',
      INT: 'Intelligence',
      WIS: 'Wisdom',
      CHA: 'Charisma'
    };
    return names[attr] || attr;
  }

  getAttributeModifier = (attr: string): string => {
    return formatModifier(abilityModifierOf(this.charState.activeCharacter(), attr));
  }

  goToForge() {
    this.router.navigate(['/forge']);
  }

  getClassHitDieSize(): number {
    return hitDieSize(this.charState.activeCharacter());
  }

  getHitDieOptions(): HitDieOption[] {
    return availableHitDieOptions(this.charState.activeCharacter());
  }

  getConModifier(): number {
    return conModifier(this.charState.activeCharacter());
  }

  getAvailableHitDice(): number {
    return availableHitDice(this.charState.activeCharacter());
  }

  getWarlockPactDetails() {
    return warlockPactDetails(this.charState.activeCharacter());
  }

  getSongOfRestDie(): string | null {
    return songOfRestDie(this.charState.activeCharacter());
  }

  getArcaneRecoveryBudget(): number {
    return shortRestRecoveryBudget(this.charState.activeCharacter(), 'arcane_recovery');
  }

  getNaturalRecoveryBudget(): number {
    return shortRestRecoveryBudget(this.charState.activeCharacter(), 'natural_recovery');
  }

  getHarnessDivinePowerMaxLevel(): number {
    return harnessDivinePowerMaxSlotLevel(this.charState.activeCharacter());
  }

  hasReliableTalent(char: CharacterSchema | null | undefined): boolean {
    return hasReliableTalent(char);
  }

  classSummary(
    char: CharacterSchema | null | undefined,
    variant: 'long' | 'compact' = 'compact'
  ): string {
    return formatClassSummary(char, variant);
  }

  openShortRestModal() {
    const char = this.charState.activeCharacter();
    if (!char) return;
    if (isDeceasedByExhaustion(char)) {
      this.rollToast.showMessage('💀 DECEASED', 'A character at Exhaustion Level 6 cannot Short Rest without DM intervention.');
      return;
    }
    if (char.active_campaign && !char.dm_short_rest_unlocked) {
      this.rollToast.showMessage('🔒 SHORT REST LOCKED', 'Wait for the DM to unlock Short Rest for your party.');
      return;
    }
    this.shortRestDiceToSpend = this.getAvailableHitDice() > 0 ? 1 : 0;
    this.shortRestDieSize = this.getHitDieOptions()[0]?.dieSize ?? this.getClassHitDieSize();
    this.shortRestManualHp = null;
    this.shortRestArcaneRecovery = {};
    this.shortRestNaturalRecovery = {};
    this.shortRestHarnessSlot = null;
    this.showShortRestModal.set(true);
  }

  executeShortRest() {
    const char = this.charState.activeCharacter();
    if (!char) return;
    if (isDeceasedByExhaustion(char)) {
      this.rollToast.showMessage('💀 DECEASED', 'A character at Exhaustion Level 6 cannot Short Rest without DM intervention.');
      return;
    }
    if (char.active_campaign && !char.dm_short_rest_unlocked) {
      this.rollToast.showMessage('🔒 SHORT REST LOCKED', 'Wait for the DM to unlock Short Rest for your party.');
      return;
    }

    const plan = planShortRest(char, this.shortRestDiceToSpend, this.shortRestDieSize);
    if (!plan) return;

    const { diceSpent, dieSize, conBonus } = plan;
    const songDie = this.getSongOfRestDie();
    let healedAmount = 0;
    let roll: any = null;
    let songRoll: DiceRoll | null = null;
    if (
      diceSpent > 0 &&
      this.shortRestManualHp !== null &&
      this.shortRestManualHp !== undefined &&
      `${this.shortRestManualHp}`.trim() !== ''
    ) {
      healedAmount = Math.max(0, Number(this.shortRestManualHp));
    } else {
      roll = diceSpent > 0
        ? this.dice.roll({ numDice: diceSpent, sides: dieSize, modifier: conBonus })
        : null;
      songRoll = diceSpent > 0 && songDie ? this.dice.rollNotation(songDie) : null;
      healedAmount = (roll ? roll.total : 0) + (songRoll ? songRoll.total : 0);
    }
    const rest = resolveShortRest(char, plan, healedAmount);

    const arcaneRecoverySlots = { ...this.shortRestArcaneRecovery };
    const naturalRecoverySlots = { ...this.shortRestNaturalRecovery };
    const harnessMaxLevel = harnessDivinePowerMaxSlotLevel(char);
    const harnessSlot =
      this.shortRestHarnessSlot &&
      this.shortRestHarnessSlot >= 1 &&
      this.shortRestHarnessSlot <= harnessMaxLevel
        ? this.shortRestHarnessSlot
        : null;

    const countSelected = (m: Record<number, number>) =>
      Object.values(m).reduce((sum, v) => sum + Math.max(0, Math.trunc(Number(v) || 0)), 0);
    const arcCount = countSelected(arcaneRecoverySlots);
    const natCount = countSelected(naturalRecoverySlots);
    const recoveryNotes: string[] = [];
    if (arcCount > 0) recoveryNotes.push(`Arcane Recovery (${arcCount} slot${arcCount === 1 ? '' : 's'})`);
    if (natCount > 0) recoveryNotes.push(`Natural Recovery (${natCount} slot${natCount === 1 ? '' : 's'})`);
    if (harnessSlot) recoveryNotes.push(`Harness Divine Power (Level ${harnessSlot} slot)`);

    const announceShortRest = () => {
      if (roll && diceSpent > 0) {
        const songExpr = songRoll && songDie ? ` + ${songDie} (${songRoll.raw}) [Song of Rest]` : '';
        const recoverySuffix = recoveryNotes.length ? ` · Restored ${recoveryNotes.join(', ')}` : '';
        this.rollToast.showRoll({
          title: `⛺ SHORT REST HEAL (${diceSpent}d${dieSize})`,
          expression: `${diceSpent}d${dieSize} (${roll.rolls.join(', ')}) ${this.dice.signed(conBonus)}${songExpr}`,
          raw: roll.raw,
          rolls: roll.rolls,
          sides: dieSize,
          modifier: conBonus + (songRoll ? songRoll.total : 0),
          total: rest.rolled,
          rollType: 'healing',
          message: `Healed for +${rest.hpGained} HP! (${rest.hpBefore} ➡️ ${rest.hpAfter})${recoverySuffix}`
        });
      } else if (rest.restoresPactSlots || recoveryNotes.length > 0) {
        const parts: string[] = [];
        if (rest.restoresPactSlots) parts.push('Warlock Pact Magic slots');
        parts.push(...recoveryNotes);
        this.rollToast.showMessage(
          '⛺ SHORT REST COMPLETED',
          `Restored ${parts.join(' · ')} for ${char.char_name}.`
        );
      } else {
        this.rollToast.showMessage(
          '⛺ SHORT REST COMPLETED',
          `Short Rest completed for ${char.char_name}.`
        );
      }
    };

    if (char.active_campaign && char.char_id) {
      this.charState
        .applyShortRest(char.char_id, {
          dice_to_spend: diceSpent,
          die_size: dieSize,
          hp_healed: Math.max(0, Math.round(healedAmount)),
          ...(arcCount > 0 ? { arcane_recovery_slots: arcaneRecoverySlots } : {}),
          ...(natCount > 0 ? { natural_recovery_slots: naturalRecoverySlots } : {}),
          ...(harnessSlot ? { harness_divine_power_slot: harnessSlot } : {}),
          expected_version: char.version,
        })
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (syncedChar) => {
            this.rememberVersion(syncedChar);
            this.showShortRestModal.set(false);
            announceShortRest();
          },
          error: (err) => {
            this.rollToast.showMessage(
              '⚠️ SHORT REST REFUSED',
              err?.error?.detail || 'The server rejected this Short Rest.'
            );
          },
        });
      return;
    }

    char.hp_current = rest.hpAfter;
    char.hit_dice_used = rest.hitDiceUsed;

    if (rest.pactDetails && char.spell_slots) {
      char.spell_slots = restorePactSpellSlots(
        char.spell_slots,
        rest.pactDetails.pactSlotLevel,
        rest.pactDetails.pactSlotCount
      );
    }

    if (char.class_resources) {
      char.class_resources = rechargeShortRestResources(
        char.class_resources,
        char.dnd_edition || this.charState.dndEdition(),
        char
      );
    }

    if (arcCount > 0 || natCount > 0 || harnessSlot) {
      const recovered = applyShortRestSlotRecovery(char.spell_slots, char.class_resources, {
        arcaneRecoverySlots: arcCount > 0 ? arcaneRecoverySlots : undefined,
        naturalRecoverySlots: natCount > 0 ? naturalRecoverySlots : undefined,
        harnessDivinePowerSlot: harnessSlot,
      });
      char.spell_slots = recovered.spell_slots;
      char.class_resources = recovered.class_resources;
    }

    this.saveCurrentChar();
    this.showShortRestModal.set(false);
    announceShortRest();
  }

  triggerLongRest() {
    const char = this.charState.activeCharacter();
    if (!char) return;
    if (isDeceasedByExhaustion(char)) {
      this.rollToast.showMessage('💀 DECEASED', 'A character at Exhaustion Level 6 cannot Long Rest without DM intervention.');
      return;
    }
    if (char.active_campaign) {
      if (!char.dm_long_rest_unlocked) {
        this.rollToast.showMessage('🔒 LONG REST LOCKED', 'Wait for the DM to unlock Long Rest (or trigger Party Long Rest).');
        return;
      }
      if (char.char_id) {
        this.charState
          .applyLongRest(char.char_id, { expected_version: char.version })
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: (syncedChar) => {
              this.rememberVersion(syncedChar);
              this.rollToast.showMessage(
                '🌙 LONG REST COMPLETED',
                `Full HP (${syncedChar.hp_current}/${syncedChar.hp_max}), spell slots, and Hit Dice restored for ${syncedChar.char_name}.`
              );
            },
            error: (err) => {
              this.rollToast.showMessage(
                '⚠️ LONG REST REFUSED',
                err?.error?.detail || 'The server rejected this Long Rest.'
              );
            },
          });
      }
      return;
    }

    const rest = resolveLongRest(char);
    let updated: CharacterSchema = this.applyExhaustionDelta(char, rest.exhaustionLevel);
    updated = {
      ...updated,
      hp_max: rest.hpMax,
      hp_current: rest.hpCurrent,
      hp_temp: 0,
      hit_dice_used: rest.hitDiceUsed,
      concentrating_on: undefined,
      death_saves: { successes: 0, failures: 0 },
      spell_slots: updated.spell_slots ? restoreAllSpellSlots(updated.spell_slots) : updated.spell_slots,
      class_resources: updated.class_resources
        ? updated.class_resources.map((r) => ({ ...r, current: r.max }))
        : updated.class_resources,
      wild_shape: updated.wild_shape?.active
        ? {
            ...updated.wild_shape,
            active: false,
            beast_hp_current: updated.wild_shape.beast_hp_max,
          }
        : updated.wild_shape,
      companions: updated.companions
        ? updated.companions.map((c) =>
            c.is_active ? { ...c, hp_current: c.hp_max, hp_temp: 0 } : c
          )
        : updated.companions,
    };
    this.charState.activeCharacter.set(updated);
    this.saveCurrentChar();
    this.rollToast.showMessage('🌙 LONG REST COMPLETED', `Full HP, spell slots, and ${rest.hitDiceRecovered} Hit Dice restored for ${char.char_name}.`);
  }

  getSpellSlotMax = (lvl: number): number => {
    return spellSlotMax(this.charState.activeCharacter(), lvl);
  }

  getSpellSlotUsed = (lvl: number): number => {
    return spellSlotUsed(this.charState.activeCharacter(), lvl);
  }

  useSpellSlot(lvl: number) {
    const char = this.charState.activeCharacter();
    // A slot the sheet does not record cannot be spent, and a save that changes
    // nothing is still a round trip.
    if (!char || !hasSpellSlotLevel(char, lvl)) return;

    const updated: CharacterSchema = {
      ...char,
      spell_slots: spendSpellSlot(char.spell_slots, lvl),
    };
    this.charState.activeCharacter.set(updated);
    // Debounced like the rest of the sheet: a cast also sets concentration right
    // after, and an immediate save here used to answer with the pre-cast sheet,
    // briefly wiping the new Status chip until the second save landed.
    this.queueCharSave();
  }

  restoreSpellSlot(lvl: number) {
    const char = this.charState.activeCharacter();
    // A level the sheet has never recorded has nothing to give back, and a
    // pointless save is still a round trip.
    if (!char || !hasSpellSlotLevel(char, lvl)) return;

    const updated: CharacterSchema = {
      ...char,
      spell_slots: regainSpellSlot(char.spell_slots, lvl),
    };
    this.charState.activeCharacter.set(updated);
    this.queueCharSave();
  }

  /** Sorcerer Flexible Casting: buy a slot with sorcery points, or turn a slot into points. */
  onFlexibleCasting(event: { direction: 'create' | 'points'; level: number }) {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const result =
      event.direction === 'create' ? convertPointsToSlot(char, event.level) : convertSlotToPoints(char, event.level);
    if (!result) return;

    const before = sorceryPointsPool(char)?.current ?? 0;
    const updated: CharacterSchema = {
      ...char,
      spell_slots: result.spell_slots,
      class_resources: result.class_resources,
    };
    this.charState.activeCharacter.set(updated);
    this.queueCharSave();

    const points = `${before} ➡️ ${sorceryPointsPool(updated)?.current ?? 0}`;
    this.rollToast.showMessage(
      '✨ FLEXIBLE CASTING',
      event.direction === 'create'
        ? `Spent ${SLOT_CREATION_COST[event.level]} sorcery points for a level ${event.level} slot (${points} SP). It vanishes on a long rest.`
        : `Expended a level ${event.level} slot for sorcery points (${points} SP).`
    );
  }

  onMetamagic(event: { optionId: string; spellLevel: number }) {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const option = metamagicOptions(metamagicEdition(char.dnd_edition || this.charState.dndEdition())).find(
      (o) => o.id === event.optionId
    );
    const resources = option && spendMetamagic(char, option, event.spellLevel);
    if (!option || !resources) return;

    const updated: CharacterSchema = {
      ...char,
      class_resources: resources,
    };
    this.charState.activeCharacter.set(updated);
    this.queueCharSave();
    this.rollToast.showMessage(
      `✨ ${option.name.toUpperCase()}`,
      `${option.summary} (−${metamagicCost(option, event.spellLevel)} SP, ${sorceryPointsPool(updated)?.current ?? 0} left)`
    );
  }

  isProficient = (skillName: string): boolean => {
    return isProficientIn(this.charState.activeCharacter(), skillName);
  }

  isExpertise = (skillName: string): boolean => {
    return hasExpertiseIn(this.charState.activeCharacter(), skillName);
  }

  toggleSkillProficiency(skillName: string) {
    const char = this.charState.activeCharacter();
    if (!char) return;

    const profs = [...(char.skill_proficiencies || [])];
    const exps = [...(char.skill_expertise || [])];
    const index = profs.indexOf(skillName);
    if (index > -1) {
      profs.splice(index, 1);
      const expIdx = exps.indexOf(skillName);
      if (expIdx > -1) {
        exps.splice(expIdx, 1);
      }
      this.rollToast.showMessage('⚪ PROFICIENCY REMOVED', `${skillName} is no longer proficient.`);
    } else {
      profs.push(skillName);
      this.rollToast.showMessage('⭐ PROFICIENCY ADDED', `${skillName} is now proficient.`);
    }

    char.skill_proficiencies = profs;
    char.skill_expertise = exps;
    if (char.skills) {
      const skillDef = ALL_SKILLS.find((s) => s.name === skillName);
      if (skillDef) {
        const nextSkills = { ...char.skills };
        delete nextSkills[skillName];
        const recomputeChar = { ...char, skills: nextSkills };
        nextSkills[skillName] = skillModifier(recomputeChar, skillDef);
        char.skills = nextSkills;
      }
    }
    this.charState.activeCharacter.set({ ...char });
    this.saveCurrentChar();
  }

  toggleSkillExpertise(skillName: string) {
    const char = this.charState.activeCharacter();
    if (!char) return;

    const profs = [...(char.skill_proficiencies || [])];
    const exps = [...(char.skill_expertise || [])];
    const expIndex = exps.indexOf(skillName);
    if (expIndex > -1) {
      exps.splice(expIndex, 1);
      this.rollToast.showMessage('⚪ EXPERTISE REMOVED', `${skillName} expertise removed.`);
    } else {
      exps.push(skillName);
      if (!profs.includes(skillName)) {
        profs.push(skillName);
      }
      this.rollToast.showMessage('🌟 EXPERTISE ADDED', `${skillName} now has Expertise.`);
    }

    char.skill_proficiencies = profs;
    char.skill_expertise = exps;
    if (char.skills) {
      const skillDef = ALL_SKILLS.find((s) => s.name === skillName);
      if (skillDef) {
        const nextSkills = { ...char.skills };
        delete nextSkills[skillName];
        const recomputeChar = { ...char, skills: nextSkills };
        nextSkills[skillName] = skillModifier(recomputeChar, skillDef);
        char.skills = nextSkills;
      }
    }
    this.charState.activeCharacter.set({ ...char });
    this.saveCurrentChar();
  }

  getSkillModifier(skill: SkillDefinition): number {
    return skillModifier(this.charState.activeCharacter(), skill);
  }

  getSkillModString = (skill: SkillDefinition): string => {
    return skillModifierString(this.charState.activeCharacter(), skill);
  }

  /**
   * Rolls a d20 and pushes the result to the toast. The mode defaults to the sheet's
   * own selector, which is what every button on the sheet wants; a DM roll request
   * passes the mode the player picked in the prompt instead.
   */
  private showD20Roll(
    title: string,
    modifier: number,
    mode: RollMode = this.rollMode,
    options?: { rollType?: SheetRollCategory; skipBroadcast?: boolean; minD20?: number }
  ) {
    const roll = this.dice.rollD20(modifier, mode, options?.minD20);

    this.rollToast.showRoll({
      title: `${title}${this.dice.modeLabel(roll.mode)}`,
      expression: roll.expression,
      raw: roll.raw,
      rolls: roll.rolls,
      sides: roll.sides,
      modifier: roll.modifier,
      total: roll.total,
      mode: roll.mode,
      rollType: options?.rollType,
      skipBroadcast: options?.skipBroadcast,
    });

    return roll;
  }

  private resolveEffectiveRoll(
    char: CharacterSchema | null | undefined,
    kind: 'attack' | 'check' | 'save' | 'initiative',
    requestedMode: RollMode,
    stat = '',
    extraAutoAdv = false
  ) {
    const exhDis = hasExhaustionDisadvantage(char, kind);
    const condDis = hasConditionDisadvantage(char, kind, stat);
    const condAdv = hasConditionAdvantage(char, kind);
    const resolved = resolveRollMode(requestedMode, exhDis || condDis, extraAutoAdv || condAdv);
    const notes: string[] = [];
    if (resolved.cancelled) {
      if (condDis) notes.push('[ADV vs COND DIS → NORMAL]');
      else if (exhDis) notes.push('[ADV vs EXH DIS → NORMAL]');
      else notes.push('[COND ADV vs DIS → NORMAL]');
    }
    if (kind === 'save' && isAutoFailSave(char, stat)) {
      notes.push('[AUTO-FAIL CONDITION]');
    }
    return { resolved, noteSuffix: notes.length ? ` ${notes.join(' ')}` : '' };
  }

  private getConditionAutoFailReason(char: CharacterSchema | null | undefined): string {
    return (
      evaluateConditionEffects(char)
        .normalizedConditions.filter((c) => AUTO_FAIL_STR_DEX_CONDITIONS.has(c.toLowerCase()))
        .join(', ') || 'condition'
    );
  }

  private buildAutoFailSaveRoll(
    char: CharacterSchema | null | undefined,
    title: string,
    modifier: number,
    stat: string,
    skipBroadcast = false
  ): DiceRoll {
    const reason = this.getConditionAutoFailReason(char);
    const statLabel = (stat || 'Save').toUpperCase();
    const roll: DiceRoll = {
      total: 0,
      expression: 'AUTO-FAIL (Condition)',
      raw: 0,
      rolls: [],
      sides: 20,
      numDice: 1,
      modifier,
      mode: 'normal',
      isNat20: false,
      isNat1: false,
    };
    this.rollToast.showMessage(
      title,
      `Automatically fails ${statLabel} saving throw (${reason}) — Total: 0.`
    );
    if (!skipBroadcast && char?.active_campaign) {
      this.publishSheetRoll({
        charName: char.char_name,
        rollLabel: title,
        rollType: 'save',
        formula: 'AUTO-FAIL (Condition)',
        naturalRoll: null,
        rolls: [],
        modifier,
        total: 0,
        mode: 'normal',
        isCrit: false,
        isFumble: false,
      });
    }
    return roll;
  }

  rollSkillCheck(skill: SkillDefinition) {
    const char = this.charState.activeCharacter();
    const autoAdv = skill.name.toLowerCase() === 'athletics' && hasAthleticsAdvantage(char);
    const { resolved, noteSuffix } = this.resolveEffectiveRoll(char, 'check', this.rollMode, skill.ability, autoAdv);
    const reliableMin = isProficientIn(char, skill.name) && hasReliableTalent(char) ? 10 : undefined;
    const noteParts: string[] = [];
    if (noteSuffix.trim()) noteParts.push(noteSuffix.trim());
    if (reliableMin) noteParts.push('[RELIABLE 10+]');
    const note = noteParts.length ? ` ${noteParts.join(' ')}` : '';
    return this.showD20Roll(`🎲 ${skill.name.toUpperCase()} CHECK${note}`, this.getSkillModifier(skill), resolved.mode, {
      rollType: 'skill',
      minD20: reliableMin,
    });
  }

  rollAbilityCheck(stat: string) {
    const char = this.charState.activeCharacter();
    if (!char || !char.stats) return;

    const { resolved, noteSuffix } = this.resolveEffectiveRoll(char, 'check', this.rollMode, stat);
    return this.showD20Roll(`🎲 ${stat} CHECK${noteSuffix}`, abilityCheckModifier(char, stat), resolved.mode, {
      rollType: 'ability',
    });
  }

  rollSavingThrow(stat: string) {
    const char = this.charState.activeCharacter();
    if (!char || !char.stats) return;

    const mod = savingThrowModifier(char, stat);
    if (isAutoFailSave(char, stat)) {
      return this.buildAutoFailSaveRoll(char, `🛡️ ${stat} SAVING THROW [AUTO-FAIL CONDITION]`, mod, stat);
    }
    const { resolved, noteSuffix } = this.resolveEffectiveRoll(char, 'save', this.rollMode, stat);
    return this.showD20Roll(`🛡️ ${stat} SAVING THROW${noteSuffix}`, mod, resolved.mode, {
      rollType: 'save',
    });
  }

  /**
   * Reads the DM's `roll_type` + `stat` off this hero's sheet without throwing
   * anything. The prompt needs the modifier to show the player what they are about
   * to roll, and the roll itself needs the same number — so it is worked out once.
   */
  private resolveRollTarget(rollType: string, stat: string): RollTarget | null {
    const char = this.charState.activeCharacter();
    if (!char || !char.stats) return null;

    const normalizedType = rollType.toLowerCase().replace(/[\s-]+/g, '_');

    if (
      normalizedType === 'death' ||
      normalizedType === 'death_save' ||
      stat.toLowerCase() === 'death'
    ) {
      const dmSaveBonus = char.dm_modifiers?.saving_throws_bonus ?? 0;
      const mod = dmSaveBonus - (is2024Edition(char) ? effectiveExhaustionLevel(char) * 2 : 0);
      return {
        title: '💀 DEATH SAVING THROW',
        label: 'death saving throw',
        modifier: mod,
      };
    }

    if (normalizedType === 'concentration' || stat.toLowerCase() === 'concentration') {
      return {
        title: '🧠 CONCENTRATION SAVE',
        label: 'concentration save',
        modifier: savingThrowModifier(char, 'CON'),
      };
    }

    if (normalizedType === 'save' || normalizedType === 'saving_throw' || normalizedType === 'savingthrow') {
      return {
        title: `🛡️ ${stat} SAVING THROW`,
        label: `${stat} saving throw`,
        modifier: savingThrowModifier(char, stat),
      };
    }

    if (normalizedType === 'skill' || normalizedType === 'skill_check') {
      const skill = findSkill(this.allSkills, stat);
      // An unknown skill name falls through to a plain ability check, the same way
      // it always has — the DM may have typed a stat where a skill was expected.
      if (skill) {
        return {
          title: `🎲 ${skill.name.toUpperCase()} CHECK`,
          label: `${skill.name} check`,
          modifier: this.getSkillModifier(skill),
        };
      }
    }

    if (
      normalizedType === 'attack' ||
      normalizedType === 'attack_roll' ||
      normalizedType === 'weapon_attack' ||
      normalizedType === 'spell_attack'
    ) {
      if (normalizedType === 'spell_attack' && char.spell_attack_bonus !== undefined && char.spell_attack_bonus !== null) {
        const parsedSpell = parseInt(String(char.spell_attack_bonus).replace('+', '').trim(), 10);
        if (!Number.isNaN(parsedSpell)) {
          return {
            title: '✨ SPELL ATTACK ROLL',
            label: `${stat} attack roll`,
            modifier: parsedSpell,
          };
        }
      }
      const statUpper = (stat || '').trim().toUpperCase();
      const matchedStatKey = Object.keys(char.stats).find((k) => k.toUpperCase() === statUpper);
      const statScore = matchedStatKey ? (char.stats as unknown as Record<string, number>)[matchedStatKey] : undefined;
      const statMod = statScore !== undefined ? abilityModifier(statScore) : 0;
      const dmAtkBonus = char.dm_modifiers?.attack_bonus ?? 0;
      const exhPenalty = is2024Edition(char) ? effectiveExhaustionLevel(char) * 2 : 0;
      return {
        title: `⚔️ ${stat.toUpperCase()} ATTACK ROLL`,
        label: `${stat} attack roll`,
        modifier: statMod + dmAtkBonus - exhPenalty,
      };
    }

    if (normalizedType === 'initiative' || stat.toLowerCase() === 'initiative') {
      return {
        title: '⚔️ INITIATIVE ROLL',
        label: 'initiative roll',
        modifier: char.initiative_modifier ?? abilityCheckModifier(char, 'DEX'),
      };
    }

    return {
      title: `🎲 ${stat} CHECK`,
      label: `${stat} check`,
      modifier: abilityCheckModifier(char, stat),
    };
  }

  rollInitiative() {
    const char = this.charState.activeCharacter();
    if (!char || !char.stats) return;
    const mod = char.initiative_modifier ?? abilityCheckModifier(char, 'DEX');
    const { resolved, noteSuffix } = this.resolveEffectiveRoll(
      char,
      'initiative',
      this.rollMode,
      'Initiative',
      hasInitiativeAdvantage(char)
    );
    const roll = this.showD20Roll(`⚔️ INITIATIVE ROLL${noteSuffix}`, mod, resolved.mode, { skipBroadcast: true });
    if (char.active_campaign) {
      this.wsService.sendMessage({
        type: 'roll_result',
        payload: {
          char_name: char.char_name,
          roll_type: 'initiative',
          stat: 'DEX',
          result: {
            total: roll.total,
            expression: roll.expression,
            raw: roll.raw,
            rolls: roll.rolls,
            modifier: roll.modifier,
            mode: roll.mode,
            situational_bonus: 0
          }
        }
      });
    }
    return roll;
  }

  private executeRollRequest(
    rollType: string,
    stat: string,
    mode: RollMode,
    situationalBonus: number
  ): DiceRoll | undefined {
    const target = this.resolveRollTarget(rollType, stat);
    if (!target) return undefined;

    const char = this.charState.activeCharacter();
    const norm = rollType.toLowerCase().replace(/[\s-]+/g, '_');
    const isSave =
      norm === 'save' ||
      norm === 'saving_throw' ||
      norm === 'savingthrow' ||
      norm === 'death' ||
      norm === 'death_save' ||
      stat.toLowerCase() === 'death' ||
      norm === 'concentration' ||
      stat.toLowerCase() === 'concentration';
    const isAttack =
      norm === 'attack' ||
      norm === 'attack_roll' ||
      norm === 'weapon_attack' ||
      norm === 'spell_attack';
    const isInit = norm === 'initiative' || stat.toLowerCase() === 'initiative';
    const isAthletics = norm.includes('skill') && stat.toLowerCase() === 'athletics';
    const extraAutoAdv = (isInit && hasInitiativeAdvantage(char)) || (isAthletics && hasAthleticsAdvantage(char));
    const kind = isSave ? 'save' : isAttack ? 'attack' : isInit ? 'initiative' : 'check';
    if (kind === 'save' && isAutoFailSave(char, stat)) {
      return this.buildAutoFailSaveRoll(
        char,
        `${target.title} [AUTO-FAIL CONDITION]`,
        target.modifier + situationalBonus,
        stat,
        true
      );
    }
    const { resolved, noteSuffix } = this.resolveEffectiveRoll(char, kind, mode, stat, extraAutoAdv);

    return this.showD20Roll(`${target.title}${noteSuffix}`, target.modifier + situationalBonus, resolved.mode, {
      skipBroadcast: true,
    });
  }

  private rollForRequest(
    request: RollRequest,
    mode: RollMode,
    situationalBonus: number
  ): void {
    if (request.id && this.resolvedRollRequestIds.has(request.id)) return;

    const roll = this.executeRollRequest(request.roll_type, request.stat, mode, situationalBonus);
    if (!roll) return;

    if (request.id) {
      this.resolvedRollRequestIds.add(request.id);
    }
    this.markRollRequestResolved(request, roll, situationalBonus);
    this.submitRollRequestResult(request, roll, situationalBonus);
  }

  // --- The roll request prompt (#26) ---

  get queuedRollPromptCount(): number {
    return this.rollPromptQueue.length;
  }

  /** `Perception check` — what the open prompt is asking for, in the sheet's words. */
  get activeRollPromptLabel(): string {
    return this.activeRollPromptTarget?.label ?? '';
  }

  get activeRollPromptModifier(): number {
    return this.activeRollPromptTarget?.modifier ?? 0;
  }

  private get activeRollPromptTarget(): RollTarget | null {
    const request = this.activeRollPrompt;
    return request ? this.resolveRollTarget(request.roll_type, request.stat) : null;
  }

  get activeRollPromptAutoFailReason(): string | null {
    const request = this.activeRollPrompt;
    const char = this.charState.activeCharacter();
    if (!request || !char) return null;
    const norm = request.roll_type.toLowerCase().replace(/[\s-]+/g, '_');
    const isSave = norm === 'save' || norm === 'saving_throw' || norm === 'savingthrow';
    if (isSave && isAutoFailSave(char, request.stat)) {
      return this.getConditionAutoFailReason(char);
    }
    return null;
  }

  /**
   * The one gate every incoming request passes through. Catch-up replays the whole
   * thread on each reconnect, so this is what stops a flaky socket from asking the
   * same question five times.
   */
  private enqueueRollPrompt(request: RollRequest): void {
    const promptable = shouldPrompt(request, {
      answeredIds: this.resolvedRollRequestIds,
      queued: this.rollPromptQueue,
      active: this.activeRollPrompt,
    });
    if (!promptable) return;

    if (this.activeRollPrompt) {
      this.rollPromptQueue = [...this.rollPromptQueue, request];
      this.rollToast.showMessage(
        '🎲 ANOTHER ROLL QUEUED',
        `The DM also wants a ${request.roll_type} (${request.stat}). You will be asked next.`
      );
      return;
    }

    this.startRollPrompt(request);
  }

  /**
   * The inbox's own Roll button. Unlike `enqueueRollPrompt` this deliberately
   * ignores the request's status, so a roll the player let lapse can still be
   * answered — missing one is a slip, not a locked door.
   */
  openRollPrompt(request: RollRequest): void {
    if (request.id && this.resolvedRollRequestIds.has(request.id)) return;
    if (this.activeRollPrompt?.id === request.id) return;

    if (this.activeRollPrompt) {
      // Never swap the question out from under a player mid-decision.
      if (!this.rollPromptQueue.some((queued) => queued.id === request.id)) {
        this.rollPromptQueue = [...this.rollPromptQueue, request];
      }
      return;
    }

    this.rollPromptQueue = this.rollPromptQueue.filter((queued) => queued.id !== request.id);
    this.startRollPrompt(request);
  }

  confirmRollPrompt(): void {
    const request = this.activeRollPrompt;
    if (!request) return;

    const activeChar = this.charState.activeCharacter();
    const normReq = request.roll_type.toLowerCase().replace(/[\s-]+/g, '_');
    const isSaveReq = normReq === 'save' || normReq === 'saving_throw' || normReq === 'savingthrow';
    if (isSaveReq && isAutoFailSave(activeChar, request.stat)) {
      this.rollForRequest(request, this.promptRollMode, this.promptSituationalBonus);
    } else if (this.promptManualRoll !== null && this.promptManualRoll !== undefined && `${this.promptManualRoll}`.trim() !== '') {
      const raw = Math.max(1, Math.min(20, Number(this.promptManualRoll)));
      const target = this.resolveRollTarget(request.roll_type, request.stat);
      const modifier = (target ? target.modifier : 0) + this.promptSituationalBonus;
      const total = raw + modifier;
      const roll: DiceRoll = {
        total,
        expression: `1d20 (${raw}) ${modifier >= 0 ? '+' + modifier : modifier}`,
        raw,
        rolls: [raw],
        sides: 20,
        numDice: 1,
        modifier,
        mode: this.promptRollMode,
        isNat20: raw === 20,
        isNat1: raw === 1,
      };
      if (request.id) {
        this.resolvedRollRequestIds.add(request.id);
      }
      this.markRollRequestResolved(request, roll, this.promptSituationalBonus);
      this.submitRollRequestResult(request, roll, this.promptSituationalBonus);
      this.rollToast.showMessage('🎲 PHYSICAL ROLL RECORDED', `Entered ${raw} for ${target ? target.label : request.stat} (Total: ${total}).`);
    } else {
      this.rollForRequest(request, this.promptRollMode, this.promptSituationalBonus);
    }
    this.promptManualRoll = null;
    this.finishRollPrompt();
  }

  /** The Skip button, a dismissed dialog, and the countdown reaching zero all land here. */
  dismissRollPrompt(): void {
    const request = this.activeRollPrompt;
    if (!request) return;

    this.markRollRequestMissed(request);
    this.finishRollPrompt();
  }

  /**
   * `forge-modal` emits `openChange(false)` for a programmatic close too, so this
   * only counts as a dismissal while a prompt is genuinely still open — otherwise
   * confirming a roll would immediately mark the request it just answered as missed.
   */
  onRollPromptOpenChange(open: boolean): void {
    if (!open && this.activeRollPrompt) {
      this.dismissRollPrompt();
    }
  }

  private startRollPrompt(request: RollRequest): void {
    this.activeRollPrompt = request;
    // Every request starts from a clean slate: advantage on the last roll says
    // nothing about this one.
    this.promptRollMode = 'normal';
    this.promptSituationalBonus = 0;
    this.promptManualRoll = null;
    this.promptSecondsRemaining = ROLL_PROMPT_TIMEOUT_SECONDS;
    this.startPromptCountdown();
  }

  private finishRollPrompt(): void {
    this.clearPromptCountdown();
    this.activeRollPrompt = null;

    const [next, ...rest] = this.rollPromptQueue;
    if (!next) return;

    this.rollPromptQueue = rest;
    this.startRollPrompt(next);
  }

  private startPromptCountdown(): void {
    this.clearPromptCountdown();
    this.promptTimer = setInterval(() => {
      this.promptSecondsRemaining -= 1;
      if (this.promptSecondsRemaining > 0) return;

      const request = this.activeRollPrompt;
      this.dismissRollPrompt();
      if (request) {
        this.rollToast.showMessage(
          '⌛ ROLL MISSED',
          `You did not answer the DM's ${request.roll_type} (${request.stat}) in time. You can still roll it from the inbox.`
        );
      }
    }, 1000);
  }

  private clearPromptCountdown(): void {
    if (this.promptTimer === null) return;
    clearInterval(this.promptTimer);
    this.promptTimer = null;
  }

  /** Leaving the campaign takes its unanswered questions with it. */
  private clearRollPrompts(): void {
    this.clearPromptCountdown();
    this.activeRollPrompt = null;
    this.rollPromptQueue = [];
    this.promptSecondsRemaining = 0;
  }

  toggleWhisperInbox(): void {
    this.showWhisperInbox.set(!this.showWhisperInbox());
    if (this.showWhisperInbox()) {
      this.unreadMessages = 0;
      this.unreadWhisperCount.set(0);
      this.latestUnreadWhisper.set(null);
      this.pendingFeedScroll = true;
    }
  }

  closeWhisperInbox(): void {
    this.showWhisperInbox.set(false);
  }

  formatWhisperTime(timestamp?: string): string {
    if (!timestamp) return 'Just now';

    const normalized = timestamp.includes('T')
      ? timestamp
      : `${timestamp.replace(' ', 'T')}Z`;
    const date = new Date(normalized);

    if (Number.isNaN(date.getTime())) {
      return timestamp;
    }

    return new Intl.DateTimeFormat('el-GR', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  }

  formatRollRequestTime(timestamp?: string): string {
    return this.formatWhisperTime(timestamp);
  }

  formatRollLogTime(timestamp?: string): string {
    return this.formatWhisperTime(timestamp);
  }

  /**
   * `isCatchUp` is the reconnect case: the thread is merged rather than replaced,
   * so whatever the DM sent while the socket was down still lands as unread
   * instead of quietly filling in.
   */
  private loadCampaignMessageHistory(
    campaignName: string,
    charSnapshot: CharacterSchema,
    isCatchUp = false
  ): void {
    const charKey = charSnapshot.char_id || charSnapshot.char_name;
    const key = `${campaignName}::${charKey}`;
    if (!isCatchUp) {
      if (this.loadedCampaignMessageKey === key) return;
    }

    this.http
      .get<CampaignMessages>(campaignUrl(campaignName, 'messages'))
      .subscribe({
        next: (messages) => {
          const char = this.charState.activeCharacter();
          const currentCharKey = char?.char_id || char?.char_name;
          if (char?.active_campaign !== campaignName || currentCharKey !== charKey) return;
          if (!isCatchUp) {
            this.loadedCampaignMessageKey = key;
          }

          const whispers = (messages.whispers || []).filter((whisper) =>
            this.isWhisperForCharacter(whisper, char)
          );
          const requests = (messages.roll_requests || []).filter((request) =>
            this.isRollRequestForCharacter(request, char)
          );
          const rollLogs = messages.roll_logs || [];

          if (!isCatchUp) {
            this.whisperHistory = whispers.sort(
              (a, b) => this.whisperSortValue(a) - this.whisperSortValue(b)
            );
            this.rollRequestHistory = requests.sort(
              (a, b) => this.timestampSortValue(a.created_at) - this.timestampSortValue(b.created_at)
            );
            this.rollLogHistory = [...rollLogs].sort(
              (a, b) => this.timestampSortValue(a.created_at) - this.timestampSortValue(b.created_at)
            );
            this.unreadMessages = 0;
            this.rebuildInboxFeed();

            for (const req of this.rollRequestHistory) {
              if (req.status === 'pending') {
                this.enqueueRollPrompt(req);
              }
            }
            return;
          }

          for (const whisper of whispers) {
            this.addWhisper(whisper, !this.isOwnWhisper(whisper));
          }
          for (const request of requests) {
            this.mergeRollRequestFromHistory(request);
          }
          if (rollLogs.length > 0) {
            const seenIds = new Set(
              this.rollLogHistory.map((item) => item.id).filter(Boolean)
            );
            const incoming = rollLogs.filter((item) => !item.id || !seenIds.has(item.id));
            if (incoming.length > 0) {
              this.rollLogHistory = [...this.rollLogHistory, ...incoming].sort(
                (a, b) => this.timestampSortValue(a.created_at) - this.timestampSortValue(b.created_at)
              );
              this.rebuildInboxFeed();
            }
          }
        },
        error: () => {
          if (isCatchUp) return;
          this.whisperHistory = [];
          this.rollRequestHistory = [];
          this.rollLogHistory = [];
          this.rebuildInboxFeed();
        },
      });
  }

  /** A request we never saw is news; one we already have just updates in place. */
  private mergeRollRequestFromHistory(request: RollRequest): void {
    const existing = request.id
      ? this.rollRequestHistory.find((item) => item.id === request.id)
      : undefined;

    if (!existing) {
      this.addRollRequest(request, true);
      // Asked while offline. It goes in the queue to be answered deliberately —
      // rolling it here would decide the player's advantage for them, on a roll
      // they have not even read yet (#26).
      this.enqueueRollPrompt(request);
      return;
    }

    if (existing.status !== request.status || existing.result !== request.result) {
      this.rollRequestHistory = this.rollRequestHistory.map((item) =>
        item.id === request.id ? request : item
      );
      this.rebuildInboxFeed();
    }

    // The DM moved on — superseding a request cancels it server-side. A prompt still
    // waiting on it is a question about a moment that has passed.
    this.rollPromptQueue = dropStalePrompts(this.rollPromptQueue, request);
    if (this.activeRollPrompt?.id === request.id && !isAwaitingPlayer(request)) {
      this.finishRollPrompt();
    }
  }

  /** Answers the DM in the same thread the whisper arrived on. */
  sendWhisperReply(): void {
    const char = this.charState.activeCharacter();
    const message = this.whisperReply.trim();
    if (!char?.active_campaign || !message || this.isSendingWhisperReply) return;

    this.isSendingWhisperReply = true;
    this.http
      .post<{ whisper: Whisper }>(campaignUrl(char.active_campaign, 'whisper'), {
        sender: char.char_name,
        sender_character_id: char.char_id,
        recipient: 'DM',
        message,
      })
      .subscribe({
        next: (res) => {
          this.isSendingWhisperReply = false;
          this.whisperReply = '';
          // Thread it straight away rather than waiting on the socket echo, which
          // never arrives if the connection happens to be down.
          if (res?.whisper) {
            this.addWhisper(res.whisper, false);
          }
        },
        error: () => {
          this.isSendingWhisperReply = false;
          this.rollToast.showMessage(
            '⚠️ REPLY NOT SENT',
            'Your whisper did not reach the DM — try again.'
          );
        },
      });
  }

  private isViewingMobileWhisperChat(): boolean {
    return (
      this.isCompanionMode() &&
      this.mobileActiveTab() === 'table' &&
      this.mobileTableSubTab() === 'chat'
    );
  }

  private addWhisper(whisper: Whisper, markUnread: boolean): void {
    if (whisper.id && this.whisperHistory.some((item) => item.id === whisper.id)) return;

    this.whisperHistory = [...this.whisperHistory, whisper].sort(
      (a, b) => this.whisperSortValue(a) - this.whisperSortValue(b)
    );
    this.rebuildInboxFeed();

    const inboxVisible = this.showWhisperInbox() || this.isViewingMobileWhisperChat();
    if (markUnread && !inboxVisible) {
      this.unreadMessages += 1;
      if (this.isCompanionMode()) {
        this.unreadWhisperCount.update((c) => c + 1);
        this.latestUnreadWhisper.set(whisper);
      }
    }
  }

  private addRollLog(rollLog: CampaignRollLog): void {
    if (rollLog.id && this.rollLogHistory.some((item) => item.id === rollLog.id)) return;

    this.rollLogHistory = [...this.rollLogHistory, rollLog].sort(
      (a, b) => this.timestampSortValue(a.created_at) - this.timestampSortValue(b.created_at)
    );
    this.rebuildInboxFeed();
  }

  private broadcastRollEvent(event: ActiveRollEvent): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || event.skipBroadcast) return;

    const isD20Roll =
      !event.damageParts?.length &&
      (event.sides === 20 ||
        (event.diceSides?.length === 1 && event.diceSides[0] === 20) ||
        (!event.sides && event.expression.toLowerCase().includes('d20')));
    const rolls = event.rolls && event.rolls.length ? event.rolls : [event.raw];
    const isCrit = Boolean(
      event.isNat20 ||
        event.isCritHit ||
        (isD20Roll && (event.raw === 20 || event.title.includes('CRITICAL')))
    );
    const isFumble = Boolean(event.isNat1 || (isD20Roll && event.raw === 1));

    this.publishSheetRoll({
      charName: char.char_name,
      rollLabel: event.title,
      rollType: event.rollType ?? 'custom',
      formula: event.expression,
      naturalRoll: isD20Roll ? event.raw : null,
      rolls,
      modifier: event.modifier,
      total: event.total,
      mode: event.mode ?? 'normal',
      isCrit,
      isFumble,
    });
  }

  private publishSheetRoll(params: {
    charName: string;
    rollLabel: string;
    rollType: SheetRollCategory;
    formula: string;
    naturalRoll: number | null;
    rolls: number[];
    modifier: number;
    total: number;
    mode: RollMode;
    isCrit: boolean;
    isFumble: boolean;
  }): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign) return;

    this.http
      .post<{ roll: CampaignRollLog }>(campaignUrl(char.active_campaign, 'rolls'), {
        char_id: char.char_id,
        char_name: params.charName,
        roll_label: params.rollLabel,
        roll_type: params.rollType,
        formula: params.formula,
        natural_roll: params.naturalRoll,
        rolls: params.rolls,
        modifier: params.modifier,
        total: params.total,
        mode: params.mode,
        is_crit: params.isCrit,
        is_fumble: params.isFumble,
        visibility: this.rollVisibility(),
        dnd_edition: char.dnd_edition || this.charState.dndEdition(),
      })
      .subscribe({
        next: (res) => {
          this.rollSyncWarning.set(null);
          if (res?.roll) {
            this.addRollLog(res.roll);
          }
        },
        error: () => {
          this.rollSyncWarning.set(
            'Roll completed locally, but failed to sync to the campaign roll log.'
          );
        },
      });
  }

  private addRollRequest(request: RollRequest, markUnread: boolean): void {
    if (request.id && this.rollRequestHistory.some((item) => item.id === request.id)) return;

    this.rollRequestHistory = [...this.rollRequestHistory, request].sort(
      (a, b) => this.timestampSortValue(a.created_at) - this.timestampSortValue(b.created_at)
    );
    this.rebuildInboxFeed();

    const inboxVisible = this.showWhisperInbox() || this.isViewingMobileWhisperChat();
    if (markUnread && !inboxVisible) {
      this.unreadMessages += 1;
    }
  }

  private markRollRequestResolved(
    request: RollRequest,
    roll: DiceRoll,
    situationalBonus: number
  ): void {
    if (!request.id) return;

    this.rollRequestHistory = this.rollRequestHistory.map((item) =>
      item.id === request.id
        ? {
            ...item,
            status: 'resolved',
            result: {
              total: roll.total,
              expression: roll.expression,
              raw: roll.raw,
              rolls: roll.rolls,
              modifier: roll.modifier,
              mode: roll.mode,
              situational_bonus: situationalBonus,
            },
          }
        : item
    );
    this.rebuildInboxFeed();
  }

  /**
   * The DM is told how the roll was made, not just what it came to: a 24 on
   * advantage and a 24 on a straight d20 are different facts at the table.
   */
  private submitRollRequestResult(
    request: RollRequest,
    roll: DiceRoll,
    situationalBonus: number
  ): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || !request.id) return;

    this.http
      .post(campaignUrl(char.active_campaign, `roll-request/${request.id}/result`), {
        total: roll.total,
        expression: roll.expression,
        raw: roll.raw,
        rolls: roll.rolls,
        modifier: roll.modifier,
        // `roll.mode` is the mode the dice service actually applied, which is not
        // always the one asked for — advantage is meaningless on anything but a d20.
        mode: roll.mode,
        situational_bonus: situationalBonus,
      })
      .subscribe({
        error: () =>
          this.rollToast.showMessage(
            '⚠️ ROLL RESULT NOT SENT',
            'The roll completed locally, but the DM did not receive the result.'
          ),
      });
  }

  /** Local status first, then the DM's board — the player should not wait on a POST. */
  private markRollRequestMissed(request: RollRequest): void {
    if (!request.id) return;

    this.rollRequestHistory = this.rollRequestHistory.map((item) =>
      item.id === request.id ? { ...item, status: 'missed' } : item
    );
    this.rebuildInboxFeed();

    const char = this.charState.activeCharacter();
    if (!char?.active_campaign) return;

    this.http
      .post(campaignUrl(char.active_campaign, `roll-request/${request.id}/miss`), {})
      // Deliberately quiet: the player already knows they skipped it, and a failure
      // toast about a roll they chose not to make is noise. The cost of a lost POST
      // is that the DM's board keeps showing "waiting", which is what it showed
      // before this feature existed.
      .subscribe({ error: () => undefined });
  }

  /** Both sides of this hero's thread with the DM, plus table-wide announcements. */
  private isWhisperForCharacter(whisper: Whisper | undefined, char: CharacterSchema): boolean {
    if (!whisper) return false;
    if (whisper.recipient === 'All') return true;
    if (whisper.sender_character_id || whisper.recipient_character_id) {
      return (
        !!char.char_id &&
        (whisper.recipient_character_id === char.char_id ||
          whisper.sender_character_id === char.char_id)
      );
    }
    return whisper.recipient === char.char_name || whisper.sender === char.char_name;
  }

  isOwnWhisper(whisper: Whisper): boolean {
    const active = this.charState.activeCharacter();
    if (!active) return false;
    if (whisper.sender_character_id && active.char_id) {
      return whisper.sender_character_id === active.char_id;
    }
    return whisper.sender === active.char_name;
  }

  isOwnRollLog(roll: CampaignRollLog): boolean {
    const active = this.charState.activeCharacter();
    if (!active) return false;
    if (roll.char_id && active.char_id) {
      return roll.char_id === active.char_id;
    }
    return roll.char_name === active.char_name;
  }

  private findOtherOwnedCampaignCharacter(
    campaignName: string,
    activeChar: CharacterSchema,
    targetCharId?: string | null
  ): CharacterSchema | undefined {
    if (!targetCharId) return undefined;
    return this.charState.characters().find(
      (candidate) =>
        candidate.active_campaign === campaignName &&
        candidate.char_id === targetCharId &&
        candidate.char_id !== activeChar.char_id
    );
  }

  private whisperSortValue(whisper: Whisper): number {
    return this.timestampSortValue(whisper.timestamp);
  }

  private timestampSortValue(timestamp?: string): number {
    if (!timestamp) return 0;
    const normalized = timestamp.includes('T')
      ? timestamp
      : `${timestamp.replace(' ', 'T')}Z`;
    const value = new Date(normalized).getTime();
    return Number.isNaN(value) ? 0 : value;
  }

  private isRollRequestForCharacter(request: RollRequest | undefined, char: CharacterSchema): boolean {
    if (!request) return false;
    if (request.target_char_id) {
      return !!char.char_id && request.target_char_id === char.char_id;
    }
    const raw = (request.char_filename || '').replace(/\.json$/i, '');
    const charId = char.char_id || '';
    const matchesFilename =
      !!charId &&
      !!raw &&
      (raw === charId || raw.endsWith(`_${charId}`) || raw.split('_').pop() === charId);
    return matchesFilename || request.char_name === char.char_name;
  }

  joinCampaign() {
    const char = this.charState.activeCharacter();
    const code = this.joinInviteCode.trim();
    if (!char || !code) return;

    this.http.post<any>(`${environment.apiBaseUrl}/campaigns/join`, {
      invite_code: code,
      char_filename: `${char.char_name.toLowerCase().replace(/\s+/g, '_')}_${char.char_id}.json`,
      character_id: char.char_id
    }).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        this.showJoinModal.set(false);
        // The backend already updated the character's active_campaign.
        // We just need to reload from the server to get the fresh state (and correct version number).
        this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
        this.loadedCampaignMessageKey = null;
        this.mobileTableSubTab.set('chat');
        this.rollToast.showMessage('🏰 CAMPAIGN JOINED', `Joined campaign "${res.campaign_name}" successfully!`);
      },
      error: (err) => this.rollToast.showMessage('⚠️ JOIN FAILED', err.error?.detail || 'Failed to join campaign.')
    });
  }

  onSelectCharacter(charId: string) {
    if (!charId) return;
    const success = this.charState.selectCharacter(charId);
    if (!success) {
      this.rollToast.showMessage('⚠️ EDITION MISMATCH', 'You can only select characters matching the active edition mode!');
    } else {
      this.wildShapeBeasts.set([]);
      this.bestiaryCreatures.set([]);
    }
  }

  openConditionsModal() {
    this.showConditionsModal.set(true);
  }

  saveConditions(data: { conditions: string[], concentratingOn: string }) {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const nextBase: CharacterSchema = {
      ...char,
      base_speed: char.base_speed ?? char.speed,
      conditions: data.conditions,
      concentrating_on: data.concentratingOn
    };
    // Optimistically reflect condition speed lock / restoration immediately before PUT responds
    nextBase.speed = effectiveSpeed(nextBase);
    this.charState.activeCharacter.set(nextBase);
    this.enqueueDebouncedSave(nextBase);
    this.showConditionsModal.set(false);
  }

  /** Quick ✕ on a condition chip: same save path as the conditions dialog. */
  removeCondition(condition: string) {
    const char = this.charState.activeCharacter();
    if (!char) return;
    this.saveConditions({
      conditions: (char.conditions || []).filter((c) => c !== condition),
      concentratingOn: char.concentrating_on || '',
    });
  }

  endConcentration() {
    const char = this.charState.activeCharacter();
    if (!char) return;
    this.saveConditions({ conditions: char.conditions || [], concentratingOn: '' });
  }

  onCombatAction(action: 'Dodge' | 'Dash' | 'Disengage' | 'Help') {
    const char = this.charState.activeCharacter();
    if (char && isIncapacitated(char)) {
      this.rollToast.showMessage('⚠️ INCAPACITATED', `You cannot take the ${action} action while incapacitated.`);
      return;
    }
    const descriptions: Record<string, string> = {
      Dodge: 'Until the start of your next turn, attacks against you have disadvantage if you can see the attacker, and you make DEX saves with advantage.',
      Dash: 'You gain extra movement equal to your speed for the current turn.',
      Disengage: 'Your movement does not provoke opportunity attacks for the rest of the turn.',
      Help: 'You feint, distract the target, or help an ally, giving them advantage on their next ability check or attack roll.'
    };
    this.rollToast.showMessage(`⚔️ ACTION: ${action.toUpperCase()}`, descriptions[action] || `Took the ${action} action.`);
  }

  onUpdateHeroStatus(patch: { inspiration?: boolean; exhaustion_level?: number }): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    let updated: CharacterSchema = { ...char };
    if (patch.inspiration !== undefined) {
      updated.inspiration = patch.inspiration;
    }
    if (patch.exhaustion_level !== undefined && !char.active_campaign?.trim()) {
      updated = this.applyExhaustionDelta(updated, patch.exhaustion_level);
    }
    this.charState.activeCharacter.set(updated);
    this.queueCharSave();
  }

  openEditModal() {
    const char = this.charState.activeCharacter();
    if (char) {
      this.editDraftChar = JSON.parse(JSON.stringify(char));
      this.showEditModal.set(true);
    }
  }

  saveEditModal() {
    if (this.editDraftChar) {
      const backupChar = this.charState.activeCharacter();
      const backupCopy = backupChar ? JSON.parse(JSON.stringify(backupChar)) : null;
      const draftCopy = JSON.parse(JSON.stringify(this.editDraftChar));

      // Clear cached derived skill/save tables so modified stats/level/class recompute immediately
      delete draftCopy.skills;
      delete draftCopy.saving_throw_values;

      this.charState.activeCharacter.set(draftCopy);
      this.showEditModal.set(false);
      this.editDraftChar = null;

      this.saveCurrentChar(true, (_err) => {
        if (backupCopy) {
          this.charState.activeCharacter.set(backupCopy);
        }
        this.editDraftChar = draftCopy;
        this.showEditModal.set(true);
      });
    }
  }

  openImportModal(): void {
    this.importError.set(null);
    this.importWarnings.set([]);
    this.showImportModal.set(true);
  }

  closeImportModal(): void {
    this.showImportModal.set(false);
    this.importResetSeq.update((n) => n + 1);
  }

  onImportPdf(file: File): void {
    this.runImport(this.importer.importPdf(file), '');
  }

  onImportPhotos(payload: PhotoImportPayload): void {
    this.runImport(this.importer.importPhotos(payload.files, payload.edition), 'Paper Photo');
  }

  onImportDndBeyond(urlOrId: string): void {
    this.runImport(this.importer.importDndBeyond(urlOrId), 'D&D Beyond');
  }

  onImportFoundry(file: File): void {
    this.runImport(this.importer.importFoundry(file), 'Foundry VTT');
  }

  /** Saves the import as a new hero (never over an existing one) and makes it active. */
  private runImport(request: Observable<ImportedCharacter>, sourceName: string): void {
    this.isImporting.set(true);
    this.importError.set(null);
    this.importWarnings.set([]);

    request.pipe(finalize(() => this.isImporting.set(false)), takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        this.importResetSeq.update((n) => n + 1);
        if (res.warnings && res.warnings.length > 0) {
          this.importWarnings.set(res.warnings);
        } else {
          this.closeImportModal();
        }
        const from = sourceName ? ` from ${sourceName}` : '';
        this.rollToast.showMessage('CHARACTER IMPORTED', `Successfully imported ${res.char_name || 'hero'}${from}.`);
      },
      error: (err) => {
        this.importError.set(err?.error?.detail || `Failed to import character${sourceName ? ' from ' + sourceName : ''}.`);
      },
    });
  }

  async reportWhisper(whisper: Whisper): Promise<void> {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || !whisper.id) return;
    const reason = await this.confirmDialog.askPrompt({
      title: 'Report Message',
      message: 'Describe why this table message should be reviewed by moderators.',
      promptLabel: 'Reason',
      promptPlaceholder: 'Enter report reason...',
      confirmLabel: 'Submit Report',
      tone: 'danger',
    });
    if (!reason) return;

    this.http.post<{ success: boolean; message: string }>(
      campaignUrl(char.active_campaign, `whispers/${encodeURIComponent(whisper.id)}/report`),
      { reason }
    ).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.whisperHistory = this.whisperHistory.map((w) =>
          w.id === whisper.id ? { ...w, has_open_report: true } : w
        );
        this.rebuildInboxFeed();
        this.rollToast.showMessage('REPORT SUBMITTED', 'Whisper has been reported to moderators.');
      },
      error: (err) => {
        const detail = err.error?.detail || 'Failed to submit report.';
        this.rollToast.showMessage('REPORT FAILED', detail);
      }
    });
  }

  toggleEditMode() {
    this.editMode.set(!this.editMode());
    if (!this.editMode()) {
      this.saveCurrentChar(true);
    }
  }

  async onDeleteHero() {
    const char = this.charState.activeCharacter();
    if (!char || !char.char_id) return;

    const confirmed = await this.confirmDialog.ask({
      title: `Delete ${char.char_name}?`,
      message: `${char.char_name} will be permanently deleted from your vault. This cannot be undone.`,
      confirmLabel: 'Delete hero',
      tone: 'danger',
    });
    if (confirmed) {
      this.charState.deleteCharacter(char.char_id).subscribe({
        next: () => {
          this.rollToast.showMessage('🗑️ HERO DELETED', `${char.char_name} has been permanently deleted.`);
        },
        error: (err) => {
          console.error('Failed to delete character', err);
          this.rollToast.showMessage('❌ ERROR', 'Failed to delete character.');
        }
      });
    }
  }

  onMobileHeroPatch(patch: Partial<CharacterSchema>): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const updated: CharacterSchema = { ...char, ...patch };
    if (typeof patch.speed === 'number') {
      updated.base_speed = patch.speed;
      updated.speed = effectiveSpeed({ ...updated, base_speed: patch.speed, speed: undefined });
    }
    this.charState.activeCharacter.set(updated);
    this.queueCharSave();
  }

  saveCurrentChar(showToast = false, onError?: (err: any) => void) {
    const char = this.charState.activeCharacter();
    if (!char) return;

    const copy = this.cloneChar(char);
    this.localSaveVersion++;
    this.charState.activeCharacter.set(copy);

    if (!this.isInVault(copy)) {
      this.createInVault(copy, showToast, '💾 HERO FORGED');
      return;
    }

    this.immediateSave$.next({
      char: copy,
      version: this.localSaveVersion,
      showToast,
      onError,
    });
  }

  /**
   * The weapon editor emits on every keystroke; route those writes through the
   * debounced save so only the settled value reaches the server.
   */
  queueCharSave() {
    const char = this.charState.activeCharacter();
    if (!char) return;
    if (!this.isInVault(char)) {
      this.saveCurrentChar();
      return;
    }
    const copy = this.cloneChar(char);
    this.charState.activeCharacter.set(copy);
    this.enqueueDebouncedSave(copy);
  }

  private cloneChar(char: CharacterSchema): CharacterSchema {
    return JSON.parse(JSON.stringify(char));
  }

  private enqueueDebouncedSave(char: CharacterSchema): void {
    if (!this.isInVault(char)) return;
    this.localSaveVersion++;
    this.hpSave$.next({ char: this.cloneChar(char), version: this.localSaveVersion });
  }

  private knownVersion(char: CharacterSchema): number {
    return Math.max(char.version ?? 0, this.serverVersions.get(char.char_id!) ?? 0);
  }

  private rememberVersion(saved: CharacterSchema) {
    if (saved?.char_id && typeof saved.version === 'number') {
      this.serverVersions.set(saved.char_id, Math.max(saved.version, this.serverVersions.get(saved.char_id) ?? 0));
    }
  }

  private reportSaveFailure(char: CharacterSchema, err: any) {
    if (err?.status === 409) {
      this.rollToast.showMessage(
        '⚠️ SHEET CHANGED ELSEWHERE',
        `${char.char_name} was updated somewhere else (e.g. by your DM). Reload to get the latest sheet — your last change was not saved.`
      );
    } else {
      this.rollToast.showMessage(
        '⚠️ SAVE FAILED',
        `Could not save ${char.char_name}. Your changes are still on screen — try again.`
      );
    }
  }

  /** A hero without an id, or the built-in fallback, has no vault record yet. */
  private isInVault(char: CharacterSchema): boolean {
    return !!char.char_id && char.char_id !== 'default_paladin';
  }

  private createInVault(char: CharacterSchema, showToast: boolean, title: string) {
    this.charState.saveCharacter(char).subscribe({
      next: () => {
        if (showToast) {
          this.rollToast.showMessage(title, `Saved ${char.char_name} to vault.`);
        }
      },
      error: () =>
        this.rollToast.showMessage('⚠️ SAVE FAILED', `Could not save ${char.char_name} to vault.`)
    });
  }

  // --- In-Person Companion & Turn Methods (#170, #175) ---
  get isMyTurn(): boolean {
    const char = this.charState.activeCharacter();
    if (!char || !this.encounterState?.combatants?.length) return false;
    const active = this.encounterState.combatants.find(
      (c: any) => c.id === this.encounterState.activeCombatantId
    );
    return active ? (active.name || '').toLowerCase() === (char.char_name || '').toLowerCase() : false;
  }

  get isOnDeck(): boolean {
    const char = this.charState.activeCharacter();
    if (!char || !this.encounterState?.combatants?.length || this.isMyTurn) return false;
    const combatants = this.encounterState.combatants;
    const activeIdx = combatants.findIndex((c: any) => c.id === this.encounterState.activeCombatantId);
    if (activeIdx < 0) return false;
    const nextIdx = (activeIdx + 1) % combatants.length;
    const next = combatants[nextIdx];
    return next ? (next.name || '').toLowerCase() === (char.char_name || '').toLowerCase() : false;
  }

  toggleCompanionMode() {
    this.haptics.lightTap();
    if (this.companionModeOverride() === null) {
      this.companionModeOverride.set(!this.isMobileViewport());
    } else {
      this.companionModeOverride.set(!this.companionModeOverride());
    }
  }

  private clearMobileUnreadWhispers(): void {
    this.unreadMessages = 0;
    this.unreadWhisperCount.set(0);
    this.latestUnreadWhisper.set(null);
    this.pendingFeedScroll = true;
  }

  selectMobileTab(tab: 'hero' | 'combat' | 'skills' | 'spells' | 'table') {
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
        this.clearMobileUnreadWhispers();
      }
    }
  }

  selectMobileTableSubTab(subTab: 'chat' | 'chronicle' | 'lore'): void {
    this.mobileTableSubTab.set(subTab);
    if (subTab === 'chat') {
      this.clearMobileUnreadWhispers();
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
    this.clearMobileUnreadWhispers();
  }

  dismissMobileWhisperBanner(event?: Event): void {
    event?.stopPropagation();
    this.latestUnreadWhisper.set(null);
    this.unreadWhisperCount.set(0);
  }

  get filteredMobileInboxFeed(): InboxEntry[] {
    const filter = this.mobileTableFeedFilter();
    if (filter === 'all') return this.inboxFeed;
    if (filter === 'whispers') {
      return this.inboxFeed.filter((e) => e.kind === 'whisper');
    }
    return this.inboxFeed.filter((e) => e.kind === 'campaign_roll' || e.kind === 'roll');
  }

  senderInitials(name?: string): string {
    const clean = (name || '').trim();
    if (!clean) return '?';
    if (clean.toLowerCase() === 'dm' || clean.toLowerCase() === 'dungeon master') return 'DM';
    const parts = clean.split(/\s+/);
    if (parts.length >= 2) {
      return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
    }
    return clean.slice(0, 2).toUpperCase();
  }

  setRollMode(mode: RollMode): void {
    this.haptics.lightTap();
    this.rollMode = mode;
  }

  toggleMobileInspiration(): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    this.haptics.lightTap();
    this.onUpdateHeroStatus({ inspiration: !char.inspiration });
  }

  getInitiativeModString(char: CharacterSchema | null | undefined): string {
    if (!char) return '+0';
    const mod = char.initiative_modifier ?? abilityCheckModifier(char, 'DEX');
    return formatModifier(mod);
  }

  hasHeroInitiativeAdvantage(char: CharacterSchema | null | undefined): boolean {
    return hasInitiativeAdvantage(char) || hasConditionAdvantage(char, 'initiative');
  }

  getPassiveInvestigation(char: CharacterSchema | null | undefined): number {
    return passiveInvestigationOf(char);
  }

  getPassiveInsight(char: CharacterSchema | null | undefined): number {
    return passiveInsightOf(char);
  }

  canMobileShortRest(char: CharacterSchema | null | undefined): boolean {
    if (!char || this.isHeroDeceased(char)) return false;
    return !char.active_campaign || !!char.dm_short_rest_unlocked;
  }

  canMobileLongRest(char: CharacterSchema | null | undefined): boolean {
    if (!char || this.isHeroDeceased(char)) return false;
    return !char.active_campaign || !!char.dm_long_rest_unlocked;
  }

  canMobileLevelUp(char: CharacterSchema | null | undefined): boolean {
    if (!char || char.char_level >= 20 || this.isHeroDeceased(char)) return false;
    return !char.active_campaign || !!char.dm_level_up_unlocked;
  }

  dmModifiersPartsOf(char: CharacterSchema | null | undefined): string[] {
    return describeDmModifiers(char?.dm_modifiers);
  }

  adjustMobileExhaustion(delta: number): void {
    const char = this.charState.activeCharacter();
    if (!char || char.active_campaign?.trim()) return;
    const current = char.exhaustion_level ?? 0;
    const next = Math.max(0, Math.min(6, current + delta));
    if (next !== current) {
      this.onUpdateHeroStatus({ exhaustion_level: next });
    }
  }

  applyDamage(amount: number) {
    const char = this.charState.activeCharacter();
    if (!char || amount <= 0) return;
    this.haptics.damageTaken();

    if (char.wild_shape?.active) {
      const wsResult = applyWildShapeDamage(char, amount);
      this.charState.activeCharacter.set(wsResult.char);
      this.enqueueDebouncedSave(wsResult.char);
      if (wsResult.reverted) {
        const heroHpAfter = wsResult.char.hp_current ?? wsResult.char.hp_max;
        const msg =
          wsResult.excessCarriedOver > 0
            ? `Beast form dropped to 0 HP — ${wsResult.excessCarriedOver} excess damage carried over to hero.`
            : heroHpAfter <= 0
              ? 'Returned to normal form at 0 HP.'
              : 'Beast form dropped to 0 HP — reverted to normal form.';
        this.rollToast.showMessage('🐻 WILD SHAPE REVERTED', msg);
      }
      if (char.concentrating_on && amount > 0) {
        const dc = Math.max(10, Math.floor(amount / 2));
        this.concentrationDc.set(dc);
        this.showConcentrationPrompt.set(true);
      }
      return;
    }

    const currentTemp = char.hp_temp || 0;
    let remainingDamage = amount;
    let newTemp = currentTemp;

    if (currentTemp > 0) {
      if (remainingDamage >= currentTemp) {
        remainingDamage -= currentTemp;
        newTemp = 0;
      } else {
        newTemp = currentTemp - remainingDamage;
        remainingDamage = 0;
      }
    }

    const currentHp = char.hp_current ?? char.hp_max;
    const newHp = Math.max(0, currentHp - remainingDamage);
    const updated = { ...char, hp_current: newHp, hp_temp: newTemp };
    this.charState.activeCharacter.set(updated);
    this.enqueueDebouncedSave(updated);

    // Trigger Concentration Check if character was concentrating (even when Temp HP absorbs the hit)
    if (char.concentrating_on && amount > 0) {
      const dc = Math.max(10, Math.floor(amount / 2));
      this.concentrationDc.set(dc);
      this.showConcentrationPrompt.set(true);
    }
  }

  onDamageImmuneApplied(event: { raw: number; label?: string | null; mode?: DamageMitigationMode }) {
    const typeLabel = event.label ? ` (${event.label})` : '';
    if (event.mode === 'resist') {
      this.rollToast.showMessage(
        '🛡️ DAMAGE RESISTED TO 0',
        `0 HP damage taken from ${event.raw} incoming damage${typeLabel} (halved, rounded down) — Concentration undisturbed.`
      );
      return;
    }
    this.rollToast.showMessage(
      '🛡️ DAMAGE NEGATED (IMMUNE)',
      `0 HP damage taken from ${event.raw} incoming damage${typeLabel} — Concentration undisturbed.`
    );
  }

  applyHeal(amount: number) {
    const char = this.charState.activeCharacter();
    if (!char || amount <= 0 || isDeceasedByExhaustion(char)) return;
    this.haptics.lightTap();

    const currentHp = char.hp_current ?? char.hp_max;
    const newHp = Math.min(char.hp_max, currentHp + amount);
    const updated = {
      ...char,
      hp_current: newHp,
      death_saves: currentHp === 0 ? { successes: 0, failures: 0 } : char.death_saves,
    };
    this.charState.activeCharacter.set(updated);
    this.enqueueDebouncedSave(updated);
  }

  rollAndApplyHeal(request: HealRollRequest) {
    const char = this.charState.activeCharacter();
    if (!char || isDeceasedByExhaustion(char)) return;

    let remainingDice = 50;
    const validParts: Array<{ sides: number; count: number }> = [];
    for (const part of request.dice || []) {
      const sides = Math.floor(Number(part.sides) || 0);
      const count = Math.min(remainingDice, Math.floor(Number(part.count) || 0));
      if (sides >= 2 && count > 0) {
        validParts.push({ sides, count });
        remainingDice -= count;
      }
      if (remainingDice <= 0) break;
    }

    if (validParts.length === 0) return;
    const modifier = Math.max(-99, Math.min(99, Math.trunc(Number(request.modifier) || 0)));

    const allRolls: number[] = [];
    const allDiceSides: number[] = [];
    const partStrings: string[] = [];
    let raw = 0;

    for (const part of validParts) {
      const rolled = this.dice.roll({ numDice: part.count, sides: part.sides });
      allRolls.push(...rolled.rolls);
      for (let i = 0; i < rolled.rolls.length; i++) {
        allDiceSides.push(part.sides);
      }
      raw += rolled.raw;
      partStrings.push(`${part.count}d${part.sides} (${rolled.rolls.join('+')})`);
    }

    const total = Math.max(0, raw + modifier);
    if (total > 0) {
      this.applyHeal(total);
    } else {
      this.haptics.lightTap();
    }

    const modExpr = modifier !== 0 ? this.dice.signed(modifier) : '';
    const detailedExpr = `${partStrings.join(' + ')}${modExpr ? ' ' + modExpr : ''}`;
    const compactExpr = `${validParts.map((part) => `${part.count}d${part.sides}`).join(' + ')}${modExpr ? ' ' + modExpr : ''}`;
    const expression = (detailedExpr.length <= 120 ? detailedExpr : compactExpr).slice(0, 120);

    const cleanLabel = request.label?.trim().toUpperCase();
    const rawTitle = cleanLabel
      ? total > 0
        ? `💚 ${cleanLabel} · HEALED`
        : `💚 ${cleanLabel} · 0 HEALED`
      : '💚 HEAL ROLL';

    this.rollToast.showRoll({
      title: rawTitle.slice(0, 200),
      expression,
      raw,
      rolls: allRolls,
      sides: allDiceSides[0],
      diceSides: allDiceSides,
      modifier,
      total,
      mode: 'normal',
      rollType: 'healing',
    });
  }

  setTempHp(amount: number) {
    const char = this.charState.activeCharacter();
    if (!char || isDeceasedByExhaustion(char)) return;
    this.haptics.lightTap();
    const updated = { ...char, hp_temp: Math.max(0, amount) };
    this.charState.activeCharacter.set(updated);
    this.enqueueDebouncedSave(updated);
  }

  rollDeathSave() {
    const char = this.charState.activeCharacter();
    if (!char || isDeceasedByExhaustion(char)) return;
    const exhPenalty = exhaustionD20Penalty(char);
    const dmSaveBonus = char.dm_modifiers?.saving_throws_bonus ?? 0;
    const deathMod = dmSaveBonus - exhPenalty;
    const { resolved, noteSuffix } = this.resolveEffectiveRoll(char, 'save', this.rollMode, 'Death');
    const roll = this.dice.rollD20(deathMod, resolved.mode);
    const currentSaves = { ...(char.death_saves || { successes: 0, failures: 0 }) };
    let newHp = char.hp_current;
    const modeTag = noteSuffix ? noteSuffix : this.dice.modeLabel(roll.mode);

    if (roll.raw === 20) {
      this.haptics.critSuccess();
      newHp = 1;
      currentSaves.successes = 0;
      currentSaves.failures = 0;
      this.rollToast.showMessage('🌟 NATURAL 20 ON DEATH SAVE!', 'You regain consciousness with 1 HP!');
    } else if (roll.raw === 1) {
      this.haptics.critFail();
      currentSaves.failures = Math.min(3, currentSaves.failures + 2);
      this.rollToast.showMessage('💀 CRITICAL FAILURE!', `Natural 1${modeTag}: You take 2 Death Save Failures!`);
    } else if (roll.total >= 10) {
      this.haptics.lightTap();
      currentSaves.successes = Math.min(3, currentSaves.successes + 1);
      const rollDetail = deathMod !== 0 || roll.rolls.length > 1 ? `${roll.total} (${roll.expression}${modeTag})` : `${roll.raw}`;
      this.rollToast.showMessage('✨ DEATH SAVE SUCCESS!', `Rolled ${rollDetail} (Successes: ${currentSaves.successes}/3)`);
    } else {
      this.haptics.critFail();
      currentSaves.failures = Math.min(3, currentSaves.failures + 1);
      const rollDetail = deathMod !== 0 || roll.rolls.length > 1 ? `${roll.total} (${roll.expression}${modeTag})` : `${roll.raw}`;
      this.rollToast.showMessage('❌ DEATH SAVE FAILURE!', `Rolled ${rollDetail} (Failures: ${currentSaves.failures}/3)`);
    }

    const updated: CharacterSchema = {
      ...char,
      hp_current: newHp,
      death_saves: currentSaves,
    };
    this.charState.activeCharacter.set(updated);
    this.saveCurrentChar();
    this.publishSheetRoll({
      charName: char.char_name,
      rollLabel: '💀 Death Saving Throw',
      rollType: 'death_save',
      formula: roll.expression,
      naturalRoll: roll.raw,
      rolls: roll.rolls,
      modifier: roll.modifier,
      total: roll.total,
      mode: roll.mode,
      isCrit: roll.raw === 20,
      isFumble: roll.raw === 1,
    });
  }

  rollConcentrationSave() {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const saveMod = char.stats ? savingThrowModifier(char, 'CON') : conModifier(char);
    const { resolved, noteSuffix: cancelNote } = this.resolveEffectiveRoll(char, 'save', this.rollMode, 'CON');
    const roll = this.dice.rollD20(saveMod, resolved.mode);
    const dc = this.concentrationDc();

    if (roll.total >= dc) {
      this.haptics.critSuccess();
      this.rollToast.showMessage('🧠 CONCENTRATION MAINTAINED', `Rolled ${roll.total} vs DC ${dc}${cancelNote} — concentration held!`);
      this.showConcentrationPrompt.set(false);
    } else {
      this.haptics.critFail();
      this.rollToast.showMessage('💥 CONCENTRATION BROKEN', `Rolled ${roll.total} vs DC ${dc}${cancelNote} — concentration dropped.`);
      this.dropConcentration();
    }

    this.publishSheetRoll({
      charName: char.char_name,
      rollLabel: `🧠 Concentration Check (DC ${dc})`,
      rollType: 'concentration',
      formula: roll.expression,
      naturalRoll: roll.raw,
      rolls: roll.rolls,
      modifier: roll.modifier,
      total: roll.total,
      mode: roll.mode,
      isCrit: roll.raw === 20,
      isFumble: roll.raw === 1,
    });
  }

  dropConcentration() {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const updated: CharacterSchema = { ...char, concentrating_on: undefined };
    this.charState.activeCharacter.set(updated);
    this.saveCurrentChar();
    this.showConcentrationPrompt.set(false);
  }

  keepConcentration() {
    this.showConcentrationPrompt.set(false);
    this.rollToast.showMessage('🧠 CONCENTRATION MAINTAINED', 'Concentration retained successfully.');
  }

  onCastSpell(event: { spellName: string; level: number; isRitual: boolean; metamagic?: string[] }) {
    const char = this.charState.activeCharacter();
    if (!char) return;
    this.haptics.lightTap();
    const edition = char.dnd_edition || this.charState.dndEdition();
    const metamagicUsed = this.payCastMetamagic(char, event.metamagic ?? [], event.level, edition);
    event = { ...event, metamagic: metamagicUsed };
    this.spellRules.profile(event.spellName, edition).subscribe((profile) => {
      const endedConcentration = profile?.concentration ? this.startConcentration(event.spellName) : null;
      this.showCast(char, event, profile, endedConcentration);
    });
  }

  /**
   * Pays for the Metamagic picked in the cast window, one option at a time, and
   * returns the names of the ones paid for (the window already stops a cast the
   * points can't cover). The points are saved with the slot, in the same save.
   */
  private payCastMetamagic(char: CharacterSchema, ids: string[], level: number, edition: string): string[] {
    if (!ids.length) return [];
    const options = metamagicOptions(metamagicEdition(edition));
    const used: string[] = [];
    for (const id of ids) {
      const option = options.find((o) => o.id === id);
      const resources = option && spendMetamagic(char, option, level);
      if (!option || !resources) continue;
      char.class_resources = resources;
      used.push(option.name);
    }
    if (used.length) this.queueCharSave();
    return used;
  }

  /**
   * A concentration spell goes on the Status chips. Only one at a time (PHB):
   * returns the spell it replaced, if any, so the cast can say it ended.
   */
  private startConcentration(spellName: string): string | null {
    const char = this.charState.activeCharacter();
    if (!char) return null;
    const previous = char.concentrating_on && char.concentrating_on !== spellName ? char.concentrating_on : null;
    this.saveConditions({ conditions: char.conditions || [], concentratingOn: spellName });
    return previous;
  }

  private createSpellProfileLookup(): (spellName: string) => SpellCastProfile | null {
    return (spellName: string): SpellCastProfile | null => {
      const char = this.charState.activeCharacter();
      if (!char) return null;
      return this.spellRules.profileNow(spellName, char.dnd_edition || this.charState.dndEdition());
    };
  }

  getSpellProfile = this.createSpellProfileLookup();

  /** Dice the spell rolls at this slot level ("9d6"), for the upcast menu. */
  readonly spellCastPreview = (spellName: string, slotLevel: number): string | null => {
    const char = this.charState.activeCharacter();
    if (!char) return null;
    const profile = this.getSpellProfile(spellName);
    return profile?.rollsOnCast ? diceForCast(profile, slotLevel, char.char_level || 1) : null;
  };

  /**
   * Casting rolls what the spell does, in the same dice tray as weapons: damage
   * or healing at the cast level, the spell attack in the title, and — for
   * "half on a successful save" spells — the "Passed DC … · ½" button.
   */
  private showCast(
    char: CharacterSchema,
    event: { spellName: string; level: number; isRitual: boolean; metamagic?: string[] },
    profile: SpellCastProfile | null,
    endedConcentration: string | null = null
  ) {
    const slotText = event.level === 0 ? 'Cantrip' : event.isRitual ? 'Ritual · +10 min · 0 Slots' : `Level ${event.level}`;
    const concentrationText = profile?.concentration
      ? ` 🧠 Concentrating${endedConcentration ? ` — ${endedConcentration} ended` : ''}.`
      : '';
    const metamagicText = event.metamagic?.length
      ? ` 🔮 ${event.metamagic.map((name) => name.replace(' Spell', '')).join(' + ')}`
      : '';
    const castLevel = event.level || profile?.baseLevel || 0;
    const dice = profile?.rollsOnCast ? diceForCast(profile, castLevel, char.char_level || 1) : null;

    if (!profile || !dice) {
      this.rollToast.showMessage(
        '✨ CAST SPELL',
        `${char.char_name} cast ${event.spellName} (${slotText}).${metamagicText}${concentrationText}`
      );
      return;
    }

    const saveDc = char.spell_save_dc;
    const saveText = profile.save ? `${saveDc ? 'DC ' + saveDc + ' ' : ''}${profile.save.ability}` : '';
    const saveHalf = profile.save?.halfOnSuccess ? { dc: saveText } : undefined;

    // "8d6 + 2d8" when the upcast dice differ from the base ones: one part each.
    const parts: DamagePart[] = dice.split(' + ').map((notation, i) => ({
      label: i === 0 ? `${event.spellName}${profile.damageType ? ' · ' + profile.damageType : ''}` : 'Upcast',
      notation,
      saveHalf,
    }));
    if (profile.healing && profile.addsAbilityModifier && (char.spell_ability || saveDc)) {
      const abilityMod =
        char.spell_ability && char.spell_ability !== 'None'
          ? abilityModifierOf(char, char.spell_ability as any)
          : (saveDc ?? 0) - 8 - proficiencyBonus(char);
      if (abilityMod) parts.push({ label: 'Spellcasting modifier', notation: this.dice.signed(abilityMod) });
    }
    // Spell attacks crit on a natural 20 and double their damage dice (PHB);
    // save spells and healing never crit, since nothing is rolled to hit.
    let titleExtra = '';
    let crit = false;
    if (profile.spellAttack) {
      const attackBonus = parseInt((char.spell_attack_bonus || '+0').replace('+', ''), 10) || 0;
      const { resolved: resolvedAtk, noteSuffix: atkNoteSuffix } = this.resolveEffectiveRoll(
        char,
        'attack',
        this.rollMode,
        'spell'
      );
      const attack = this.dice.rollD20(attackBonus, resolvedAtk.mode);
      crit = attack.raw === 20;
      const cancelNote = atkNoteSuffix || this.dice.modeLabel(attack.mode);
      titleExtra = ` · TO HIT ${attack.total}${cancelNote}${crit ? ' (NAT 20!)' : attack.raw === 1 ? ' (NAT 1)' : ''}`;
    } else if (profile.save && !profile.save.halfOnSuccess) {
      titleExtra = ` · ${saveText} SAVE`;
    }
    const damage = this.dice.rollDamage(parts, { crit });

    const rolled = damage.rolls.reduce((sum, value) => sum + value, 0);
    this.rollToast.showRoll({
      title: `${profile.healing ? '💚' : '✨'} ${event.spellName.toUpperCase()} · ${slotText.toUpperCase()}${titleExtra}${
        metamagicText ? ' ·' + metamagicText.toUpperCase() : ''
      }${
        profile.concentration ? ' · 🧠' : ''
      }`,
      expression: damage.expression,
      raw: rolled,
      rolls: damage.rolls.length ? damage.rolls : [0],
      sides: damage.parts[0]?.sides || 6,
      diceSides: damage.parts.flatMap((part) => part.rolls.map(() => part.sides)),
      modifier: damage.total - rolled,
      total: damage.total,
      mode: 'normal',
      rollType: 'spell',
      isCritHit: crit,
      damageParts: damage.parts.map((part) => ({
        label: part.label,
        detail: this.dice.describePartDice(part),
        total: part.total,
        saveHalf: part.saveHalf,
      })),
    });
  }

  onConsumePotion(event: { item: EquipmentItem; dice: string; bonus: number; name: string }) {
    const char = this.charState.activeCharacter();
    if (!char || isDeceasedByExhaustion(char)) {
      if (char) {
        this.rollToast.showMessage('💀 DECEASED', 'Cannot consume healing potions while at Exhaustion Level 6.');
      }
      return;
    }
    this.haptics.lightTap();
    const [numText, sidesText] = event.dice.split('d');
    const numDice = parseInt(numText, 10) || 2;
    const sides = parseInt(sidesText, 10) || 4;
    const roll = this.dice.roll({ numDice, sides, modifier: event.bonus });

    const currentHp = char.hp_current ?? char.hp_max;
    const newHp = Math.min(char.hp_max, currentHp + roll.total);

    const currentEquipment = char.equipment || [];
    const currentQty = event.item.quantity ?? 1;
    const updatedEquipment =
      currentQty <= 1
        ? currentEquipment.filter((eq) => eq !== event.item)
        : currentEquipment.map((eq) =>
            eq === event.item ? { ...eq, quantity: currentQty - 1 } : eq
          );

    const updated: CharacterSchema = {
      ...char,
      hp_current: newHp,
      death_saves: currentHp === 0 ? { successes: 0, failures: 0 } : char.death_saves,
      equipment: updatedEquipment,
    };
    this.charState.activeCharacter.set(updated);
    this.saveCurrentChar();
    // Same 3D dice tray as every other roll, instead of a text-only toast.
    this.rollToast.showRoll({
      title: `🧪 ${event.name.toUpperCase()} · HEALED`,
      expression: roll.expression,
      raw: roll.raw,
      rolls: roll.rolls,
      sides: roll.sides,
      modifier: roll.modifier,
      total: roll.total,
      mode: 'normal',
      rollType: 'healing',
    });
  }

  onUseConsumable(event: { item: EquipmentItem; action: UtilityConsumableAction }) {
    const char = this.charState.activeCharacter();
    if (!char || isDeceasedByExhaustion(char)) {
      if (char) {
        this.rollToast.showMessage('💀 DECEASED', 'Cannot use consumables while at Exhaustion Level 6.');
      }
      return;
    }
    this.haptics.lightTap();
    const { item, action } = event;
    const currentEquipment = char.equipment || [];
    const currentQty = item.quantity ?? 1;
    let updatedEquipment: EquipmentItem[];

    if (action.kind === 'charges') {
      const maxUses = item.uses_max ?? action.maxUses ?? 10;
      const curUses = item.uses_current ?? maxUses;
      if (curUses > 1) {
        updatedEquipment = currentEquipment.map((eq) =>
          eq === item ? { ...eq, uses_current: curUses - 1, uses_max: maxUses } : eq
        );
      } else if (currentQty > 1) {
        updatedEquipment = currentEquipment.map((eq) =>
          eq === item ? { ...eq, quantity: currentQty - 1, uses_current: maxUses, uses_max: maxUses } : eq
        );
      } else {
        updatedEquipment = currentEquipment.filter((eq) => eq !== item);
      }
    } else {
      updatedEquipment =
        currentQty <= 1
          ? currentEquipment.filter((eq) => eq !== item)
          : currentEquipment.map((eq) =>
              eq === item ? { ...eq, quantity: currentQty - 1 } : eq
            );
    }

    let nextTempHp = char.hp_temp ?? 0;
    if (action.kind === 'temp_hp' && action.tempHp) {
      // D&D Temporary HP never stack; apply the higher value.
      nextTempHp = Math.max(nextTempHp, action.tempHp);
    }

    const updated: CharacterSchema = {
      ...char,
      hp_temp: nextTempHp,
      equipment: updatedEquipment,
    };
    this.charState.activeCharacter.set(updated);
    this.saveCurrentChar();
    this.rollToast.showMessage(action.toastTitle, `${item.name}: ${action.effectNote}`);
  }

  sendQuickWhisper(text: string) {
    this.whisperReply = text;
    this.sendWhisperReply();
  }

  onCustomRoll(event: {
    title: string;
    expression: string;
    total: number;
    rolls: number[];
    modifier: number;
    broadcast: boolean;
    mode?: RollMode;
    naturalRoll?: number | null;
    isCrit?: boolean;
    isFumble?: boolean;
  }) {
    const char = this.charState.activeCharacter();
    if (!event.broadcast || !char?.active_campaign) return;

    const inferredSingleD20 = event.rolls.length === 1 && event.expression.toLowerCase().includes('d20');
    const naturalRoll =
      event.naturalRoll !== undefined
        ? event.naturalRoll
        : inferredSingleD20
          ? event.rolls[0]
          : null;
    const isCrit = event.isCrit ?? (naturalRoll === 20);
    const isFumble = event.isFumble ?? (naturalRoll === 1);

    this.publishSheetRoll({
      charName: char.char_name,
      rollLabel: event.title,
      rollType: 'custom',
      formula: event.expression,
      naturalRoll,
      rolls: event.rolls,
      modifier: event.modifier,
      total: event.total,
      mode: event.mode ?? 'normal',
      isCrit,
      isFumble,
    });
  }

  adjustHp(delta: number) {
    const char = this.charState.activeCharacter();
    if (!char) return;
    if (delta > 0 && isDeceasedByExhaustion(char)) return;
    const updated = { ...char, hp_current: adjustedHp(char, delta) };
    this.charState.activeCharacter.set(updated);
    this.enqueueDebouncedSave(updated);
  }

  adjustTempHp(delta: number) {
    const char = this.charState.activeCharacter();
    if (!char || isDeceasedByExhaustion(char)) return;
    const newTemp = Math.max(0, (char.hp_temp || 0) + delta);
    const updated = { ...char, hp_temp: newTemp };
    this.charState.activeCharacter.set(updated);
    this.enqueueDebouncedSave(updated);
  }

  setDeathSave(type: 'successes' | 'failures', value: number) {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const updated = {
      ...char,
      death_saves: { ...(char.death_saves || { successes: 0, failures: 0 }) }
    };
    updated.death_saves[type] = Math.max(0, Math.min(3, value));
    this.charState.activeCharacter.set(updated);
    this.enqueueDebouncedSave(updated);
  }

  addWeapon() {
    const char = this.charState.activeCharacter();
    if (!char) return;
    if (!char.weapons) char.weapons = [];
    char.weapons.push({
      name: 'New Weapon',
      attack_bonus: '+5',
      damage_dice: '1d8',
      damage_bonus: '+3',
      is_custom: true,
    });
    this.saveCurrentChar();
  }

  deleteWeapon(index: number) {
    const char = this.charState.activeCharacter();
    if (!char || !char.weapons) return;
    char.weapons.splice(index, 1);
    this.saveCurrentChar();
  }

  addEquipment() {
    const char = this.charState.activeCharacter();
    if (!char) return;
    if (!char.equipment) char.equipment = [];
    char.equipment.push({ name: 'New Item', equipped: false });
    this.saveCurrentChar();
  }

  private invalidateEquipmentDerivedCache(char: any) {
    if (!char) return;
    delete char.saving_throw_values;
    delete char.skills;
    delete char.passive_perception;
    delete char.initiative_advantage;
  }

  deleteEquipment(index: number) {
    const char = this.charState.activeCharacter();
    if (!char || !char.equipment) return;
    char.equipment.splice(index, 1);
    this.invalidateEquipmentDerivedCache(char);
    this.saveCurrentChar();
  }

  toggleEquipped(item: EquipmentItem) {
    item.equipped = !item.equipped;
    const char = this.charState.activeCharacter();
    this.invalidateEquipmentDerivedCache(char);
    this.saveCurrentChar();
  }

  getPortraitUrl(char: any): string {
    return resolvePortraitUrl(char);
  }

  generateAiPortrait() {
    const char = this.charState.activeCharacter();
    if (!char || !char.char_id) return;
    this.isUpdatingPortrait.set(true);
    this.http.post<any>(`${environment.apiBaseUrl}/forge/portrait`, {
      char_id: char.char_id,
      prompt: this.portraitPrompt
    }).subscribe({
      next: (res) => {
        this.isUpdatingPortrait.set(false);
        this.showPortraitModal.set(false);
        if (res.portrait_url) {
          if (typeof res.version === 'number') {
            char.version = res.version;
          }
          char.char_portrait = res.portrait_url;
          const copy = { ...char };
          this.charState.activeCharacter.set(copy);
          this.charState.upsertCharacter(copy);
          this.saveCurrentChar();
          this.rollToast.showMessage('🎨 PORTRAIT GENERATED', `New AI portrait created for ${char.char_name}!`);
        }
      },
      error: (err) => {
        this.isUpdatingPortrait.set(false);
        const detail = err?.error?.detail || 'Failed to generate AI portrait.';
        this.rollToast.showMessage('⚠️ GENERATION FAILED', detail);
      }
    });
  }

  onSavePortraitUrl(url: string) {
    const char = this.charState.activeCharacter();
    if (!char || !char.char_id) return;
    const cleanUrl = url.trim();
    this.isUpdatingPortrait.set(true);

    char.char_portrait = cleanUrl || undefined;
    const copy = { ...char };
    this.charState.activeCharacter.set(copy);
    this.charState.upsertCharacter(copy);

    this.charState.updateCharacter(char.char_id, copy).subscribe({
      next: () => {
        this.isUpdatingPortrait.set(false);
        this.showPortraitModal.set(false);
        this.rollToast.showMessage(
          '🖼️ PORTRAIT UPDATED',
          cleanUrl ? `Updated portrait for ${char.char_name}.` : `Reset portrait for ${char.char_name} to default.`
        );
      },
      error: (err) => {
        this.isUpdatingPortrait.set(false);
        const detail = err?.error?.detail || 'Could not update portrait.';
        this.rollToast.showMessage('⚠️ SAVE FAILED', detail);
      }
    });
  }

  onUploadPortraitFile(file: File) {
    const char = this.charState.activeCharacter();
    if (!char || !char.char_id) return;

    this.isUpdatingPortrait.set(true);
    const formData = new FormData();
    formData.append('file', file);

    this.http.post<any>(`${environment.apiBaseUrl}/characters/${char.char_id}/portrait-upload`, formData)
      .subscribe({
        next: (res) => {
          this.isUpdatingPortrait.set(false);
          if (res?.portrait_url) {
            char.char_portrait = res.portrait_url;
            if (typeof res.version === 'number') {
              char.version = res.version;
            }
            const copy = { ...char };
            this.charState.activeCharacter.set(copy);
            this.charState.upsertCharacter(copy);
            this.showPortraitModal.set(false);
            this.rollToast.showMessage('🖼️ PORTRAIT UPLOADED', `Uploaded new portrait for ${char.char_name}!`);
          }
        },
        error: (err) => {
          this.isUpdatingPortrait.set(false);
          const detail = err?.error?.detail || 'Failed to upload portrait.';
          this.rollToast.showMessage('⚠️ UPLOAD FAILED', detail);
        }
      });
  }

  retryLoadVault() {
    if (this.retryingVault) return;
    this.retryingVault = true;
    this.charState
      .loadCharacters()
      .pipe(finalize(() => (this.retryingVault = false)))
      .subscribe({ error: () => {} }); // the interceptor and vaultStatus report it
  }

  onLevelUp() {
    const char = this.charState.activeCharacter();
    if (!char || this.levelUpLoading()) return;
    if (isDeceasedByExhaustion(char)) {
      this.rollToast.showMessage('💀 DECEASED', 'A character at Exhaustion Level 6 cannot level up.');
      return;
    }
    if (char.active_campaign && !char.dm_level_up_unlocked) {
      this.rollToast.showMessage('🔒 LEVEL UP LOCKED', 'Wait for the DM to unlock Level Up for your hero.');
      return;
    }
    const initialClass =
      char.classes && char.classes.length > 0
        ? char.classes[0].class_name
        : char.char_class || 'Fighter';
    this.levelUpUserChoices = { 'level_up_class': initialClass };
    this.levelUpLoading.set(true);
    this.levelUpAnalysis$.next({
      char,
      choices: this.levelUpUserChoices,
      openModalOnSuccess: true,
    });
  }

  private extractChosenSubclass(choices: Record<string, any>): string {
    if (!choices) return '';
    if (choices['subclass']) return String(choices['subclass']);
    const subKey = Object.keys(choices).find((k) => k.startsWith('subclass_'));
    return subKey && choices[subKey] ? String(choices[subKey]) : '';
  }

  private extractChosenOrder(choices: Record<string, any> | undefined): { key: string; value: string } | null {
    if (!choices) return null;
    const orderKeys = Object.keys(choices).filter(
      (k) =>
        k === 'divine_order' ||
        k === 'primal_order' ||
        k.startsWith('divine_order_') ||
        k.startsWith('primal_order_')
    );
    const activeKey = [...orderKeys].reverse().find((k) => Boolean(choices[k]));
    if (!activeKey) return null;
    return { key: activeKey, value: String(choices[activeKey]) };
  }

  onLevelUpChoicesChange(choices: Record<string, any>) {
    const oldClass = this.levelUpUserChoices['level_up_class'];
    const newClass = choices['level_up_class'];
    const oldSubclass = this.extractChosenSubclass(this.levelUpUserChoices);
    const newSubclass = this.extractChosenSubclass(choices);
    const oldOrder = this.extractChosenOrder(this.levelUpUserChoices);
    const newOrder = this.extractChosenOrder(choices);
    const orderChanged = (oldOrder?.value || '') !== (newOrder?.value || '');
    const subclassChanged = oldSubclass !== newSubclass;
    if (orderChanged || subclassChanged) {
      // Drop stale spell_* selections, subclass-dependent structured choices, and duplicate order keys
      const cleaned = { ...choices };
      for (const k of Object.keys(cleaned)) {
        if (/^spell(?:_secret_\d+)?_\d+$/.test(k)) {
          delete cleaned[k];
        } else if (
          subclassChanged &&
          /^(?:maneuver|hunter_choice|fighting_style|pact_boon|eldritch_invocation|metamagic|infusion)(?:_\d+)?$/.test(k)
        ) {
          delete cleaned[k];
        } else if (
          orderChanged &&
          newOrder &&
          k !== newOrder.key &&
          (k === 'divine_order' ||
            k === 'primal_order' ||
            k.startsWith('divine_order_') ||
            k.startsWith('primal_order_'))
        ) {
          delete cleaned[k];
        }
      }
      if (subclassChanged) {
        delete cleaned['spell_swap_out'];
        delete cleaned['spell_swap_in'];
      }
      this.levelUpUserChoices = cleaned;
    } else {
      this.levelUpUserChoices = choices;
    }

    if ((newClass && oldClass !== newClass) || oldSubclass !== newSubclass || orderChanged) {
      const char = this.charState.activeCharacter();
      if (!char) return;
      // Forward only class/subclass/order/HP baseline keys so feat/CON deltas aren't baked into
      // server `levelUpAnalysis` and double-counted by `LevelUpModalComponent.previewNewTotalHp`.
      const baselineChoices: Record<string, any> = {
        level_up_class: newClass || oldClass,
      };
      if (newSubclass) {
        baselineChoices['subclass'] = newSubclass;
      }
      if (newOrder) {
        baselineChoices[newOrder.key] = newOrder.value;
      }
      if (choices['hp_method']) {
        baselineChoices['hp_method'] = choices['hp_method'];
      }
      if (choices['custom_hp_increase'] !== undefined) {
        baselineChoices['custom_hp_increase'] = choices['custom_hp_increase'];
      }
      if (choices['hp_bonus_included'] !== undefined) {
        baselineChoices['hp_bonus_included'] = choices['hp_bonus_included'];
      }
      this.levelUpLoading.set(true);
      this.levelUpAnalysis$.next({
        char,
        choices: baselineChoices,
        openModalOnSuccess: false,
        rollbackChoices: newClass && oldClass !== newClass ? { ...choices, level_up_class: oldClass } : undefined,
        failedClassLabel: newClass ? String(newClass) : undefined,
      });
    }
  }

  applyLevelUp() {
    const char = this.charState.activeCharacter();
    if (!char || !this.levelUpAnalysis || this.levelUpLoading() || this.isApplyingLevelUp()) return;

    const payload: LevelUpApplyRequest = {
      character_id: char.char_id!,
      analysis: this.levelUpAnalysis,
      user_choices: this.levelUpUserChoices
    };

    this.isApplyingLevelUp.set(true);
    this.http.post<CharacterSchema>(`${environment.apiBaseUrl}/forge/level-up-apply`, payload)
      .pipe(
        finalize(() => this.isApplyingLevelUp.set(false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (syncedChar) => {
          this.rememberVersion(syncedChar);
          this.charState.activeCharacter.set(syncedChar);
          this.charState.upsertCharacter(syncedChar);
          this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
          this.showLevelUpModal.set(false);
          this.levelUpAnalysis = null;
          this.levelUpUserChoices = {};
          this.rollToast.showMessage(`⚡ LEVEL UP: ${syncedChar.char_name}`, `Successfully leveled up to ${syncedChar.char_level}!`);
        },
        error: (err) => this.rollToast.showMessage('⚠️ LEVEL UP FAILED', err?.error?.detail || 'Failed to save leveled up character.')
      });
  }

  onValidateCharacter() {
    const char = this.charState.activeCharacter();
    if (!char) return;
    this.isValidating = true;
    this.validationResult = null;
    this.showValidationModal.set(true);

    this.http.post<any>(`${environment.apiBaseUrl}/rules/validate`, { character: char })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (res) => {
        this.isValidating = false;
        this.validationResult = res.validation_result;
      },
      error: () => {
        this.isValidating = false;
        this.rollToast.showMessage('⚠️ VALIDATION FAILED', 'Failed to validate character build.');
      }
    });
  }

  applyAutoFix() {
    const char = this.charState.activeCharacter();
    if (!char) return;
    this.isAutoFixing = true;

    this.http.post<any>(`${environment.apiBaseUrl}/rules/autofix`, { character: char })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (res) => {
        this.isAutoFixing = false;
        this.showValidationModal.set(false);
        if (res.character) {
          this.charState.activeCharacter.set(res.character);
          this.saveCurrentChar(false);
          this.rollToast.showMessage('✅ HERO AUTO-FIXED', `All rule issues for ${res.character.char_name} have been fixed & synchronized!`);
        }
      },
      error: () => {
        this.isAutoFixing = false;
        this.rollToast.showMessage('⚠️ AUTO-FIX FAILED', 'Failed to auto-fix character build.');
      }
    });
  }

  isGeneratingStrategy = signal(false);

  onGenerateStrategy() {
    const char = this.charState.activeCharacter();
    if (!char) return;
    this.isGeneratingStrategy.set(true);
    this.http.post<any>(`${environment.apiBaseUrl}/forge/playstyle-guide`, char)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (res) => {
        this.isGeneratingStrategy.set(false);
        this.strategyGuideText = res.guide_markdown;
      },
      error: () => {
        this.isGeneratingStrategy.set(false);
        this.rollToast.showMessage('⚠️ GENERATION FAILED', 'Failed to generate playstyle guide.');
      }
    });
  }

  onExportPdf() {
    const char = this.charState.activeCharacter();
    if (!char || !char.char_id) return;
    this.openPdfFromEndpoint(
      `${environment.apiBaseUrl}/characters/${char.char_id}/export-pdf`,
      'Generating your character sheet...'
    );
  }

  onExportCompanionPdf(comp: Companion) {
    const char = this.charState.activeCharacter();
    if (!char || !char.char_id || !comp?.id || this.exportingPdfKey()) return;
    this.openPdfFromEndpoint(
      `${environment.apiBaseUrl}/characters/${char.char_id}/companions/${encodeURIComponent(comp.id)}/export-pdf`,
      `Generating printable sheet for ${comp.name}...`,
      `companion:${comp.id}`
    );
  }

  onExportWildShapePdf() {
    const char = this.charState.activeCharacter();
    if (!char || !char.char_id || !char.wild_shape?.active || this.exportingPdfKey()) return;
    this.openPdfFromEndpoint(
      `${environment.apiBaseUrl}/characters/${char.char_id}/wild-shape/export-pdf`,
      `Generating printable sheet for ${char.wild_shape.beast_name}...`,
      'wild-shape'
    );
  }

  private openPdfFromEndpoint(urlPath: string, toastText: string, exportingKey?: string) {
    if (exportingKey) {
      this.exportingPdfKey.set(exportingKey);
    }
    this.rollToast.showMessage('📄 EXPORTING PDF', toastText);
    this.http
      .post(urlPath, {}, { responseType: 'blob' })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          if (exportingKey && this.exportingPdfKey() === exportingKey) {
            this.exportingPdfKey.set(null);
          }
        })
      )
      .subscribe({
        next: (blob) => {
          this.closePdfPreview();
          const url = window.URL.createObjectURL(blob);
          this.pdfPreviewBlobUrl = url;
          this.pdfPreviewUrl = url;
        },
        error: () =>
          this.rollToast.showMessage('⚠️ EXPORT FAILED', 'Failed to generate printable sheet.'),
      });
  }

  onCompanionCharPatch(patch: Partial<CharacterSchema>) {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const next: CharacterSchema = { ...char, ...patch };
    this.charState.activeCharacter.set(next);
    this.charState.upsertCharacter(next);
    this.saveCurrentChar();
  }

  onCompanionCharPatchDebounced(patch: Partial<CharacterSchema>) {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const next: CharacterSchema = { ...char, ...patch };
    this.charState.activeCharacter.set(next);
    this.charState.upsertCharacter(next);
    this.enqueueDebouncedSave(next);
  }

  async onDeleteCompanion(comp: Companion): Promise<void> {
    const char = this.charState.activeCharacter();
    if (!char || !comp) return;
    const targetCharId = char.char_id;
    const confirmed = await this.confirmDialog.ask({
      title: `Remove ${comp.name}?`,
      message: `Remove "${comp.name}" from ${char.char_name}'s companions list?`,
      confirmLabel: 'Remove Companion',
      tone: 'danger',
    });
    if (!confirmed) return;
    const latest = this.charState.activeCharacter();
    if (!latest || latest.char_id !== targetCharId) return;
    const remaining = (latest.companions || []).filter((c) => c.id !== comp.id);
    this.onCompanionCharPatch({ companions: remaining });
  }

  loadWildShapeBeasts() {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const edition = is2024Edition(char) ? '2024' : '2014';
    const druidEntry = (char.classes || []).find(
      (c) => (c.class_name || '').toLowerCase() === 'druid'
    );
    const druidLvl = Math.max(1, classLevelFor(char, 'druid') || char.char_level || 2);
    const subclass = druidEntry
      ? druidEntry.subclass || ''
      : (char.char_class || '').toLowerCase() === 'druid'
        ? char.subclass || ''
        : '';
    const seq = ++this.wildShapeReqSeq;
    this.beastsLoading.set(true);
    this.http
      .get<BeastPreset[]>(`${environment.apiBaseUrl}/rules/wild-shape/beasts`, {
        params: {
          edition,
          druid_level: String(druidLvl),
          ...(subclass ? { subclass } : {}),
        },
      })
      .pipe(
        finalize(() => {
          if (seq === this.wildShapeReqSeq) {
            this.beastsLoading.set(false);
          }
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (beasts) => {
          if (seq === this.wildShapeReqSeq) {
            this.wildShapeBeasts.set(beasts || []);
          }
        },
        error: () => {
          if (seq === this.wildShapeReqSeq) {
            this.rollToast.showMessage('⚠️ LOAD FAILED', 'Could not load eligible Wild Shape beasts.');
          }
        },
      });
  }

  loadBestiaryCreatures() {
    const char = this.charState.activeCharacter();
    const edition = char && is2024Edition(char) ? '2024' : '2014';
    const seq = ++this.bestiaryReqSeq;
    this.bestiaryLoading.set(true);
    this.http
      .get<BeastPreset[]>(`${environment.apiBaseUrl}/bestiary`, {
        params: {
          edition,
          include_official: 'true',
          include_mine: 'false',
          include_community: 'false',
        },
      })
      .pipe(
        finalize(() => {
          if (seq === this.bestiaryReqSeq) {
            this.bestiaryLoading.set(false);
          }
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (creatures) => {
          if (seq === this.bestiaryReqSeq) {
            this.bestiaryCreatures.set(creatures || []);
          }
        },
        error: () => {
          if (seq === this.bestiaryReqSeq) {
            this.rollToast.showMessage('⚠️ LOAD FAILED', 'Could not load SRD Bestiary creatures.');
          }
        },
      });
  }


  // --- Player Party Treasury & Corpse Loot Handlers (#276) ---

  private loadCampaignLootForPlayer(campaignName: string): void {
    this.campaignLootService.reset(campaignName);
    this.refreshCampaignLootForPlayer(campaignName);
  }

  private refreshCampaignLootForPlayer(campaignName: string): void {
    this.campaignLootService
      .loadTreasury(campaignName)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ error: () => {} });
    this.campaignLootService
      .loadContainers(campaignName)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ error: () => {} });
  }

  onPlayerDepositTreasury(event: PlayerDepositEvent): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || !char.char_id) return;
    const camp = char.active_campaign;
    const charId = char.char_id;
    const key = 'deposit';
    if (this.partyLootBusyKey() === key) return;
    this.partyLootBusyKey.set(key);
    this.campaignLootService
      .depositTreasury(camp, {
        char_id: charId,
        currency: event.currency,
        hero_equipment_index: event.hero_equipment_index,
        hero_weapon_index: event.hero_weapon_index,
        reason: event.reason,
      })
      .pipe(
        finalize(() => {
          if (this.partyLootBusyKey() === key) this.partyLootBusyKey.set(null);
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign === camp && active.char_id === charId) {
            this.partyLootSaveSuccessSeq.update((n) => n + 1);
            this.rollToast.showMessage('🏦 DEPOSITED', 'Transferred loot to Shared Party Treasury.');
          }
          this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
        },
        error: (err) => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign !== camp || active.char_id !== charId) return;
          this.rollToast.showMessage(
            '⚠️ DEPOSIT FAILED',
            err?.error?.detail || 'Could not deposit into Party Treasury.'
          );
        },
      });
  }

  onPlayerWithdrawTreasury(event: PlayerWithdrawEvent): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || !char.char_id) return;
    const camp = char.active_campaign;
    const charId = char.char_id;
    const key = 'withdraw';
    if (this.partyLootBusyKey() === key) return;
    this.partyLootBusyKey.set(key);
    this.campaignLootService
      .withdrawTreasury(camp, {
        char_id: charId,
        currency: event.currency,
        reason: event.reason,
      })
      .pipe(
        finalize(() => {
          if (this.partyLootBusyKey() === key) this.partyLootBusyKey.set(null);
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign === camp && active.char_id === charId) {
            this.partyLootSaveSuccessSeq.update((n) => n + 1);
            this.rollToast.showMessage('💰 WITHDRAWN', 'Withdrew coins from Shared Party Treasury.');
          }
          this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
        },
        error: (err) => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign !== camp || active.char_id !== charId) return;
          this.rollToast.showMessage(
            '⚠️ WITHDRAW FAILED',
            err?.error?.detail || 'Could not withdraw coins from Party Treasury.'
          );
        },
      });
  }

  onPlayerClaimTreasuryItem(item: LootStashItem): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || !char.char_id) return;
    const camp = char.active_campaign;
    const charId = char.char_id;
    const key = `treasury-claim:${item.item_id}`;
    if (this.partyLootBusyKey() === key) return;
    this.partyLootBusyKey.set(key);
    this.recentLocalClaim = { charId, at: Date.now() };
    this.campaignLootService
      .claimTreasuryItem(camp, item.item_id, charId)
      .pipe(
        finalize(() => {
          if (this.partyLootBusyKey() === key) this.partyLootBusyKey.set(null);
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign === camp && active.char_id === charId) {
            this.recentLocalClaim = { charId, at: Date.now() };
            this.rollToast.showMessage('🎁 CLAIMED', `Claimed "${item.name}" from Party Treasury.`);
          }
          this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
        },
        error: (err) => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign !== camp || active.char_id !== charId) return;
          this.recentLocalClaim = null;
          if (err?.status === 409) {
            this.campaignLootService
              .loadTreasury(camp)
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({ error: () => {} });
          }
          this.rollToast.showMessage(
            '⚠️ CLAIM FAILED',
            err?.error?.detail || 'Item could not be claimed.'
          );
        },
      });
  }

  onPlayerClaimContainerItem(event: {
    container: LootContainer;
    item: LootStashItem;
    target: 'character' | 'treasury';
  }): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || !char.char_id) return;
    const camp = char.active_campaign;
    const charId = char.char_id;
    const key = `item:${event.container.container_id}:${event.item.item_id}:${event.target}`;
    if (this.partyLootBusyKey() === key) return;
    this.partyLootBusyKey.set(key);
    this.recentLocalClaim = { charId, at: Date.now() };
    this.campaignLootService
      .claimContainerItem(camp, event.container.container_id, {
        item_id: event.item.item_id,
        target: event.target,
        char_id: charId,
      })
      .pipe(
        finalize(() => {
          if (this.partyLootBusyKey() === key) this.partyLootBusyKey.set(null);
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign === camp && active.char_id === charId) {
            this.recentLocalClaim = { charId, at: Date.now() };
            const dest = event.target === 'treasury' ? ' → Party Treasury' : '';
            this.rollToast.showMessage(
              '🎁 LOOT CLAIMED',
              `Looted ${event.item.name} from ${event.container.name}${dest}.`
            );
          }
          if (event.target === 'character') {
            this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
          }
        },
        error: (err) => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign !== camp || active.char_id !== charId) return;
          this.recentLocalClaim = null;
          if (err?.status === 409) {
            this.campaignLootService
              .loadContainers(camp)
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({ error: () => {} });
          }
          this.rollToast.showMessage(
            '⚠️ LOOT FAILED',
            err?.error?.detail || 'Item was already looted.'
          );
        },
      });
  }

  onPlayerClaimContainerCoins(event: {
    container: LootContainer;
    target: 'character' | 'treasury';
  }): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || !char.char_id) return;
    const camp = char.active_campaign;
    const charId = char.char_id;
    const key = `coins:${event.container.container_id}:${event.target}`;
    if (this.partyLootBusyKey() === key) return;
    this.partyLootBusyKey.set(key);
    this.recentLocalClaim = { charId, at: Date.now() };
    this.campaignLootService
      .claimContainerCurrency(camp, event.container.container_id, {
        target: event.target,
        char_id: charId,
        take_all: true,
      })
      .pipe(
        finalize(() => {
          if (this.partyLootBusyKey() === key) this.partyLootBusyKey.set(null);
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign === camp && active.char_id === charId) {
            this.recentLocalClaim = { charId, at: Date.now() };
            const dest = event.target === 'treasury' ? ' → Party Treasury' : '';
            this.rollToast.showMessage(
              '💰 COINS LOOTED',
              `Looted coins from ${event.container.name}${dest}.`
            );
          }
          if (event.target === 'character') {
            this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
          }
        },
        error: (err) => {
          const active = this.charState.activeCharacter();
          if (active?.active_campaign !== camp || active.char_id !== charId) return;
          this.recentLocalClaim = null;
          if (err?.status === 409) {
            this.campaignLootService
              .loadContainers(camp)
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({ error: () => {} });
          }
          this.rollToast.showMessage(
            '⚠️ LOOT FAILED',
            err?.error?.detail || 'Coins were already looted.'
          );
        },
      });
  }

  closePdfPreview() {
    if (this.pdfPreviewBlobUrl) {
      window.URL.revokeObjectURL(this.pdfPreviewBlobUrl);
    }
    this.pdfPreviewBlobUrl = null;
    this.pdfPreviewUrl = null;
  }

  getStatsArray(stats: any) {
    if (!stats) return [];
    return Object.keys(stats).map((key) => ({ key, value: stats[key] }));
  }

  getModifierString = (val: number): string => {
    return formatModifier(abilityModifier(val));
  }

  resolvingSyncConflict = signal(false);

  syncOfflineVault(): void {
    if (this.charState.activeSyncConflict()) {
      this.showSyncConflictModal.set(true);
      return;
    }
    if (this.isSyncingVault()) return;
    this.isSyncingVault.set(true);
    this.charState
      .flushOfflineOutbox()
      .pipe(
        switchMap((flushRes) => {
          if (flushRes.conflict || flushRes.failed > 0) {
            return of(flushRes);
          }
          return this.charState.loadCharacters().pipe(map(() => flushRes));
        }),
        finalize(() => this.isSyncingVault.set(false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (res) => {
          if (res.conflict) {
            this.showSyncConflictModal.set(true);
            this.rollToast.showMessage(
              '⚠️ SYNC CONFLICT',
              `Resolve offline conflict for ${res.conflict.char_name} before finishing sync.`
            );
          } else if (res.failed > 0) {
            this.rollToast.showMessage(
              '⚠️ SYNC INCOMPLETE',
              'Some queued offline changes could not be uploaded yet. They remain saved locally — try again.'
            );
          } else {
            const parts: string[] = [];
            if (res.flushed > 0) parts.push(`Synced ${res.flushed} queued offline change(s).`);
            if (res.discarded > 0) parts.push(`Dropped ${res.discarded} removed hero edit(s).`);
            const extra = parts.length > 0 ? ` ${parts.join(' ')}` : '';
            this.rollToast.showMessage('📡 VAULT SYNCED', `Reconnected and refreshed your character vault.${extra}`);
          }
        },
        error: (err) => {
          if (
            err?.status === 401 ||
            err?.status === 403 ||
            (err instanceof HttpErrorResponse && isReportedGlobally(err) && err.status >= 500)
          ) {
            return;
          }
          this.rollToast.showMessage('📡 STILL OFFLINE', 'Could not reach the server. Staying in offline read/dice mode.');
        },
      });
  }

  describeConflictPatch(patch: Partial<CharacterSchema>): string[] {
    const items: string[] = [];
    if (patch.hp_current !== undefined) items.push(`HP: ${patch.hp_current}`);
    if (patch.hp_temp !== undefined) items.push(`Temp HP: +${patch.hp_temp}`);
    if (patch.death_saves !== undefined) {
      items.push(
        `Death Saves: ${patch.death_saves.successes ?? 0}✓ / ${patch.death_saves.failures ?? 0}✕`
      );
    }
    if (patch.spell_slots !== undefined) items.push('Spell Slots modified');
    if (patch.class_resources !== undefined) items.push('Class Resources modified');
    if (
      patch.personality_traits !== undefined ||
      patch.ideals !== undefined ||
      patch.bonds !== undefined ||
      patch.flaws !== undefined ||
      patch.backstory !== undefined ||
      (patch as any).notes !== undefined
    ) {
      items.push('Notes / Roleplay text modified');
    }
    return items.length > 0 ? items : ['Sheet resource updates'];
  }

  onResolveSyncConflict(choice: 'local' | 'server'): void {
    if (this.resolvingSyncConflict()) return;
    this.resolvingSyncConflict.set(true);
    this.charState
      .resolveSyncConflict(choice)
      .pipe(
        finalize(() => this.resolvingSyncConflict.set(false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (resolved) => {
          this.showSyncConflictModal.set(false);
          if (resolved) {
            this.rememberVersion(resolved);
            this.rollToast.showMessage(
              '✅ CONFLICT RESOLVED',
              choice === 'local'
                ? `Kept your offline changes for ${resolved.char_name}.`
                : `Accepted latest server state for ${resolved.char_name}.`
            );
          }
          if (this.charState.pendingOfflineCount() > 0) {
            this.syncOfflineVault();
          } else if (
            this.charState.vaultStatus() !== 'loaded' ||
            this.charState.isOfflineCached() ||
            !this.charState.activeCharacter()
          ) {
            this.charState
              .loadCharacters()
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({ error: () => {} });
          }
        },
        error: (err) => {
          if (err?.status === 409) {
            this.showSyncConflictModal.set(true);
            this.rollToast.showMessage(
              '⚠️ SERVER UPDATED AGAIN',
              'The server changed while you were reviewing. Fresh server values are loaded — choose again.'
            );
          } else {
            this.rollToast.showMessage(
              '⚠️ RESOLUTION FAILED',
              'Could not apply conflict resolution. Try syncing again.'
            );
          }
        },
      });
  }

  private clearResolvedChronicleEntityImages(): void {
    for (const sub of this.chronicleEntityImgSubs) sub.unsubscribe();
    this.chronicleEntityImgSubs = [];
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      for (const u of this.chronicleEntityObjectUrls) URL.revokeObjectURL(u);
    }
    this.chronicleEntityObjectUrls = [];
    this.resolvedChronicleEntityImages.set({});
  }

  private resolveChronicleEntityImages(entities: ReadonlyArray<{ id?: string; image_url?: string }>): void {
    this.clearResolvedChronicleEntityImages();
    for (const ent of entities) {
      const id = ent.id;
      const raw = (ent.image_url || '').trim();
      if (!id || !raw) continue;
      if (!this.assetService.isProtectedCampaignAssetUrl(raw)) {
        this.resolvedChronicleEntityImages.update((map) => ({ ...map, [id]: raw }));
        continue;
      }
      const sub = this.assetService
        .resolveDisplayImage(raw)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (res) => {
            if (res.isObjectUrl) this.chronicleEntityObjectUrls.push(res.src);
            this.resolvedChronicleEntityImages.update((map) => ({ ...map, [id]: res.src }));
          },
          error: () => {},
        });
      this.chronicleEntityImgSubs.push(sub);
    }
  }

  // ==========================================
  // Party Adventure Chronicle & Quest Log (#277)
  // ==========================================
  private setChronicleBusy(key: string, busy: boolean): void {
    const next = new Set(this.chronicleBusyKeys());
    if (busy) next.add(key);
    else next.delete(key);
    this.chronicleBusyKeys.set(next);
  }

  ensurePlayerChronicleLoaded(campaignName: string, force = false): void {
    if (!campaignName) return;
    if (!force && this.loadedPlayerChronicleCampaign === campaignName) return;
    this.loadedPlayerChronicleCampaign = campaignName;
    this.chronicleService.loadSessions(campaignName).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    this.chronicleService
      .loadEntities(campaignName)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (ents) => this.resolveChronicleEntityImages(ents),
        error: () => {},
      });
    this.chronicleService.loadQuests(campaignName).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    this.chronicleService.loadNotes(campaignName).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
  }

  private refreshPlayerChronicleSection(campaignName: string, section?: string): void {
    if (this.loadedPlayerChronicleCampaign !== campaignName) return;
    if (!section || section === 'sessions') {
      this.chronicleService.loadSessions(campaignName).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    }
    if (!section || section === 'entities') {
      this.chronicleService
      .loadEntities(campaignName)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (ents) => this.resolveChronicleEntityImages(ents),
        error: () => {},
      });
    }
    if (!section || section === 'quests') {
      this.chronicleService.loadQuests(campaignName).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    }
    if (!section || section === 'notes') {
      this.chronicleService.loadNotes(campaignName).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    }
  }

  onPlayerCreateChronicleNote(payload: ChronicleNoteCreateRequest): void {
    const camp = this.charState.activeCharacter()?.active_campaign;
    if (!camp || this.chronicleBusyKeys().has('save-note')) return;
    this.setChronicleBusy('save-note', true);
    this.chronicleService
      .createNote(camp, payload)
      .pipe(
        finalize(() => this.setChronicleBusy('save-note', false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (n) => {
          if (this.charState.activeCharacter()?.active_campaign !== camp) return;
          this.chronicleSaveSuccessSeq.update((s) => s + 1);
          this.rollToast.showMessage('📝 NOTE POSTED', `Shared "${n.title}" with the party.`);
        },
        error: () => {
          this.rollToast.showMessage('⚠️ NOTE FAILED', 'Could not post shared party note.');
        },
      });
  }

  onPlayerUpdateChronicleNote(event: { noteId: string; payload: ChronicleNoteUpdateRequest }): void {
    const camp = this.charState.activeCharacter()?.active_campaign;
    if (!camp || this.chronicleBusyKeys().has('save-note')) return;
    this.setChronicleBusy('save-note', true);
    this.chronicleService
      .updateNote(camp, event.noteId, event.payload)
      .pipe(
        finalize(() => this.setChronicleBusy('save-note', false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (n) => {
          if (this.charState.activeCharacter()?.active_campaign !== camp) return;
          this.chronicleSaveSuccessSeq.update((s) => s + 1);
          this.rollToast.showMessage('📝 NOTE UPDATED', `Updated "${n.title}".`);
        },
        error: () => {
          this.rollToast.showMessage('⚠️ UPDATE FAILED', 'Could not update party note.');
        },
      });
  }

  async onPlayerDeleteChronicleNote(noteId: string): Promise<void> {
    const camp = this.charState.activeCharacter()?.active_campaign;
    if (!camp) return;
    const ok = await this.confirmDialog.ask({
      title: 'Delete Party Note?',
      message: 'Remove your note from the shared party journal?',
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok || this.charState.activeCharacter()?.active_campaign !== camp) return;
    const key = `del-note:${noteId}`;
    this.setChronicleBusy(key, true);
    this.chronicleService
      .deleteNote(camp, noteId)
      .pipe(
        finalize(() => this.setChronicleBusy(key, false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          if (this.charState.activeCharacter()?.active_campaign !== camp) return;
          this.rollToast.showMessage('🗑️ NOTE DELETED', 'Removed note from party journal.');
        },
        error: () => {
          this.rollToast.showMessage('⚠️ DELETE FAILED', 'Could not delete party note.');
        },
      });
  }
}
