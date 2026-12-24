import { ChangeDetectionStrategy, Component, inject, OnDestroy, OnInit, signal } from '@angular/core';
import { Router } from '@angular/router';
import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { ForgeAuthShellComponent, ForgeBadgeComponent, ForgeButtonDirective, ForgeCardComponent, ForgeEmptyStateComponent, ForgeListRowComponent, ForgeSpinnerComponent } from '../../shared/ui';
import { environment } from '../../../environments/environment';
import { AuthService } from '../../core/services/auth.service';
import { CharacterStateService } from '../../core/services/character-state.service';
import { RollToastService } from '../../core/services/roll-toast.service';
import { Campaign } from '../../core/models/campaign.model';
import { JoinCampaignModalComponent } from '../player/modals/join-campaign-modal/join-campaign-modal.component';

@Component({
  selector: 'app-campaign-picker',
  standalone: true,
  imports: [
    CommonModule,
    ForgeAuthShellComponent,
    ForgeCardComponent,
    ForgeEmptyStateComponent,
    ForgeListRowComponent,
    ForgeBadgeComponent,
    ForgeSpinnerComponent,
    JoinCampaignModalComponent,
    ForgeButtonDirective
  ],
  templateUrl: './campaign-picker.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CampaignPickerComponent implements OnInit, OnDestroy {
  private http = inject(HttpClient);
  private router = inject(Router);
  readonly auth = inject(AuthService);
  readonly charState = inject(CharacterStateService);
  private readonly rollToast = inject(RollToastService);

  campaigns = signal<Campaign[]>([]);
  loading = signal(true);
  loadError = signal(false);
  joining = signal(false);
  showJoinModal = signal(false);
  selectedHeroId = signal('');
  isMobile = signal(false);

  private mq?: MediaQueryList;
  private readonly mqListener = (e: MediaQueryListEvent) => this.isMobile.set(e.matches);

  ngOnInit() {
    this.fetchCampaigns();
    this.charState.ensureLoaded().subscribe({
      next: () => {
        if (!this.selectedHeroId()) {
          const fallback = this.charState.activeCharacter() ?? this.charState.characters()[0] ?? null;
          if (fallback?.char_id) {
            this.selectedHeroId.set(fallback.char_id);
          }
        }
      },
      error: () => {},
    });
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.mq = window.matchMedia('(max-width: 1023px)');
      this.isMobile.set(this.mq.matches);
      this.mq.addEventListener('change', this.mqListener);
    }
  }

  ngOnDestroy() {
    this.mq?.removeEventListener('change', this.mqListener);
  }

  fetchCampaigns() {
    this.loading.set(true);
    this.loadError.set(false);
    this.http.get<Campaign[]>(`${environment.apiBaseUrl}/campaigns/`).subscribe({
      next: (camps) => {
        this.campaigns.set(camps);
        this.loading.set(false);
      },
      error: () => {
        this.campaigns.set([]);
        this.loadError.set(true);
        this.loading.set(false);
      }
    });
  }

  onCampaignClick(camp: Campaign) {
    if (this.isMobile()) {
      this.router.navigate(['/player'], { queryParams: { campaign: camp.campaign_name } });
      return;
    }
    if (camp.role === 'dm') {
      this.router.navigate(['/dm'], { queryParams: { c: camp.campaign_name } });
    } else {
      this.router.navigate(['/player'], { queryParams: { campaign: camp.campaign_name } });
    }
  }

  getCampaignDescription(camp: Campaign): string {
    const members = camp.member_count ?? camp.party?.length ?? 1;
    const memberLabel = members === 1 ? '1 member' : `${members} members`;
    const partySize = camp.party?.length ?? 0;
    if (partySize > 0) {
      const heroLabel = partySize === 1 ? '1 hero' : `${partySize} heroes`;
      return `${memberLabel} • ${heroLabel}`;
    }
    return memberLabel;
  }

  inviteCode = signal('');

  openJoinCampaignModal(): void {
    const fallback = this.charState.activeCharacter() ?? this.charState.characters()[0] ?? null;
    if (!this.selectedHeroId() && fallback?.char_id) {
      this.selectedHeroId.set(fallback.char_id);
    }
    this.showJoinModal.set(true);
  }

  onJoinCampaign() {
    const code = this.inviteCode().trim();
    const heroId = this.selectedHeroId();
    const hero = this.charState.characters().find((c) => c.char_id === heroId);
    if (!code || !hero?.char_id || this.joining()) return;

    this.joining.set(true);
    const slug = (hero.char_name || 'hero').toLowerCase().replace(/\s+/g, '_');
    this.http
      .post<any>(`${environment.apiBaseUrl}/campaigns/join`, {
        invite_code: code,
        character_id: hero.char_id,
        char_filename: `${slug}_${hero.char_id}.json`,
      })
      .subscribe({
        next: (res) => {
          this.joining.set(false);
          this.showJoinModal.set(false);
          this.inviteCode.set('');
          this.charState.loadCharacters().subscribe({ error: () => {} });
          this.fetchCampaigns();
          this.rollToast.showMessage(
            '🏰 CAMPAIGN JOINED',
            `${hero.char_name} joined "${res?.campaign_name || 'campaign'}"!`
          );
        },
        error: (err) => {
          this.joining.set(false);
          const detail =
            err?.error?.detail ||
            'Join failed. Check the invite code or open a hero in Player mode.';
          this.rollToast.showMessage('⚠️ JOIN FAILED', detail);
        },
      });
  }

  logout() {
    this.auth.logout();
  }
}
