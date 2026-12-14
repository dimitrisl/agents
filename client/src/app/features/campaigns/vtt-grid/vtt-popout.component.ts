import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  OnDestroy,
  OnInit,
  ViewChild,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { EMPTY, Subject, catchError, combineLatest, concatMap, finalize, of, switchMap, tap } from 'rxjs';
import { environment } from '../../../../environments/environment';
import { EncounterState, InitiativeCombatant } from '../../../core/models/initiative.model';
import { EncounterStorageService, stepEncounterTurn } from '../../../core/services/encounter-storage.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { WebSocketService } from '../../../core/services/websocket.service';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeEmptyStateComponent,
  ForgeSpinnerComponent,
} from '../../../shared/ui';
import { VttGridComponent } from './vtt-grid.component';

interface CampaignSummary {
  campaign_name: string;
  role?: 'dm' | 'player';
  dnd_edition?: string;
  ruleset_version?: string;
}

interface CharacterSummary {
  char_name?: string;
  active_campaign?: string | null;
}

interface CharacterListApiResponse {
  characters?: CharacterSummary[];
  unreadable?: unknown[];
}

@Component({
  selector: 'app-vtt-popout',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CommonModule,
    RouterLink,
    ForgeBadgeComponent,
    ForgeButtonDirective,
    ForgeEmptyStateComponent,
    ForgeSpinnerComponent,
    VttGridComponent,
  ],
  template: `
    <div class="h-dvh w-full overflow-hidden bg-deep text-ink flex flex-col" data-testid="vtt-popout-root">
      @if (loading()) {
        <div class="flex flex-1 items-center justify-center p-8">
          <forge-spinner size="lg" label="Connecting to battlemap" />
        </div>
      } @else if (errorMessage()) {
        <div class="flex flex-1 items-center justify-center p-8">
          <forge-empty-state
            icon="🗺️"
            title="Battlemap Unavailable"
            [description]="errorMessage()!"
          >
            <a forgeButton variant="primary" routerLink="/campaigns">Back to Campaigns</a>
          </forge-empty-state>
        </div>
      } @else if (campaignName()) {
        @if (!vttState() && connectionStatus() === 'connecting' && !vttGrid?.prepScene()) {
          <div class="flex flex-1 items-center justify-center p-8">
            <forge-spinner size="lg" label="Syncing battlemap" />
          </div>
        } @else if (!vttState()?.is_active && !vttGrid?.prepScene()) {
          <div class="flex flex-1 items-center justify-center p-8">
            @if (role() === 'dm') {
              <forge-empty-state
                icon="🗺️"
                [title]="campaignName() + ' — Tactical VTT Offline'"
                description="The battlemap is closed for players. Launch the live map or prepare scenes and .dd2vtt imports offline right here."
              >
                <div class="flex flex-wrap items-center justify-center gap-2">
                  <button
                    forgeButton
                    variant="primary"
                    type="button"
                    (click)="openLiveVtt()"
                    data-testid="popout-open-vtt-btn"
                  >
                    🗺️ Open VTT Grid
                  </button>
                  <button
                    forgeButton
                    variant="secondary"
                    type="button"
                    (click)="openOfflinePrep()"
                    data-testid="popout-prep-scenes-btn"
                  >
                    🛠️ Prep Scenes / .dd2vtt
                  </button>
                </div>
              </forge-empty-state>
            } @else {
              <forge-empty-state
                icon="🗺️"
                [title]="campaignName() + ' — Waiting for Battlemap'"
                description="Connected to the campaign table. The map will appear automatically the moment your DM opens the tactical grid."
              />
            }
          </div>
        }

        @if ((vttState()?.is_active || vttGrid?.prepScene()) && combatants().length > 0) {
          <div
            class="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-panel px-4 py-2 text-label"
            data-testid="popout-turn-bar"
          >
            <div class="flex min-w-0 items-center gap-2.5">
              <forge-badge [tone]="round() > 0 ? 'accent' : 'muted'" size="sm">
                {{ round() > 0 ? 'Round ' + round() : 'Combat Ready' }}
              </forge-badge>
              <span class="truncate text-muted">
                Turn: <strong class="text-ink">{{ activeTurnName() }}</strong>
              </span>
            </div>

            @if (role() === 'dm') {
              <div class="flex shrink-0 items-center gap-2">
                <button
                  forgeButton
                  variant="secondary"
                  size="sm"
                  type="button"
                  [disabled]="round() <= 0"
                  data-testid="popout-prev-turn-btn"
                  (click)="stepPopoutTurn('prev')"
                >
                  ⬅️ Prev
                </button>
                <button
                  forgeButton
                  variant="secondary"
                  tone="accent"
                  size="sm"
                  type="button"
                  data-testid="popout-next-turn-btn"
                  (click)="stepPopoutTurn('next')"
                >
                  Next Turn ➡️
                </button>
              </div>
            }
          </div>
        }

        <app-vtt-grid
          #vttGrid
          class="flex min-h-0 flex-1 flex-col"
          [role]="role()"
          [campaignName]="campaignName()!"
          [characterName]="characterName() ?? undefined"
          [combatants]="combatants()"
          [activeCombatantId]="activeCombatantId()"
          [fullscreen]="true"
        ></app-vtt-grid>
      }
    </div>
  `,
})
export class VttPopoutComponent implements OnInit, OnDestroy {
  @ViewChild('vttGrid') vttGrid?: VttGridComponent;

  readonly loading = signal(true);
  readonly errorMessage = signal<string | null>(null);
  readonly campaignName = signal<string | null>(null);
  readonly role = signal<'dm' | 'player'>('player');
  readonly characterName = signal<string | null>(null);
  readonly combatants = signal<InitiativeCombatant[]>([]);
  readonly activeCombatantId = signal<string | null>(null);
  readonly round = signal<number>(0);
  readonly vttState;
  readonly connectionStatus;
  private readonly rollToast = inject(RollToastService);
  private readonly turnSync$ = new Subject<{
    campaign: string;
    state: EncounterState;
    epoch: number;
  }>();
  private turnSyncEpoch = 0;
  private pendingTurnSyncCount = 0;

  private readonly storageListener = (event: StorageEvent) => {
    // Only the DM reads browser-local encounter storage; players must ONLY ever receive
    // server-redacted encounter payloads so DM data never leaks on shared browsers.
    if (this.role() !== 'dm') return;
    const camp = this.campaignName();
    if (!camp || event.key !== this.encounterStorage.keyFor(camp)) return;
    this.syncEncounterFromStorage(camp, true);
  };

  constructor(
    private route: ActivatedRoute,
    private http: HttpClient,
    private wsService: WebSocketService,
    private encounterStorage: EncounterStorageService,
    private destroyRef: DestroyRef,
    private cdr: ChangeDetectorRef
  ) {
    this.vttState = this.wsService.vttState;
    this.connectionStatus = this.wsService.connectionStatus;
  }

  ngOnInit(): void {
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', this.storageListener);
    }

    this.wsService.messages$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((msg) => {
        if (msg.type === 'encounter_update') {
          if (this.pendingTurnSyncCount > 0) return;
          if (msg.payload) {
            this.applyEncounterState(msg.payload as EncounterState);
          } else {
            this.clearEncounterState();
          }
        }
      });

    this.turnSync$
      .pipe(
        concatMap((job) => {
          if (job.epoch !== this.turnSyncEpoch || job.campaign !== this.campaignName()) {
            if (job.epoch === this.turnSyncEpoch) {
              this.pendingTurnSyncCount = Math.max(0, this.pendingTurnSyncCount - 1);
            }
            return EMPTY;
          }
          return this.http
            .post(
              `${environment.apiBaseUrl}/campaigns/${encodeURIComponent(job.campaign)}/encounter`,
              job.state
            )
            .pipe(
              tap(() => {
                if (job.epoch === this.turnSyncEpoch) {
                  this.encounterStorage.save(job.campaign, job.state);
                }
              }),
              catchError(() => {
                this.rollToast.showMessage(
                  '⚠️ ENCOUNTER SYNC FAILED',
                  'Could not sync turn change to server — restored authoritative state.'
                );
                return this.fetchRemoteEncounter$(job.campaign, 'dm', true);
              }),
              finalize(() => {
                if (job.epoch === this.turnSyncEpoch) {
                  this.pendingTurnSyncCount = Math.max(0, this.pendingTurnSyncCount - 1);
                }
              })
            );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe();

    // Re-sync encounter state after any WebSocket reconnect so missed turns catch up cleanly
    this.wsService.opened$
      .pipe(
        switchMap((openedCamp) => {
          const activeCamp = this.campaignName();
          if (!activeCamp || openedCamp !== activeCamp || this.loading()) {
            return EMPTY;
          }
          return this.fetchRemoteEncounter$(activeCamp, this.role(), true);
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe();

    combineLatest([this.route.paramMap, this.route.queryParamMap])
      .pipe(
        switchMap(([params, queryParams]) => {
          const rawCampaign = params.get('campaign')?.trim() || '';
          const queryChar = queryParams.get('character')?.trim() || null;

          // Reset prior campaign state & tear down any previous socket before verifying access
          this.wsService.disconnect();
          this.wsService.vttState.set(null);
          this.role.set('player');
          this.characterName.set(null);
          this.clearEncounterState();
          this.errorMessage.set(null);

          if (!rawCampaign) {
            this.campaignName.set(null);
            this.loading.set(false);
            this.errorMessage.set('No campaign was specified for this battlemap tab.');
            return EMPTY;
          }

          this.campaignName.set(rawCampaign);
          this.loading.set(true);
          if (typeof document !== 'undefined') {
            document.title = `${rawCampaign} — VTT Map · Phyrexian Forge`;
          }

          return this.http
            .get<CampaignSummary[]>(`${environment.apiBaseUrl}/campaigns/`)
            .pipe(
              switchMap((campaigns) => {
                const match = (campaigns || []).find((c) => c.campaign_name === rawCampaign);
                if (!match) {
                  this.loading.set(false);
                  this.errorMessage.set(
                    `You do not have access to campaign "${rawCampaign}", or it no longer exists.`
                  );
                  return EMPTY;
                }

                const resolvedRole: 'dm' | 'player' = match.role === 'dm' ? 'dm' : 'player';
                this.role.set(resolvedRole);
                this.applyEditionTheme(match.dnd_edition || match.ruleset_version);

                if (resolvedRole === 'dm') {
                  this.syncEncounterFromStorage(rawCampaign, false);
                  this.wsService.connect(rawCampaign, {});
                  this.loading.set(false);
                  this.cdr.markForCheck();
                  return this.fetchRemoteEncounter$(rawCampaign, 'dm');
                }

                // Player: always verify character ownership from GET /characters so a stale or
                // spoofed ?character= query param can never cause local/server drift.
                return this.http
                  .get<CharacterListApiResponse | CharacterSummary[]>(
                    `${environment.apiBaseUrl}/characters`
                  )
                  .pipe(
                    catchError(() => of<CharacterListApiResponse>({ characters: [] })),
                    switchMap((resp) => {
                      const list: CharacterSummary[] = Array.isArray(resp)
                        ? resp
                        : Array.isArray(resp?.characters)
                          ? resp.characters
                          : [];
                      const campaignChars = list.filter(
                        (c) => c.active_campaign === rawCampaign && !!c.char_name
                      );
                      const matchedQuery = queryChar
                        ? campaignChars.find(
                            (c) =>
                              (c.char_name || '').trim().toLowerCase() === queryChar.toLowerCase()
                          )
                        : undefined;
                      const resolvedChar =
                        matchedQuery?.char_name ?? campaignChars[0]?.char_name ?? null;

                      this.characterName.set(resolvedChar);
                      this.wsService.connect(rawCampaign, {
                        character: resolvedChar ?? undefined,
                      });
                      this.loading.set(false);
                      this.cdr.markForCheck();
                      return this.fetchRemoteEncounter$(rawCampaign, 'player');
                    })
                  );
              }),
              catchError(() => {
                this.loading.set(false);
                this.errorMessage.set(
                  'Could not verify campaign membership. Please sign in and retry.'
                );
                return EMPTY;
              })
            );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe();
  }

  ngOnDestroy(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', this.storageListener);
    }
    if (typeof document !== 'undefined') {
      document.title = 'Phyrexian Forge';
    }
    this.wsService.disconnect();
  }

  openLiveVtt(): void {
    if (this.role() !== 'dm') return;
    this.wsService.sendVttToggle(true);
  }

  openOfflinePrep(): void {
    if (this.role() !== 'dm') return;
    this.vttGrid?.openSceneModal();
    this.cdr.markForCheck();
  }

  activeTurnName(): string {
    const id = this.activeCombatantId();
    if (!id || this.round() <= 0) return 'Not started';
    return this.combatants().find((c) => c.id === id)?.name || '—';
  }

  stepPopoutTurn(direction: 'next' | 'prev'): void {
    const camp = this.campaignName();
    if (this.role() !== 'dm' || !camp || this.combatants().length === 0) return;

    const next = stepEncounterTurn(
      this.combatants(),
      this.activeCombatantId(),
      this.round(),
      direction
    );
    this.activeCombatantId.set(next.activeCombatantId);
    this.round.set(next.round);

    const state: EncounterState = {
      round: next.round,
      activeCombatantId: next.activeCombatantId,
      combatants: this.combatants(),
    };
    this.pendingTurnSyncCount += 1;
    this.turnSync$.next({ campaign: camp, state, epoch: this.turnSyncEpoch });
    this.cdr.markForCheck();
  }

  private syncEncounterFromStorage(campaign: string, clearIfMissing: boolean): void {
    const stored = this.encounterStorage.load(campaign);
    if (stored) {
      this.applyEncounterState(stored);
    } else if (clearIfMissing) {
      this.clearEncounterState();
    }
  }

  private fetchRemoteEncounter$(
    campaign: string,
    resolvedRole: 'dm' | 'player',
    forceSync = false
  ) {
    return this.http
      .get<EncounterState | null>(
        `${environment.apiBaseUrl}/campaigns/${encodeURIComponent(campaign)}/encounter`
      )
      .pipe(
        switchMap((enc) => {
          if (enc && Array.isArray(enc.combatants)) {
            if (forceSync || resolvedRole === 'player' || this.combatants().length === 0) {
              this.applyEncounterState(enc);
            }
          } else if (resolvedRole === 'player') {
            this.clearEncounterState();
          }
          return EMPTY;
        }),
        catchError(() => EMPTY)
      );
  }

  private applyEncounterState(state: EncounterState): void {
    if (Array.isArray(state.combatants)) {
      this.combatants.set([...state.combatants]);
    }
    this.activeCombatantId.set(state.activeCombatantId ?? null);
    this.round.set(typeof state.round === 'number' ? state.round : 0);
    this.cdr.markForCheck();
  }

  private clearEncounterState(): void {
    this.turnSyncEpoch += 1;
    this.pendingTurnSyncCount = 0;
    this.combatants.set([]);
    this.activeCombatantId.set(null);
    this.round.set(0);
    this.cdr.markForCheck();
  }

  private applyEditionTheme(edition?: string): void {
    if (typeof document === 'undefined') return;
    const is2024 = String(edition || '').includes('2024');
    document.documentElement.setAttribute('data-edition', is2024 ? '2024' : '2014');
  }
}
