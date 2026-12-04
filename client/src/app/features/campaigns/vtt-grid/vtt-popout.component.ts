import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  OnDestroy,
  OnInit,
  ViewChild,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { environment } from '../../../../environments/environment';
import { EncounterState, InitiativeCombatant } from '../../../core/models/initiative.model';
import { EncounterStorageService } from '../../../core/services/encounter-storage.service';
import { WebSocketService } from '../../../core/services/websocket.service';
import {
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

const ENCOUNTER_STORAGE_PREFIX = 'dnd.encounter.v1.';

@Component({
  selector: 'app-vtt-popout',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CommonModule,
    RouterLink,
    ForgeButtonDirective,
    ForgeEmptyStateComponent,
    ForgeSpinnerComponent,
    VttGridComponent,
  ],
  template: `
    <div class="min-h-screen w-screen bg-deep text-ink flex flex-col" data-testid="vtt-popout-root">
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
        @if (!vttState()?.is_active && !vttGrid?.prepScene()) {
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

        <app-vtt-grid
          #vttGrid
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
  readonly vttState;

  private readonly storageListener = (event: StorageEvent) => {
    // Only the DM reads browser-local encounter storage; players must ONLY ever receive
    // server-redacted encounter payloads so DM data never leaks on shared browsers.
    if (this.role() !== 'dm') return;
    const camp = this.campaignName();
    if (!camp || event.key !== `${ENCOUNTER_STORAGE_PREFIX}${camp}`) return;
    this.syncEncounterFromStorage(camp);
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
  }

  ngOnInit(): void {
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', this.storageListener);
    }

    this.wsService.messages$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((msg) => {
        if (msg.type === 'encounter_update' && msg.payload) {
          this.applyEncounterState(msg.payload as EncounterState);
        }
      });

    this.route.paramMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        const rawCampaign = params.get('campaign')?.trim() || '';
        const queryChar = this.route.snapshot.queryParamMap.get('character')?.trim() || null;
        if (!rawCampaign) {
          this.loading.set(false);
          this.errorMessage.set('No campaign was specified for this battlemap tab.');
          return;
        }
        this.initializeCampaign(rawCampaign, queryChar);
      });
  }

  ngOnDestroy(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', this.storageListener);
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
  }

  private initializeCampaign(campaign: string, queryChar: string | null): void {
    this.loading.set(true);
    this.errorMessage.set(null);
    this.campaignName.set(campaign);

    if (typeof document !== 'undefined') {
      document.title = `${campaign} — VTT Map · Phyrexian Forge`;
    }

    this.http
      .get<CampaignSummary[]>(`${environment.apiBaseUrl}/campaigns/`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (campaigns) => {
          const match = (campaigns || []).find((c) => c.campaign_name === campaign);
          if (!match) {
            this.loading.set(false);
            this.errorMessage.set(
              `You do not have access to campaign "${campaign}", or it no longer exists.`
            );
            return;
          }

          const resolvedRole: 'dm' | 'player' = match.role === 'dm' ? 'dm' : 'player';
          this.role.set(resolvedRole);
          this.applyEditionTheme(match.dnd_edition || match.ruleset_version);
          if (resolvedRole === 'dm') {
            this.syncEncounterFromStorage(campaign);
          }
          this.fetchRemoteEncounter(campaign, resolvedRole);

          if (resolvedRole === 'player' && !queryChar) {
            this.resolvePlayerCharacter(campaign);
          } else {
            this.characterName.set(resolvedRole === 'player' ? queryChar : null);
            this.wsService.connect(campaign, {
              character: resolvedRole === 'player' ? (queryChar ?? undefined) : undefined,
            });
            this.loading.set(false);
            this.cdr.markForCheck();
          }
        },
        error: () => {
          this.loading.set(false);
          this.errorMessage.set('Could not verify campaign membership. Please sign in and retry.');
        },
      });
  }

  private resolvePlayerCharacter(campaign: string): void {
    this.http
      .get<CharacterSummary[]>(`${environment.apiBaseUrl}/characters`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (chars) => {
          const hero = (chars || []).find((c) => c.active_campaign === campaign && c.char_name);
          const charName = hero?.char_name ?? null;
          this.characterName.set(charName);
          this.wsService.connect(campaign, { character: charName ?? undefined });
          this.loading.set(false);
          this.cdr.markForCheck();
        },
        error: () => {
          this.characterName.set(null);
          this.wsService.connect(campaign, {});
          this.loading.set(false);
          this.cdr.markForCheck();
        },
      });
  }

  private syncEncounterFromStorage(campaign: string): void {
    const stored = this.encounterStorage.load(campaign);
    if (stored) {
      this.applyEncounterState(stored);
    }
  }

  private fetchRemoteEncounter(campaign: string, resolvedRole: 'dm' | 'player'): void {
    this.http
      .get<EncounterState | null>(
        `${environment.apiBaseUrl}/campaigns/${encodeURIComponent(campaign)}/encounter`
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (enc) => {
          if (enc && Array.isArray(enc.combatants)) {
            // Players always take the server-redacted encounter; DMs only fall back when
            // browser-local DM storage has no active encounter yet.
            if (resolvedRole === 'player' || this.combatants().length === 0) {
              this.applyEncounterState(enc);
            }
          }
        },
        error: () => {
          // Optional fallback; server WS updates remain authoritative
        },
      });
  }

  private applyEncounterState(state: EncounterState): void {
    if (Array.isArray(state.combatants)) {
      this.combatants.set([...state.combatants]);
    }
    this.activeCombatantId.set(state.activeCombatantId ?? null);
    this.cdr.markForCheck();
  }

  private applyEditionTheme(edition?: string): void {
    if (typeof document === 'undefined') return;
    const is2024 = String(edition || '').includes('2024');
    document.documentElement.setAttribute('data-edition', is2024 ? '2024' : '2014');
  }
}
