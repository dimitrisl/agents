import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  HostListener,
  QueryList,
  ViewChild,
  ViewChildren,
  inject,
  signal,
} from '@angular/core';
import { A11yModule } from '@angular/cdk/a11y';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { AuthService } from '../../../core/services/auth.service';
import { ForgeBadgeComponent, ForgeCardComponent, ForgeInputDirective } from '../../ui';

export interface CommandItem {
  icon: string;
  title: string;
  category: 'Navigation' | 'Action' | 'Rules';
  route?: string;
  queryParams?: Record<string, any>;
  action?: () => void;
}

@Component({
  selector: 'app-command-palette',
  standalone: true,
  imports: [A11yModule, CommonModule, FormsModule, ForgeBadgeComponent, ForgeCardComponent, ForgeInputDirective],
  templateUrl: './command-palette.component.html',
  styleUrl: './command-palette.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CommandPaletteComponent {
  @ViewChild('searchInput') searchInput?: ElementRef<HTMLInputElement>;
  @ViewChildren('commandRow') commandRows?: QueryList<ElementRef<HTMLElement>>;

  isOpen = signal<boolean>(false);
  searchQuery = '';
  selectedIndex = 0;
  private previouslyFocusedElement?: HTMLElement;
  private readonly destroyRef = inject(DestroyRef);
  private pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  commands: CommandItem[] = [
    { icon: '🧭', title: 'Campaigns Hub', category: 'Navigation', route: '/campaigns' },
    { icon: '\u2728', title: 'Open Character Forge', category: 'Navigation', route: '/forge' },
    { icon: '\u{1F5FA}\uFE0F', title: 'Open Map Studio', category: 'Navigation', route: '/maps' },
    { icon: '\u{1F4DC}', title: 'Player Dashboard Sheet', category: 'Navigation', route: '/player' },
    { icon: '\u{1F4E4}', title: 'Import Character (PDF, D&D Beyond, Foundry)', category: 'Action', route: '/player', queryParams: { import: '1' } },
    { icon: '\u{1F3F0}', title: 'Dungeon Master Workspace', category: 'Navigation', route: '/dm' },
    { icon: '\u{1F4DA}', title: 'Arcane Rules Library', category: 'Navigation', route: '/rules' },
    { icon: '\u2699\uFE0F', title: 'System Settings', category: 'Navigation', route: '/settings' },
    { icon: '❓', title: 'Frequently Asked Questions & Guide', category: 'Navigation', route: '/faq' },
    { icon: '\u{1F511}', title: 'Quick Admin Panel', category: 'Navigation', route: '/admin' },
  ];

  filteredCommands: CommandItem[] = [...this.commands];

  constructor(
    private router: Router,
    private authService: AuthService
  ) {
    this.destroyRef.onDestroy(() => {
      for (const timer of this.pendingTimers) {
        clearTimeout(timer);
      }
      this.pendingTimers.clear();
    });
  }

  @HostListener('window:keydown', ['$event'])
  handleKeyboardEvent(event: KeyboardEvent) {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (this.isOpen()) {
        this.close();
      } else {
        this.open();
      }
    } else if (event.key === 'Escape' && this.isOpen()) {
      this.close();
    }
  }

  handlePaletteKeydown(event: KeyboardEvent): void {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.moveSelection(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.moveSelection(-1);
    } else if (event.key === 'Enter' && this.filteredCommands[this.selectedIndex]) {
      event.preventDefault();
      this.selectItem(this.filteredCommands[this.selectedIndex]);
    }
  }

  filterCommands() {
    const isMobile =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(max-width: 1023px)').matches;

    const isAdmin = !!this.authService.currentUser()?.is_admin;
    const baseCommands = this.commands.filter((c) => {
      if (isMobile && (c.route === '/dm' || c.route === '/maps')) return false;
      if (!isAdmin && c.route === '/admin') return false;
      return true;
    });
    const query = this.searchQuery.toLowerCase().trim();
    if (!query) {
      this.filteredCommands = [...baseCommands];
    } else {
      this.filteredCommands = baseCommands.filter(
        (c) => c.title.toLowerCase().includes(query) || c.category.toLowerCase().includes(query)
      );
    }
    this.selectedIndex = 0;
  }

  selectItem(item: CommandItem) {
    this.close();
    if (item.action) {
      item.action();
    } else if (item.route) {
      this.router.navigate([item.route], item.queryParams ? { queryParams: item.queryParams } : undefined);
    }
  }

  close() {
    this.isOpen.set(false);
    this.restoreFocus();
  }

  private open(): void {
    this.previouslyFocusedElement = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : undefined;
    this.isOpen.set(true);
    this.searchQuery = '';
    this.filterCommands();
    this.focusSearchInput();
  }

  private moveSelection(delta: number): void {
    if (!this.filteredCommands.length) {
      this.selectedIndex = 0;
      return;
    }

    const lastIndex = this.filteredCommands.length - 1;
    this.selectedIndex = Math.min(lastIndex, Math.max(0, this.selectedIndex + delta));
    this.scrollSelectedIntoView();
  }

  private scheduleTimer(fn: () => void): void {
    const id = window.setTimeout(() => {
      this.pendingTimers.delete(id);
      fn();
    });
    this.pendingTimers.add(id);
  }

  private focusSearchInput(): void {
    this.scheduleTimer(() => this.searchInput?.nativeElement.focus());
  }

  private restoreFocus(): void {
    this.scheduleTimer(() => this.previouslyFocusedElement?.focus());
  }

  private scrollSelectedIntoView(): void {
    this.scheduleTimer(() => {
      this.commandRows
        ?.get(this.selectedIndex)
        ?.nativeElement.scrollIntoView({ block: 'nearest' });
    });
  }
}
