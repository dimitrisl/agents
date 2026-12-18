import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import type { CharacterSchema } from '../../../../core/models/character.model';
import { ForgeButtonDirective, ForgeInputDirective, ForgeModalComponent, ForgeSelectDirective } from '../../../../shared/ui';

@Component({
  selector: 'app-join-campaign-modal',
  standalone: true,
  imports: [CommonModule, FormsModule, ForgeButtonDirective, ForgeInputDirective, ForgeModalComponent, ForgeSelectDirective],
  templateUrl: './join-campaign-modal.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class JoinCampaignModalComponent {
  @Input() open = false;
  @Input() joinInviteCode = '';
  @Input() heroes: CharacterSchema[] = [];
  @Input() requireHeroSelection = false;
  @Input() selectedHeroId = '';
  @Input() busy = false;

  @Output() openChange = new EventEmitter<boolean>();
  @Output() joinInviteCodeChange = new EventEmitter<string>();
  @Output() selectedHeroIdChange = new EventEmitter<string>();
  @Output() joinCampaign = new EventEmitter<void>();

  get canSubmit(): boolean {
    if (this.busy || !this.joinInviteCode.trim()) return false;
    if (this.requireHeroSelection && !this.selectedHeroId) return false;
    return true;
  }

  onSubmit(): void {
    if (!this.canSubmit) return;
    this.joinCampaign.emit();
  }
}
