import { ChangeDetectionStrategy, Component, Input, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink, RouterLinkActive } from '@angular/router';
import { filter } from 'rxjs';
import { AuthService } from '../../../core/services/auth.service';
import { CharacterStateService } from '../../../core/services/character-state.service';
import { ForgeButtonDirective, ForgeToggleComponent } from '../../ui';

@Component({
  selector: 'app-navbar',
  standalone: true,
  imports: [CommonModule, RouterLink, RouterLinkActive, ForgeButtonDirective, ForgeToggleComponent],
  templateUrl: './navbar.component.html',
  styleUrl: './navbar.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NavbarComponent {
  @Input() section: 'brand' | 'nav' | 'user' = 'nav';
  private readonly currentUrl = signal('');

  constructor(
    public authService: AuthService,
    public charState: CharacterStateService,
    private router: Router
  ) {
    this.currentUrl.set(this.router.url || '');
    this.router.events
      ?.pipe(
        filter((event): event is NavigationEnd => event instanceof NavigationEnd),
        takeUntilDestroyed()
      )
      .subscribe((event) => {
        this.currentUrl.set(event.urlAfterRedirects || event.url || this.router.url || '');
      });
  }

  is2024() {
    return this.charState.dndEdition().includes('2024');
  }

  toggleEdition() {
    this.charState.toggleEdition();
  }

  isAdmin(): boolean {
    return !!this.authService.currentUser()?.is_admin;
  }

  openCommandPalette(): void {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
    }
  }

  get userRoleLabel(): string {
    const user = this.authService.currentUser();
    if (user?.is_admin) return 'Administrator';
    const url = this.currentUrl() || this.router.url || '';
    if (user?.role === 'dm' || url.startsWith('/dm') || this.router.url?.startsWith('/dm')) {
      return 'Dungeon Master';
    }
    return 'Player';
  }
}
