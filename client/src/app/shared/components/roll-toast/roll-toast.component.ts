import { ChangeDetectionStrategy, Component, DestroyRef, effect, inject, signal, untracked } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { Dice3dComponent } from '../dice-3d/dice-3d.component';
import { ForgeBadgeComponent, ForgeButtonDirective, ForgeIconComponent } from '../../ui';

/** Longest we wait for the dice before showing the total regardless. */
const REVEAL_FALLBACK = 6500;

@Component({
  selector: 'app-roll-toast',
  standalone: true,
  imports: [CommonModule, Dice3dComponent, ForgeBadgeComponent, ForgeButtonDirective, ForgeIconComponent],
  templateUrl: './roll-toast.component.html',
  styleUrl: './roll-toast.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RollToastComponent {
  private readonly destroyRef = inject(DestroyRef);

  /** Fallback flat-die animation, only used when WebGL is unavailable. */
  isRolling = signal(false);
  webglFailed = signal(false);
  diceSettled = signal(false);
  /** Bumped per roll so the dice view replays even for identical numbers. */
  rollKey = signal(0);
  accent = signal('#d9b355');

  private revealTimer: ReturnType<typeof setTimeout> | null = null;
  private fallbackTimers: Array<ReturnType<typeof setTimeout>> = [];

  constructor(public rollService: RollToastService) {
    const captureEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        this.onEscapeKey(event);
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('keydown', captureEscape, true);
    }

    this.destroyRef.onDestroy(() => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('keydown', captureEscape, true);
      }
      this.clearReveal();
      this.clearFallbackTimers();
    });

    // The dice view is lazy so three.js stays out of the initial bundle. Warm the
    // chunk up front so the first roll of a session does not wait on the network.
    import('../dice-3d/dice-3d.component').catch(() => this.webglFailed.set(true));

    effect(() => {
      const roll = this.rollService.activeRoll();
      if (!roll || roll.message) {
        untracked(() => {
          this.clearReveal();
          this.clearFallbackTimers();
          this.isRolling.set(false);
        });
        return;
      }

      untracked(() => {
        this.clearFallbackTimers();
        this.diceSettled.set(false);
        this.rollKey.update((key) => key + 1);
        this.accent.set(this.readAccent());
        // Reveal the result anyway if the dice never report back.
        this.armReveal();

        if (!this.webglFailed()) return;

        this.isRolling.set(false);
        const startTimer = setTimeout(() => {
          this.isRolling.set(true);
          const endTimer = setTimeout(() => {
            this.isRolling.set(false);
            this.onDiceSettled();
          }, 650);
          this.fallbackTimers.push(endTimer);
        });
        this.fallbackTimers.push(startTimer);
      });
    });
  }

  private clearFallbackTimers(): void {
    for (const t of this.fallbackTimers) {
      clearTimeout(t);
    }
    this.fallbackTimers = [];
  }

  onEscapeKey(event?: Event): void {
    const roll = this.rollService.activeRoll();
    if (!roll) return;
    const hasOpenModal = typeof document !== 'undefined' && !!document.querySelector('.cdk-overlay-pane');
    // Passive message toasts yield Escape to open dialogs; blocking 3D roll overlays consume Escape first
    // in capture phase before CDK's body-level OverlayKeyboardDispatcher closes the underlying modal.
    if (roll.message && hasOpenModal) return;
    if (!roll.message && hasOpenModal) {
      event?.stopPropagation?.();
      (event as KeyboardEvent | undefined)?.stopImmediatePropagation?.();
    }
    this.rollService.dismiss();
  }

  skipRollAnimation(): void {
    if (this.diceSettled()) return;
    this.clearFallbackTimers();
    this.isRolling.set(false);
    this.onDiceSettled();
  }

  onDiceSettled(): void {
    this.clearReveal();
    if (this.diceSettled()) return;
    this.diceSettled.set(true);
    this.rollService.notifySettled();
  }

  onWebglUnsupported(): void {
    this.webglFailed.set(true);
    this.onDiceSettled();
  }

  onBackdropClick(event: MouseEvent, roll: any): void {
    if (event.target === event.currentTarget && !roll?.message) {
      this.rollService.dismiss();
    }
  }

  displayTitle(title: string): string {
    return title.replace(/^[\u{1F3B2}]\s*/u, '');
  }

  private armReveal(): void {
    this.clearReveal();
    this.revealTimer = setTimeout(() => this.onDiceSettled(), REVEAL_FALLBACK);
  }

  private clearReveal(): void {
    if (this.revealTimer !== null) {
      clearTimeout(this.revealTimer);
      this.revealTimer = null;
    }
  }

  private readAccent(): string {
    const value = getComputedStyle(document.documentElement)
      .getPropertyValue('--theme-accent')
      .trim();
    // three.js only understands literal colours, not the computed forms a theme
    // variable can hold (color-mix, var chains, ...).
    return /^(#|rgb|hsl)/i.test(value) ? value : '#d9b355';
  }
}
