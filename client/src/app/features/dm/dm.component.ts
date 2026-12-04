import { Component, DestroyRef, OnDestroy, OnInit, HostListener, signal, ViewChild, Signal, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Router } from '@angular/router';
import { AuthService } from '../../core/services/auth.service';
import { RollToastService } from '../../core/services/roll-toast.service';
import { CharacterStateService } from '../../core/services/character-state.service';
import { DiceService } from '../../core/services/dice.service';
import { Subscription, Subject, EMPTY, forkJoin } from 'rxjs';
import { debounceTime, catchError, finalize, switchMap, takeUntil, tap } from 'rxjs/operators';
import { WebSocketService, WsMessage } from '../../core/services/websocket.service';
import { HomebrewService, HomebrewItem } from '../../core/services/homebrew.service';
import { BestiaryService } from '../../core/services/bestiary.service';
import { StorySceneService } from '../../core/services/story-scene.service';
import { CampaignEntityService } from '../../core/services/campaign-entity.service';
import { AssetService } from '../../core/services/asset.service';
import type { BestiaryMonster } from '../../core/models/bestiary.model';
import type { CampaignEntity } from '../../core/models/campaign-entity.model';
import type { StoryScene } from '../../core/models/story-scene.model';
import {
  Campaign,
  CampaignMessages,
  CampaignRollLog,
  RollRequest,
  Whisper,
  campaignUrl,
} from '../../core/models/campaign.model';
import {
  EncounterDifficulty,
  EncounterResponse,
  NpcResponse,
  SessionPrepResponse,
} from '../../core/models/dm-tools.model';
import {
  CombatantCondition,
  InitiativeCombatant,
} from '../../core/models/initiative.model';
import type { CharacterSchema, ClassEntry, DmModifiers, FeatureTrait } from '../../core/models/character.model';
import { PartyMember } from '../../core/models/party.model';
import {
  abilityCheckModifier,
  abilityModifier,
  effectiveSpeed,
  hasConditionAdvantage,
  hasConditionDisadvantage,
  hasExhaustionDisadvantage,
  proficiencyBonusForLevel,
  resolveRollMode,
} from '../../core/rules';
import { EncounterStorageService } from '../../core/services/encounter-storage.service';
import { environment } from '../../../environments/environment';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeCardComponent,
  ForgeEmptyStateComponent,
  ForgePageComponent,
  ForgeTab,
  ForgeTabsComponent,
  ForgeConfirmService,
} from '../../shared/ui';
import { VTTState } from '../../core/models/vtt.model';
import { BrokenPortraitTracker, sanitizePortraitUrl } from '../../core/utils/portrait';
import { CampaignHeaderComponent } from './campaign-header/campaign-header.component';
import { NotesPanelComponent } from './panels/notes-panel/notes-panel.component';
import { PartyPanelComponent } from './panels/party-panel/party-panel.component';
import { InitiativePanelComponent } from './panels/initiative-panel/initiative-panel.component';
import { GeneratorsPanelComponent } from './panels/generators-panel/generators-panel.component';
import { HomebrewPanelComponent } from './panels/homebrew-panel/homebrew-panel.component';
import { PrepPanelComponent } from './panels/prep-panel/prep-panel.component';
import { EntitiesPanelComponent } from './panels/entities-panel/entities-panel.component';
import { WhisperModalComponent } from './modals/whisper-modal/whisper-modal.component';
import { RollRequestModalComponent } from './modals/roll-request-modal/roll-request-modal.component';
import { StatblockModalComponent } from './modals/statblock-modal/statblock-modal.component';
import { NewCampaignModalComponent } from './modals/new-campaign-modal/new-campaign-modal.component';
import { AddMemberModalComponent } from './modals/add-member-modal/add-member-modal.component';
import type { OfficialLootItem } from '../../core/models/loot.model';
import { LootDistributeModalComponent } from './modals/loot-distribute-modal/loot-distribute-modal.component';
import {
  DmModifiersModalComponent,
  DmModifiersSaveEvent,
} from './modals/dm-modifiers-modal/dm-modifiers-modal.component';
import { DmInboxComponent } from './dm-inbox/dm-inbox.component';
import {
  StoryCardCastEvent,
  StoryCardImageUploadEvent,
  StoryDismissEvent,
  StorySceneReorderEvent,
  StoryScenesPanelComponent,
  StoryUploadResult,
} from './panels/story-scenes-panel/story-scenes-panel.component';
import { SceneCasterModalComponent } from './modals/scene-caster-modal/scene-caster-modal.component';
import {
  EncounterPresetsModalComponent,
  LoadPresetEvent,
  SavePresetSubmitEvent,
} from './panels/encounter-presets-modal/encounter-presets-modal.component';
import { DmLootVaultPanelComponent } from './panels/dm-loot-vault-panel/dm-loot-vault-panel.component';
import { DmChroniclePanelComponent } from './panels/dm-chronicle-panel/dm-chronicle-panel.component';
import { ChronicleService } from '../../core/services/chronicle.service';
import type {
  ChronicleNoteCreateRequest,
  ChronicleNoteUpdateRequest,
  QuestCreateRequest,
  QuestUpdateRequest,
} from '../../core/models/chronicle.model';
import type { SessionCreateRequest, SessionUpdateRequest } from '../../core/models/session.model';
import {
  CampaignLootService,
  CreateContainerPayload,
  TreasuryDepositPayload,
  UpdateContainerPayload,
} from '../../core/services/campaign-loot.service';
import type {
  EncounterPreset,
  LootContainer,
  LootStashItem,
  PartyTreasury,
} from '../../core/models/campaign-loot.model';

import { VttGridComponent } from '../campaigns/vtt-grid/vtt-grid.component';

type LoadStatus = 'loading' | 'ready' | 'error';

/** What the DM may write back to a hero's sheet from the workspace. */
interface PartyStateChanges {
  hp_current?: number;
  conditions?: string[];
  exhaustion_level?: number;
  exhaustion_bypass?: boolean;
  magic_items_suppressed?: boolean;
  dm_modifiers?: DmModifiers;
  dm_short_rest_unlocked?: boolean;
  dm_long_rest_unlocked?: boolean;
  dm_level_up_unlocked?: boolean;
  inspiration?: boolean;
}

interface PartyStatePayload extends PartyStateChanges {
  char_id?: string;
  hp_max?: number;
  hp_temp?: number;
  race?: string;
  classes?: ClassEntry[];
  senses?: string[];
  features_traits?: FeatureTrait[];
  ac?: number;
  ac_breakdown?: any;
  speed?: number;
  passive_perception?: number;
  stats?: { [key: string]: number };
  initiative_modifier?: number;
  initiative_advantage?: boolean;
  damage_resistances?: string[];
  damage_immunities?: string[];
  damage_vulnerabilities?: string[];
  save_advantages?: string[];
  level?: number;
  concentrating_on?: string | null;
  death_saves?: { successes: number; failures: number };
  inspiration?: boolean;
  exhaustion_level?: number;
  exhaustion_bypass?: boolean;
  magic_items_suppressed?: boolean;
  dm_modifiers?: DmModifiers;
  dm_short_rest_unlocked?: boolean;
  dm_long_rest_unlocked?: boolean;
  dm_level_up_unlocked?: boolean;
  version?: number;
  source?: string;
}

/**
 * Long enough that holding a hit-point button is one write, short enough that
 * the player sees the hit while it still means something.
 */
const PARTY_STATE_DEBOUNCE_MS = 400;

export type DmMasterMode = 'live' | 'prep';
export type DmLiveTab = 'initiative' | 'vtt' | 'scenes' | 'party' | 'loot' | 'chronicle' | 'notes';
export type DmPrepTab = 'homebrew' | 'generators' | 'prep' | 'entities' | 'scenes';
export type DmTab = DmLiveTab | DmPrepTab;

@Component({
  selector: 'app-dm',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ForgeBadgeComponent,
    ForgeButtonDirective,
    ForgeCardComponent,
    ForgeEmptyStateComponent,
    ForgePageComponent,
    ForgeTabsComponent,
    CampaignHeaderComponent,
    NotesPanelComponent,
    PartyPanelComponent,
    InitiativePanelComponent,
    GeneratorsPanelComponent,
    PrepPanelComponent,
    EntitiesPanelComponent,
    HomebrewPanelComponent,
    WhisperModalComponent,
    RollRequestModalComponent,
    StatblockModalComponent,
    NewCampaignModalComponent,
    AddMemberModalComponent,
    LootDistributeModalComponent,
    DmModifiersModalComponent,
    DmInboxComponent,
    StoryScenesPanelComponent,
    SceneCasterModalComponent,
    EncounterPresetsModalComponent,
    DmLootVaultPanelComponent,
    DmChroniclePanelComponent,
    VttGridComponent,
  ],
  templateUrl: './dm.component.html',
  styleUrl: './dm.component.css',
})
export class DmComponent implements OnInit, OnDestroy {
  readonly portraits = new BrokenPortraitTracker();
  dmMode: DmMasterMode = 'live';
  activeTab: DmTab = 'initiative';
  lastLiveTab: DmLiveTab = 'initiative';
  lastPrepTab: DmPrepTab = 'homebrew';

  readonly liveTabs: ForgeTab[] = [
    { id: 'initiative', label: '⚔️ Combat & Initiative' },
    { id: 'vtt', label: '🗺️ Tactical VTT Map' },
    { id: 'scenes', label: '🎬 Scene Caster' },
    { id: 'party', label: '🛡️ Party Status' },
    { id: 'loot', label: '💰 Loot & Treasury' },
    { id: 'chronicle', label: '📜 Chronicle & Quests' },
    { id: 'notes', label: '📓 Live Notes' },
  ];

  readonly prepTabs: ForgeTab[] = [
    { id: 'homebrew', label: '🐉 Bestiary & Homebrew' },
    { id: 'generators', label: '🎲 AI Generators' },
    { id: 'prep', label: '📅 Plot Architect & Session Logs' },
    { id: 'entities', label: '🏰 World Entities Vault' },
    { id: 'scenes', label: '🎭 Story Scenes' },
  ];

  get activeTabs(): ForgeTab[] {
    return this.dmMode === 'live' ? this.liveTabs : this.prepTabs;
  }

  /** Backward-compatibility alias for dmTabs */
  get dmTabs(): ForgeTab[] {
    return this.activeTabs;
  }

  @ViewChild(VttGridComponent) vttGrid?: VttGridComponent;
  @ViewChild(NotesPanelComponent) notesPanel?: NotesPanelComponent;

  get vttState(): Signal<VTTState | null> {
    return this.wsService.vttState;
  }

  userCampaigns: Campaign[] = [];
  campaignName = '';
  campaignNotes = '';
  inviteCode = '';
  isMobileViewport = signal<boolean>(false);

  goToPlayer(): void {
    this.router.navigate(['/player']);
  }
  /** The ruleset this campaign was forged under. Empty until one is selected. */
  campaignEdition = '';

  /**
   * Load outcomes are rendered, never papered over: a DM who cannot tell a failed
   * request from an empty table will hand out an invite code nobody can use.
   */
  campaignsStatus: LoadStatus = 'loading';
  partyStatus: LoadStatus = 'ready';
  isCreatingCampaign = false;

  showWhisperModal = false;
  showRollModal = false;
  showNewCampaignModal = false;
  showAddMemberModal = false;

  newCampaignTitle = '';
  newCampaignNotes = '';
  newCampaignEdition = '2014 Edition'; // Initialized in constructor

  newMemberName = '';
  newMemberClass = 'Fighter';
  newMemberLevel = 5;
  newMemberHp = 40;
  newMemberAc = 16;

  selectedStatblockCombatant: InitiativeCombatant | null = null;
  encounterDangerIndicator = '';
  showLootModal = false;
  showModifiersModal = false;
  selectedModifierMember: PartyMember | null = null;
  homebrewItems: HomebrewItem[] = [];
  officialLootItems: OfficialLootItem[] = [];
  loadingOfficialLootItems = false;

  // --- DM Story Scenes & Visual Handout Pop-ups (#288) ---
  storyScenes: StoryScene[] = [];
  storyEntities: CampaignEntity[] = [];
  selectedStorySceneId: string | null = null;
  showSceneCasterModal = false;
  loadingStoryScenes = false;
  savingStoryScene = false;
  uploadingStoryRequestId: string | null = null;
  castingStoryCardId: string | null = null;
  dismissingStoryPopup = false;
  lastCastCardId: string | null = null;
  uploadedStoryAssetResult: StoryUploadResult | null = null;
  storySaveSuccessSeq = 0;
  private loadedStoryScenesCampaign: string | null = null;
  private loadedStoryEntitiesCampaign: string | null = null;
  private loadedLootVaultCampaign: string | null = null;
  private containersResolvedCampaign: string | null = null;
  private pendingContainersReady: Array<{ camp: string; cb: () => void }> = [];
  private loadedPresetsCampaign: string | null = null;
  private presetBestiaryReqSeq = 0;

  whisperRecipient = 'All';
  whisperMessage = '';

  // --- Live table inbox ---
  showDmInbox = false;
  inboxWhispers: Whisper[] = [];
  inboxRollRequests: RollRequest[] = [];
  inboxRollLogs: CampaignRollLog[] = [];
  unreadInboxMessages = 0;
  inboxReplyRecipient = 'All';
  inboxReplyMessage = '';
  isSendingInboxReply = false;

  private readonly defaultSaveReason = 'Dragon Breath Fire Save';
  private readonly defaultInitiativeReason = 'Combat begins — roll Initiative!';

  rollTargetMember = '';
  rollType = 'saving_throw';
  rollStat = 'DEX';
  rollReason = this.defaultSaveReason;
  isSecretRoll = false;
  manualRoll: number | null = null;

  onRollTypeChange(newType: string) {
    this.rollType = newType;
    const isDefaultReason =
      !this.rollReason.trim() ||
      this.rollReason === this.defaultSaveReason ||
      this.rollReason === this.defaultInitiativeReason;

    if (newType === 'skill_check') {
      this.rollStat = 'Perception'; // Default skill
      if (isDefaultReason) this.rollReason = this.defaultSaveReason;
    } else if (newType === 'initiative') {
      this.rollStat = 'Initiative';
      if (isDefaultReason) this.rollReason = this.defaultInitiativeReason;
    } else {
      this.rollStat = 'DEX'; // Default stat
      if (isDefaultReason) this.rollReason = this.defaultSaveReason;
    }
  }

  /**
   * Only set when the DM types a level by hand. Left null, the generator follows
   * the roster — see the `avgLevel` accessor below.
   */
  private avgLevelOverride: number | null = null;
  location = 'Crypt';
  encounterDifficulty: EncounterDifficulty = 'Medium';
  encounterResult: EncounterResponse | null = null;

  /**
   * The level the encounter is balanced for: the party's real average unless the
   * DM overrode it. Held as a getter rather than a field that gets "synced" on
   * party load — the field version started at 5 and quietly stayed there.
   */
  get avgLevel(): number {
    return this.avgLevelOverride ?? (this.partyAverageLevel || 1);
  }

  set avgLevel(value: number) {
    this.avgLevelOverride = Number.isFinite(value) ? value : null;
  }

  npcConcept = 'Shady underworld broker';
  npcResult = '';
  isGeneratingNpc = false;

  prepNotes = '';
  prepResult = '';
  isGeneratingPrep = false;

  riddleTheme = '';
  riddleResult = '';
  isGeneratingRiddle = false;

  isGeneratingEncounter = false;

  availableConditions = ['Poisoned', 'Concentrating', 'Stunned', 'Unconscious', 'Blinded', 'Charmed', 'Frightened', 'Grappled', 'Incapacitated', 'Invisible', 'Paralyzed', 'Petrified', 'Prone', 'Restrained'];

  /**
   * Rosters the DM edited locally this session, keyed by campaign. Only ever
   * written from a successful fetch or a deliberate add — a failed fetch leaves
   * the party empty rather than resurrecting a stale roster as if it were live.
   */
  campaignParties: { [campaignName: string]: PartyMember[] } = {};

  partyMembers: PartyMember[] = [];
  combatants: InitiativeCombatant[] = [];
  /**
   * The combatant whose turn it is, held by id — never by index. The list is
   * re-sorted on every initiative roll and spliced on every removal, so an index
   * silently starts pointing at a different creature.
   */
  activeCombatantId: string | null = null;
  /**
   * 0 means the encounter has not started — the first Next Turn opens round 1.
   * It climbs only when the order wraps back to the top, which is the one
   * moment D&D calls a new round.
   */
  round = 0;

  newCombatantName = '';
  newCombatantInit = 10;
  newCombatantHp = 20;
  newCombatantAc = 12;

  // Quick-Add Monster Search state
  quickAddResults: BestiaryMonster[] = [];
  isSearchingBestiary = false;

  addMemberTab: 'existing' | 'custom' | 'invite' = 'existing';
  selectedExistingCharId = '';

  private readonly destroyRef = inject(DestroyRef);
  private readonly storySceneService = inject(StorySceneService);
  private readonly campaignEntityService = inject(CampaignEntityService);
  private readonly assetService = inject(AssetService);
  readonly campaignLootService = inject(CampaignLootService);
  readonly chronicleService = inject(ChronicleService);

  // --- Party Adventure Chronicle (#277) ---
  chronicleBusyKeys: ReadonlySet<string> = new Set();
  chronicleSaveSuccessSeq = 0;
  private loadedChronicleCampaign: string | null = null;

  // --- DM Campaign Toolkit (#276): Encounter Presets, Party Treasury & Corpse Loot ---
  showEncounterPresetsModal = false;
  savingEncounterPreset = false;
  presetSaveSuccessSeq = 0;
  loadingPresetId: string | null = null;
  presetBestiaryResults: BestiaryMonster[] = [];
  searchingPresetBestiary = false;
  lootVaultBusyKey: string | null = null;
  lootVaultSaveSuccessSeq = 0;
  prefillLootCombatant: { id: string; name: string } | null = null;

  constructor(
    private confirmDialog: ForgeConfirmService,
    private rollToast: RollToastService,
    private dice: DiceService,
    private http: HttpClient,
    public charState: CharacterStateService,
    private wsService: WebSocketService,
    private auth: AuthService, private router: Router,
    private encounterStorage: EncounterStorageService,
    private homebrewService: HomebrewService,
    private bestiaryService: BestiaryService
  ) {}

  setDmMode(mode: DmMasterMode): void {
    if (this.dmMode === mode) return;

    if (this.dmMode === 'live') {
      this.lastLiveTab = this.activeTab as DmLiveTab;
    } else {
      this.lastPrepTab = this.activeTab as DmPrepTab;
    }

    this.dmMode = mode;
    this.activeTab = mode === 'live' ? this.lastLiveTab : this.lastPrepTab;
    if (this.activeTab !== 'loot') {
      this.prefillLootCombatant = null;
    }
    if (this.activeTab === 'scenes') {
      this.ensureStoryScenesLoaded();
    } else if (this.activeTab === 'loot') {
      this.ensureLootVaultLoaded();
    } else if (this.activeTab === 'chronicle') {
      this.ensureChronicleLoaded();
    }
  }

  onTabChange(tabId: string): void {
    this.activeTab = tabId as DmTab;
    if (this.dmMode === 'live') {
      this.lastLiveTab = tabId as DmLiveTab;
    } else {
      this.lastPrepTab = tabId as DmPrepTab;
    }
    if (tabId !== 'loot') {
      this.prefillLootCombatant = null;
    }
    if (tabId === 'scenes') {
      this.ensureStoryScenesLoaded();
    } else if (tabId === 'loot') {
      this.ensureLootVaultLoaded();
    } else if (tabId === 'chronicle') {
      this.ensureChronicleLoaded();
    }
  }

  openSceneCasterModal(): void {
    this.showSceneCasterModal = true;
    this.ensureStoryScenesLoaded();
  }

  openStoryPrepFromCaster(): void {
    this.showSceneCasterModal = false;
    this.dmMode = 'prep';
    this.activeTab = 'scenes';
    this.lastPrepTab = 'scenes';
    this.ensureStoryScenesLoaded();
  }

  openVTT(): void {
    this.dmMode = 'live';
    this.activeTab = 'vtt';
    this.lastLiveTab = 'vtt';
    if (this.vttGrid) {
      this.vttGrid.isMinimized = false;
    }
    this.wsService.sendVttToggle(true);
  }

  // The campaign whose party/socket is currently live, so re-picking the same
  // one from the dropdown does not refetch it.
  private activeWorkspace: string | null = null;
  private wsSub: Subscription | null = null;
  private openedSub: Subscription | null = null;

  /**
   * Whether the tracker currently holds a real fight for this campaign. The
   * party fetch used to seed it unconditionally; doing that over a restored
   * encounter would wipe it moments after it reappeared.
   */
  private hasLiveEncounter = false;

  private pendingPartyState = new Map<string, PartyStateChanges>();
  private partyStateSubjects = new Map<string, Subject<void>>();
  private encounterSyncSubject = new Subject<{
    campaignName: string;
    generation: number;
    state: { round: number; activeCombatantId: string | null; combatants: InitiativeCombatant[] };
  } | null>();
  private readonly cancelEncounterSync$ = new Subject<void>();
  private encounterSub?: Subscription;
  private encounterGeneration = 0;
  private pendingEncounterSyncGeneration: number | null = null;
  private inFlightEncounterGeneration: number | null = null;

  onlineCharacters = new Set<string>();

  private campaignInitialLoad = new Set<string>();
  private mq?: MediaQueryList;
  private readonly mqListener = (e: MediaQueryListEvent) => this.isMobileViewport.set(e.matches);

  ngOnInit() {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.mq = window.matchMedia('(max-width: 1023px)');
      this.isMobileViewport.set(this.mq.matches);
      this.mq.addEventListener('change', this.mqListener);
    }

    this.loadCampaigns();

    this.encounterSub = this.encounterSyncSubject.pipe(
      debounceTime(500),
      switchMap((job) => {
        if (!job || job.campaignName !== this.campaignName || job.generation !== this.encounterGeneration) {
          this.pendingEncounterSyncGeneration = null;
          return EMPTY;
        }
        this.pendingEncounterSyncGeneration = null;
        this.inFlightEncounterGeneration = job.generation;
        return this.http.post<any>(campaignUrl(job.campaignName, 'encounter'), job.state).pipe(
          takeUntil(this.cancelEncounterSync$),
          tap((resp) => {
            if (job.campaignName !== this.campaignName || job.generation !== this.encounterGeneration) {
              return;
            }
            if (resp && typeof resp.danger_indicator === 'string') {
              this.encounterDangerIndicator = resp.danger_indicator;
            }
          }),
          catchError((e) => {
            console.error('Failed to sync encounter state', e);
            this.rollToast.showMessage('⚠️ ENCOUNTER SYNC FAILED', 'Encounter changes stayed in this browser.');
            return EMPTY;
          }),
          finalize(() => {
            if (this.inFlightEncounterGeneration === job.generation) {
              this.inFlightEncounterGeneration = null;
            }
          })
        );
      })
    ).subscribe();

    // Every (re)connect re-reads the thread, so a dropped socket costs nothing
    // and nobody ever has to reload the page to catch up.
    this.openedSub = this.wsService.opened$.subscribe((campaignName) => {
      if (campaignName === this.campaignName) {
        const isCatchUp = this.campaignInitialLoad.has(campaignName);
        this.campaignInitialLoad.add(campaignName);
        this.loadCampaignMessages(campaignName, isCatchUp);
        this.ensureLootVaultLoaded(isCatchUp);
        this.ensurePresetsLoaded(isCatchUp);
        if (isCatchUp) {
          if (this.activeTab === 'chronicle') {
            this.ensureChronicleLoaded(true);
          } else if (this.loadedChronicleCampaign === campaignName) {
            this.loadedChronicleCampaign = null;
          }
        }
      }
    });

    this.wsSub = this.wsService.messages$.subscribe((msg: WsMessage) => {
      const payload = msg['payload'];
      if (!payload) return;

      if (msg.type === 'presence_sync') {
        this.onlineCharacters = new Set(payload as string[]);
        this.partyMembers = this.partyMembers.map(m => {
          const isOnline = this.onlineCharacters.has(m.name);
          m.isOnline = isOnline;
          return { ...m, isOnline };
        });
      } else if (msg.type === 'presence_update') {
        if (payload.status === 'online') {
          this.onlineCharacters.add(payload.character);
        } else {
          this.onlineCharacters.delete(payload.character);
        }
        const isOnline = payload.status === 'online';
        this.partyMembers = this.partyMembers.map(m => {
          if (m.name === payload.character) {
            m.isOnline = isOnline;
            return { ...m, isOnline };
          }
          return m;
        });
      } else if (msg.type === 'roll_request') {
        // Echo of what this DM (or a co-DM) just asked for — it belongs on the
        // board immediately so the answer has somewhere to land.
        this.cancelSupersededRollRequests(payload);
        this.upsertRollRequest(payload, false);
      } else if (msg.type === 'homebrew_created') {
        if (this.campaignName) {
          this.homebrewService.loadHomebrew(this.campaignName).subscribe();
        }
      } else if (msg.type === 'roll_result') {
        // A missed request comes down this same channel with no result on it — the
        // player never rolled. It still has to reach the board, or the request sits
        // there as "waiting" for the rest of the session.
        if (payload.status === 'missed') {
          this.upsertRollRequest(payload, true);
          this.rollToast.showMessage(
            `⌛ NO ANSWER: ${payload.char_name}`,
            `${this.formatRollSummary(payload.roll_type, payload.stat)} went unanswered.`
          );
          return;
        }

        const result = payload.result;
        if (!result) return;

        this.upsertRollRequest(payload, true);

        if (payload.roll_type === 'initiative' || payload.stat?.toLowerCase() === 'initiative') {
          const match = this.combatants.find((c) =>
            payload.target_char_id
              ? c.char_id === payload.target_char_id
              : c.name.toLowerCase() === (payload.char_name || '').toLowerCase()
          );
          if (match) {
            this.combatants = this.sortCombatants(
              this.combatants.map((c) => (c.id === match.id ? { ...c, initiative: result.total } : c))
            );
            this.persistEncounter();
          }
        }

        // The mode belongs in the headline: a 24 rolled with advantage and a 24
        // rolled straight are different facts at the table.
        const mode = result.mode && result.mode !== 'normal' ? ` (${result.mode})` : '';
        const secret = payload.rolled_by === 'dm';
        this.rollToast.showMessage(
          `${secret ? '🔒 SECRET ROLL' : '🎲 ROLL RESULT'}: ${payload.char_name}`,
          `${this.formatRollSummary(payload.roll_type, payload.stat)} = ${result.total}${mode}` +
            (secret ? ' — the player was not asked.' : '')
        );
      } else if (msg.type === 'party_member_joined') {
        this.loadParty();
      } else if (msg.type === 'party_update') {
        this.applyPartyUpdate(payload);
      } else if (msg.type === 'encounter_update') {
        if (
          this.pendingEncounterSyncGeneration === this.encounterGeneration ||
          this.inFlightEncounterGeneration === this.encounterGeneration
        ) {
          return;
        }
        if (payload && Array.isArray(payload.combatants)) {
          this.combatants = this.sortCombatants(payload.combatants);
          this.syncPartyMembersOntoCombatants();
          this.activeCombatantId = payload.activeCombatantId ?? null;
          this.round = typeof payload.round === 'number' ? payload.round : 0;
          this.hasLiveEncounter = this.combatants.length > 0;
          if (typeof payload.danger_indicator === 'string') {
            this.encounterDangerIndicator = payload.danger_indicator;
          }
          if (this.campaignName) {
            if (this.hasLiveEncounter) {
              this.encounterStorage.save(this.campaignName, {
                round: this.round,
                activeCombatantId: this.activeCombatantId,
                combatants: this.combatants,
              });
            } else {
              this.encounterStorage.clear(this.campaignName);
            }
          }
        }
      } else if (msg.type === 'whisper') {
        const isOwnWhisper = payload.sender === 'DM';
        this.addInboxWhisper(payload, !isOwnWhisper);
        if (!isOwnWhisper) {
          this.rollToast.showMessage(`💬 ${payload.sender} REPLIED`, payload.message);
        }
      } else if (msg.type === 'campaign_roll') {
        const rollLog = payload as CampaignRollLog | undefined;
        if (!rollLog) return;
        this.addInboxRollLog(rollLog, true);
        const prefix = rollLog.visibility === 'dm' ? '🔒 WHISPER ROLL' : '🎲 SHEET ROLL';
        this.rollToast.showMessage(
          `${prefix}: ${rollLog.char_name}`,
          `${rollLog.roll_label} = ${rollLog.total} (${rollLog.formula})`
        );
      } else if (msg.type === 'treasury_update') {
        this.campaignLootService.applyTreasuryUpdate(payload as PartyTreasury);
      } else if (msg.type === 'loot_containers_update') {
        this.campaignLootService.applyContainersUpdate(
          payload as LootContainer[],
          msg['campaign_name'] as string | undefined
        );
      } else if (msg.type === 'loot_claimed') {
        if (payload?.claimant_name && payload?.summary) {
          const dest = payload.target === 'treasury' ? ' → Party Treasury' : '';
          this.rollToast.showMessage(
            '🎁 LOOT CLAIMED',
            `${payload.claimant_name} looted ${payload.summary} from ${payload.container_name || 'container'}${dest}.`
          );
        }
        if (payload?.target === 'character') {
          this.loadParty();
        }
      } else if (msg.type === 'chronicle_update') {
        if (this.campaignName && (!payload?.campaign_name || payload.campaign_name === this.campaignName)) {
          this.refreshChronicleSection(payload?.section);
        }
      }
    });
  }

  @HostListener('document:visibilitychange')
  onVisibilityChange(): void {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible' && this.campaignName) {
      this.loadCampaignMessages(this.campaignName, true);
      this.restoreEncounter(this.campaignName);
      this.ensureLootVaultLoaded(true);
      if (this.activeTab === 'chronicle') {
        this.ensureChronicleLoaded(true);
      } else if (this.loadedChronicleCampaign === this.campaignName) {
        this.loadedChronicleCampaign = null;
      }
    }
  }

  @HostListener('window:beforeunload', ['$event'])
  unloadNotification($event: any) {
    if (this.pendingPartyState.size > 0) {
      $event.returnValue = true;
    }
  }

  ngOnDestroy() {
    this.mq?.removeEventListener('change', this.mqListener);
    this.wsSub?.unsubscribe();
    this.openedSub?.unsubscribe();
    this.encounterSub?.unsubscribe();
    this.encounterSyncSubject.complete();
    this.cancelEncounterSync$.complete();

    this.flushAllPendingPartyState(this.campaignName);
    // Drop DM-only hidden corpses, dm_notes, and presets on route teardown so
    // switching to /player or sharing a tabletop device cannot leak DM state.
    this.campaignLootService.reset(null);
    this.chronicleService.reset(null);

    // Unsubscribing only stops this page from listening; the socket itself stays
    // up, and the service holds exactly one. Left open, the server goes on
    // routing every whisper and secret roll to a `role=dm` channel nobody is
    // reading — including the ones it would otherwise have kept private.
    this.wsService.disconnect();
  }

  // --- Live table inbox ---

  onDmInboxOpenChange(open: boolean) {
    this.showDmInbox = open;
    if (open) {
      this.unreadInboxMessages = 0;
    }
  }

  private findPartyTarget(value: string): PartyMember | undefined {
    return (
      this.partyMembers.find((m) => Boolean(m.char_id && m.char_id === value)) ||
      this.partyMembers.find((m) => !m.char_id && m.name === value) ||
      this.partyMembers.find((m) => m.name === value)
    );
  }

  /** Whispers back to a player from inside the inbox, without leaving the thread. */
  sendInboxReply() {
    const message = this.inboxReplyMessage.trim();
    if (!message || this.isSendingInboxReply) return;

    const target = this.inboxReplyRecipient === 'All' ? undefined : this.findPartyTarget(this.inboxReplyRecipient);
    const payload: Record<string, any> = {
      sender: 'DM',
      recipient: target?.name || this.inboxReplyRecipient,
      message,
    };
    if (target?.char_id) {
      payload['recipient_character_id'] = target.char_id;
    }

    this.isSendingInboxReply = true;
    this.http
      .post<{ whisper: Whisper }>(campaignUrl(this.campaignName, 'whisper'), payload)
      .subscribe({
        next: (res) => {
          this.isSendingInboxReply = false;
          this.inboxReplyMessage = '';
          // Thread it locally too: the socket echo is a nicety, not a guarantee.
          if (res?.whisper) {
            this.addInboxWhisper(res.whisper, false);
          }
        },
        error: () => {
          this.isSendingInboxReply = false;
          this.rollToast.showMessage('⚠️ WHISPER NOT SENT', 'The whisper did not reach the table.');
        },
      });
  }

  async onReportWhisper(whisper: Whisper): Promise<void> {
    if (!this.campaignName || !whisper.id) return;
    const requestedCampaign = this.campaignName;
    const reason = await this.confirmDialog.askPrompt({
      title: 'Report Message',
      message: 'Describe why this table message should be reviewed by moderators.',
      promptLabel: 'Reason',
      promptPlaceholder: 'Enter report reason...',
      confirmLabel: 'Submit Report',
      tone: 'danger',
    });
    if (!reason) return;

    this.http
      .post<{ success: boolean; message: string }>(
        `${environment.apiBaseUrl}/campaigns/${encodeURIComponent(requestedCampaign)}/whispers/${encodeURIComponent(whisper.id)}/report`,
        { reason }
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.inboxWhispers = this.inboxWhispers.map((w) =>
            w.id === whisper.id ? { ...w, has_open_report: true } : w
          );
          this.rollToast.showMessage('REPORT SUBMITTED', 'Whisper has been reported to moderators.');
        },
        error: (err) => {
          const detail = err.error?.detail || 'Failed to submit report.';
          this.rollToast.showMessage('REPORT FAILED', detail);
        },
      });
  }

  /**
   * `isCatchUp` is the reconnect case: the thread is merged rather than replaced,
   * so anything that happened while the socket was down still lands as unread
   * instead of silently filling in.
   */
  private loadCampaignMessages(campaignName: string, isCatchUp = false) {
    this.http
      .get<CampaignMessages>(campaignUrl(campaignName, 'messages'))
      .subscribe({
        next: (messages) => {
          if (campaignName !== this.campaignName) return;

          if (!isCatchUp) {
            this.inboxWhispers = [...(messages.whispers || [])].sort(
              (a, b) => this.timestampSortValue(a.timestamp) - this.timestampSortValue(b.timestamp)
            );
            this.inboxRollRequests = [...(messages.roll_requests || [])].sort(
              (a, b) => this.timestampSortValue(a.created_at) - this.timestampSortValue(b.created_at)
            );
            this.inboxRollLogs = [...(messages.roll_logs || [])].sort(
              (a, b) => this.timestampSortValue(a.created_at) - this.timestampSortValue(b.created_at)
            );
            this.unreadInboxMessages = 0;
            return;
          }

          for (const whisper of messages.whispers || []) {
            this.addInboxWhisper(whisper, whisper.sender !== 'DM');
          }
          for (const request of messages.roll_requests || []) {
            this.mergeRollRequestFromHistory(request);
          }
          for (const rollLog of messages.roll_logs || []) {
            this.addInboxRollLog(rollLog, true);
          }
        },
        error: () => {
          if (isCatchUp || campaignName !== this.campaignName) return;
          this.inboxWhispers = [];
          this.inboxRollRequests = [];
          this.inboxRollLogs = [];
          this.unreadInboxMessages = 0;
        },
      });
  }

  /** Only a request we have never seen, or one that changed state, is news. */
  private mergeRollRequestFromHistory(request: RollRequest) {
    const existing = request.id
      ? this.inboxRollRequests.find((item) => item.id === request.id)
      : undefined;
    if (existing && existing.status === request.status) return;

    this.upsertRollRequest(request, request.status === 'resolved');
  }

  private addInboxWhisper(whisper: Whisper, markUnread: boolean) {
    if (whisper.id && this.inboxWhispers.some((item) => item.id === whisper.id)) return;

    this.inboxWhispers = [...this.inboxWhispers, whisper].sort(
      (a, b) => this.timestampSortValue(a.timestamp) - this.timestampSortValue(b.timestamp)
    );

    if (markUnread && !this.showDmInbox) {
      this.unreadInboxMessages += 1;
    }
  }

  private addInboxRollLog(rollLog: CampaignRollLog, markUnread: boolean) {
    if (rollLog.id && this.inboxRollLogs.some((item) => item.id === rollLog.id)) return;

    this.inboxRollLogs = [...this.inboxRollLogs, rollLog].sort(
      (a, b) => this.timestampSortValue(a.created_at) - this.timestampSortValue(b.created_at)
    );

    if (markUnread && !this.showDmInbox) {
      this.unreadInboxMessages += 1;
    }
  }

  /**
   * A new ask retires the hero's previous unanswered one — the same rule the
   * server applies when it stores the request, mirrored so the board does not
   * keep showing a request nobody will ever roll.
   */
  private cancelSupersededRollRequests(request: RollRequest) {
    this.inboxRollRequests = this.inboxRollRequests.map((item) =>
      item.id !== request.id &&
      item.char_filename === request.char_filename &&
      item.status === 'pending'
        ? { ...item, status: 'cancelled' }
        : item
    );
  }

  /** Roll requests arrive twice — once when issued, once answered. */
  private upsertRollRequest(request: RollRequest, markUnread: boolean) {
    const index = request.id
      ? this.inboxRollRequests.findIndex((item) => item.id === request.id)
      : -1;

    if (index >= 0) {
      const next = [...this.inboxRollRequests];
      next[index] = request;
      this.inboxRollRequests = next;
    } else {
      this.inboxRollRequests = [...this.inboxRollRequests, request].sort(
        (a, b) => this.timestampSortValue(a.created_at) - this.timestampSortValue(b.created_at)
      );
    }

    if (markUnread && !this.showDmInbox) {
      this.unreadInboxMessages += 1;
    }
  }

  private timestampSortValue(timestamp?: string): number {
    if (!timestamp) return 0;
    const normalized = timestamp.includes('T') ? timestamp : `${timestamp.replace(' ', 'T')}Z`;
    const value = new Date(normalized).getTime();
    return Number.isNaN(value) ? 0 : value;
  }

  /** The vault is only needed for the "existing hero" picker, so it loads with it. */
  openAddMemberModal() {
    this.showAddMemberModal = true;
    this.charState.ensureLoaded().subscribe();
  }

  // --- Session board (presentation only, derived from the live workspace state) ---

  /**
   * The ruleset every DM tool resolves against: the campaign's own, falling back
   * to the edition toggle for a campaign saved before the field existed. Nothing
   * here may be a string literal — a 2024 table used to get 2014 content with no
   * sign that it had happened.
   */
  get activeEdition(): string {
    return this.campaignEdition || this.charState.dndEdition();
  }

  /** `2014` / `2024`, for the badge that tells the DM which one is live. */
  get editionShort(): string {
    return this.activeEdition.includes('2024') ? '2024' : '2014';
  }

  get partyAverageLevel(): number {
    if (this.partyMembers.length === 0) return 0;
    const total = this.partyMembers.reduce((sum, member) => sum + (member.level || 0), 0);
    return Math.round(total / this.partyMembers.length);
  }

  get currentTurnName(): string {
    return this.combatants.find((c) => c.id === this.activeCombatantId)?.name || '—';
  }

  get roundLabel(): string {
    return this.round > 0 ? `Round ${this.round}` : 'Not started';
  }

  hpPercent(member: PartyMember): number {
    if (!member.hp_max) return 0;
    return Math.max(0, Math.min(100, (member.hp_current / member.hp_max) * 100));
  }

  trackPartyMember(_index: number, member: PartyMember): string {
    return member.char_id || member.name;
  }

  loadCampaigns() {
    this.campaignsStatus = 'loading';
    this.http.get<Campaign[]>(`${environment.apiBaseUrl}/campaigns/`).subscribe({
      next: (camps) => {
        // Only keep campaigns where the user has the DM role
        this.userCampaigns = (camps || []).filter((c) => c.role === 'dm');
        this.campaignsStatus = 'ready';

        if (this.userCampaigns.length === 0) {
          this.clearWorkspace();
          return;
        }

        if (!this.userCampaigns.some((c) => c.campaign_name === this.campaignName)) {
          this.campaignName = this.userCampaigns[0].campaign_name;
        }
        this.onCampaignSelect();
      },
      error: (err) => {
        if (this.handleAuthFailure(err)) return;
        this.userCampaigns = [];
        this.campaignsStatus = 'error';
        this.clearWorkspace();
      }
    });
  }

  /**
   * An expired session is not a workspace error — it is a login. Anything else
   * has to surface as a visible failure the DM can retry.
   */
  private handleAuthFailure(error: unknown): boolean {
    if (error instanceof HttpErrorResponse) {
      if (error.status === 401) {
        this.auth.logout();
        return true;
      }
      if (error.status === 403) {
        this.rollToast.showMessage('🚫 FORBIDDEN', 'You do not have DM permissions for this action or campaign.');
        this.router.navigate(['/']);
        return true;
      }
    }
    return false;
  }

  private cancelPendingEncounterSync(): void {
    this.pendingEncounterSyncGeneration = null;
    this.inFlightEncounterGeneration = null;
    this.cancelEncounterSync$.next();
    this.encounterSyncSubject.next(null);
  }

  /** Drops every trace of the previous campaign so nothing lingers on screen. */
  private clearWorkspace() {
    this.encounterGeneration += 1;
    this.cancelPendingEncounterSync();
    this.flushAllPendingPartyState(null);
    this.activeWorkspace = null;
    this.campaignName = '';
    this.campaignNotes = '';
    this.inviteCode = '';
    this.campaignEdition = '';
    this.partyMembers = [];
    this.partyStatus = 'ready';
    this.avgLevelOverride = null;
    this.rollTargetMember = '';
    this.combatants = [];
    this.activeCombatantId = null;
    this.round = 0;
    this.hasLiveEncounter = false;
    this.inboxWhispers = [];
    this.inboxRollRequests = [];
    this.unreadInboxMessages = 0;
    this.showDmInbox = false;

    // Clear generators
    this.prepResult = '';
    this.prepNotes = '';
    this.riddleResult = '';
    this.riddleTheme = '';
    this.encounterResult = null;
    this.npcResult = '';
    this.homebrewItems = [];
    this.showLootModal = false;
    this.resetLootToolkitState(null);
    this.resetStorySceneState();
  }

  private resetLootToolkitState(campaignName: string | null): void {
    this.showEncounterPresetsModal = false;
    this.savingEncounterPreset = false;
    this.loadingPresetId = null;
    this.presetBestiaryResults = [];
    this.searchingPresetBestiary = false;
    this.lootVaultBusyKey = null;
    this.prefillLootCombatant = null;
    this.loadedLootVaultCampaign = null;
    this.containersResolvedCampaign = null;
    this.pendingContainersReady = [];
    this.loadedPresetsCampaign = null;
    this.presetBestiaryReqSeq += 1;
    this.campaignLootService.reset(campaignName);
    this.chronicleBusyKeys = new Set();
    this.loadedChronicleCampaign = null;
    this.chronicleService.reset(campaignName);
  }

  private resetStorySceneState(): void {
    this.storyScenes = [];
    this.storyEntities = [];
    this.selectedStorySceneId = null;
    this.loadedStoryScenesCampaign = null;
    this.loadedStoryEntitiesCampaign = null;
    this.showSceneCasterModal = false;
    this.loadingStoryScenes = false;
    this.savingStoryScene = false;
    this.uploadingStoryRequestId = null;
    this.castingStoryCardId = null;
    this.dismissingStoryPopup = false;
    this.lastCastCardId = null;
    this.uploadedStoryAssetResult = null;
  }

  onCampaignSelect() {
    if (!this.campaignName || this.activeWorkspace === this.campaignName) return;
    const previousCampaign = this.activeWorkspace;
    const pendingNotes = this.notesPanel?.consumePendingNotes();
    if (previousCampaign && pendingNotes !== null && pendingNotes !== undefined) {
      this.saveCampaignNotes(previousCampaign, pendingNotes);
    }
    this.flushAllPendingPartyState(previousCampaign);

    this.encounterGeneration += 1;
    this.cancelPendingEncounterSync();
    const isFirstLoad = this.activeWorkspace === null;
    this.activeWorkspace = this.campaignName;

    const selected = this.userCampaigns.find((c) => c.campaign_name === this.campaignName);
    // No code yet — the DM forges one from the header button when they need it.
    this.inviteCode = selected?.invite_code || '';
    this.campaignNotes = selected?.notes || '';
    // Blank for a campaign forged before the field existed; the toggle covers it.
    this.campaignEdition = selected?.dnd_edition || '';
    if (selected?.dnd_edition) {
      this.charState.dndEdition.set(selected.dnd_edition);
      if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.setAttribute(
          'data-edition',
          selected.dnd_edition.includes('2024') ? '2024' : '2014'
        );
      }
    }

    // Before anything async: an encounter left running in this campaign is put
    // straight back on the table, so the fight is on screen while the roster is
    // still in flight rather than flashing empty first.
    this.restoreEncounter(this.campaignName);

    // A level typed for the previous table says nothing about this one, so the
    // generator goes back to following the roster.
    this.avgLevelOverride = null;

    // role=dm means the server routes every whisper and roll result here, even
    // the private ones addressed to a single hero.
    this.wsService.connect(this.campaignName, {});

    this.showDmInbox = false;
    this.inboxReplyMessage = '';
    this.inboxReplyRecipient = 'All';
    this.homebrewItems = [];
    this.showLootModal = false;
    this.resetLootToolkitState(this.campaignName);
    this.resetStorySceneState();
    this.loadParty();
    if (this.activeTab === 'scenes') {
      this.ensureStoryScenesLoaded();
    } else if (this.activeTab === 'loot') {
      this.ensureLootVaultLoaded();
    }

    if (!isFirstLoad) {
      this.rollToast.showMessage('🏰 CAMPAIGN SWITCHED', `Active workspace set to "${this.campaignName}".`);
    }
  }

  /** Also the retry target for the party error state, hence its own method. */
  loadParty() {
    if (!this.campaignName) return;
    const requestedCampaign = this.campaignName;

    this.partyStatus = 'loading';
    this.http
      .get<any[]>(campaignUrl(requestedCampaign, 'party'))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (chars) => {
          if (requestedCampaign !== this.campaignName) return;
          const serverMembers: PartyMember[] = (chars || []).map((char) => ({
            char_id: char.char_id,
            name: char.char_name || 'Unknown',
            char_class: char.char_class || 'Unknown',
            level: char.char_level || 1,
            race: char.race,
            classes: char.classes,
            dnd_edition: char.dnd_edition,
            ruleset_version: char.ruleset_version,
            hp_current: char.hp_current ?? char.hp_max ?? 10,
            hp_max: char.hp_max ?? 10,
            hp_temp: char.hp_temp ?? 0,
            ac: char.armor_class ?? 10,
            ac_breakdown: char.ac_breakdown,
            speed: char.speed,
            passive_perception: char.passive_perception ?? 10,
            // The sheet has carried conditions all along; the workspace used to
            // throw them away and start every session from a clean hero.
            conditions: char.conditions || [],
            senses: char.senses || [],
            features_traits: char.features_traits || [],
            damage_resistances: char.damage_resistances || [],
            damage_immunities: char.damage_immunities || [],
            damage_vulnerabilities: char.damage_vulnerabilities || [],
            save_advantages: char.save_advantages || [],
            concentrating_on: char.concentrating_on ?? null,
            death_saves: char.death_saves,
            inspiration: !!char.inspiration,
            exhaustion_level: char.exhaustion_level ?? 0,
            exhaustion_bypass: !!char.exhaustion_bypass,
            magic_items_suppressed: !!char.magic_items_suppressed,
            dm_modifiers: char.dm_modifiers,
            dm_short_rest_unlocked: !!char.dm_short_rest_unlocked,
            dm_long_rest_unlocked: !!char.dm_long_rest_unlocked,
            dm_level_up_unlocked: !!char.dm_level_up_unlocked,
            initiative_modifier: char.initiative_modifier,
            initiative_advantage: !!char.initiative_advantage,
            stats: char.stats || { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 },
            portrait: sanitizePortraitUrl(char.char_portrait),
            owner_username: char.owner_username,
            isOnline: this.onlineCharacters.has(char.char_name || '')
          }));
          const customMembers = this.readCustomPartyMembers(requestedCampaign);
          this.partyMembers = [...serverMembers, ...customMembers];
          this.campaignParties[requestedCampaign] = [...this.partyMembers];
          this.partyStatus = 'ready';
          this.rollTargetMember = this.partyMembers[0]?.char_id || this.partyMembers[0]?.name || '';
          this.seedInitiativeFromParty();
          this.syncPartyMembersOntoCombatants();
        },
        error: (err) => {
          if (requestedCampaign !== this.campaignName) return;
          if (this.handleAuthFailure(err)) return;
          // The roster is unknown, not empty — say so instead of inventing heroes.
          this.partyMembers = [];
          this.partyStatus = 'error';
          this.rollTargetMember = '';
          this.seedInitiativeFromParty();
        }
      });
  }

  getSelectedHero() {
    if (!this.selectedExistingCharId) return null;
    return this.charState.characters().find((c) => c.char_id === this.selectedExistingCharId) || null;
  }

  addExistingPartyMember() {
    const char = this.getSelectedHero();
    if (!char || !char.char_id) return;

    const charFilename = `${char.char_name.toLowerCase().replace(/\s+/g, '_')}_${char.char_id}.json`;

    this.http.post(campaignUrl(this.campaignName, 'party/members'), {
      char_filename: charFilename,
      character_id: char.char_id
    }).subscribe({
      next: () => {
        this.rollToast.showMessage('✅ MEMBER ADDED', `${char.char_name} has joined the campaign.`);
        this.loadParty();
        this.showAddMemberModal = false;
      },
      error: (err) => {
        if (!this.handleAuthFailure(err)) {
          this.rollToast.showMessage('❌ ERROR', 'Failed to add member to the campaign.');
        }
      }
    });
  }

  private customMembersStorageKey(campaign: string): string {
    return `phyrexian_forge_paper_party_${campaign}`;
  }

  private readCustomPartyMembers(campaign: string): PartyMember[] {
    if (!campaign) return [];
    try {
      const raw = localStorage.getItem(this.customMembersStorageKey(campaign));
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private saveCustomPartyMembers(campaign: string, members: PartyMember[]): void {
    if (!campaign) return;
    try {
      const paperOnly = members.filter((m) => !m.char_id);
      if (paperOnly.length > 0) {
        localStorage.setItem(this.customMembersStorageKey(campaign), JSON.stringify(paperOnly));
      } else {
        localStorage.removeItem(this.customMembersStorageKey(campaign));
      }
    } catch {
      // Ignore storage quota/mode restrictions.
    }
  }

  addCustomPartyMember(): void {
    const name = this.newMemberName.trim();
    if (!name || !this.campaignName) return;

    const hp = Math.max(1, Number(this.newMemberHp) || 10);
    const ac = Math.max(1, Number(this.newMemberAc) || 10);
    const level = Math.max(1, Math.min(20, Number(this.newMemberLevel) || 1));
    const paperHero: PartyMember = {
      name,
      char_class: this.newMemberClass.trim() || 'Adventurer',
      level,
      hp_current: hp,
      hp_max: hp,
      ac,
      passive_perception: 10,
      conditions: [],
      stats: { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 },
    };

    this.partyMembers = [...this.partyMembers, paperHero];
    this.campaignParties[this.campaignName] = [...this.partyMembers];
    this.saveCustomPartyMembers(this.campaignName, this.partyMembers);
    this.seedInitiativeFromParty();
    this.newMemberName = '';
    this.showAddMemberModal = false;
    this.rollToast.showMessage('📝 PAPER HERO ADDED', `${name} added to the table roster.`);
  }

  longRestParty(): void {
    if (!this.campaignName) return;
    this.http.post<any>(campaignUrl(this.campaignName, 'party/long-rest'), {}).subscribe({
      next: (res) => {
        this.rollToast.showMessage(
          '⛺ LONG REST COMPLETE',
          res?.message || 'Party HP, spell slots, hit dice, and exhaustion updated.'
        );
        this.loadParty();
      },
      error: (err) => {
        if (!this.handleAuthFailure(err)) {
          this.rollToast.showMessage('❌ ERROR', 'Could not apply party long rest.');
        }
      },
    });
  }

  openLootModal() {
    this.showLootModal = true;
    const camp = this.campaignName;
    if (camp) {
      this.homebrewService
        .loadHomebrew(camp)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (items) => {
            if (this.campaignName === camp) {
              this.homebrewItems = items || [];
            }
          },
          error: () => {
            // Non-blocking: DM can still award currency, official SRD, or custom items
          },
        });
    }
  }

  loadOfficialLootItems(): void {
    if (this.officialLootItems.length > 0 || this.loadingOfficialLootItems) return;
    this.loadingOfficialLootItems = true;
    this.http
      .get<OfficialLootItem[]>(`${environment.apiBaseUrl}/rules/items`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (items) => {
          this.officialLootItems = (items || []).slice().sort((a, b) => a.name.localeCompare(b.name));
          this.loadingOfficialLootItems = false;
        },
        error: () => {
          this.loadingOfficialLootItems = false;
          this.rollToast.showMessage('⚠️ CATALOG UNAVAILABLE', 'Could not load official D&D items catalog.');
        },
      });
  }

  copyInviteCode() {
    // A placeholder code copied to the clipboard is worse than none: the players
    // it is handed to simply cannot join.
    if (!this.inviteCode) {
      this.rollToast.showMessage('⚠️ NO INVITE CODE', 'Forge an invite code for this campaign first.');
      return;
    }

    // The clipboard is allowed to say no — denied permission, or an insecure
    // context where the API is not even there. Announcing success regardless
    // sends the DM off to paste a code that was never copied, so the toast and
    // the modal closing both wait for the write to actually land.
    const code = this.inviteCode;

    // Modern Clipboard API (Requires secure context / HTTPS / Localhost)
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(code).then(
        () => {
          this.rollToast.showMessage('📋 CODE COPIED', `Invite code "${code}" copied to clipboard! Share with players.`);
          this.showAddMemberModal = false;
        },
        () => this.fallbackCopyTextToClipboard(code)
      );
    } else {
      this.fallbackCopyTextToClipboard(code);
    }
  }

  private fallbackCopyTextToClipboard(code: string) {
    const textArea = document.createElement('textarea');
    textArea.value = code;

    // Avoid scrolling to bottom
    textArea.style.top = '0';
    textArea.style.left = '0';
    textArea.style.position = 'fixed';

    document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();

    try {
      const successful = document.execCommand('copy');
      if (successful) {
        this.rollToast.showMessage('📋 CODE COPIED', `Invite code "${code}" copied to clipboard! Share with players.`);
        this.showAddMemberModal = false;
      } else {
        this.showClipboardFailure(code);
      }
    } catch (err) {
      this.showClipboardFailure(code);
    }

    document.body.removeChild(textArea);
  }

  private showClipboardFailure(code: string) {
    this.rollToast.showMessage(
      '⚠️ COPY FAILED',
      `The clipboard refused the write. Share this invite code by hand: ${code}`
    );
  }



  openNewCampaignModal() {
    this.newCampaignTitle = '';
    this.newCampaignNotes = '';
    this.newCampaignEdition = this.charState.dndEdition();
    this.showNewCampaignModal = true;
  }

  createNewCampaign() {
    if (!this.newCampaignTitle.trim() || this.isCreatingCampaign) return;
    const newCamp: Campaign = {
      campaign_name: this.newCampaignTitle.trim(),
      notes: this.newCampaignNotes,
      party: [],
      dnd_edition: this.newCampaignEdition
    };

    this.isCreatingCampaign = true;
    this.http.post<Campaign>(`${environment.apiBaseUrl}/campaigns/`, newCamp).subscribe({
      next: (res) => {
        this.isCreatingCampaign = false;
        this.userCampaigns.push(res);
        this.campaignsStatus = 'ready';
        this.campaignName = res.campaign_name;
        this.showNewCampaignModal = false;
        this.newCampaignTitle = '';
        this.newCampaignNotes = '';
        this.onCampaignSelect();
        this.generateInviteCode();
        this.rollToast.showMessage('🏰 CAMPAIGN CREATED', `Successfully forged campaign: ${res.campaign_name}`);
      },
      error: (err) => {
        this.isCreatingCampaign = false;
        if (this.handleAuthFailure(err)) return;
        // The modal stays open with the title intact: nothing was created, so the
        // DM gets to retry instead of being told a lie and handed a dead campaign.
        this.rollToast.showMessage(
          '⚠️ CAMPAIGN NOT CREATED',
          `The server refused to forge "${newCamp.campaign_name}". Nothing was saved — try again.`
        );
      }
    });
  }

  saveCampaignNotes(targetCampaign: string = this.campaignName, notes: string = this.campaignNotes) {
    if (!targetCampaign) return;
    this.http.post(campaignUrl(targetCampaign, 'notes'), {
      notes,
    }).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        const entry = this.userCampaigns.find((c) => c.campaign_name === targetCampaign);
        if (entry) entry.notes = notes;
        this.rollToast.showMessage('📝 NOTES SAVED', 'Campaign notes auto-saved to database.');
      },
      error: (err) => {
        if (this.handleAuthFailure(err)) return;
        this.rollToast.showMessage('⚠️ SAVE FAILED', 'Failed to save campaign notes.');
      }
    });
  }

  generateInviteCode() {
    this.http
      .post<{ invite_code: string }>(campaignUrl(this.campaignName, 'invite-code'), {})
      .subscribe({
        next: (res) => {
          this.inviteCode = res.invite_code;
          const selected = this.userCampaigns.find((c) => c.campaign_name === this.campaignName);
          if (selected) selected.invite_code = res.invite_code;
        },
        error: (err) => {
          if (this.handleAuthFailure(err)) return;
          this.rollToast.showMessage('⚠️ NO INVITE CODE', 'The server could not forge an invite code.');
        }
      });
  }

  // --- One hero, one state ---
  //
  // Hit points and conditions for a hero are owned by the `PartyMember`. The
  // initiative row for that hero is a view of it, never a second copy: both
  // tabs used to hold their own numbers and drift apart in the middle of a
  // fight, with the DM left to guess which one was true.

  /** Matches two hero/member records by `char_id` whenever either has one, isolating custom DM rows (`!char_id`) by name alone. */
  private isSameHeroIdentity(
    a: { char_id?: string | null; name: string },
    b: { char_id?: string | null; name: string }
  ): boolean {
    if (a.char_id || b.char_id) {
      return Boolean(a.char_id && a.char_id === b.char_id);
    }
    return a.name === b.name;
  }

  private isSameMember(a: PartyMember, b: PartyMember): boolean {
    return a === b || this.isSameHeroIdentity(a, b);
  }

  adjustExhaustion(member: PartyMember, delta: number): void {
    const currentMember = this.partyMembers.find((m) => this.isSameMember(m, member)) || member;
    const prev = currentMember.exhaustion_level ?? 0;
    const next = Math.max(0, Math.min(6, prev + delta));
    if (next === prev || !currentMember.char_id) return;

    const updatedMember: PartyMember = { ...currentMember, exhaustion_level: next };
    this.partyMembers = this.partyMembers.map((m) =>
      this.isSameMember(m, currentMember) ? updatedMember : m
    );
    this.pushPartyState(updatedMember, { exhaustion_level: next });
  }

  toggleMemberAction(
    member: PartyMember,
    field:
      | 'dm_short_rest_unlocked'
      | 'dm_long_rest_unlocked'
      | 'dm_level_up_unlocked'
      | 'magic_items_suppressed'
      | 'exhaustion_bypass'
      | 'inspiration',
    value: boolean
  ): void {
    const currentMember = this.partyMembers.find((m) => this.isSameMember(m, member)) || member;
    if (!currentMember.char_id) return;
    const updatedMember: PartyMember = { ...currentMember, [field]: value };
    this.partyMembers = this.partyMembers.map((m) =>
      this.isSameMember(m, currentMember) ? updatedMember : m
    );
    this.pushPartyState(updatedMember, { [field]: value } as PartyStateChanges);
  }

  openDmModifiersModal(member: PartyMember): void {
    this.selectedModifierMember = member;
    this.showModifiersModal = true;
  }

  saveDmModifiers(event: DmModifiersSaveEvent): void {
    const currentMember =
      this.partyMembers.find((m) => this.isSameMember(m, event.member)) || event.member;
    if (!currentMember.char_id || !this.campaignName) return;

    const patch: PartyStateChanges = {
      exhaustion_level: event.exhaustion_level,
      exhaustion_bypass: event.exhaustion_bypass,
      magic_items_suppressed: event.magic_items_suppressed,
      dm_modifiers: event.dm_modifiers,
    };
    const updatedMember: PartyMember = {
      ...currentMember,
      ...patch,
    };
    this.partyMembers = this.partyMembers.map((m) =>
      this.isSameMember(m, currentMember) ? updatedMember : m
    );
    this.showModifiersModal = false;
    this.pushPartyState(updatedMember, patch);
    this.rollToast.showMessage('⚙️ DM ADJUSTMENTS SAVED', `Updated modifiers for ${currentMember.name}.`);
  }

  unlockPartyAction(actionType: 'short_rest' | 'long_rest' | 'level_up' | 'suppress_magic_items', unlocked: boolean): void {
    if (!this.campaignName) return;
    this.http
      .post<any>(campaignUrl(this.campaignName, 'party/action-unlock'), {
        action_type: actionType,
        unlocked,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.rollToast.showMessage(
            actionType === 'suppress_magic_items'
              ? (unlocked ? '🏜️ MAGIC ITEMS SUPPRESSED' : '✨ MAGIC ITEMS RESTORED')
              : (unlocked ? '🔓 PARTY UNLOCKED' : '🔒 PARTY LOCKED'),
            res?.message || 'Updated party state.'
          );
          this.loadParty();
        },
        error: (err) => {
          if (!this.handleAuthFailure(err)) {
            this.rollToast.showMessage('❌ ERROR', err?.error?.detail || 'Failed to update party state.');
          }
        },
      });
  }

  adjustHp(member: PartyMember, delta: number) {
    this.setPartyHp(member, member.hp_current + delta);
  }

  setPartyHp(member: PartyMember, hp: number) {
    const currentMember = this.partyMembers.find((m) => this.isSameMember(m, member)) || member;
    const clamped = Math.max(0, Math.min(currentMember.hp_max, Math.round(hp) || 0));
    if (clamped === currentMember.hp_current) return;

    member.hp_current = clamped;
    currentMember.hp_current = clamped;
    const updatedMember = { ...currentMember, hp_current: clamped };
    this.partyMembers = this.partyMembers.map((m) =>
      this.isSameMember(m, currentMember) ? updatedMember : m
    );
    this.projectMemberOntoCombatants(updatedMember);
    this.pushPartyState(updatedMember, { hp_current: clamped });
  }

  toggleCondition(member: PartyMember, cond: string) {
    const currentMember = this.partyMembers.find((m) => this.isSameMember(m, member)) || member;
    const condLow = cond.trim().toLowerCase();
    const exists = (currentMember.conditions || []).some(
      (c) => String(c || '').trim().toLowerCase() === condLow
    );
    let nextConditions: string[];
    if (exists) {
      nextConditions = currentMember.conditions.filter(
        (c) => String(c || '').trim().toLowerCase() !== condLow
      );
      member.conditions = nextConditions;
      currentMember.conditions = nextConditions;
      this.dropConditionFromCombatants(currentMember, cond);
    } else {
      nextConditions = [...currentMember.conditions, cond];
      member.conditions = nextConditions;
      currentMember.conditions = nextConditions;
      // Set from the roster, so it has no combat timer — it lasts until lifted.
      this.addConditionToCombatants(currentMember, cond, null);
    }

    const updatedMember = { ...currentMember, conditions: nextConditions };
    this.partyMembers = this.partyMembers.map((m) =>
      this.isSameMember(m, currentMember) ? updatedMember : m
    );
    this.pushPartyState(updatedMember, { conditions: nextConditions });
  }

  /** Matches a PartyMember to an InitiativeCombatant while isolating custom DM members from char_id-backed heroes. */
  private isMemberCombatantMatch(
    member: Pick<PartyMember, 'char_id' | 'name'>,
    combatant: Pick<InitiativeCombatant, 'char_id' | 'name'>
  ): boolean {
    return this.isSameHeroIdentity(member, combatant);
  }

  /** The party member behind an initiative row, when the row is a hero. */
  public memberFor(combatant: InitiativeCombatant): PartyMember | null {
    if (!combatant.is_player) return null;
    return this.partyMembers.find((m) => this.isMemberCombatantMatch(m, combatant)) || null;
  }

  private combatantsFor(member: PartyMember): InitiativeCombatant[] {
    return this.combatants.filter(
      (c) => c.is_player && this.isMemberCombatantMatch(member, c)
    );
  }

  /** Pushes the member's hit points and conditions onto its initiative row. */
  private projectMemberOntoCombatants(member: PartyMember) {
    const linked = new Set(this.combatantsFor(member).map((c) => c.id));
    if (linked.size === 0) return;

    const conditions: CombatantCondition[] = (member.conditions || []).map((name) => ({
      name,
      expiresAtRound: null
    }));

    this.combatants = this.combatants.map((c) =>
      linked.has(c.id)
        ? { ...c, hp: member.hp_current, max_hp: member.hp_max, ac: member.ac, conditions }
        : c
    );
    this.persistEncounter();
  }

  /** Synchronizes post-level-up PartyMember HP/MaxHP/AC onto existing player combatants when max_hp changed, without overwriting mid-fight damage on same-level restores. */
  private syncPartyMembersOntoCombatants() {
    if (this.combatants.length === 0 || this.partyMembers.length === 0) return;
    let changed = false;
    const nextCombatants = this.combatants.map((c) => {
      if (!c.is_player) return c;
      const member = this.partyMembers.find((m) => this.isMemberCombatantMatch(m, c));
      if (!member) return c;
      if (c.max_hp !== member.hp_max) {
        changed = true;
        return { ...c, hp: member.hp_current, max_hp: member.hp_max, ac: member.ac };
      }
      if (c.ac !== member.ac) {
        changed = true;
        return { ...c, ac: member.ac };
      }
      return c;
    });
    if (changed) {
      this.combatants = nextCombatants;
    }
  }

  private addConditionToCombatants(
    member: PartyMember,
    condition: string,
    expiresAtRound: number | null
  ) {
    const linked = new Set(this.combatantsFor(member).map((c) => c.id));
    if (linked.size === 0) return;

    this.combatants = this.combatants.map((c) =>
      linked.has(c.id)
        ? {
            ...c,
            conditions: [
              ...c.conditions.filter((existing) => existing.name !== condition),
              { name: condition, expiresAtRound },
            ],
          }
        : c
    );
    this.persistEncounter();
  }

  private dropConditionFromCombatants(member: PartyMember, condition: string) {
    const linked = new Set(this.combatantsFor(member).map((c) => c.id));
    if (linked.size === 0) return;

    this.combatants = this.combatants.map((c) =>
      linked.has(c.id)
        ? { ...c, conditions: c.conditions.filter((existing) => existing.name !== condition) }
        : c
    );
    this.persistEncounter();
  }

  /**
   * A condition whose timer ran out is a real event, not just something the
   * tracker stops drawing: the roster has to lose it too, and so does the
   * database. Walking the round back re-adds it, which is why the expiry is
   * kept rather than deleted.
   */
  private reconcileLapsedConditions() {
    let changed = false;
    const nextMembers = this.partyMembers.map((member) => {
      const combatant = this.combatantsFor(member)[0];
      if (!combatant) return member;

      const active = combatant.conditions
        .filter((c) => c.expiresAtRound === null || c.expiresAtRound > this.round)
        .map((c) => c.name);

      const unchanged =
        active.length === member.conditions.length &&
        active.every((name) => member.conditions.includes(name));
      if (unchanged) return member;

      changed = true;
      member.conditions = active;
      const updated = { ...member, conditions: active };
      this.pushPartyState(updated, { conditions: active });
      return updated;
    });
    if (changed) {
      this.partyMembers = nextMembers;
    }
  }

  private memberAsRuleSheet(member: PartyMember): CharacterSchema {
    const campEd = this.activeEdition || '2014 Edition';
    const sheet: CharacterSchema = {
      char_name: member.name,
      char_class: member.char_class,
      char_level: member.level,
      classes: member.classes,
      armor_class: member.ac,
      hp_max: member.hp_max,
      speed: member.speed ?? 30,
      proficiency_bonus: proficiencyBonusForLevel(member.level || 1),
      race: member.race || '',
      background: '',
      dnd_edition: member.dnd_edition || member.ruleset_version || campEd,
      ruleset_version: member.ruleset_version,
      conditions: member.conditions || [],
      senses: member.senses || [],
      features_traits: member.features_traits || [],
      damage_resistances: member.damage_resistances || [],
      damage_immunities: member.damage_immunities || [],
      damage_vulnerabilities: member.damage_vulnerabilities || [],
      save_advantages: member.save_advantages || [],
      exhaustion_level: member.exhaustion_level ?? 0,
      exhaustion_bypass: member.exhaustion_bypass,
      magic_items_suppressed: member.magic_items_suppressed,
      dm_modifiers: member.dm_modifiers,
      initiative_modifier: member.initiative_modifier,
      initiative_advantage: member.initiative_advantage,
      stats: {
        STR: member.stats?.['STR'] ?? 10,
        DEX: member.stats?.['DEX'] ?? 10,
        CON: member.stats?.['CON'] ?? 10,
        INT: member.stats?.['INT'] ?? 10,
        WIS: member.stats?.['WIS'] ?? 10,
        CHA: member.stats?.['CHA'] ?? 10,
      },
    };
    sheet.speed = effectiveSpeed(sheet);
    return sheet;
  }

  quickDmStatRoll(member: PartyMember, stat: string) {
    const sheet = this.memberAsRuleSheet(member);
    const mod = abilityCheckModifier(sheet, stat);
    const resolved = resolveRollMode(
      'normal',
      hasExhaustionDisadvantage(sheet, 'check') || hasConditionDisadvantage(sheet, 'check', stat),
      hasConditionAdvantage(sheet, 'check')
    );
    const roll = this.dice.rollD20(mod, resolved.mode);

    this.rollToast.showRoll({
      title: `🎲 DM CHECK: ${member.name.toUpperCase()} (${stat})${this.dice.modeLabel(roll.mode)}`,
      expression: roll.expression,
      raw: roll.raw,
      rolls: roll.rolls,
      sides: roll.sides,
      modifier: roll.modifier,
      total: roll.total,
      mode: roll.mode,
      skipBroadcast: true,
    });
  }

  private formatRollSummary(rollType: string, stat?: string): string {
    const normalizedType = (rollType || '').toLowerCase().replace(/[\s-]+/g, '_');
    const cleanStat = (stat || '').trim();
    if (normalizedType === 'initiative' || cleanStat.toLowerCase() === 'initiative') {
      return 'Initiative';
    }
    return cleanStat ? `${rollType} (${cleanStat})` : rollType;
  }

  openSingleRollModal(m: PartyMember) {
    this.rollTargetMember = m.char_id || m.name;
    // A value typed into a previous, cancelled modal must never leak into this request.
    this.manualRoll = null;
    this.showRollModal = true;
  }

  /** Opens the Request a Roll modal preconfigured for party/hero Initiative right from Combat & Initiative. */
  openInitiativeRollModal(): void {
    if (this.partyMembers.length === 0) return;
    this.rollTargetMember =
      this.partyMembers.length > 1
        ? 'ALL'
        : (this.partyMembers[0].char_id || this.partyMembers[0].name);
    this.manualRoll = null;
    this.onRollTypeChange('initiative');
    this.showRollModal = true;
  }

  sendRollRequest(manualVal?: number | null) {
    const isAllParty = this.rollTargetMember === 'ALL';
    const pendingManual = manualVal !== undefined ? manualVal : this.manualRoll;
    const hasManual =
      pendingManual !== null && pendingManual !== undefined && `${pendingManual}`.trim() !== '';

    // Each player throws their own physical dice, so one number cannot stand in
    // for the whole party. Refuse loudly instead of silently dropping it.
    if (isAllParty && hasManual) {
      this.rollToast.showMessage(
        '⚠️ MANUAL ROLL NOT SENT',
        'A physical roll applies to one hero. Pick a single target or clear the manual roll.'
      );
      return;
    }

    this.showRollModal = false;
    const target = isAllParty ? undefined : this.findPartyTarget(this.rollTargetMember);
    const targetName = isAllParty ? 'ALL' : (target?.name || this.rollTargetMember);
    const charFilename = isAllParty
      ? 'all.json'
      : target?.char_id
        ? `${targetName.toLowerCase()}_${target.char_id}.json`
        : `${targetName.toLowerCase()}.json`;
    const targetLabel = isAllParty ? 'all party members' : targetName;
    const effectiveStat = this.rollType === 'initiative' ? 'Initiative' : this.rollStat;

    // Ensure requested party members are already in the Initiative Tracker before
    // any WS `roll_result` (including instant secret/manual rolls) arrives.
    if (this.rollType === 'initiative') {
      const targetsToSeed = isAllParty ? this.partyMembers : (target ? [target] : []);
      this.ensurePartyMembersInCombat(targetsToSeed);
    }

    const rollToUse = manualVal !== undefined ? manualVal : this.manualRoll;
    const payload: any = {
      char_filename: charFilename,
      char_name: targetName,
      roll_type: this.rollType,
      stat: effectiveStat,
      reason: this.rollReason,
      is_secret: this.isSecretRoll
    };
    if (target?.char_id) {
      payload.target_char_id = target.char_id;
    }
    if (rollToUse !== null && rollToUse !== undefined && `${rollToUse}`.trim() !== '') {
      payload.manual_roll = Number(rollToUse);
    }
    // Consumed: the next request starts clean.
    this.manualRoll = null;

    this.http.post(campaignUrl(this.campaignName, 'roll-request'), payload).subscribe({
      next: () => {
        if (this.isSecretRoll) return;
        this.rollToast.showMessage(
          '🎲 ROLL REQUEST SENT',
          `Issued ${this.formatRollSummary(this.rollType, effectiveStat)} to ${targetLabel}.`
        );
      },
      error: () =>
        this.rollToast.showMessage('⚠️ REQUEST NOT SENT', `Could not reach ${targetLabel}.`)
    });
  }

  /**
   * The party fetch's own call into the tracker. It seeds a fresh table, but
   * never touches a fight that came back from storage — the restored encounter
   * already holds those heroes, with the HP and conditions they earned.
   */
  private seedInitiativeFromParty() {
    if (this.hasLiveEncounter) return;
    this.importPartyToInitiative(true);
  }

  private buildCombatantFromMember(p: PartyMember): InitiativeCombatant {
    const dexVal = p.stats?.['DEX'] || 10;
    const dexMod = Math.floor((dexVal - 10) / 2);
    return this.buildCombatant({
      char_id: p.char_id,
      name: p.name,
      initiative: 10 + dexMod,
      hp: p.hp_current,
      max_hp: p.hp_max,
      ac: p.ac,
      dex: dexVal,
      is_player: true,
      portrait: sanitizePortraitUrl(p.portrait),
      senses: Array.isArray(p.senses) ? [...p.senses] : undefined,
      conditions: p.conditions.map((name) => ({ name, expiresAtRound: null })),
    });
  }

  private ensurePartyMembersInCombat(targets: PartyMember[], alwaysPersist = false): void {
    const additions = targets
      .filter((p) => !this.combatants.some((c) => c.is_player && this.isMemberCombatantMatch(p, c)))
      .map((p) => this.buildCombatantFromMember(p));

    if (additions.length === 0 && !alwaysPersist) return;
    this.combatants = this.sortCombatants([...this.combatants, ...additions]);
    this.persistEncounter();
  }

  importPartyToInitiative(silent = false) {
    this.ensurePartyMembersInCombat(this.partyMembers, true);

    if (!silent) {
      this.rollToast.showMessage('👥 PARTY IMPORTED', 'Imported active party members into Initiative Tracker.');
    }
  }

  addCombatant() {
    if (!this.newCombatantName?.trim()) return;

    let finalName = this.newCombatantName.trim();
    const sameNameCombatants = this.combatants.filter(c =>
      c.name.toLowerCase() === finalName.toLowerCase() ||
      new RegExp(`^${finalName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+\\d+$`, 'i').test(c.name)
    );
    if (sameNameCombatants.length > 0) {
      if (!/\s+\d+$/.test(finalName)) {
        finalName = `${finalName} ${sameNameCombatants.length + 1}`;
      } else if (this.combatants.some(c => c.name.toLowerCase() === finalName.toLowerCase())) {
        finalName = `${finalName} (${sameNameCombatants.length + 1})`;
      }
    }

    const added = this.buildCombatant({
      name: finalName,
      initiative: this.newCombatantInit,
      hp: this.newCombatantHp,
      max_hp: this.newCombatantHp,
      ac: this.newCombatantAc,
      dex: 10,
      is_player: false,
    });

    this.combatants = this.sortCombatants([...this.combatants, added]);
    this.newCombatantName = '';
    this.newCombatantInit = 10;
    this.newCombatantHp = 20;
    this.newCombatantAc = 12;
    this.persistEncounter();
  }

  removeCombatant(idx: number) {
    const removed = this.combatants[idx];
    if (!removed) return;

    this.combatants = this.combatants.filter((_, index) => index !== idx);

    if (removed.id === this.activeCombatantId) {
      // The active combatant left the fight, so the turn passes to whoever slid
      // into its slot — or wraps to the top of the order if it was the last one.
      this.activeCombatantId = this.combatants[idx]?.id ?? this.combatants[0]?.id ?? null;
    }

    // An emptied table is no longer a fight in progress.
    if (this.combatants.length === 0) this.round = 0;
    this.persistEncounter();
  }

  rollAllInitiative() {
    const rolled = this.combatants.map((c) => {
      const member = c.is_player ? this.memberFor(c) : null;
      if (member) {
        const sheet = this.memberAsRuleSheet(member);
        const mod = member.initiative_modifier ?? abilityCheckModifier(sheet, 'DEX');
        const resolved = resolveRollMode(
          'normal',
          hasExhaustionDisadvantage(sheet, 'initiative') || hasConditionDisadvantage(sheet, 'initiative'),
          !!member.initiative_advantage || hasConditionAdvantage(sheet, 'initiative')
        );
        return { ...c, initiative: this.dice.rollD20(mod, resolved.mode).total };
      }
      const dexMod = Math.floor((c.dex - 10) / 2);
      return { ...c, initiative: this.dice.rollD20(dexMod).total };
    });

    this.combatants = this.sortCombatants(rolled);
    this.persistEncounter();
    this.rollToast.showMessage('🎲 INITIATIVE ROLLED', 'Rolled initiative for all active combatants!');
  }

  rollMonstersInitiative() {
    const rolled = this.combatants.map((c) => {
      if (c.is_player) {
        return c;
      }
      const dexMod = Math.floor(((c.dex ?? 10) - 10) / 2);
      return { ...c, initiative: this.dice.rollD20(dexMod).total };
    });

    this.combatants = this.sortCombatants(rolled);
    this.persistEncounter();
    this.rollToast.showMessage('🎲 MONSTERS INITIATIVE ROLLED', 'Rolled initiative strictly for non-player combatants!');
  }

  /** Highest initiative first; DEX score breaks ties in descending order. Returns a new array — OnPush children need one. */
  private sortCombatants(combatants: InitiativeCombatant[]): InitiativeCombatant[] {
    return [...combatants].sort((a, b) => {
      if (b.initiative !== a.initiative) {
        return b.initiative - a.initiative;
      }
      return (b.dex ?? 10) - (a.dex ?? 10);
    });
  }

  private buildCombatant(
    seed: Omit<InitiativeCombatant, 'id' | 'conditions'> & { conditions?: CombatantCondition[] }
  ): InitiativeCombatant {
    return {
      ...seed,
      id: Math.random().toString(36).substring(2, 9),
      conditions: seed.conditions ?? [],
    };
  }

  // --- The round engine ---

  nextTurn() {
    if (this.combatants.length === 0) {
      this.activeCombatantId = null;
      this.round = 0;
      this.persistEncounter();
      return;
    }

    // No active turn yet (-1) or round 0 advances to the top of the order, which is also
    // what opens round 1.
    if (this.round === 0) {
      this.round = 1;
      this.activeCombatantId = this.combatants[0].id;
      this.persistEncounter();
      this.reconcileLapsedConditions();
      return;
    }

    const current = this.combatants.findIndex((c) => c.id === this.activeCombatantId);
    const next = (current + 1) % this.combatants.length;

    // Wrapping to the top is the only thing that makes a new round.
    if (next === 0) this.round += 1;

    this.activeCombatantId = this.combatants[next].id;
    this.persistEncounter();
    this.reconcileLapsedConditions();
  }

  previousTurn() {
    // Nothing has happened yet — there is no turn to take back.
    if (this.combatants.length === 0 || this.round === 0) return;

    const current = this.combatants.findIndex((c) => c.id === this.activeCombatantId);
    if (current < 0) return;

    if (current === 0) {
      // Stepping off the top of the order walks the round counter back with it.
      // Round 1 is the floor: before it, combat had not begun.
      if (this.round <= 1) {
        this.activeCombatantId = null;
        this.round = 0;
        this.persistEncounter();
        this.reconcileLapsedConditions();
        return;
      }
      this.round -= 1;
    }

    const previous = (current - 1 + this.combatants.length) % this.combatants.length;
    this.activeCombatantId = this.combatants[previous].id;
    this.persistEncounter();
    this.reconcileLapsedConditions();
  }

  endCombat() {
    this.encounterGeneration += 1;
    this.combatants = [];
    this.activeCombatantId = null;
    this.round = 0;
    this.hasLiveEncounter = false;
    this.encounterDangerIndicator = '';
    this.persistEncounter();
    this.rollToast.showMessage('⏹️ COMBAT ENDED', 'The encounter was cleared. Initiative starts fresh.');
  }

  // --- Conditions, hit points and death saves ---

  /** `rounds` of 0 means "until the DM lifts it". */
  applyCombatantCondition(combatant: InitiativeCombatant, condition: string, rounds: number) {
    // Durations are anchored to the round they expire on, not counted down, so
    // Previous Turn restores a lapsed condition instead of losing it. Combat
    // that has not started yet is treated as round 1 for the arithmetic.
    const startRound = Math.max(1, this.round);
    const expiresAtRound = rounds > 0 ? startRound + rounds : null;

    this.updateCombatant(combatant.id, (c) => ({
      ...c,
      conditions: [
        ...c.conditions.filter((existing) => existing.name !== condition),
        { name: condition, expiresAtRound },
      ],
    }));

    // A hero's conditions belong to the roster and the database as well.
    const member = this.memberFor(combatant);
    if (member && !member.conditions.includes(condition)) {
      const nextConditions = [...member.conditions, condition];
      member.conditions = nextConditions;
      const updated = { ...member, conditions: nextConditions };
      this.partyMembers = this.partyMembers.map((m) =>
        this.isSameMember(m, member) ? updated : m
      );
      this.pushPartyState(updated, { conditions: nextConditions });
    }
  }

  removeCombatantCondition(combatant: InitiativeCombatant, condition: string) {
    this.updateCombatant(combatant.id, (c) => ({
      ...c,
      conditions: c.conditions.filter((existing) => existing.name !== condition),
    }));

    const member = this.memberFor(combatant);
    if (member && member.conditions.includes(condition)) {
      const nextConditions = member.conditions.filter((c) => c !== condition);
      member.conditions = nextConditions;
      const updated = { ...member, conditions: nextConditions };
      this.partyMembers = this.partyMembers.map((m) =>
        this.isSameMember(m, member) ? updated : m
      );
      this.pushPartyState(updated, { conditions: nextConditions });
    }
  }

  setCombatantHp(combatant: InitiativeCombatant, hp: number) {
    // A hero is edited through the roster, so the party tab, the tracker and
    // the player's own sheet all move together.
    const member = this.memberFor(combatant);
    if (member) {
      this.setPartyHp(member, hp);
      const updated = this.memberFor(combatant) || member;
      this.clearDeathSavesIfStanding(combatant.id, updated.hp_current);
      return;
    }

    const clamped = Math.max(0, Math.min(combatant.max_hp, Math.round(hp) || 0));
    this.updateCombatant(combatant.id, (c) => ({ ...c, hp: clamped }));
    this.clearDeathSavesIfStanding(combatant.id, clamped);
  }

  onInitiativeChange(event: { combatant: InitiativeCombatant; initiative: number }) {
    this.updateCombatant(event.combatant.id, (c) => ({ ...c, initiative: event.initiative }));
    this.combatants = this.sortCombatants(this.combatants);
    this.persistEncounter();
  }

  onAcChange(event: { combatant: InitiativeCombatant; ac: number }) {
    this.updateCombatant(event.combatant.id, (c) => ({ ...c, ac: event.ac }));
  }

  private clearDeathSavesIfStanding(combatantId: string, hp: number) {
    if (hp <= 0) return;
    // Back on their feet: the tally that was counting them out is void.
    this.updateCombatant(combatantId, (c) => {
      const next = { ...c };
      delete next.deathSaves;
      return next;
    });
  }

  /**
   * The DM records what the player rolled. Clicking the dot that is already the
   * last one lit clears it, so a mis-click costs one click, not a life.
   */
  setDeathSave(combatant: InitiativeCombatant, kind: 'successes' | 'failures', value: number) {
    this.updateCombatant(combatant.id, (c) => {
      const saves = c.deathSaves ?? { successes: 0, failures: 0 };
      const next = saves[kind] === value ? value - 1 : value;
      return { ...c, deathSaves: { ...saves, [kind]: Math.max(0, Math.min(3, next)) } };
    });
  }

  private updateCombatant(
    id: string,
    change: (combatant: InitiativeCombatant) => InitiativeCombatant
  ) {
    this.combatants = this.combatants.map((c) => (c.id === id ? change(c) : c));
    this.persistEncounter();
  }

  // --- Party state persistence ---

  /**
   * Writes a hero's tracked state back to their sheet, so the player sees it and
   * a refresh does not throw the session's damage away.
   *
   * Coalesced per character: holding the − button is one intent, not eleven
   * requests. A member the DM invented by hand has no sheet to write to, so it
   * stays local and says nothing.
   */
  private pushPartyState(member: PartyMember, changes: PartyStateChanges) {
    if (!member.char_id || !this.campaignName) return;

    const charId = member.char_id;
    const pending = { ...(this.pendingPartyState.get(charId) ?? {}), ...changes };
    this.pendingPartyState.set(charId, pending);

    let subject = this.partyStateSubjects.get(charId);
    if (!subject) {
      subject = new Subject<void>();
      this.partyStateSubjects.set(charId, subject);

      const campaignName = this.campaignName;
      subject.pipe(
        debounceTime(PARTY_STATE_DEBOUNCE_MS),
        switchMap(() => {
          const mergedChanges = this.pendingPartyState.get(charId);
          this.pendingPartyState.delete(charId);
          if (!mergedChanges || campaignName !== this.campaignName) return EMPTY;

          return this.http.patch(`${campaignUrl(campaignName, 'party')}/${encodeURIComponent(charId)}/state`, mergedChanges).pipe(
            tap((res: any) => {
              if (
                campaignName === this.campaignName &&
                res &&
                res.char_id &&
                !this.pendingPartyState.has(charId)
              ) {
                this.applyPartyUpdate(res);
              }
            }),
            catchError((err) => {
              if (this.handleAuthFailure(err)) return EMPTY;
              if (campaignName !== this.campaignName) return EMPTY;
              const errorMember = this.partyMembers.find((m) => m.char_id === charId);
              this.rollToast.showMessage(
                '⚠️ NOT SAVED',
                `${errorMember?.name || 'That hero'}'s state stayed in this browser — the server refused it.`
              );
              return EMPTY;
            })
          );
        })
      ).subscribe();
    }

    subject.next();
  }

  private flushAllPendingPartyState(targetCampaign: string | null): void {
    const pendingCharIds = Array.from(this.pendingPartyState.keys());
    if (targetCampaign) {
      for (const charId of pendingCharIds) {
        this.flushPartyState(charId, targetCampaign);
      }
    } else {
      this.pendingPartyState.clear();
    }
    for (const sub of this.partyStateSubjects.values()) {
      sub.complete();
    }
    this.partyStateSubjects.clear();
  }

  private flushPartyState(charId: string, targetCampaign = this.campaignName) {
    const changes = this.pendingPartyState.get(charId);
    this.pendingPartyState.delete(charId);
    if (!changes || !targetCampaign) return;

    this.http
      .patch(`${campaignUrl(targetCampaign, 'party')}/${encodeURIComponent(charId)}/state`, changes)
      .subscribe({
        error: (err) => {
          if (this.handleAuthFailure(err)) return;
          if (targetCampaign !== this.campaignName) return;
          const member = this.partyMembers.find((m) => m.char_id === charId);
          this.rollToast.showMessage(
            '⚠️ NOT SAVED',
            `${member?.name || 'That hero'}'s state stayed in this browser — the server refused it.`
          );
        }
      });
  }

  /**
   * The server's echo of a party change — including this DM's own writes. A
   * character with a write still in flight is skipped: the echo is older than
   * what the DM is doing right now.
   */
  private applyPartyUpdate(payload: PartyStatePayload) {
    if (!payload?.char_id || this.pendingPartyState.has(payload.char_id)) return;

    const member = this.partyMembers.find((m) => m.char_id === payload.char_id);
    if (!member) return;

    const nextHp = typeof payload.hp_current === 'number' ? payload.hp_current : member.hp_current;
    const nextHpMax = typeof payload.hp_max === 'number' && payload.hp_max > 0 ? payload.hp_max : member.hp_max;
    const nextAc = typeof payload.ac === 'number' && payload.ac > 0 ? payload.ac : member.ac;
    const nextLevel = typeof payload.level === 'number' && payload.level > 0 ? payload.level : member.level;
    const nextConditions = Array.isArray(payload.conditions) ? [...payload.conditions] : member.conditions;
    const updated: PartyMember = {
      ...member,
      hp_current: nextHp,
      hp_max: nextHpMax,
      hp_temp: typeof payload.hp_temp === 'number' ? payload.hp_temp : member.hp_temp,
      ac: nextAc,
      ac_breakdown:
        payload.ac_breakdown !== undefined ? payload.ac_breakdown : member.ac_breakdown,
      speed: typeof payload.speed === 'number' ? payload.speed : member.speed,
      passive_perception:
        typeof payload.passive_perception === 'number'
          ? payload.passive_perception
          : member.passive_perception,
      stats: payload.stats ? { ...payload.stats } : member.stats,
      initiative_modifier:
        typeof payload.initiative_modifier === 'number'
          ? payload.initiative_modifier
          : member.initiative_modifier,
      initiative_advantage:
        typeof payload.initiative_advantage === 'boolean'
          ? payload.initiative_advantage
          : member.initiative_advantage,
      level: nextLevel,
      race: payload.race !== undefined ? payload.race : member.race,
      classes: Array.isArray(payload.classes) ? payload.classes : member.classes,
      senses: Array.isArray(payload.senses) ? [...payload.senses] : member.senses,
      features_traits: Array.isArray(payload.features_traits)
        ? [...payload.features_traits]
        : member.features_traits,
      conditions: nextConditions,
      damage_resistances: Array.isArray(payload.damage_resistances)
        ? [...payload.damage_resistances]
        : member.damage_resistances,
      damage_immunities: Array.isArray(payload.damage_immunities)
        ? [...payload.damage_immunities]
        : member.damage_immunities,
      damage_vulnerabilities: Array.isArray(payload.damage_vulnerabilities)
        ? [...payload.damage_vulnerabilities]
        : member.damage_vulnerabilities,
      save_advantages: Array.isArray(payload.save_advantages)
        ? [...payload.save_advantages]
        : member.save_advantages,
      concentrating_on:
        payload.concentrating_on !== undefined ? payload.concentrating_on : member.concentrating_on,
      death_saves:
        payload.death_saves !== undefined ? payload.death_saves : member.death_saves,
      inspiration:
        typeof payload.inspiration === 'boolean' ? payload.inspiration : member.inspiration,
      exhaustion_level:
        typeof payload.exhaustion_level === 'number'
          ? payload.exhaustion_level
          : member.exhaustion_level,
      exhaustion_bypass:
        typeof payload.exhaustion_bypass === 'boolean'
          ? payload.exhaustion_bypass
          : member.exhaustion_bypass,
      magic_items_suppressed:
        typeof payload.magic_items_suppressed === 'boolean'
          ? payload.magic_items_suppressed
          : member.magic_items_suppressed,
      dm_modifiers:
        payload.dm_modifiers !== undefined ? payload.dm_modifiers : member.dm_modifiers,
      dm_short_rest_unlocked:
        typeof payload.dm_short_rest_unlocked === 'boolean'
          ? payload.dm_short_rest_unlocked
          : member.dm_short_rest_unlocked,
      dm_long_rest_unlocked:
        typeof payload.dm_long_rest_unlocked === 'boolean'
          ? payload.dm_long_rest_unlocked
          : member.dm_long_rest_unlocked,
      dm_level_up_unlocked:
        typeof payload.dm_level_up_unlocked === 'boolean'
          ? payload.dm_level_up_unlocked
          : member.dm_level_up_unlocked,
    };
    this.partyMembers = this.partyMembers.map((m) =>
      m.char_id === payload.char_id ? updated : m
    );

    this.projectMemberOntoCombatants(updated);
  }

  // --- Encounter persistence ---

  /**
   * Browser-local, per campaign. The API has no encounter document, so this is
   * what a refresh can hold on to — it does not follow the DM to another
   * machine, and the players never see it.
   */
  private persistEncounter() {
    if (!this.campaignName) return;

    this.hasLiveEncounter = this.combatants.length > 0;
    if (!this.hasLiveEncounter) {
      this.cancelPendingEncounterSync();
      this.encounterStorage.clear(this.campaignName);
      this.http.delete(campaignUrl(this.campaignName, 'encounter')).subscribe({
        error: (e) => console.error('Failed to clear encounter state', e)
      });
      return;
    }

    const state = {
      round: this.round,
      activeCombatantId: this.activeCombatantId,
      combatants: this.combatants,
    };
    this.encounterStorage.save(this.campaignName, state);
    this.pendingEncounterSyncGeneration = this.encounterGeneration;
    this.encounterSyncSubject.next({
      campaignName: this.campaignName,
      generation: this.encounterGeneration,
      state,
    });
  }

  private restoreEncounter(campaignName: string) {
    const saved = this.encounterStorage.load(campaignName);

    if (saved && saved.combatants.length > 0) {
      this.combatants = this.sortCombatants(saved.combatants);
      this.syncPartyMembersOntoCombatants();
      this.activeCombatantId = saved.activeCombatantId;
      this.round = saved.round;
      this.hasLiveEncounter = true;
    } else {
      this.combatants = [];
      this.activeCombatantId = null;
      this.round = 0;
      this.hasLiveEncounter = false;
    }

    // Try pulling from the server to support multi-device persistence
    this.http
      .get<any>(`${campaignUrl(campaignName, 'encounter')}`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (serverState) => {
        if (!serverState || campaignName !== this.campaignName) return;
        this.encounterDangerIndicator =
          typeof serverState.danger_indicator === 'string' ? serverState.danger_indicator : '';

        // If server state is ahead or we had no local state, use it
        if (!saved || saved.combatants.length === 0 || serverState.round >= this.round) {
          this.combatants = this.sortCombatants(serverState.combatants || []);
          this.syncPartyMembersOntoCombatants();
          this.activeCombatantId = serverState.activeCombatantId;
          this.round = serverState.round || 0;
          this.hasLiveEncounter = this.combatants.length > 0;

          if (this.hasLiveEncounter) {
             this.encounterStorage.save(campaignName, {
               combatants: this.combatants,
               activeCombatantId: this.activeCombatantId,
               round: this.round
             });
          }
        }
      },
      error: () => { /* Silently fall back to local storage */ }
    });
  }

  openStatblock(c: InitiativeCombatant) {
    this.selectedStatblockCombatant = c;
  }

  openBestiaryStatblock(monster: BestiaryMonster): void {
    const dex = Number(monster.stats?.dex ?? 10);
    const validDex = Number.isFinite(dex) ? dex : 10;
    const hp = Number(monster.hp) || 10;
    const ac = Number(monster.ac) || 10;
    const statblock = this.formatMonsterStatblock(monster, ac, hp, validDex);
    const syntheticCombatant = this.buildCombatant({
      name: monster.name,
      initiative: 10 + Math.floor((validDex - 10) / 2),
      hp,
      max_hp: hp,
      ac,
      dex: validDex,
      is_player: false,
      cr: monster.cr,
      size: monster.size || 'Medium',
      stats: monster.stats ? { ...monster.stats } : undefined,
      senses: monster.senses || undefined,
      traits: monster.traits ? [...monster.traits] : [],
      actions: monster.actions ? [...monster.actions] : [],
      statblock,
    });
    this.selectedStatblockCombatant = syntheticCombatant;
  }

  openBeyondUrl(name: string) {
    const slug = name.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/ /g, '-');
    window.open(`https://www.dndbeyond.com/monsters/${slug}`, '_blank');
  }

  /**
   * Balanced against the table that is actually sitting there. Sending the old
   * fixed `party_size: 4` / level 5 handed a party of six level-12 heroes a fight
   * meant for four level-5 ones.
   */
  generateEncounter() {
    if (this.partyMembers.length === 0) {
      this.rollToast.showMessage(
        '⚠️ NO PARTY',
        'Add at least one hero to the roster — an encounter cannot be balanced for an empty table.'
      );
      return;
    }
    this.isGeneratingEncounter = true;
    this.http.post<EncounterResponse>(`${environment.apiBaseUrl}/dm/encounter`, {
      party_size: this.partyMembers.length,
      avg_level: this.avgLevel,
      location: this.location,
      edition: this.activeEdition,
      difficulty: this.encounterDifficulty
    }).subscribe({
      next: (res) => {
        this.encounterResult = res;
        this.isGeneratingEncounter = false;
      },
      error: () => this.isGeneratingEncounter = false
    });
  }

  addEncounterMonstersToInitiative() {
    if (!this.encounterResult || !this.encounterResult.monsters) return;

    const added: InitiativeCombatant[] = [];
    this.encounterResult.monsters.forEach((m) => {
      const qty = m.quantity || 1;
      for (let i = 0; i < qty; i++) {
        const baseName = m.name;
        const existingCount = [...this.combatants, ...added].filter(c =>
          c.name.toLowerCase() === baseName.toLowerCase() ||
          new RegExp(`^${baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+\\d+$`, 'i').test(c.name)
        ).length;
        const monsterName = (qty > 1 || existingCount > 0)
          ? `${baseName} ${existingCount + 1}`
          : baseName;
        // A generated statblock can come back without a usable DEX; average it
        // rather than sorting the creature into the order at NaN.
        const dex = Number.isFinite(m.dex) ? m.dex : 10;
        const dexMod = Math.floor((dex - 10) / 2);
        added.push(this.buildCombatant({
          name: monsterName,
          initiative: 10 + dexMod,
          hp: m.hp,
          max_hp: m.hp,
          ac: m.ac,
          dex,
          is_player: false,
          statblock: m.statblock_summary
        }));
      }
    });

    this.combatants = this.sortCombatants([...this.combatants, ...added]);
    this.persistEncounter();
    this.rollToast.showMessage('⚔️ MONSTERS ADDED', `Added ${this.encounterResult.monsters.length} monster groups to the Initiative Tracker.`);
  }

  addHomebrewMonsterToInitiative(monster: HomebrewItem) {
    const baseName = monster.name;
    const existingCount = this.combatants.filter(c =>
      c.name.toLowerCase() === baseName.toLowerCase() ||
      new RegExp(`^${baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+\\d+$`, 'i').test(c.name)
    ).length;
    const monsterName = existingCount > 0 ? `${baseName} ${existingCount + 1}` : baseName;

    const rawDex = monster['stats']?.['dex'] ?? monster['dex'];
    const numDex = Number(rawDex);
    const dex = !isNaN(numDex) && rawDex !== '' && rawDex !== null && rawDex !== undefined ? numDex : 10;
    const dexMod = Math.floor((dex - 10) / 2);
    const hp = Number(monster['hp']) || 10;
    const ac = Number(monster['ac']) || 10;

    let statblock = monster['statblock'] || '';
    if (!statblock) {
      const parts: string[] = [];
      parts.push(`${monster['size'] || 'Medium'} ${monster['type'] || 'monster'}, ${monster['alignment'] || 'unaligned'}`);
      parts.push(`Armor Class: ${ac}`);
      parts.push(`Hit Points: ${hp}`);
      parts.push(`Speed: ${monster['speed'] || '30 ft.'}`);
      if (monster['cr'] !== undefined && monster['cr'] !== null && monster['cr'] !== '') {
        parts.push(`CR: ${monster['cr']}`);
      }
      if (monster['stats']) {
        parts.push(`STR: ${monster['stats'].str ?? 10} | DEX: ${monster['stats'].dex ?? 10} | CON: ${monster['stats'].con ?? 10} | INT: ${monster['stats'].int ?? 10} | WIS: ${monster['stats'].wis ?? 10} | CHA: ${monster['stats'].cha ?? 10}`);
      }
      if (monster['senses']) {
        parts.push(`Senses: ${monster['senses']}`);
      }
      if (monster['languages']) {
        parts.push(`Languages: ${monster['languages']}`);
      }
      if (monster['traits'] && Array.isArray(monster['traits']) && monster['traits'].length > 0) {
        parts.push('\nTraits:');
        monster['traits'].forEach((t: any) => parts.push(`• ${typeof t === 'string' ? t : (t.name ? t.name + ': ' + (t.description ?? t.desc ?? '') : JSON.stringify(t))}`));
      }
      if (monster['actions'] && Array.isArray(monster['actions']) && monster['actions'].length > 0) {
        parts.push('\nActions:');
        monster['actions'].forEach((a: any) => parts.push(`• ${typeof a === 'string' ? a : (a.name ? a.name + ': ' + (a.description ?? a.desc ?? '') : JSON.stringify(a))}`));
      }
      if (monster['description']) {
        parts.push(`\n${monster['description']}`);
      }
      statblock = parts.join('\n');
    }

    const added = this.buildCombatant({
      name: monsterName,
      initiative: 10 + dexMod,
      hp,
      max_hp: hp,
      ac,
      dex,
      is_player: false,
      statblock,
      size: monster['size'] || 'Medium',
      cr: monster['cr'] ?? '1',
      stats: monster['stats'] ? { ...monster['stats'] } : undefined,
      senses: monster['senses'] || undefined,
      traits: Array.isArray(monster['traits']) ? [...monster['traits']] : [],
      actions: Array.isArray(monster['actions']) ? [...monster['actions']] : [],
      legendary_actions: Array.isArray(monster['legendary_actions'])
        ? [...monster['legendary_actions']]
        : [],
    });

    this.combatants = this.sortCombatants([...this.combatants, added]);
    this.persistEncounter();
    this.rollToast.showMessage('⚔️ MONSTER ADDED', `Added ${monsterName} to Initiative Tracker!`);
  }

  onQuickAddSearch(event: {
    query: string;
    includeOfficial: boolean;
    includeMine: boolean;
    includeCommunity: boolean;
  }): void {
    if (!event.query?.trim()) {
      this.quickAddResults = [];
      return;
    }
    this.isSearchingBestiary = true;
    this.bestiaryService
      .getMonsters(
        {
          search: event.query.trim(),
          edition: this.editionShort,
          include_official: event.includeOfficial,
          include_mine: event.includeMine,
          include_community: event.includeCommunity,
        },
        false
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (monsters) => {
          this.quickAddResults = monsters;
          this.isSearchingBestiary = false;
        },
        error: () => {
          this.quickAddResults = [];
          this.isSearchingBestiary = false;
        },
      });
  }

  addMonsterToInitiative(monster: BestiaryMonster): void {
    if (!monster) return;

    // Deduplication: Auto-numbering count/suffix (e.g. Goblin -> Goblin 2 -> Goblin 3, Skeleton 1 -> Skeleton 2)
    const baseName = (monster.name || 'Unknown Monster').trim();
    const numberedMatch = baseName.match(/^(.*?)\s+(\d+)$/);
    const rootName = numberedMatch ? numberedMatch[1] : baseName;

    const regex = new RegExp(`^${rootName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s+(\\d+))?$`, 'i');
    const existingMatches = this.combatants
      .map((c) => c.name.trim().match(regex))
      .filter((m): m is RegExpMatchArray => m !== null);

    let finalName = baseName;
    if (existingMatches.length > 0) {
      let maxNumber = 1;
      for (const m of existingMatches) {
        const numStr = m[1];
        if (numStr) {
          const num = parseInt(numStr, 10);
          if (num > maxNumber) {
            maxNumber = num;
          }
        }
      }
      const nextNumber = maxNumber + 1;
      finalName = `${rootName} ${nextNumber}`;
    }

    const dex = Number(monster.stats?.dex ?? 10);
    const validDex = Number.isFinite(dex) ? dex : 10;
    const dexMod = Math.floor((validDex - 10) / 2);
    const hp = Number(monster.hp) || 10;
    const maxHp = Number(monster.max_hp ?? monster.hp) || hp;
    const ac = Number(monster.ac) || 10;

    const statblock = this.formatMonsterStatblock(monster, ac, hp, validDex);

    const added = this.buildCombatant({
      name: finalName,
      initiative: 10 + dexMod,
      hp,
      max_hp: maxHp,
      ac,
      dex: validDex,
      is_player: false,
      cr: monster.cr,
      size: monster.size || 'Medium',
      xp: monster.xp,
      stats: monster.stats ? { ...monster.stats } : undefined,
      senses: monster.senses || undefined,
      traits: monster.traits ? [...monster.traits] : [],
      actions: monster.actions ? [...monster.actions] : [],
      legendary_actions: monster.legendary_actions ? [...monster.legendary_actions] : [],
      statblock,
    });

    this.combatants = this.sortCombatants([...this.combatants, added]);
    this.persistEncounter();
    this.rollToast.showMessage('⚔️ MONSTER ADDED', `Added ${finalName} to Initiative Tracker.`);
  }

  addEntityToInitiative(entity: CampaignEntity): void {
    if (!entity) return;
    const baseName = (entity.name || 'Campaign Entity').trim();
    const statsObj = entity.stats || {};
    const parseNum = (val: unknown, fallback: number): number => {
      const parsed = typeof val === 'number' ? val : parseInt(String(val ?? ''), 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    };
    const acMatch = entity.content?.match(/\bAC\b\s*[:=]?\s*(\d+)/i);
    const hpMatch = entity.content?.match(/\bHP\b\s*[:=]?\s*(\d+)/i);
    const ac = parseNum(statsObj['ac'] ?? statsObj['armor_class'], acMatch ? Number(acMatch[1]) : 12);
    const hp = parseNum(statsObj['hp'] ?? statsObj['max_hp'], hpMatch ? Number(hpMatch[1]) : 20);
    const dex = parseNum(statsObj['dex'] ?? statsObj['DEX'], 10);
    const dexMod = Math.floor((dex - 10) / 2);

    const added = this.buildCombatant({
      name: baseName,
      initiative: 10 + dexMod,
      hp,
      max_hp: hp,
      ac,
      dex,
      is_player: false,
      cr: statsObj['cr'],
      portrait: entity.image_url,
      statblock: entity.content || `${baseName} (${entity.type})`,
    });

    this.combatants = this.sortCombatants([...this.combatants, added]);
    this.persistEncounter();
    this.rollToast.showMessage('⚔️ ENTITY ADDED', `Added ${baseName} to Initiative Tracker.`);
  }

  private formatMonsterStatblock(monster: BestiaryMonster, ac: number, hp: number, dex: number): string {
    if (monster.description && !monster.actions?.length && !monster.traits?.length) {
      return monster.description;
    }
    const parts: string[] = [];
    parts.push(`${monster.size || 'Medium'} ${monster.type || 'monster'}, ${monster.alignment || 'unaligned'}`);
    parts.push(`Armor Class: ${ac}`);
    parts.push(`Hit Points: ${hp}`);
    parts.push(`Speed: ${typeof monster.speed === 'string' ? monster.speed : '30 ft.'}`);
    if (monster.cr !== undefined && monster.cr !== null && monster.cr !== '') {
      parts.push(`CR: ${monster.cr}`);
    }
    if (monster.stats) {
      parts.push(`STR: ${monster.stats.str ?? 10} | DEX: ${dex} | CON: ${monster.stats.con ?? 10} | INT: ${monster.stats.int ?? 10} | WIS: ${monster.stats.wis ?? 10} | CHA: ${monster.stats.cha ?? 10}`);
    }
    if (monster.traits && monster.traits.length > 0) {
      parts.push('\nTraits:');
      monster.traits.forEach(t => parts.push(`• ${t.name}: ${t.description ?? t.desc ?? ''}`));
    }
    if (monster.actions && monster.actions.length > 0) {
      parts.push('\nActions:');
      monster.actions.forEach(a => parts.push(`• ${a.name}: ${a.description ?? a.desc ?? ''}`));
    }
    if (monster.description) {
      parts.push(`\n${monster.description}`);
    }
    return parts.join('\n');
  }

  generateNpc() {
    this.isGeneratingNpc = true;
    this.http.post<NpcResponse>(`${environment.apiBaseUrl}/dm/npc`, {
      npc_concept: this.npcConcept,
      edition: this.activeEdition
    }).subscribe({
      next: (res) => {
        this.npcResult = res.npc_markdown;
        this.isGeneratingNpc = false;
      },
      error: () => this.isGeneratingNpc = false
    });
  }

  generatePrep() {
    this.isGeneratingPrep = true;
    this.http.post<SessionPrepResponse>(`${environment.apiBaseUrl}/dm/session-prep`, {
      campaign_notes: this.prepNotes,
      party_info: this.partyMembers.map(m => m.name).join(', ')
    }).subscribe({
      next: (res) => {
        this.prepResult = res.session_markdown;
        this.isGeneratingPrep = false;
      },
      error: () => this.isGeneratingPrep = false
    });
  }

  generateRiddle() {
    this.isGeneratingRiddle = true;
    this.http.post<any>(`${environment.apiBaseUrl}/dm/riddle`, {
      location: this.riddleTheme,
      edition: this.activeEdition
    }).subscribe({
      next: (res) => {
        this.riddleResult = res.riddle_markdown;
        this.isGeneratingRiddle = false;
      },
      error: () => this.isGeneratingRiddle = false
    });
  }

  copyRiddleToClipboard(): void {
    if (!this.riddleResult) return;
    navigator.clipboard?.writeText(this.riddleResult);
    this.rollToast.showMessage('📋 COPIED', 'Riddle markdown copied to clipboard.');
  }

  pinRiddleToNotes(): void {
    if (!this.riddleResult) return;
    const title = this.riddleTheme.trim() ? `Riddle / Trap: ${this.riddleTheme.trim()}` : 'Generated Riddle / Trap';
    const entry = `\n\n### 🧩 ${title}\n\n${this.riddleResult}`;
    this.campaignNotes = (this.campaignNotes || '') + entry;
    this.saveCampaignNotes();
    this.rollToast.showMessage('📌 PINNED TO NOTES', 'Riddle appended to Live Notes.');
  }

  sendWhisper() {
    // The same guard the inbox reply has always had: an empty whisper is a
    // notification with nothing in it, delivered to a player who then has to ask
    // what the DM meant.
    const message = this.whisperMessage.trim();
    if (!message) return;

    const target = this.whisperRecipient === 'All' ? undefined : this.findPartyTarget(this.whisperRecipient);
    const recipientLabel = target?.name || this.whisperRecipient;
    const payload: Record<string, any> = {
      sender: 'DM',
      recipient: recipientLabel,
      message,
    };
    if (target?.char_id) {
      payload['recipient_character_id'] = target.char_id;
    }

    this.http.post<{ whisper: Whisper }>(campaignUrl(this.campaignName, 'whisper'), payload).subscribe({
      next: (res) => {
        this.showWhisperModal = false;
        this.rollToast.showMessage('💬 WHISPER SENT', `Whisper delivered to ${recipientLabel}.`);
        this.whisperMessage = '';
        if (res?.whisper) {
          this.addInboxWhisper(res.whisper, false);
        }
      },
      error: () =>
        this.rollToast.showMessage('⚠️ WHISPER NOT SENT', 'The whisper did not reach the table.')
    });
  }

  async removePartyMember(member: PartyMember) {
    if (!this.campaignName) return;
    const confirmed = await this.confirmDialog.ask({
      title: `Remove ${member.name}?`,
      message: member.char_id
        ? `${member.name} will leave the campaign. Their character stays in the player's vault.`
        : `${member.name} will be removed from the table roster.`,
      confirmLabel: 'Remove from campaign',
      tone: 'danger',
    });
    if (!confirmed) return;

    if (!member.char_id) {
      this.partyMembers = this.partyMembers.filter((m) => !this.isSameMember(m, member));
      this.campaignParties[this.campaignName] = [...this.partyMembers];
      this.saveCustomPartyMembers(this.campaignName, this.partyMembers);
      this.rollToast.showMessage('👋 MEMBER REMOVED', `${member.name} has been removed from the roster.`);
      return;
    }

    this.http.delete(campaignUrl(this.campaignName, `party/${encodeURIComponent(member.char_id)}`)).subscribe({
      next: () => {
        this.rollToast.showMessage('👋 MEMBER REMOVED', `${member.name} has been removed from the campaign.`);
        this.loadParty();
      },
      error: (err) => {
        this.handleAuthFailure(err);
        this.rollToast.showMessage('❌ ERROR', 'Failed to remove member.');
      }
    });
  }

  async deleteCampaign() {
    if (!this.campaignName) return;
    const confirmed = await this.confirmDialog.ask({
      title: 'Delete campaign?',
      message: `"${this.campaignName}" will be permanently deleted. This cannot be undone.`,
      confirmLabel: 'Delete campaign',
      tone: 'danger',
    });
    if (!confirmed) return;

    this.http.delete(`${environment.apiBaseUrl}/campaigns/${encodeURIComponent(this.campaignName)}`).subscribe({
      next: () => {
        this.rollToast.showMessage('🗑️ CAMPAIGN DELETED', `Campaign "${this.campaignName}" has been deleted.`);
        this.loadCampaigns(); // Will reload campaigns and switch to the first available or clear workspace
      },
      error: (err) => {
        this.handleAuthFailure(err);
        this.rollToast.showMessage('❌ ERROR', 'Failed to delete campaign.');
      }
    });
  }

  // --- DM Story Scenes & Ephemeral Player Handout Casting (#288) ---

  private formatApiError(err: any, fallback: string): string {
    const detail = err?.error?.detail;
    if (typeof detail === 'string' && detail.trim()) {
      return detail;
    }
    if (Array.isArray(detail) && detail.length > 0) {
      const messages = detail
        .map((item) => {
          if (typeof item === 'string') return item;
          if (item && typeof item === 'object' && typeof item.msg === 'string') {
            return item.msg;
          }
          return '';
        })
        .filter((m) => !!m.trim());
      if (messages.length > 0) {
        return messages.join(' · ');
      }
    }
    return fallback;
  }

  ensureStoryScenesLoaded(forceRefresh = false): void {
    const requestedCampaign = this.campaignName;
    if (!requestedCampaign) return;

    if (
      forceRefresh ||
      this.dmMode === 'prep' ||
      this.loadedStoryEntitiesCampaign !== requestedCampaign
    ) {
      this.campaignEntityService
        .getEntities(requestedCampaign)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (entities) => {
            if (this.campaignName === requestedCampaign) {
              this.storyEntities = entities;
              this.loadedStoryEntitiesCampaign = requestedCampaign;
            }
          },
          error: () => {
            // Non-blocking: entity portrait picker remains optional
          },
        });
    }

    if (!forceRefresh && this.loadedStoryScenesCampaign === requestedCampaign) {
      return;
    }

    this.loadingStoryScenes = true;
    this.storySceneService
      .listScenes(requestedCampaign)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (scenes) => {
          if (this.campaignName !== requestedCampaign) return;
          this.storyScenes = scenes;
          if (!scenes.some((s) => s.scene_id === this.selectedStorySceneId)) {
            this.selectedStorySceneId = scenes[0]?.scene_id ?? null;
          }
          this.loadedStoryScenesCampaign = requestedCampaign;
          this.loadingStoryScenes = false;
        },
        error: (err) => {
          if (this.campaignName !== requestedCampaign) return;
          this.loadingStoryScenes = false;
          this.handleAuthFailure(err);
          this.rollToast.showMessage('⚠️ LOAD FAILED', 'Failed to load story scenes.');
        },
      });
  }

  createStoryScene(event: { title: string }): void {
    const camp = this.campaignName;
    if (!camp || !event.title.trim()) return;
    this.savingStoryScene = true;
    this.storySceneService
      .createScene(camp, {
        title: event.title.trim(),
        dm_notes: '',
        cards: [],
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (created) => {
          if (this.campaignName !== camp) return;
          this.savingStoryScene = false;
          this.storyScenes = [...this.storyScenes, created];
          this.selectedStorySceneId = created.scene_id ?? null;
          this.loadedStoryScenesCampaign = camp;
          this.rollToast.showMessage('🎭 SCENE CREATED', `Added "${created.title}".`);
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.savingStoryScene = false;
          this.handleAuthFailure(err);
          this.rollToast.showMessage(
            '⚠️ CREATE FAILED',
            this.formatApiError(err, 'Could not create story scene.')
          );
        },
      });
  }

  saveStoryScene(scene: StoryScene): void {
    const camp = this.campaignName;
    if (!camp || !scene.scene_id) return;
    this.savingStoryScene = true;
    this.storySceneService
      .updateScene(camp, scene.scene_id, {
        title: scene.title,
        dm_notes: scene.dm_notes,
        cards: scene.cards,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          if (this.campaignName !== camp) return;
          this.savingStoryScene = false;
          this.storyScenes = this.storyScenes.map((s) =>
            s.scene_id === updated.scene_id ? updated : s
          );
          this.uploadedStoryAssetResult = null;
          this.storySaveSuccessSeq += 1;
          this.rollToast.showMessage('✅ SCENE SAVED', `Saved "${updated.title}".`);
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.savingStoryScene = false;
          this.handleAuthFailure(err);
          this.rollToast.showMessage(
            '⚠️ SAVE FAILED',
            this.formatApiError(err, 'Could not save story scene.')
          );
        },
      });
  }

  async deleteStoryScene(scene: StoryScene): Promise<void> {
    const camp = this.campaignName;
    if (!camp || !scene.scene_id) return;
    const confirmed = await this.confirmDialog.ask({
      title: `Delete "${scene.title}"?`,
      message: 'This Story Scene and any unused uploaded handout images inside it will be permanently deleted.',
      confirmLabel: 'Delete scene',
      tone: 'danger',
    });
    if (!confirmed || this.campaignName !== camp) return;

    this.storySceneService
      .deleteScene(camp, scene.scene_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.campaignName !== camp) return;
          this.storyScenes = this.storyScenes.filter((s) => s.scene_id !== scene.scene_id);
          this.uploadedStoryAssetResult = null;
          if (this.selectedStorySceneId === scene.scene_id) {
            this.selectedStorySceneId = this.storyScenes[0]?.scene_id ?? null;
          }
          this.rollToast.showMessage('🗑️ SCENE DELETED', `Deleted "${scene.title}".`);
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.handleAuthFailure(err);
          this.rollToast.showMessage(
            '❌ DELETE FAILED',
            this.formatApiError(err, 'Could not delete scene.')
          );
        },
      });
  }

  reorderStoryScene(event: StorySceneReorderEvent): void {
    const camp = this.campaignName;
    if (!camp) return;
    const index = this.storyScenes.findIndex((s) => s.scene_id === event.sceneId);
    const targetIdx = index + event.direction;
    if (index < 0 || targetIdx < 0 || targetIdx >= this.storyScenes.length) return;

    const sceneA = this.storyScenes[index];
    const sceneB = this.storyScenes[targetIdx];
    const orderA = sceneA.order;
    const orderB = sceneB.order;

    let updatedList: StoryScene[];
    let changedScenes: StoryScene[];

    if (typeof orderA === 'number' && typeof orderB === 'number' && orderA !== orderB) {
      // Swap existing server order values directly so sparse post-deletion orders stay monotonic
      const nextA: StoryScene = { ...sceneA, order: orderB };
      const nextB: StoryScene = { ...sceneB, order: orderA };
      updatedList = [...this.storyScenes];
      updatedList[index] = nextB;
      updatedList[targetIdx] = nextA;
      changedScenes = [nextA, nextB];
    } else {
      // Normalize colliding/missing orders across all affected scenes
      const reordered = [...this.storyScenes];
      const [moved] = reordered.splice(index, 1);
      reordered.splice(targetIdx, 0, moved);
      updatedList = reordered.map((s, idx) => ({ ...s, order: idx }));
      changedScenes = updatedList.filter((s, idx) => reordered[idx].order !== s.order);
    }

    this.storyScenes = updatedList;
    if (!changedScenes.length) return;

    this.savingStoryScene = true;
    forkJoin(
      changedScenes.map((s) =>
        this.storySceneService.updateScene(camp, s.scene_id!, { order: s.order })
      )
    )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.campaignName === camp) {
            this.savingStoryScene = false;
          }
        },
        error: () => {
          if (this.campaignName === camp) {
            this.savingStoryScene = false;
            this.ensureStoryScenesLoaded(true);
          }
        },
      });
  }

  uploadStoryCardImage(event: StoryCardImageUploadEvent): void {
    const camp = this.campaignName;
    if (!camp) return;
    this.uploadingStoryRequestId = event.requestId;
    this.assetService
      .uploadAsset(camp, event.file, 'scene')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (this.campaignName !== camp) return;
          if (this.uploadingStoryRequestId === event.requestId) {
            this.uploadingStoryRequestId = null;
          }
          this.uploadedStoryAssetResult = {
            requestId: event.requestId,
            url: res.url,
          };
          this.rollToast.showMessage('🖼️ IMAGE UPLOADED', 'Image ready — press Save or Save & Show.');
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          if (this.uploadingStoryRequestId === event.requestId) {
            this.uploadingStoryRequestId = null;
          }
          this.handleAuthFailure(err);
          this.rollToast.showMessage(
            '⚠️ UPLOAD FAILED',
            this.formatApiError(err, 'Could not upload handout image.')
          );
        },
      });
  }

  castStoryCard(event: StoryCardCastEvent): void {
    const camp = this.campaignName;
    const sceneId = event.scene.scene_id;
    const cardId = event.card.card_id;
    if (!camp || !sceneId || !cardId) return;

    this.castingStoryCardId = cardId;
    if (event.dirty) {
      this.savingStoryScene = true;
    }
    const persistFirst$ = event.dirty
      ? this.storySceneService
          .updateScene(camp, sceneId, {
            title: event.scene.title,
            dm_notes: event.scene.dm_notes,
            cards: event.scene.cards,
          })
          .pipe(
            tap((updated) => {
              if (this.campaignName !== camp) return;
              this.savingStoryScene = false;
              this.storyScenes = this.storyScenes.map((s) =>
                s.scene_id === updated.scene_id ? updated : s
              );
              this.uploadedStoryAssetResult = null;
              this.storySaveSuccessSeq += 1;
            }),
            switchMap(() => {
              if (this.campaignName !== camp) return EMPTY;
              return this.storySceneService.castCard(camp, sceneId, {
                card_id: cardId,
                target_mode: event.targetMode,
                target_char_ids: event.targetCharIds,
              });
            })
          )
      : this.storySceneService.castCard(camp, sceneId, {
          card_id: cardId,
          target_mode: event.targetMode,
          target_char_ids: event.targetCharIds,
        });

    persistFirst$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        if (this.campaignName !== camp) return;
        this.savingStoryScene = false;
        this.castingStoryCardId = null;
        this.lastCastCardId = cardId;
        this.rollToast.showMessage('🎬 POP-UP CAST', res?.message || `Showed "${event.card.title}" to players.`);
      },
      error: (err) => {
        if (this.campaignName !== camp) return;
        this.savingStoryScene = false;
        this.castingStoryCardId = null;
        this.handleAuthFailure(err);
        this.rollToast.showMessage(
          '⚠️ CAST FAILED',
          this.formatApiError(err, 'Could not push handout pop-up.')
        );
      },
    });
  }

  dismissStoryPopup(event: StoryDismissEvent): void {
    const camp = this.campaignName;
    if (!camp) return;
    this.dismissingStoryPopup = true;
    this.storySceneService
      .dismissPopup(camp, {
        target_mode: event.targetMode,
        target_char_ids: event.targetCharIds,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.campaignName !== camp) return;
          this.dismissingStoryPopup = false;
          this.lastCastCardId = null;
          this.rollToast.showMessage('🚫 POP-UP CLEARED', 'Dismissed player scene pop-ups.');
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.dismissingStoryPopup = false;
          this.handleAuthFailure(err);
          this.rollToast.showMessage(
            '⚠️ DISMISS FAILED',
            this.formatApiError(err, 'Could not dismiss player pop-ups.')
          );
        },
      });
  }

  // --- DM Campaign Toolkit Handlers (#276) ---

  ensurePresetsLoaded(forceRefresh = false): void {
    const camp = this.campaignName;
    if (!camp) return;
    if (!forceRefresh && this.loadedPresetsCampaign === camp) return;
    this.loadedPresetsCampaign = camp;
    this.campaignLootService
      .loadPresets(camp)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        error: () => {
          if (this.loadedPresetsCampaign === camp) {
            this.loadedPresetsCampaign = null;
          }
        },
      });
  }

  ensureLootVaultLoaded(forceRefresh = false, onContainersReady?: () => void): void {
    const camp = this.campaignName;
    if (!camp) return;
    if (!forceRefresh && this.containersResolvedCampaign === camp) {
      onContainersReady?.();
      return;
    }
    if (!forceRefresh && this.loadedLootVaultCampaign === camp) {
      if (onContainersReady) {
        this.pendingContainersReady.push({ camp, cb: onContainersReady });
      }
      return;
    }
    this.loadedLootVaultCampaign = camp;
    if (onContainersReady) {
      this.pendingContainersReady.push({ camp, cb: onContainersReady });
    }
    this.campaignLootService
      .loadTreasury(camp)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        error: () => {
          if (this.loadedLootVaultCampaign === camp) {
            this.loadedLootVaultCampaign = null;
          }
        },
      });
    this.campaignLootService
      .loadContainers(camp)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.campaignName === camp) {
            this.containersResolvedCampaign = camp;
            const callbacks = this.pendingContainersReady.filter((entry) => entry.camp === camp);
            this.pendingContainersReady = this.pendingContainersReady.filter(
              (entry) => entry.camp !== camp
            );
            for (const entry of callbacks) {
              entry.cb();
            }
          }
        },
        error: () => {
          if (this.loadedLootVaultCampaign === camp) {
            this.loadedLootVaultCampaign = null;
            this.containersResolvedCampaign = null;
          }
          this.pendingContainersReady = this.pendingContainersReady.filter(
            (entry) => entry.camp !== camp
          );
        },
      });
  }

  openEncounterPresetsModal(): void {
    this.showEncounterPresetsModal = true;
    this.ensurePresetsLoaded(true);
  }

  onLootDistributed(res?: any): void {
    if (res?.treasury) {
      this.campaignLootService.applyTreasuryUpdate(res.treasury as PartyTreasury);
    } else if (res?.to_treasury && this.campaignName) {
      this.campaignLootService
        .loadTreasury(this.campaignName)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({ error: () => {} });
    } else {
      this.loadParty();
    }
  }

  onSearchPresetBestiary(query: string): void {
    const camp = this.campaignName;
    const reqSeq = ++this.presetBestiaryReqSeq;
    this.searchingPresetBestiary = true;
    const edition = this.editionShort === '2024' ? '2024' : '2014';
    this.bestiaryService
      .getMonsters(
        {
          search: query,
          edition,
          include_official: true,
          include_mine: true,
          include_community: false,
        },
        false
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (list: BestiaryMonster[]) => {
          if (this.campaignName !== camp || reqSeq !== this.presetBestiaryReqSeq) return;
          this.presetBestiaryResults = list || [];
          this.searchingPresetBestiary = false;
        },
        error: () => {
          if (this.campaignName !== camp || reqSeq !== this.presetBestiaryReqSeq) return;
          this.searchingPresetBestiary = false;
        },
      });
  }

  onSaveEncounterPreset(event: SavePresetSubmitEvent): void {
    const camp = this.campaignName;
    if (!camp || this.savingEncounterPreset) return;
    this.savingEncounterPreset = true;
    const req$ = event.presetId
      ? this.campaignLootService.updatePreset(camp, event.presetId, {
          name: event.name,
          description: event.description,
          difficulty_hint: event.difficulty_hint,
          combatants: event.combatants,
        })
      : this.campaignLootService.createPreset(camp, {
          name: event.name,
          description: event.description,
          difficulty_hint: event.difficulty_hint,
          combatants: event.combatants,
        });

    req$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (saved) => {
        if (this.campaignName !== camp) return;
        this.savingEncounterPreset = false;
        this.presetSaveSuccessSeq += 1;
        this.rollToast.showMessage('📚 PRESET SAVED', `Saved encounter preset "${saved.name}".`);
      },
      error: (err) => {
        if (this.campaignName !== camp) return;
        this.savingEncounterPreset = false;
        this.rollToast.showMessage(
          '⚠️ SAVE FAILED',
          this.formatApiError(err, 'Could not save encounter preset.')
        );
      },
    });
  }

  async onDeleteEncounterPreset(preset: EncounterPreset): Promise<void> {
    const camp = this.campaignName;
    if (!camp) return;
    const ok = await this.confirmDialog.ask({
      title: 'Delete Encounter Preset?',
      message: `Remove "${preset.name}" from ${camp}?`,
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok || this.campaignName !== camp) return;
    this.campaignLootService
      .deletePreset(camp, preset.preset_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('🗑️ PRESET DELETED', `Deleted "${preset.name}".`);
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage(
            '⚠️ DELETE FAILED',
            this.formatApiError(err, 'Could not delete encounter preset.')
          );
        },
      });
  }

  onLoadEncounterPreset(event: LoadPresetEvent): void {
    const camp = this.campaignName;
    if (!camp || this.loadingPresetId) return;
    // Cancel any pending debounced POST /encounter sync and bump generation so an
    // older in-flight initiative edit cannot overwrite the newly loaded preset.
    this.encounterGeneration += 1;
    this.cancelPendingEncounterSync();
    this.loadingPresetId = event.preset.preset_id;
    this.campaignLootService
      .loadPresetIntoEncounter(camp, event.preset.preset_id, event.mode, event.includeParty)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (this.campaignName !== camp) return;
          this.loadingPresetId = null;
          this.encounterGeneration += 1;
          this.cancelPendingEncounterSync();
          const enc = res.encounter;
          if (enc && Array.isArray(enc.combatants)) {
            this.combatants = this.sortCombatants(enc.combatants);
            this.syncPartyMembersOntoCombatants();
            this.activeCombatantId = enc.activeCombatantId ?? null;
            this.round = typeof enc.round === 'number' ? enc.round : 0;
            this.hasLiveEncounter = this.combatants.length > 0;
            this.encounterDangerIndicator = res.danger_indicator || enc.danger_indicator || '';
            this.encounterStorage.save(camp, {
              round: this.round,
              activeCombatantId: this.activeCombatantId,
              combatants: this.combatants,
            });
          }
          if (res.spawned_containers_count > 0) {
            this.campaignLootService
              .loadContainers(camp)
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({ error: () => {} });
          }
          this.showEncounterPresetsModal = false;
          const lootNote =
            res.spawned_containers_count > 0
              ? ` (${res.spawned_containers_count} hidden corpse loot container${res.spawned_containers_count > 1 ? 's' : ''} seeded)`
              : '';
          this.rollToast.showMessage(
            '⚔️ ENCOUNTER LOADED',
            `Loaded "${event.preset.name}" into Initiative${lootNote}.`
          );
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.loadingPresetId = null;
          this.rollToast.showMessage(
            '⚠️ LOAD FAILED',
            this.formatApiError(err, 'Could not load encounter preset.')
          );
        },
      });
  }

  openCombatantLootPanel(combatant: InitiativeCombatant): void {
    const camp = this.campaignName;
    this.dmMode = 'live';
    this.activeTab = 'loot';
    this.lastLiveTab = 'loot';
    this.prefillLootCombatant = null;
    this.ensureLootVaultLoaded(false, () => {
      if (this.campaignName === camp && this.activeTab === 'loot') {
        this.prefillLootCombatant = { id: combatant.id, name: combatant.name };
      }
    });
  }

  onToggleTreasuryWithdrawPolicy(allow: boolean): void {
    const camp = this.campaignName;
    if (!camp) return;
    this.campaignLootService
      .updateTreasuryPolicy(camp, allow)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage(
            '🏦 TREASURY POLICY',
            allow ? 'Players can now withdraw & claim treasury loot.' : 'Player treasury withdrawals locked.'
          );
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage(
            '⚠️ POLICY UPDATE FAILED',
            this.formatApiError(err, 'Could not update treasury policy.')
          );
        },
      });
  }

  onDmDepositTreasury(payload: TreasuryDepositPayload): void {
    const camp = this.campaignName;
    if (!camp) return;
    const key = 'treasury-add';
    if (this.lootVaultBusyKey === key) return;
    this.lootVaultBusyKey = key;
    this.campaignLootService
      .depositTreasury(camp, payload)
      .pipe(
        finalize(() => {
          if (this.lootVaultBusyKey === key) this.lootVaultBusyKey = null;
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          if (this.campaignName !== camp) return;
          this.lootVaultSaveSuccessSeq += 1;
          this.rollToast.showMessage('🏦 TREASURY UPDATED', 'Added loot to Party Treasury.');
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage(
            '⚠️ DEPOSIT FAILED',
            this.formatApiError(err, 'Could not update Party Treasury.')
          );
        },
      });
  }

  onDmAssignTreasuryItem(event: { itemId: string; charId: string }): void {
    const camp = this.campaignName;
    if (!camp) return;
    const key = `assign:${event.itemId}`;
    if (this.lootVaultBusyKey === key) return;
    this.lootVaultBusyKey = key;
    this.campaignLootService
      .claimTreasuryItem(camp, event.itemId, event.charId)
      .pipe(
        finalize(() => {
          if (this.lootVaultBusyKey === key) this.lootVaultBusyKey = null;
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          if (this.campaignName !== camp) return;
          this.loadParty();
          this.rollToast.showMessage('🎁 ITEM ASSIGNED', 'Assigned treasury item to hero sheet.');
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage(
            '⚠️ ASSIGN FAILED',
            this.formatApiError(err, 'Could not assign item.')
          );
        },
      });
  }

  async onDmDeleteTreasuryItem(item: LootStashItem): Promise<void> {
    const camp = this.campaignName;
    if (!camp) return;
    const ok = await this.confirmDialog.ask({
      title: 'Remove Treasury Item?',
      message: `Remove "${item.name}" from the Shared Party Treasury?`,
      confirmLabel: 'Remove',
      tone: 'danger',
    });
    if (!ok || this.campaignName !== camp) return;
    const key = `delete-item:${item.item_id}`;
    if (this.lootVaultBusyKey === key) return;
    this.lootVaultBusyKey = key;
    this.campaignLootService
      .deleteTreasuryItem(camp, item.item_id)
      .pipe(
        finalize(() => {
          if (this.lootVaultBusyKey === key) this.lootVaultBusyKey = null;
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('🗑️ REMOVED', `Removed "${item.name}" from treasury.`);
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage(
            '⚠️ REMOVE FAILED',
            this.formatApiError(err, 'Could not remove item.')
          );
        },
      });
  }

  onDmCreateContainer(payload: CreateContainerPayload): void {
    const camp = this.campaignName;
    if (!camp) return;
    const key = 'container-save';
    if (this.lootVaultBusyKey === key) return;
    this.lootVaultBusyKey = key;
    this.campaignLootService
      .createContainer(camp, payload)
      .pipe(
        finalize(() => {
          if (this.lootVaultBusyKey === key) this.lootVaultBusyKey = null;
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (created) => {
          if (this.campaignName !== camp) return;
          this.prefillLootCombatant = null;
          this.lootVaultSaveSuccessSeq += 1;
          this.rollToast.showMessage(
            '🎁 CONTAINER CREATED',
            `Created "${created.name}" (${created.is_revealed ? 'Revealed' : 'Hidden'}).`
          );
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage(
            '⚠️ CREATE FAILED',
            this.formatApiError(err, 'Could not create loot container.')
          );
        },
      });
  }

  onDmUpdateContainer(event: { containerId: string; payload: UpdateContainerPayload }): void {
    const camp = this.campaignName;
    if (!camp) return;
    const isModalEdit = event.payload.name !== undefined;
    let key: string;
    if (isModalEdit) {
      key = 'container-save';
    } else if (event.payload.is_revealed !== undefined) {
      key = `reveal:${event.containerId}`;
    } else if (event.payload.is_locked !== undefined) {
      key = `lock:${event.containerId}`;
    } else {
      key = `update:${event.containerId}`;
    }
    if (this.lootVaultBusyKey === key) return;
    this.lootVaultBusyKey = key;
    this.campaignLootService
      .updateContainer(camp, event.containerId, event.payload)
      .pipe(
        finalize(() => {
          if (this.lootVaultBusyKey === key) this.lootVaultBusyKey = null;
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (updated) => {
          if (this.campaignName !== camp) return;
          if (isModalEdit) {
            this.prefillLootCombatant = null;
            this.lootVaultSaveSuccessSeq += 1;
            this.rollToast.showMessage('🎁 CONTAINER UPDATED', `Updated "${updated.name}".`);
          } else if (event.payload.is_revealed !== undefined) {
            this.rollToast.showMessage(
              updated.is_revealed ? '👁️ LOOT REVEALED' : '🙈 LOOT HIDDEN',
              updated.is_revealed
                ? `"${updated.name}" is now visible for players to loot.`
                : `"${updated.name}" is now hidden from players.`
            );
          } else {
            this.rollToast.showMessage('🎁 CONTAINER UPDATED', `Updated "${updated.name}".`);
          }
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          if (err?.status === 409) {
            this.campaignLootService
              .loadContainers(camp)
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({ error: () => {} });
          }
          this.rollToast.showMessage(
            '⚠️ UPDATE FAILED',
            this.formatApiError(err, 'Could not update loot container.')
          );
        },
      });
  }

  async onDmDeleteContainer(container: LootContainer): Promise<void> {
    const camp = this.campaignName;
    if (!camp) return;
    const ok = await this.confirmDialog.ask({
      title: 'Delete Loot Container?',
      message: `Delete "${container.name}" and any unclaimed loot inside it?`,
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok || this.campaignName !== camp) return;
    const key = `delete-container:${container.container_id}`;
    if (this.lootVaultBusyKey === key) return;
    this.lootVaultBusyKey = key;
    this.campaignLootService
      .deleteContainer(camp, container.container_id)
      .pipe(
        finalize(() => {
          if (this.lootVaultBusyKey === key) this.lootVaultBusyKey = null;
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('🗑️ DELETED', `Deleted "${container.name}".`);
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage(
            '⚠️ DELETE FAILED',
            this.formatApiError(err, 'Could not delete loot container.')
          );
        },
      });
  }

  // ==========================================
  // Party Adventure Chronicle & Quest Log (#277)
  // ==========================================
  private setChronicleBusy(key: string, busy: boolean): void {
    const next = new Set(this.chronicleBusyKeys);
    if (busy) next.add(key);
    else next.delete(key);
    this.chronicleBusyKeys = next;
  }

  ensureChronicleLoaded(force = false): void {
    const camp = this.campaignName;
    if (!camp) return;
    if (!force && this.loadedChronicleCampaign === camp) return;
    this.loadedChronicleCampaign = camp;
    this.chronicleService.loadSessions(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    this.chronicleService.loadEntities(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    this.chronicleService.loadQuests(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    this.chronicleService.loadNotes(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
  }

  private refreshChronicleSection(section?: string): void {
    const camp = this.campaignName;
    if (!camp || this.loadedChronicleCampaign !== camp) return;
    if (!section || section === 'sessions') {
      this.chronicleService.loadSessions(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    }
    if (!section || section === 'entities') {
      this.chronicleService.loadEntities(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    }
    if (!section || section === 'quests') {
      this.chronicleService.loadQuests(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    }
    if (!section || section === 'notes') {
      this.chronicleService.loadNotes(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    }
  }

  onDmCreateQuest(payload: QuestCreateRequest): void {
    const camp = this.campaignName;
    if (!camp || this.chronicleBusyKeys.has('save-quest')) return;
    this.setChronicleBusy('save-quest', true);
    this.chronicleService
      .createQuest(camp, payload)
      .pipe(
        finalize(() => this.setChronicleBusy('save-quest', false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (q) => {
          if (this.campaignName !== camp) return;
          this.chronicleSaveSuccessSeq += 1;
          this.rollToast.showMessage('🧭 QUEST CREATED', `Created quest "${q.title}".`);
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('⚠️ QUEST FAILED', this.formatApiError(err, 'Could not create quest.'));
        },
      });
  }

  onDmUpdateQuest(event: { questId: string; payload: QuestUpdateRequest }): void {
    const camp = this.campaignName;
    if (!camp) return;
    const key = `quest:${event.questId}`;
    if (this.chronicleBusyKeys.has(key)) return;
    this.setChronicleBusy(key, true);
    this.setChronicleBusy('save-quest', true);
    this.chronicleService
      .updateQuest(camp, event.questId, event.payload)
      .pipe(
        finalize(() => {
          this.setChronicleBusy(key, false);
          this.setChronicleBusy('save-quest', false);
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (q) => {
          if (this.campaignName !== camp) return;
          this.chronicleSaveSuccessSeq += 1;
          this.rollToast.showMessage('🧭 QUEST UPDATED', `Updated "${q.title}".`);
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('⚠️ UPDATE FAILED', this.formatApiError(err, 'Could not update quest.'));
        },
      });
  }

  async onDmDeleteQuest(questId: string): Promise<void> {
    const camp = this.campaignName;
    if (!camp) return;
    const ok = await this.confirmDialog.ask({
      title: 'Delete Quest?',
      message: 'Remove this quest from the campaign chronicle?',
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok || this.campaignName !== camp) return;
    const key = `del-quest:${questId}`;
    this.setChronicleBusy(key, true);
    this.chronicleService
      .deleteQuest(camp, questId)
      .pipe(
        finalize(() => this.setChronicleBusy(key, false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('🗑️ QUEST DELETED', 'Quest removed from chronicle.');
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('⚠️ DELETE FAILED', this.formatApiError(err, 'Could not delete quest.'));
        },
      });
  }

  onDmCreateSession(payload: SessionCreateRequest): void {
    const camp = this.campaignName;
    if (!camp || this.chronicleBusyKeys.has('save-session')) return;
    this.setChronicleBusy('save-session', true);
    this.chronicleService
      .createSession(camp, payload)
      .pipe(
        finalize(() => this.setChronicleBusy('save-session', false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (s) => {
          if (this.campaignName !== camp) return;
          this.chronicleSaveSuccessSeq += 1;
          this.rollToast.showMessage('📖 RECAP SAVED', `Saved Session ${s.session_number}: ${s.title}.`);
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('⚠️ SAVE FAILED', this.formatApiError(err, 'Could not create session recap.'));
        },
      });
  }

  onDmUpdateSession(event: { sessionId: string; payload: SessionUpdateRequest }): void {
    const camp = this.campaignName;
    if (!camp) return;
    const key = `session:${event.sessionId}`;
    if (this.chronicleBusyKeys.has(key)) return;
    this.setChronicleBusy(key, true);
    this.setChronicleBusy('save-session', true);
    this.chronicleService
      .updateSession(camp, event.sessionId, event.payload)
      .pipe(
        finalize(() => {
          this.setChronicleBusy(key, false);
          this.setChronicleBusy('save-session', false);
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (s) => {
          if (this.campaignName !== camp) return;
          this.chronicleSaveSuccessSeq += 1;
          this.rollToast.showMessage('📖 RECAP UPDATED', `Updated Session ${s.session_number}.`);
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('⚠️ UPDATE FAILED', this.formatApiError(err, 'Could not update session recap.'));
        },
      });
  }

  async onDmDeleteSession(sessionId: string): Promise<void> {
    const camp = this.campaignName;
    if (!camp) return;
    const ok = await this.confirmDialog.ask({
      title: 'Delete Session Recap?',
      message: 'Remove this session recap from the campaign?',
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok || this.campaignName !== camp) return;
    const key = `del-session:${sessionId}`;
    this.setChronicleBusy(key, true);
    this.chronicleService
      .deleteSession(camp, sessionId)
      .pipe(
        finalize(() => this.setChronicleBusy(key, false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('🗑️ RECAP DELETED', 'Session recap deleted.');
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('⚠️ DELETE FAILED', this.formatApiError(err, 'Could not delete session recap.'));
        },
      });
  }

  onDmToggleEntityReveal(event: { entityId: string; isRevealed: boolean }): void {
    const camp = this.campaignName;
    if (!camp) return;
    const key = `entity:${event.entityId}`;
    this.setChronicleBusy(key, true);
    this.chronicleService
      .toggleEntityReveal(camp, event.entityId, event.isRevealed)
      .pipe(
        finalize(() => this.setChronicleBusy(key, false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (ent) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage(
            ent.is_revealed ? '👁️ LORE REVEALED' : '🔒 LORE HIDDEN',
            `${ent.name} is now ${ent.is_revealed ? 'visible to players' : 'hidden from players'}.`
          );
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('⚠️ UPDATE FAILED', this.formatApiError(err, 'Could not update entity visibility.'));
        },
      });
  }

  onDmCreateChronicleNote(payload: ChronicleNoteCreateRequest): void {
    const camp = this.campaignName;
    if (!camp || this.chronicleBusyKeys.has('save-note')) return;
    this.setChronicleBusy('save-note', true);
    this.chronicleService
      .createNote(camp, payload)
      .pipe(
        finalize(() => this.setChronicleBusy('save-note', false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (n) => {
          if (this.campaignName !== camp) return;
          this.chronicleSaveSuccessSeq += 1;
          this.rollToast.showMessage('📝 NOTE POSTED', `Posted "${n.title}".`);
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('⚠️ NOTE FAILED', this.formatApiError(err, 'Could not post note.'));
        },
      });
  }

  onDmUpdateChronicleNote(event: { noteId: string; payload: ChronicleNoteUpdateRequest }): void {
    const camp = this.campaignName;
    if (!camp) return;
    const key = `pin-note:${event.noteId}`;
    if (this.chronicleBusyKeys.has(key)) return;
    this.setChronicleBusy(key, true);
    this.setChronicleBusy('save-note', true);
    this.chronicleService
      .updateNote(camp, event.noteId, event.payload)
      .pipe(
        finalize(() => {
          this.setChronicleBusy(key, false);
          this.setChronicleBusy('save-note', false);
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (n) => {
          if (this.campaignName !== camp) return;
          this.chronicleSaveSuccessSeq += 1;
          this.rollToast.showMessage('📝 NOTE UPDATED', `Updated "${n.title}".`);
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('⚠️ UPDATE FAILED', this.formatApiError(err, 'Could not update note.'));
        },
      });
  }

  async onDmDeleteChronicleNote(noteId: string): Promise<void> {
    const camp = this.campaignName;
    if (!camp) return;
    const ok = await this.confirmDialog.ask({
      title: 'Delete Party Note?',
      message: 'Remove this note from the shared party journal?',
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok || this.campaignName !== camp) return;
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
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('🗑️ NOTE DELETED', 'Removed note from party journal.');
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.rollToast.showMessage('⚠️ DELETE FAILED', this.formatApiError(err, 'Could not delete note.'));
        },
      });
  }
}
