import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  EventEmitter,
  HostListener,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
  ViewChild,
} from '@angular/core';
import { ForgeButtonDirective, ForgeSpinnerComponent } from '../../../shared/ui';

@Component({
  selector: 'app-action-dock',
  standalone: true,
  imports: [ForgeButtonDirective, ForgeSpinnerComponent],
  templateUrl: './action-dock.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ActionDockComponent implements OnChanges {
  @Input() heroId?: string | null;
  @Input() canLevelUp = true;
  @Input() isGeneratingStrategy = false;
  /** The level-up analysis is an AI call; spins the button until it answers. */
  @Input() isLevelUpLoading = false;
  @Input() isInCampaign = false;
  @Input() shortRestUnlocked = false;
  @Input() longRestUnlocked = false;
  @Input() levelUpUnlocked = false;
  @Input() isDeceasedByExhaustion = false;

  @ViewChild('actionsTrigger') actionsTrigger?: ElementRef<HTMLButtonElement>;
  @ViewChild('toolsTrigger') toolsTrigger?: ElementRef<HTMLButtonElement>;

  actionsMenuOpen = false;
  toolsMenuOpen = false;

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['heroId'] && !changes['heroId'].firstChange) {
      this.actionsMenuOpen = false;
      this.toolsMenuOpen = false;
    }
  }

  get canShortRest(): boolean {
    if (this.isDeceasedByExhaustion) return false;
    return !this.isInCampaign || this.shortRestUnlocked;
  }

  get canLongRest(): boolean {
    if (this.isDeceasedByExhaustion) return false;
    return !this.isInCampaign || this.longRestUnlocked;
  }

  get canTriggerLevelUp(): boolean {
    if (!this.canLevelUp || this.isDeceasedByExhaustion) return false;
    return !this.isInCampaign || this.levelUpUnlocked;
  }

  toggleActionsMenu(): void {
    this.actionsMenuOpen = !this.actionsMenuOpen;
    if (this.actionsMenuOpen) {
      this.toolsMenuOpen = false;
    }
  }

  toggleToolsMenu(): void {
    this.toolsMenuOpen = !this.toolsMenuOpen;
    if (this.toolsMenuOpen) {
      this.actionsMenuOpen = false;
    }
  }

  triggerAction(emitter: EventEmitter<void>): void {
    this.actionsMenuOpen = false;
    emitter.emit();
  }

  triggerTool(emitter: EventEmitter<void>): void {
    this.toolsMenuOpen = false;
    emitter.emit();
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (this.actionsMenuOpen) {
      this.actionsMenuOpen = false;
      this.actionsTrigger?.nativeElement.focus();
      return;
    }
    if (this.toolsMenuOpen) {
      this.toolsMenuOpen = false;
      this.toolsTrigger?.nativeElement.focus();
    }
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (this.actionsMenuOpen && !target?.closest('[data-action-dock-actions-root]')) {
      this.actionsMenuOpen = false;
    }
    if (this.toolsMenuOpen && !target?.closest('[data-action-dock-tools-root]')) {
      this.toolsMenuOpen = false;
    }
  }

  @Output() shortRest = new EventEmitter<void>();
  @Output() longRest = new EventEmitter<void>();
  @Output() levelUp = new EventEmitter<void>();
  @Output() audit = new EventEmitter<void>();
  @Output() strategy = new EventEmitter<void>();
  @Output() exportPdf = new EventEmitter<void>();
  @Output() importCharacter = new EventEmitter<void>();
  @Output() dodge = new EventEmitter<void>();
  @Output() dash = new EventEmitter<void>();
  @Output() disengage = new EventEmitter<void>();
  @Output() help = new EventEmitter<void>();
}
