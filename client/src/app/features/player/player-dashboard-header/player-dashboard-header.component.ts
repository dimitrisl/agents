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
import type { CharacterSchema } from '../../../core/models/character.model';
import { ForgeButtonDirective } from '../../../shared/ui';
import { HeroSwitcherComponent } from '../hero-switcher/hero-switcher.component';

@Component({
  selector: 'app-player-dashboard-header',
  standalone: true,
  imports: [ForgeButtonDirective, HeroSwitcherComponent],
  templateUrl: './player-dashboard-header.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PlayerDashboardHeaderComponent implements OnChanges {
  @Input() activeCharacter?: CharacterSchema | null;
  @Input() activeCharacterId?: string | null;
  @Input() characters: CharacterSchema[] = [];
  @Input() editMode = false;
  @Input() portraitUrl = '';

  @ViewChild('moreTrigger') moreTrigger?: ElementRef<HTMLButtonElement>;

  moreMenuOpen = false;

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['activeCharacterId'] && !changes['activeCharacterId'].firstChange) {
      this.moreMenuOpen = false;
    }
  }

  toggleMoreMenu(): void {
    this.moreMenuOpen = !this.moreMenuOpen;
  }

  triggerOverflowAction(emitter: EventEmitter<void>): void {
    this.moreMenuOpen = false;
    emitter.emit();
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (this.moreMenuOpen) {
      this.moreMenuOpen = false;
      this.moreTrigger?.nativeElement.focus();
    }
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    if (!this.moreMenuOpen) return;
    const target = event.target as HTMLElement | null;
    if (!target?.closest('[data-header-more-root]')) {
      this.moreMenuOpen = false;
    }
  }

  @Output() selectCharacter = new EventEmitter<string>();
  @Output() newHero = new EventEmitter<void>();
  @Output() editSheet = new EventEmitter<void>();
  @Output() quickEdit = new EventEmitter<void>();
  @Output() joinCampaign = new EventEmitter<void>();
  @Output() deleteHero = new EventEmitter<void>();
}
