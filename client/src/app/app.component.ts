import { Component, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  ActivatedRoute,
  NavigationCancel,
  NavigationEnd,
  NavigationError,
  NavigationStart,
  Router,
  RouterOutlet,
} from '@angular/router';
import { NavbarComponent } from './shared/components/navbar/navbar.component';
import { RollToastComponent } from './shared/components/roll-toast/roll-toast.component';
import { CommandPaletteComponent } from './shared/components/command-palette/command-palette.component';
import { AuthService } from './core/services/auth.service';
import { ForgeShellComponent } from './shared/ui';

/** Navigations faster than this never show the bar, so cached pages don't flicker. */
const NAVIGATION_BAR_DELAY_MS = 150;

// Keep default root change detection: routed feature containers (Player/DM)
// rely on Zone-triggered root ticks for async WebSocket & HTTP updates.
@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, RouterOutlet, NavbarComponent, RollToastComponent, CommandPaletteComponent, ForgeShellComponent],
  templateUrl: './app.component.html',
})
export class AppComponent {
  title = 'Phyrexian Forge';

  /** True while a page's lazy code is downloading (and its guards run). */
  readonly navigating = signal(false);
  /** True on dedicated fullscreen pop-out routes (e.g. /vtt/:campaign) where the app sidebar is hidden. */
  readonly isFullscreen = signal(false);
  private navigationTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(public authService: AuthService, router: Router, route: ActivatedRoute) {
    router.events.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (event instanceof NavigationStart) {
        this.clearNavigationTimer();
        this.navigationTimer = setTimeout(() => this.navigating.set(true), NAVIGATION_BAR_DELAY_MS);
      } else if (
        event instanceof NavigationEnd ||
        event instanceof NavigationCancel ||
        event instanceof NavigationError
      ) {
        this.clearNavigationTimer();
        this.navigating.set(false);
        if (event instanceof NavigationEnd) {
          let active: ActivatedRoute | null = route;
          while (active?.firstChild) {
            active = active.firstChild;
          }
          this.isFullscreen.set(active?.snapshot.data?.['fullscreen'] === true);
        }
      }
    });
  }

  private clearNavigationTimer() {
    if (this.navigationTimer !== null) {
      clearTimeout(this.navigationTimer);
      this.navigationTimer = null;
    }
  }
}
