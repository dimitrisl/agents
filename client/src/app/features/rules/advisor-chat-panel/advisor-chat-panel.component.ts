import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { CharacterSchema } from '../../../core/models/character.model';
import { AdvisorChatMessage } from '../../../core/models/advisor-chat.model';
import { formatClassSummary } from '../../../core/rules';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeEmptyStateComponent,
  ForgeMarkdownComponent,
  ForgeSelectDirective,
  ForgeSkeletonComponent,
  ForgeSpinnerComponent,
  ForgeTextareaDirective,
  ForgeToggleComponent,
} from '../../../shared/ui';

@Component({
  selector: 'app-advisor-chat-panel',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ForgeBadgeComponent,
    ForgeButtonDirective,
    ForgeEmptyStateComponent,
    ForgeMarkdownComponent,
    ForgeSelectDirective,
    ForgeSkeletonComponent,
    ForgeSpinnerComponent,
    ForgeTextareaDirective,
    ForgeToggleComponent,
  ],
  templateUrl: './advisor-chat-panel.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AdvisorChatPanelComponent {
  @Input() characters: CharacterSchema[] = [];
  @Input() selectedCharId = '';
  @Input() selectedCharacter: CharacterSchema | null = null;
  @Input() includeParty = true;
  @Input() messages: AdvisorChatMessage[] = [];
  @Input() draft = '';
  @Input() loading = false;
  @Input() editionShort = '2014';

  @Output() selectedCharIdChange = new EventEmitter<string>();
  @Output() includePartyChange = new EventEmitter<boolean>();
  @Output() draftChange = new EventEmitter<string>();
  @Output() send = new EventEmitter<void>();
  @Output() usePrompt = new EventEmitter<string>();
  @Output() clearChat = new EventEmitter<void>();

  get hasCampaign(): boolean {
    return Boolean(this.selectedCharacter?.active_campaign?.trim());
  }

  get activeEditionShort(): string {
    const ed = this.selectedCharacter?.dnd_edition || this.editionShort;
    return String(ed).includes('2024') ? '2024' : '2014';
  }

  get quickPrompts(): string[] {
    if (!this.selectedCharacter) {
      return [
        'Which feats give the best return for martial characters?',
        'How should a party balance control spells vs. healing?',
      ];
    }
    const base = [
      'Τι ASI ή Feat αξίζει να πάρω στο επόμενο level; Τι κερδίζω και τι χάνω;',
      'Ποια spells ή combat combos ταιριάζουν καλύτερα στο τωρινό μου build;',
      'Αξίζει να αλλάξω κάτι στον εξοπλισμό / attunement slots μου;',
    ];
    if (this.hasCampaign && this.includeParty) {
      base.push('Με βάση το υπόλοιπο party μου, τι ρόλος ή επιλογή μας λείπει περισσότερο;');
    }
    return base;
  }

  formatHeroOption(char: CharacterSchema): string {
    const cls = formatClassSummary(char, 'compact');
    const camp = char.active_campaign ? ` · Party: ${char.active_campaign}` : '';
    return `${char.char_name} (${cls})${camp}`;
  }

  onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (!this.loading && this.draft.trim()) {
        this.send.emit();
      }
    }
  }
}
