import { ChangeDetectionStrategy, Component, ElementRef, EventEmitter, HostListener, Input, Output, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeSwitcherComponent,
  ForgeSwitcherOption,
} from '../../../shared/ui';

@Component({
  selector: 'app-campaign-header',
  standalone: true,
  imports: [
    CommonModule,
    ForgeBadgeComponent,
    ForgeButtonDirective,
    ForgeSwitcherComponent,
  ],
  templateUrl: './campaign-header.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CampaignHeaderComponent {
  @Input({ required: true }) campaignName!: string;
  @Input() userCampaigns: Array<{ campaign_name: string }> = [];
  @Input() inviteCode = '';
  /** `2014` / `2024` — the ruleset the DM tools are resolving against. */
  @Input() editionShort = '';
  @Input() hasParty = false;

  @Output() campaignNameChange = new EventEmitter<string>();
  @Output() campaignSelected = new EventEmitter<void>();
  @Output() createCampaign = new EventEmitter<void>();
  @Output() copyInvite = new EventEmitter<void>();
  @Output() generateInvite = new EventEmitter<void>();
  @Output() sendWhisper = new EventEmitter<void>();
  @Output() requestRoll = new EventEmitter<void>();
  @Output() deleteCampaign = new EventEmitter<void>();

  @ViewChild('campaignMenuBtn') campaignMenuBtn?: ElementRef<HTMLButtonElement>;

  isCampaignMenuOpen = false;

  constructor(private readonly elementRef: ElementRef) {}

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    if (this.isCampaignMenuOpen && !this.elementRef.nativeElement.contains(event.target)) {
      this.isCampaignMenuOpen = false;
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (!this.isCampaignMenuOpen) return;
    this.isCampaignMenuOpen = false;
    this.campaignMenuBtn?.nativeElement.focus();
  }

  toggleCampaignMenu(event: Event): void {
    event.stopPropagation();
    this.isCampaignMenuOpen = !this.isCampaignMenuOpen;
  }

  triggerMenuAction(action: EventEmitter<void>): void {
    this.isCampaignMenuOpen = false;
    action.emit();
  }

  get campaignOptions(): ForgeSwitcherOption[] {
    const names = this.userCampaigns.length
      ? this.userCampaigns.map((campaign) => campaign.campaign_name)
      : [this.campaignName];
    return names.map((name) => ({
      id: name,
      title: name,
      badge: '🏰',
      // Only the open campaign's code is known here.
      subtitle:
        name === this.campaignName
          ? this.inviteCode
            ? `Invite code · ${this.inviteCode}`
            : 'No invite code yet'
          : undefined,
    }));
  }

  /** Same order as the old <select>: update the name, then tell the parent to load it. */
  onCampaignPicked(name: string): void {
    this.campaignNameChange.emit(name);
    this.campaignSelected.emit();
  }
}
