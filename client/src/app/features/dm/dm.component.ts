import { Component, DestroyRef, HostListener, OnDestroy, OnInit, Signal, ViewChild, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { ActivatedRoute, Router } from '@angular/router';
import { Subscription } from 'rxjs';
import { AuthService } from '../../core/services/auth.service';
import { RollToastService } from '../../core/services/roll-toast.service';
import { CharacterStateService } from '../../core/services/character-state.service';
import { WebSocketService, WsMessage } from '../../core/services/websocket.service';
import { HomebrewItem, HomebrewService } from '../../core/services/homebrew.service';
import { ChronicleService } from '../../core/services/chronicle.service';
import {
  CampaignLootService,
} from '../../core/services/campaign-loot.service';
import type { BestiaryMonster } from '../../core/models/bestiary.model';
import type { StoryScene } from '../../core/models/story-scene.model';
import {
  Campaign,
  CampaignRollLog,
  campaignUrl,
} from '../../core/models/campaign.model';
import type { EncounterDifficulty, EncounterResponse } from '../../core/models/dm-tools.model';
import type { InitiativeCombatant } from '../../core/models/initiative.model';
import type { PartyMember } from '../../core/models/party.model';
import type { OfficialLootItem } from '../../core/models/loot.model';
import type { VTTState } from '../../core/models/vtt.model';
import type {
  LootContainer,
  PartyTreasury,
} from '../../core/models/campaign-loot.model';
import { environment } from '../../../environments/environment';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeCardComponent,
  ForgeConfirmService,
  ForgeEmptyStateComponent,
  ForgePageComponent,
  ForgeTab,
  ForgeTabsComponent,
} from '../../shared/ui';
import { BrokenPortraitTracker } from '../../core/utils/portrait';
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
} from './panels/encounter-presets-modal/encounter-presets-modal.component';
import { DmLootVaultPanelComponent } from './panels/dm-loot-vault-panel/dm-loot-vault-panel.component';
import { DmChroniclePanelComponent } from './panels/dm-chronicle-panel/dm-chronicle-panel.component';
import { DmVttPrepPanelComponent } from './panels/dm-vtt-prep-panel/dm-vtt-prep-panel.component';
import { VttGridComponent } from '../campaigns/vtt-grid/vtt-grid.component';
import {
  DmLiveTab,
  DmMasterMode,
  DmPrepTab,
  DmTab,
  LoadStatus,
  copyTextWithFallback,
  formatRollSummary,
  hpPercent as calcHpPercent,
  parseHpExpression,
  sortCombatants as sortCombatantsPure,
} from './services/dm-workspace.utils';
import { DmStoryScenesService } from './services/dm-story-scenes.service';
import { DmChronicleService } from './services/dm-chronicle.service';
import { DmGeneratorsService } from './services/dm-generators.service';
import { DmLootToolkitService } from './services/dm-loot-toolkit.service';
import { DmCombatEngineService } from './services/dm-combat-engine.service';
import { DmPartyCommsService } from './services/dm-party-comms.service';

export type { DmMasterMode, DmLiveTab, DmPrepTab, DmTab };

@Component({
  selector: 'app-dm',
  standalone: true,
  providers: [
    DmCombatEngineService,
    DmPartyCommsService,
    DmStoryScenesService,
    DmLootToolkitService,
    DmChronicleService,
    DmGeneratorsService,
  ],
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
    DmVttPrepPanelComponent,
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
    { id: 'initiative', label: '⚔️ Combat' },
    { id: 'vtt', label: '🗺️ VTT' },
    { id: 'scenes', label: '🎬 Scenes' },
    { id: 'party', label: '🛡️ Party' },
    { id: 'loot', label: '💰 Loot' },
    { id: 'chronicle', label: '📜 Chronicle' },
    { id: 'notes', label: '📓 Notes' },
  ];

  readonly prepTabs: ForgeTab[] = [
    { id: 'vtt-prep', label: '🗺️ VTT Maps' },
    { id: 'homebrew', label: '🐉 Bestiary & Homebrew' },
    { id: 'generators', label: '🎲 AI Generators' },
    { id: 'prep', label: '📅 Plot Architect & Session Logs' },
    { id: 'entities', label: '🏰 World Entities Vault' },
    { id: 'scenes', label: '🎭 Story Scenes' },
  ];

  readonly availableConditions = [
    'Poisoned', 'Concentrating', 'Stunned', 'Unconscious', 'Blinded', 'Charmed',
    'Frightened', 'Grappled', 'Incapacitated', 'Invisible', 'Paralyzed', 'Petrified',
    'Prone', 'Restrained',
  ];

  @ViewChild(VttGridComponent) vttGrid?: VttGridComponent;
  @ViewChild(NotesPanelComponent) notesPanel?: NotesPanelComponent;
  @ViewChild(DmInboxComponent) dmInbox?: DmInboxComponent;

  userCampaigns: Campaign[] = [];
  campaignName = '';
  campaignNotes = '';
  inviteCode = '';
  campaignEdition = '';
  campaignsStatus: LoadStatus = 'loading';
  isCreatingCampaign = false;
  isDeletingCampaign = false;
  isMobileViewport = signal<boolean>(false);
  isSidebarCollapsed = false;

  toggleSidebar(): void {
    this.isSidebarCollapsed = !this.isSidebarCollapsed;
  }

  showNewCampaignModal = false;
  showAddMemberModal = false;
  newCampaignTitle = '';
  newCampaignNotes = '';
  newCampaignEdition = '2014 Edition';

  addMemberTab: 'existing' | 'custom' | 'invite' = 'existing';
  selectedExistingCharId = '';
  newMemberName = '';
  newMemberClass = 'Fighter';
  newMemberLevel = 5;
  newMemberHp = 40;
  newMemberAc = 16;

  private activeWorkspace: string | null = null;
  private wsSub: Subscription | null = null;
  private openedSub: Subscription | null = null;
  private campaignInitialLoad = new Set<string>();
  private mq?: MediaQueryList;
  private readonly mqListener = (e: MediaQueryListEvent) => this.isMobileViewport.set(e.matches);

  private readonly route = inject(ActivatedRoute, { optional: true });
  private readonly destroyRef = inject(DestroyRef);
  readonly campaignLootService = inject(CampaignLootService);
  readonly chronicleService = inject(ChronicleService);
  readonly combatEngine = inject(DmCombatEngineService);
  readonly partyComms = inject(DmPartyCommsService);
  readonly storyScenesSvc = inject(DmStoryScenesService);
  readonly lootToolkit = inject(DmLootToolkitService);
  readonly dmChronicle = inject(DmChronicleService);
  readonly generators = inject(DmGeneratorsService);

  constructor(
    private confirmDialog: ForgeConfirmService,
    private rollToast: RollToastService,
    private http: HttpClient,
    public charState: CharacterStateService,
    private wsService: WebSocketService,
    private auth: AuthService,
    private router: Router,
    private homebrewService: HomebrewService
  ) {
    this.storyScenesSvc.bindHost({
      getCampaignName: () => this.campaignName,
      getDmMode: () => this.dmMode,
      handleAuthFailure: (err) => this.handleAuthFailure(err),
    });
    this.dmChronicle.bindHost({
      getCampaignName: () => this.campaignName,
    });
    this.lootToolkit.bindHost({
      getCampaignName: () => this.campaignName,
      getEditionShort: () => this.editionShort,
      loadParty: () => this.loadParty(),
      onPresetEncounterBeforeLoad: () => this.combatEngine.bumpGenerationAndCancelSync(),
      onPresetEncounterLoaded: (camp, res) => this.combatEngine.applyLoadedPresetEncounter(camp, res),
    });
    this.combatEngine.bindHost({
      getCampaignName: () => this.campaignName,
      getActiveEdition: () => this.activeEdition,
      getEditionShort: () => this.editionShort,
      getPartyMembers: () => this.partyComms.partyMembers,
      setPartyMembers: (members) => {
        this.partyComms.partyMembers = members;
      },
      setPartyHp: (member, hp) => this.partyComms.setPartyHp(member, hp),
      pushPartyState: (member, changes) => this.partyComms.pushPartyState(member, changes),
    });
    this.partyComms.bindHost({
      getCampaignName: () => this.campaignName,
      getActiveEdition: () => this.activeEdition,
      handleAuthFailure: (err) => this.handleAuthFailure(err),
      onPartyLoaded: () => {
        this.combatEngine.seedInitiativeFromParty();
        this.combatEngine.syncPartyMembersOntoCombatants();
      },
      onPartyLoadError: () => {
        this.combatEngine.seedInitiativeFromParty();
      },
      onCustomMemberAdded: () => {
        this.combatEngine.seedInitiativeFromParty();
      },
      projectMemberOntoCombatants: (member) => this.combatEngine.projectMemberOntoCombatants(member),
      addConditionToCombatants: (member, cond, exp) =>
        this.combatEngine.addConditionToCombatants(member, cond, exp),
      dropConditionFromCombatants: (member, cond) =>
        this.combatEngine.dropConditionFromCombatants(member, cond),
      ensurePartyMembersInCombat: (targets) => this.combatEngine.ensurePartyMembersInCombat(targets),
    });
  }

  // --- Computed / Delegated View Accessors ---

  get activeTabs(): ForgeTab[] {
    return this.dmMode === 'live' ? this.liveTabs : this.prepTabs;
  }

  /** Backward-compatibility alias for dmTabs */
  get dmTabs(): ForgeTab[] {
    return this.activeTabs;
  }

  get vttState(): Signal<VTTState | null> {
    return this.wsService.vttState;
  }

  get activeEdition(): string {
    return this.campaignEdition || this.charState.dndEdition();
  }

  get editionShort(): string {
    return this.activeEdition.includes('2024') ? '2024' : '2014';
  }

  get partyAverageLevel(): number {
    return this.partyComms.partyAverageLevel;
  }

  get avgLevel(): number {
    return this.generators.avgLevelOverride ?? (this.partyAverageLevel || 1);
  }

  set avgLevel(value: number) {
    this.generators.avgLevelOverride = Number.isFinite(value) ? value : null;
  }

  get currentTurnName(): string {
    return this.combatEngine.currentTurnName;
  }

  get roundLabel(): string {
    return this.combatEngine.roundLabel;
  }

  // Combat & Initiative state accessors
  get combatants(): InitiativeCombatant[] { return this.combatEngine.combatants; }
  set combatants(v: InitiativeCombatant[]) { this.combatEngine.combatants = v; }
  get activeCombatantId(): string | null { return this.combatEngine.activeCombatantId; }
  set activeCombatantId(v: string | null) { this.combatEngine.activeCombatantId = v; }
  get round(): number { return this.combatEngine.round; }
  set round(v: number) { this.combatEngine.round = v; }
  get selectedStatblockCombatant(): InitiativeCombatant | null { return this.combatEngine.selectedStatblockCombatant; }
  set selectedStatblockCombatant(v: InitiativeCombatant | null) { this.combatEngine.selectedStatblockCombatant = v; }
  get encounterDangerIndicator(): string { return this.combatEngine.encounterDangerIndicator; }
  set encounterDangerIndicator(v: string) { this.combatEngine.encounterDangerIndicator = v; }
  get newCombatantName(): string { return this.combatEngine.newCombatantName; }
  set newCombatantName(v: string) { this.combatEngine.newCombatantName = v; }
  get newCombatantInit(): number { return this.combatEngine.newCombatantInit; }
  set newCombatantInit(v: number) { this.combatEngine.newCombatantInit = v; }
  get newCombatantHp(): number { return this.combatEngine.newCombatantHp; }
  set newCombatantHp(v: number) { this.combatEngine.newCombatantHp = v; }
  get newCombatantAc(): number { return this.combatEngine.newCombatantAc; }
  set newCombatantAc(v: number) { this.combatEngine.newCombatantAc = v; }
  get quickAddResults(): BestiaryMonster[] { return this.combatEngine.quickAddResults; }
  set quickAddResults(v: BestiaryMonster[]) { this.combatEngine.quickAddResults = v; }
  get isSearchingBestiary(): boolean { return this.combatEngine.isSearchingBestiary; }
  set isSearchingBestiary(v: boolean) { this.combatEngine.isSearchingBestiary = v; }

  // Party & Comms state accessors
  get partyStatus(): LoadStatus { return this.partyComms.partyStatus; }
  set partyStatus(v: LoadStatus) { this.partyComms.partyStatus = v; }
  get partyMembers(): PartyMember[] { return this.partyComms.partyMembers; }
  set partyMembers(v: PartyMember[]) { this.partyComms.partyMembers = v; }
  get showWhisperModal(): boolean { return this.partyComms.showWhisperModal; }
  set showWhisperModal(v: boolean) { this.partyComms.showWhisperModal = v; }
  get whisperRecipient(): string { return this.partyComms.whisperRecipient; }
  set whisperRecipient(v: string) { this.partyComms.whisperRecipient = v; }
  get whisperMessage(): string { return this.partyComms.whisperMessage; }
  set whisperMessage(v: string) { this.partyComms.whisperMessage = v; }
  get showDmInbox(): boolean { return this.partyComms.showDmInbox; }
  set showDmInbox(v: boolean) { this.partyComms.showDmInbox = v; }
  get inboxRollLogs(): CampaignRollLog[] { return this.partyComms.inboxRollLogs; }
  set inboxRollLogs(v: CampaignRollLog[]) { this.partyComms.inboxRollLogs = v; }
  get unreadInboxMessages(): number { return this.partyComms.unreadInboxMessages; }
  set unreadInboxMessages(v: number) { this.partyComms.unreadInboxMessages = v; }
  get showRollModal(): boolean { return this.partyComms.showRollModal; }
  set showRollModal(v: boolean) { this.partyComms.showRollModal = v; }
  get rollTargetMember(): string { return this.partyComms.rollTargetMember; }
  set rollTargetMember(v: string) { this.partyComms.rollTargetMember = v; }
  get rollType(): string { return this.partyComms.rollType; }
  set rollType(v: string) { this.partyComms.rollType = v; }
  get rollStat(): string { return this.partyComms.rollStat; }
  set rollStat(v: string) { this.partyComms.rollStat = v; }
  get rollReason(): string { return this.partyComms.rollReason; }
  set rollReason(v: string) { this.partyComms.rollReason = v; }
  get manualRoll(): number | null { return this.partyComms.manualRoll; }
  set manualRoll(v: number | null) { this.partyComms.manualRoll = v; }

  // Story Scenes state accessors
  get storyScenes(): StoryScene[] { return this.storyScenesSvc.storyScenes; }
  set storyScenes(v: StoryScene[]) { this.storyScenesSvc.storyScenes = v; }
  get selectedStorySceneId(): string | null { return this.storyScenesSvc.selectedStorySceneId; }
  set selectedStorySceneId(v: string | null) { this.storyScenesSvc.selectedStorySceneId = v; }
  get showSceneCasterModal(): boolean { return this.storyScenesSvc.showSceneCasterModal; }
  set showSceneCasterModal(v: boolean) { this.storyScenesSvc.showSceneCasterModal = v; }
  get uploadingStoryRequestId(): string | null { return this.storyScenesSvc.uploadingStoryRequestId; }
  set uploadingStoryRequestId(v: string | null) { this.storyScenesSvc.uploadingStoryRequestId = v; }
  get lastCastCardId(): string | null { return this.storyScenesSvc.lastCastCardId; }
  set lastCastCardId(v: string | null) { this.storyScenesSvc.lastCastCardId = v; }
  get uploadedStoryAssetResult(): StoryUploadResult | null { return this.storyScenesSvc.uploadedStoryAssetResult; }
  set uploadedStoryAssetResult(v: StoryUploadResult | null) { this.storyScenesSvc.uploadedStoryAssetResult = v; }
  get storySaveSuccessSeq(): number { return this.storyScenesSvc.storySaveSuccessSeq; }
  set storySaveSuccessSeq(v: number) { this.storyScenesSvc.storySaveSuccessSeq = v; }

  // Loot & Generators state accessors
  get homebrewItems(): HomebrewItem[] { return this.lootToolkit.homebrewItems; }
  set homebrewItems(v: HomebrewItem[]) { this.lootToolkit.homebrewItems = v; }
  get officialLootItems(): OfficialLootItem[] { return this.lootToolkit.officialLootItems; }
  set officialLootItems(v: OfficialLootItem[]) { this.lootToolkit.officialLootItems = v; }
  get showLootModal(): boolean { return this.lootToolkit.showLootModal; }
  set showLootModal(v: boolean) { this.lootToolkit.showLootModal = v; }
  get location(): string { return this.generators.location; }
  set location(v: string) { this.generators.location = v; }
  get encounterDifficulty(): EncounterDifficulty { return this.generators.encounterDifficulty; }
  set encounterDifficulty(v: EncounterDifficulty) { this.generators.encounterDifficulty = v; }
  get encounterResult(): EncounterResponse | null { return this.generators.encounterResult; }
  set encounterResult(v: EncounterResponse | null) { this.generators.encounterResult = v; }
  get riddleTheme(): string { return this.generators.riddleTheme; }
  set riddleTheme(v: string) { this.generators.riddleTheme = v; }
  get riddleResult(): string { return this.generators.riddleResult; }
  set riddleResult(v: string) { this.generators.riddleResult = v; }

  // --- Lifecycle & WebSocket Orchestration ---

  ngOnInit(): void {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.mq = window.matchMedia('(max-width: 1023px)');
      this.isMobileViewport.set(this.mq.matches);
      this.mq.addEventListener('change', this.mqListener);
    }

    this.route?.queryParamMap
      ?.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        const requestedCamp = params.get('c')?.trim() || '';
        if (
          requestedCamp &&
          requestedCamp !== this.campaignName &&
          this.userCampaigns.some((c) => c.campaign_name === requestedCamp)
        ) {
          this.campaignName = requestedCamp;
          this.onCampaignSelect();
        }
      });

    this.loadCampaigns();
    this.combatEngine.initSyncPipeline();

    this.openedSub = this.wsService.opened$.subscribe((campaignName) => {
      if (campaignName === this.campaignName) {
        const isCatchUp = this.campaignInitialLoad.has(campaignName);
        this.campaignInitialLoad.add(campaignName);
        this.partyComms.loadCampaignMessages(campaignName, isCatchUp);
        this.lootToolkit.ensureLootVaultLoaded(isCatchUp);
        this.lootToolkit.ensurePresetsLoaded(isCatchUp);
        if (isCatchUp) {
          if (this.activeTab === 'chronicle') {
            this.dmChronicle.ensureChronicleLoaded(true);
          } else {
            this.dmChronicle.invalidateCampaign(campaignName);
          }
        }
      }
    });

    this.wsSub = this.wsService.messages$.subscribe((msg: WsMessage) => this.handleWsMessage(msg));
  }

  private handleWsMessage(msg: WsMessage): void {
    const payload = msg['payload'];
    if (!payload) return;

    if (msg.type === 'presence_sync') {
      this.partyComms.applyPresenceSync(payload as string[]);
    } else if (msg.type === 'presence_update') {
      this.partyComms.applyPresenceUpdate(payload.character, payload.status);
    } else if (msg.type === 'roll_request') {
      this.partyComms.cancelSupersededRollRequests(payload);
      this.partyComms.upsertRollRequest(payload, false);
    } else if (msg.type === 'homebrew_created') {
      if (this.campaignName) {
        this.homebrewService.loadHomebrew(this.campaignName).subscribe();
      }
    } else if (msg.type === 'roll_result') {
      if (payload.status === 'missed') {
        this.partyComms.upsertRollRequest(payload, true);
        this.rollToast.showMessage(
          `⌛ NO ANSWER: ${payload.char_name}`,
          `${formatRollSummary(payload.roll_type, payload.stat)} went unanswered.`
        );
        return;
      }

      const result = payload.result;
      if (!result) return;

      this.partyComms.upsertRollRequest(payload, true);
      if (payload.roll_type === 'initiative' || payload.stat?.toLowerCase() === 'initiative') {
        this.combatEngine.applyInitiativeRollResult(payload, result.total);
      }

      const mode = result.mode && result.mode !== 'normal' ? ` (${result.mode})` : '';
      const secret = payload.rolled_by === 'dm';
      this.rollToast.showMessage(
        `${secret ? '🔒 SECRET ROLL' : '🎲 ROLL RESULT'}: ${payload.char_name}`,
        `${formatRollSummary(payload.roll_type, payload.stat)} = ${result.total}${mode}` +
          (secret ? ' — the player was not asked.' : '')
      );
    } else if (msg.type === 'party_member_joined') {
      this.loadParty();
    } else if (msg.type === 'party_update') {
      this.partyComms.applyPartyUpdate(payload);
    } else if (msg.type === 'encounter_update') {
      this.combatEngine.handleWsEncounterUpdate(payload);
    } else if (msg.type === 'whisper') {
      const isOwnWhisper = payload.sender === 'DM';
      this.partyComms.addInboxWhisper(payload, !isOwnWhisper);
      if (!isOwnWhisper) {
        this.rollToast.showMessage(`💬 ${payload.sender} REPLIED`, payload.message);
      }
    } else if (msg.type === 'campaign_roll') {
      const rollLog = payload as CampaignRollLog | undefined;
      if (!rollLog) return;
      this.partyComms.addInboxRollLog(rollLog, true);
      if (rollLog.roll_type === 'initiative') {
        this.combatEngine.applyInitiativeRollResult(
          { target_char_id: rollLog.char_id, char_name: rollLog.char_name },
          rollLog.total
        );
      }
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
        this.dmChronicle.refreshChronicleSection(payload?.section);
      }
    }
  }

  @HostListener('document:visibilitychange')
  onVisibilityChange(): void {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible' && this.campaignName) {
      this.partyComms.loadCampaignMessages(this.campaignName, true);
      this.combatEngine.restoreEncounter(this.campaignName);
      this.lootToolkit.ensureLootVaultLoaded(true);
      if (this.activeTab === 'chronicle') {
        this.dmChronicle.ensureChronicleLoaded(true);
      } else {
        this.dmChronicle.invalidateCampaign(this.campaignName);
      }
    }
  }

  @HostListener('window:beforeunload', ['$event'])
  unloadNotification($event: any): void {
    if (this.partyComms.hasPendingPartyWrites) {
      $event.returnValue = true;
    }
  }

  ngOnDestroy(): void {
    this.mq?.removeEventListener('change', this.mqListener);
    this.wsSub?.unsubscribe();
    this.openedSub?.unsubscribe();
    this.combatEngine.destroy();

    this.partyComms.flushAllPendingPartyState(this.campaignName);
    this.campaignLootService.reset(null);
    this.chronicleService.reset(null);
    this.wsService.disconnect();
  }

  // --- Navigation & Layout ---

  goToPlayer(): void {
    this.router.navigate(['/player']);
  }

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
      this.lootToolkit.prefillLootCombatant = null;
    }
    if (this.activeTab === 'scenes') {
      this.ensureStoryScenesLoaded();
    } else if (this.activeTab === 'loot' || this.activeTab === 'vtt-prep') {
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
      this.lootToolkit.prefillLootCombatant = null;
    }
    if (tabId === 'scenes') {
      this.ensureStoryScenesLoaded();
    } else if (tabId === 'loot' || tabId === 'vtt-prep') {
      this.ensureLootVaultLoaded();
    } else if (tabId === 'chronicle') {
      this.ensureChronicleLoaded();
    }
  }

  openSceneCasterModal(): void {
    this.storyScenesSvc.showSceneCasterModal = true;
    this.ensureStoryScenesLoaded();
  }

  openStoryPrepFromCaster(): void {
    this.storyScenesSvc.showSceneCasterModal = false;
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

  hpPercent(member: PartyMember): number {
    return calcHpPercent(member);
  }

  trackPartyMember(_index: number, member: PartyMember): string {
    return member.char_id || member.name;
  }

  // --- Campaign Management ---

  loadCampaigns(): void {
    this.campaignsStatus = 'loading';
    this.http.get<Campaign[]>(`${environment.apiBaseUrl}/campaigns/`).subscribe({
      next: (camps) => {
        this.userCampaigns = (camps || []).filter((c) => c.role === 'dm');
        this.campaignsStatus = 'ready';

        if (this.userCampaigns.length === 0) {
          this.clearWorkspace();
          return;
        }

        const queryCamp = this.route?.snapshot?.queryParamMap?.get('c')?.trim() || '';
        if (queryCamp && this.userCampaigns.some((c) => c.campaign_name === queryCamp)) {
          this.campaignName = queryCamp;
        } else if (!this.userCampaigns.some((c) => c.campaign_name === this.campaignName)) {
          this.campaignName = this.userCampaigns[0].campaign_name;
        }
        this.onCampaignSelect();
      },
      error: (err) => {
        if (this.handleAuthFailure(err)) return;
        this.userCampaigns = [];
        this.campaignsStatus = 'error';
        this.clearWorkspace();
      },
    });
  }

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

  private clearWorkspace(): void {
    this.combatEngine.reset();
    this.partyComms.resetWorkspaceState();
    this.activeWorkspace = null;
    this.campaignName = '';
    this.campaignNotes = '';
    this.inviteCode = '';
    this.campaignEdition = '';
    this.generators.reset();
    this.lootToolkit.reset(null);
    this.dmChronicle.reset(null);
    this.storyScenesSvc.reset();
  }

  onCampaignSelect(): void {
    if (!this.campaignName || this.activeWorkspace === this.campaignName) return;
    const previousCampaign = this.activeWorkspace;
    const pendingNotes = this.notesPanel?.consumePendingNotes();
    if (previousCampaign && pendingNotes !== null && pendingNotes !== undefined) {
      this.saveCampaignNotes(previousCampaign, pendingNotes);
    }
    this.partyComms.flushAllPendingPartyState(previousCampaign);
    this.combatEngine.bumpGenerationAndCancelSync();

    const isFirstLoad = this.activeWorkspace === null;
    this.activeWorkspace = this.campaignName;

    const selected = this.userCampaigns.find((c) => c.campaign_name === this.campaignName);
    this.inviteCode = selected?.invite_code || '';
    this.campaignNotes = selected?.notes || '';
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

    this.combatEngine.restoreEncounter(this.campaignName);
    this.generators.reset();
    this.wsService.connect(this.campaignName, {});

    this.partyComms.resetForCampaignSwitch();
    this.lootToolkit.reset(this.campaignName);
    this.dmChronicle.reset(this.campaignName);
    this.storyScenesSvc.reset();
    this.loadParty();

    if (this.activeTab === 'scenes') {
      this.ensureStoryScenesLoaded();
    } else if (this.activeTab === 'loot' || this.activeTab === 'vtt-prep') {
      this.ensureLootVaultLoaded();
    } else if (this.activeTab === 'chronicle') {
      this.ensureChronicleLoaded();
    }

    if (!isFirstLoad) {
      this.rollToast.showMessage('🏰 CAMPAIGN SWITCHED', `Active workspace set to "${this.campaignName}".`);
    }
  }

  openAddMemberModal(): void {
    this.showAddMemberModal = true;
    this.charState.ensureLoaded().subscribe();
  }

  getSelectedHero() {
    if (!this.selectedExistingCharId) return null;
    return this.charState.characters().find((c) => c.char_id === this.selectedExistingCharId) || null;
  }

  addExistingPartyMember(): void {
    const char = this.getSelectedHero();
    if (!char || !char.char_id) return;

    const charFilename = `${char.char_name.toLowerCase().replace(/\s+/g, '_')}_${char.char_id}.json`;
    this.http
      .post(campaignUrl(this.campaignName, 'party/members'), {
        char_filename: charFilename,
        character_id: char.char_id,
      })
      .subscribe({
        next: () => {
          this.rollToast.showMessage('✅ MEMBER ADDED', `${char.char_name} has joined the campaign.`);
          this.loadParty();
          this.showAddMemberModal = false;
        },
        error: (err) => {
          if (!this.handleAuthFailure(err)) {
            this.rollToast.showMessage('❌ ERROR', 'Failed to add member to the campaign.');
          }
        },
      });
  }

  addCustomPartyMember(): void {
    const added = this.partyComms.addCustomPartyMember({
      name: this.newMemberName,
      charClass: this.newMemberClass,
      level: this.newMemberLevel,
      hp: this.newMemberHp,
      ac: this.newMemberAc,
    });
    if (added) {
      this.newMemberName = '';
      this.showAddMemberModal = false;
    }
  }

  copyInviteCode(): void {
    if (!this.inviteCode) {
      this.rollToast.showMessage('⚠️ NO INVITE CODE', 'Forge an invite code for this campaign first.');
      return;
    }
    const code = this.inviteCode;
    copyTextWithFallback(
      code,
      () => {
        this.rollToast.showMessage('📋 CODE COPIED', `Invite code "${code}" copied to clipboard! Share with players.`);
        this.showAddMemberModal = false;
      },
      () =>
        this.rollToast.showMessage(
          '⚠️ COPY FAILED',
          `The clipboard refused the write. Share this invite code by hand: ${code}`
        )
    );
  }

  openNewCampaignModal(): void {
    this.newCampaignTitle = '';
    this.newCampaignNotes = '';
    this.newCampaignEdition = this.charState.dndEdition();
    this.showNewCampaignModal = true;
  }

  createNewCampaign(): void {
    if (!this.newCampaignTitle.trim() || this.isCreatingCampaign) return;
    const newCamp: Campaign = {
      campaign_name: this.newCampaignTitle.trim(),
      notes: this.newCampaignNotes,
      party: [],
      dnd_edition: this.newCampaignEdition,
    };

    this.isCreatingCampaign = true;
    this.http.post<Campaign>(`${environment.apiBaseUrl}/campaigns/`, newCamp).subscribe({
      next: (res) => {
        this.isCreatingCampaign = false;
        this.userCampaigns = [...this.userCampaigns, res];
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
        this.rollToast.showMessage(
          '⚠️ CAMPAIGN NOT CREATED',
          `The server refused to forge "${newCamp.campaign_name}". Nothing was saved — try again.`
        );
      },
    });
  }

  saveCampaignNotes(targetCampaign: string = this.campaignName, notes: string = this.campaignNotes): void {
    if (!targetCampaign) return;
    this.http
      .post(campaignUrl(targetCampaign, 'notes'), { notes })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          const entry = this.userCampaigns.find((c) => c.campaign_name === targetCampaign);
          if (entry) entry.notes = notes;
          this.rollToast.showMessage('📝 NOTES SAVED', 'Campaign notes auto-saved to database.');
        },
        error: (err) => {
          if (this.handleAuthFailure(err)) return;
          this.rollToast.showMessage('⚠️ SAVE FAILED', 'Failed to save campaign notes.');
        },
      });
  }

  generateInviteCode(rotate = false): void {
    const targetCampaign = this.campaignName;
    if (!targetCampaign) return;
    const action = rotate ? 'invite-code/rotate' : 'invite-code';
    this.http
      .post<{ invite_code: string }>(campaignUrl(targetCampaign, action), {})
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const selected = this.userCampaigns.find((c) => c.campaign_name === targetCampaign);
          if (selected) selected.invite_code = res.invite_code;
          if (this.campaignName === targetCampaign) {
            this.inviteCode = res.invite_code;
          }
          this.rollToast.showMessage(
            rotate ? '🔑 INVITE CODE ROTATED' : '🔑 INVITE CODE UPDATED',
            rotate
              ? `New invite code "${res.invite_code}" is ready. The old code no longer works.`
              : `New invite code "${res.invite_code}" is ready to share.`
          );
        },
        error: (err) => {
          if (this.handleAuthFailure(err)) return;
          this.rollToast.showMessage('⚠️ NO INVITE CODE', 'The server could not forge an invite code.');
        },
      });
  }

  async deleteCampaign(): Promise<void> {
    const targetCampaign = this.campaignName;
    if (!targetCampaign || this.isDeletingCampaign) return;
    const confirmed = await this.confirmDialog.ask({
      title: 'Delete campaign?',
      message: `"${targetCampaign}" will be permanently deleted. This cannot be undone.`,
      confirmLabel: 'Delete campaign',
      tone: 'danger',
    });
    if (!confirmed) return;

    this.isDeletingCampaign = true;
    this.http
      .delete(`${environment.apiBaseUrl}/campaigns/${encodeURIComponent(targetCampaign)}`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isDeletingCampaign = false;
          this.rollToast.showMessage('🗑️ CAMPAIGN DELETED', `Campaign "${targetCampaign}" has been deleted.`);
          if (this.campaignName === targetCampaign) {
            this.clearWorkspace();
          }
          this.loadCampaigns();
        },
        error: (err) => {
          this.isDeletingCampaign = false;
          this.handleAuthFailure(err);
          this.rollToast.showMessage('❌ ERROR', 'Failed to delete campaign.');
        },
      });
  }

  openBeyondUrl(name: string): void {
    const slug = name.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/ /g, '-');
    window.open(`https://www.dndbeyond.com/monsters/${slug}`, '_blank');
  }

  // --- Delegated Domain Handlers ---

  loadParty(): void { this.partyComms.loadParty(); }
  removePartyMember(member: PartyMember): Promise<void> { return this.partyComms.removePartyMember(member); }
  adjustExhaustion(member: PartyMember, delta: number): void { this.partyComms.adjustExhaustion(member, delta); }
  toggleMemberAction(
    member: PartyMember,
    field: 'dm_short_rest_unlocked' | 'dm_long_rest_unlocked' | 'dm_level_up_unlocked' | 'magic_items_suppressed' | 'exhaustion_bypass' | 'inspiration',
    value: boolean
  ): void { this.partyComms.toggleMemberAction(member, field, value); }
  saveDmModifiers(event: DmModifiersSaveEvent): void { this.partyComms.saveDmModifiers(event); }
  unlockPartyAction(actionType: 'short_rest' | 'long_rest' | 'level_up' | 'suppress_magic_items', unlocked: boolean): void {
    this.partyComms.unlockPartyAction(actionType, unlocked);
  }
  adjustHp(member: PartyMember, delta: number): void { this.partyComms.adjustHp(member, delta); }
  setPartyHp(member: PartyMember, hp: number): void { this.partyComms.setPartyHp(member, hp); }
  toggleCondition(member: PartyMember, cond: string): void { this.partyComms.toggleCondition(member, cond); }
  quickDmStatRoll(member: PartyMember, stat: string): void { this.partyComms.quickDmStatRoll(member, stat); }
  onRollTypeChange(newType: string): void { this.partyComms.onRollTypeChange(newType); }
  openSingleRollModal(m: PartyMember): void { this.partyComms.openSingleRollModal(m); }
  openInitiativeRollModal(): void { this.partyComms.openInitiativeRollModal(); }
  openGlobalRollModal(): void { this.partyComms.openGlobalRollModal(); }
  sendRollRequest(manualVal?: number | null): void { this.partyComms.sendRollRequest(manualVal); }
  sendWhisper(): void { this.partyComms.sendWhisper(); }
  openWhisperInbox(recipient = 'All'): void {
    this.partyComms.inboxReplyRecipient = recipient;
    this.partyComms.onDmInboxOpenChange(true);
    setTimeout(() => this.dmInbox?.focusReplyComposer());
  }
  adjustPinnedCombatantHp(combatant: InitiativeCombatant, delta: number): void {
    this.setCombatantHp(combatant, combatant.hp + delta);
  }
  onPinnedCombatantHpInput(combatant: InitiativeCombatant, input: HTMLInputElement): void {
    const raw = (input.value || '').trim();
    if (raw) {
      const hp = parseHpExpression(raw, combatant.hp, combatant.max_hp);
      this.setCombatantHp(combatant, hp);
    }
    input.value = '';
  }
  private findPartyTarget(value: string): PartyMember | undefined { return this.partyComms.findTarget(value); }

  memberFor(combatant: InitiativeCombatant): PartyMember | null { return this.combatEngine.memberFor(combatant); }
  addCombatant(): void { this.combatEngine.addCombatant(); }
  removeCombatant(idx: number): void { this.combatEngine.removeCombatant(idx); }
  rollMonstersInitiative(): void { this.combatEngine.rollMonstersInitiative(); }
  private sortCombatants(combatants: InitiativeCombatant[]): InitiativeCombatant[] { return sortCombatantsPure(combatants); }
  private syncPartyMembersOntoCombatants(): void { this.combatEngine.syncPartyMembersOntoCombatants(); }
  nextTurn(): void { this.combatEngine.nextTurn(); }
  previousTurn(): void { this.combatEngine.previousTurn(); }
  endCombat(): void { this.combatEngine.endCombat(); }
  applyCombatantCondition(combatant: InitiativeCombatant, condition: string, rounds: number): void {
    this.combatEngine.applyCombatantCondition(combatant, condition, rounds);
  }
  removeCombatantCondition(combatant: InitiativeCombatant, condition: string): void {
    this.combatEngine.removeCombatantCondition(combatant, condition);
  }
  setCombatantHp(combatant: InitiativeCombatant, hp: number): void { this.combatEngine.setCombatantHp(combatant, hp); }
  onInitiativeChange(event: { combatant: InitiativeCombatant; initiative: number }): void {
    this.combatEngine.onInitiativeChange(event);
  }
  onAcChange(event: { combatant: InitiativeCombatant; ac: number }): void { this.combatEngine.onAcChange(event); }
  setDeathSave(combatant: InitiativeCombatant, kind: 'successes' | 'failures', value: number): void {
    this.combatEngine.setDeathSave(combatant, kind, value);
  }
  openStatblock(c: InitiativeCombatant): void { this.combatEngine.openStatblock(c); }
  openBestiaryStatblock(monster: BestiaryMonster): void { this.combatEngine.openBestiaryStatblock(monster); }
  addEncounterMonstersToInitiative(): void { this.combatEngine.addEncounterMonstersToInitiative(this.encounterResult); }
  addHomebrewMonsterToInitiative(monster: HomebrewItem): void { this.combatEngine.addHomebrewMonsterToInitiative(monster); }
  addMonsterToInitiative(monster: BestiaryMonster): void { this.combatEngine.addMonsterToInitiative(monster); }

  generateEncounter(): void { this.generators.generateEncounter(this.partyMembers, this.avgLevel, this.activeEdition); }
  generateNpc(): void { this.generators.generateNpc(this.activeEdition); }
  pinRiddleToNotes(): void {
    const entry = this.generators.buildPinnedRiddleMarkdown();
    if (!entry) return;
    this.campaignNotes = (this.campaignNotes || '') + entry;
    this.saveCampaignNotes();
    this.rollToast.showMessage('📌 PINNED TO NOTES', 'Riddle appended to Live Notes.');
  }

  ensureStoryScenesLoaded(forceRefresh = false): void { this.storyScenesSvc.ensureStoryScenesLoaded(forceRefresh); }
  saveStoryScene(scene: StoryScene): void { this.storyScenesSvc.saveStoryScene(scene); }
  reorderStoryScene(event: StorySceneReorderEvent): void { this.storyScenesSvc.reorderStoryScene(event); }
  uploadStoryCardImage(event: StoryCardImageUploadEvent): void { this.storyScenesSvc.uploadStoryCardImage(event); }
  castStoryCard(event: StoryCardCastEvent): void { this.storyScenesSvc.castStoryCard(event); }
  dismissStoryPopup(event: StoryDismissEvent): void { this.storyScenesSvc.dismissStoryPopup(event); }

  openLootModal(): void { this.lootToolkit.openLootModal(); }
  loadOfficialLootItems(): void { this.lootToolkit.loadOfficialLootItems(); }
  ensureLootVaultLoaded(forceRefresh = false, onContainersReady?: () => void): void {
    this.lootToolkit.ensureLootVaultLoaded(forceRefresh, onContainersReady);
  }
  openCombatantLootPanel(combatant: InitiativeCombatant): void {
    const camp = this.campaignName;
    this.dmMode = 'live';
    this.activeTab = 'loot';
    this.lastLiveTab = 'loot';
    this.lootToolkit.prefillCombatantLoot(combatant, () => this.campaignName === camp && this.activeTab === 'loot');
  }

  ensureChronicleLoaded(force = false): void { this.dmChronicle.ensureChronicleLoaded(force); }
}
