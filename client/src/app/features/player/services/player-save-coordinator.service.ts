import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { DestroyRef, Injectable, OnDestroy, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { EMPTY, Subject, catchError, concatMap, debounceTime, defer, filter, finalize, map, merge, of, switchMap, tap } from 'rxjs';
import { isReportedGlobally } from '../../../core/interceptors/error.interceptor';
import type { CharacterSchema } from '../../../core/models/character.model';
import { effectiveSpeed } from '../../../core/rules';
import { CharacterStateService } from '../../../core/services/character-state.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { ForgeConfirmService } from '../../../shared/ui';
import { environment } from '../../../../environments/environment';

@Injectable()
export class PlayerSaveCoordinatorService implements OnDestroy {
  private readonly destroyRef = inject(DestroyRef);
  private readonly http = inject(HttpClient);
  private readonly charState = inject(CharacterStateService);
  private readonly rollToast = inject(RollToastService);
  private readonly confirmDialog = inject(ForgeConfirmService);

  editMode = signal(false);
  showEditModal = signal(false);
  editDraftChar: CharacterSchema | null = null;
  retryingVault = false;
  showSyncConflictModal = signal(false);
  readonly isSyncingVault = signal(false);
  resolvingSyncConflict = signal(false);

  private readonly hpSave$ = new Subject<{ char: CharacterSchema; version: number }>();
  private readonly immediateSave$ = new Subject<{
    char: CharacterSchema;
    version: number;
    showToast: boolean;
    onError?: (err: any) => void;
  }>();
  private localSaveVersion = 0;
  private readonly serverVersions = new Map<string, number>();
  private readonly pendingSaveVersions = new Map<string, number>();

  constructor() {
    merge(
      this.hpSave$.pipe(
        debounceTime(1000),
        filter(({ version }) => version >= this.localSaveVersion),
        map((req) => ({ ...req, showToast: false, onError: undefined, isImmediate: false }))
      ),
      this.immediateSave$.pipe(map((req) => ({ ...req, isImmediate: true })))
    )
      .pipe(
        concatMap(({ char, version, showToast, onError, isImmediate }) =>
          defer(() =>
            this.http.put<CharacterSchema>(`${environment.apiBaseUrl}/characters/${char.char_id!}`, {
              ...char,
              version: this.knownVersion(char),
            })
          ).pipe(
            tap((updated) => {
              this.rememberVersion(updated);
              this.charState.upsertCharacter(updated);
              if (
                this.localSaveVersion === version &&
                this.charState.activeCharacter()?.char_id === updated.char_id
              ) {
                this.charState.activeCharacter.set(updated);
              }
              if (showToast) {
                this.rollToast.showMessage('💾 SHEET SAVED', `Saved changes for ${char.char_name}.`);
              }
            }),
            catchError((err) => {
              if (!this.charState.isOnline() || err?.status === 0) {
                const queueStatus = this.charState.queueOfflineMutation(
                  char,
                  this.knownVersion(char)
                );
                if (queueStatus === 'queued') {
                  this.rollToast.showMessage(
                    '📡 SAVED OFFLINE',
                    `Queued changes for ${char.char_name} — will sync automatically when reconnected.`
                  );
                  return EMPTY;
                }
                if (queueStatus === 'unsupported') {
                  this.rollToast.showMessage(
                    '📡 RECONNECT TO SAVE',
                    'Reconnect to save equipment, currency, or condition edits — offline mode queues HP, slots, resources & notes.'
                  );
                  if (onError) onError(err);
                  return EMPTY;
                }
              }
              if (isImmediate) {
                if (err?.status === 404) {
                  this.createInVault(char, showToast, '💾 SHEET SAVED');
                  return EMPTY;
                }
                if (err?.status === 409) {
                  this.reportSaveFailure(char, err);
                } else {
                  this.rollToast.showMessage(
                    '⚠️ SAVE FAILED',
                    `Could not save ${char.char_name}. Your changes are still on screen — try again.`
                  );
                }
                if (onError) onError(err);
              } else {
                this.reportSaveFailure(char, err);
              }
              return EMPTY;
            }),
            finalize(() => {
              if (char.char_id && this.pendingSaveVersions.get(char.char_id) === version) {
                this.pendingSaveVersions.delete(char.char_id);
              }
            })
          )
        ),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe();
  }

  ngOnDestroy(): void {
    if (!this.hpSave$.closed) this.hpSave$.complete();
    if (!this.immediateSave$.closed) this.immediateSave$.complete();
  }

  bumpLocalSaveVersion(): void {
    this.localSaveVersion++;
    this.pendingSaveVersions.clear();
  }

  hasPendingSave(charId?: string | null): boolean {
    return !!charId && this.pendingSaveVersions.has(charId);
  }

  knownVersion(char: CharacterSchema): number {
    return Math.max(char.version ?? 0, this.serverVersions.get(char.char_id!) ?? 0);
  }

  rememberVersion(saved: CharacterSchema): void {
    if (saved?.char_id && typeof saved.version === 'number') {
      this.serverVersions.set(
        saved.char_id,
        Math.max(saved.version, this.serverVersions.get(saved.char_id) ?? 0)
      );
    }
  }

  private cloneChar(char: CharacterSchema): CharacterSchema {
    return JSON.parse(JSON.stringify(char));
  }

  private isInVault(char: CharacterSchema): boolean {
    return !!char.char_id && char.char_id !== 'default_paladin';
  }

  private createInVault(char: CharacterSchema, showToast: boolean, title: string): void {
    this.charState
      .saveCharacter(char)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (showToast) {
            this.rollToast.showMessage(title, `Saved ${char.char_name} to vault.`);
          }
        },
        error: () =>
          this.rollToast.showMessage('⚠️ SAVE FAILED', `Could not save ${char.char_name} to vault.`),
      });
  }

  private reportSaveFailure(char: CharacterSchema, err: any): void {
    if (err?.status === 409) {
      this.rollToast.showMessage(
        '⚠️ SHEET CHANGED ELSEWHERE',
        `${char.char_name} was updated somewhere else (e.g. by your DM). Reload to get the latest sheet — your last change was not saved.`
      );
    } else {
      this.rollToast.showMessage(
        '⚠️ SAVE FAILED',
        `Could not save ${char.char_name}. Your changes are still on screen — try again.`
      );
    }
  }

  saveCurrentChar(showToast = false, onError?: (err: any) => void): void {
    const char = this.charState.activeCharacter();
    if (!char) return;

    const copy = this.cloneChar(char);
    this.localSaveVersion++;
    this.charState.activeCharacter.set(copy);

    if (!this.isInVault(copy)) {
      this.createInVault(copy, showToast, '💾 HERO FORGED');
      return;
    }

    this.pendingSaveVersions.set(copy.char_id!, this.localSaveVersion);
    this.immediateSave$.next({
      char: copy,
      version: this.localSaveVersion,
      showToast,
      onError,
    });
  }

  queueCharSave(): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    if (!this.isInVault(char)) {
      this.saveCurrentChar();
      return;
    }
    const copy = this.cloneChar(char);
    this.charState.activeCharacter.set(copy);
    this.enqueueDebouncedSave(copy);
  }

  enqueueDebouncedSave(char: CharacterSchema): void {
    if (!this.isInVault(char)) return;
    this.localSaveVersion++;
    this.pendingSaveVersions.set(char.char_id!, this.localSaveVersion);
    this.hpSave$.next({ char: this.cloneChar(char), version: this.localSaveVersion });
  }

  openEditModal(): void {
    const char = this.charState.activeCharacter();
    if (char) {
      this.editDraftChar = JSON.parse(JSON.stringify(char));
      this.showEditModal.set(true);
    }
  }

  saveEditModal(): void {
    if (this.editDraftChar) {
      const backupChar = this.charState.activeCharacter();
      const backupCopy = backupChar ? JSON.parse(JSON.stringify(backupChar)) : null;
      const draftCopy = JSON.parse(JSON.stringify(this.editDraftChar));

      delete draftCopy.skills;
      delete draftCopy.saving_throw_values;

      this.charState.activeCharacter.set(draftCopy);
      this.showEditModal.set(false);
      this.editDraftChar = null;

      this.saveCurrentChar(true, (_err) => {
        if (backupCopy) {
          this.charState.activeCharacter.set(backupCopy);
        }
        this.editDraftChar = draftCopy;
        this.showEditModal.set(true);
      });
    }
  }

  toggleEditMode(): void {
    this.editMode.set(!this.editMode());
    if (!this.editMode()) {
      this.saveCurrentChar(true);
    }
  }

  onMobileHeroPatch(patch: Partial<CharacterSchema>): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const updated: CharacterSchema = { ...char, ...patch };
    if (typeof patch.speed === 'number') {
      updated.base_speed = patch.speed;
      updated.speed = effectiveSpeed({ ...updated, base_speed: patch.speed, speed: undefined });
    }
    this.charState.activeCharacter.set(updated);
    this.queueCharSave();
  }

  async onDeleteHero(): Promise<void> {
    const char = this.charState.activeCharacter();
    if (!char || !char.char_id) return;

    const confirmed = await this.confirmDialog.ask({
      title: `Delete ${char.char_name}?`,
      message: `${char.char_name} will be permanently deleted from your vault. This cannot be undone.`,
      confirmLabel: 'Delete hero',
      tone: 'danger',
    });
    if (confirmed) {
      this.charState
        .deleteCharacter(char.char_id)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.rollToast.showMessage('🗑️ HERO DELETED', `${char.char_name} has been permanently deleted.`);
          },
          error: (err) => {
            console.error('Failed to delete character', err);
            this.rollToast.showMessage('❌ ERROR', 'Failed to delete character.');
          },
        });
    }
  }

  retryLoadVault(): void {
    if (this.retryingVault) return;
    this.retryingVault = true;
    this.charState
      .loadCharacters()
      .pipe(
        finalize(() => (this.retryingVault = false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({ error: () => {} });
  }

  syncOfflineVault(): void {
    if (this.charState.activeSyncConflict()) {
      this.showSyncConflictModal.set(true);
      return;
    }
    if (this.isSyncingVault()) return;
    this.isSyncingVault.set(true);
    this.charState
      .flushOfflineOutbox()
      .pipe(
        switchMap((flushRes) => {
          if (flushRes.conflict || flushRes.failed > 0) {
            return of(flushRes);
          }
          return this.charState.loadCharacters().pipe(map(() => flushRes));
        }),
        finalize(() => this.isSyncingVault.set(false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (res) => {
          if (res.conflict) {
            this.showSyncConflictModal.set(true);
            this.rollToast.showMessage(
              '⚠️ SYNC CONFLICT',
              `Resolve offline conflict for ${res.conflict.char_name} before finishing sync.`
            );
          } else if (res.failed > 0) {
            this.rollToast.showMessage(
              '⚠️ SYNC INCOMPLETE',
              'Some queued offline changes could not be uploaded yet. They remain saved locally — try again.'
            );
          } else {
            const parts: string[] = [];
            if (res.flushed > 0) parts.push(`Synced ${res.flushed} queued offline change(s).`);
            if (res.discarded > 0) parts.push(`Dropped ${res.discarded} removed hero edit(s).`);
            const extra = parts.length > 0 ? ` ${parts.join(' ')}` : '';
            this.rollToast.showMessage('📡 VAULT SYNCED', `Reconnected and refreshed your character vault.${extra}`);
          }
        },
        error: (err) => {
          if (
            err?.status === 401 ||
            err?.status === 403 ||
            (err instanceof HttpErrorResponse && isReportedGlobally(err) && err.status >= 500)
          ) {
            return;
          }
          this.rollToast.showMessage('📡 STILL OFFLINE', 'Could not reach the server. Staying in offline read/dice mode.');
        },
      });
  }

  onResolveSyncConflict(choice: 'local' | 'server'): void {
    if (this.resolvingSyncConflict()) return;
    this.resolvingSyncConflict.set(true);
    this.charState
      .resolveSyncConflict(choice)
      .pipe(
        finalize(() => this.resolvingSyncConflict.set(false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (resolved) => {
          this.showSyncConflictModal.set(false);
          if (resolved) {
            this.rememberVersion(resolved);
            this.rollToast.showMessage(
              '✅ CONFLICT RESOLVED',
              choice === 'local'
                ? `Kept your offline changes for ${resolved.char_name}.`
                : `Accepted latest server state for ${resolved.char_name}.`
            );
          }
          if (this.charState.pendingOfflineCount() > 0) {
            this.syncOfflineVault();
          } else if (
            this.charState.vaultStatus() !== 'loaded' ||
            this.charState.isOfflineCached() ||
            !this.charState.activeCharacter()
          ) {
            this.charState
              .loadCharacters()
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({ error: () => {} });
          }
        },
        error: (err) => {
          if (err?.status === 409) {
            this.showSyncConflictModal.set(true);
            this.rollToast.showMessage(
              '⚠️ SERVER UPDATED AGAIN',
              'The server changed while you were reviewing. Fresh server values are loaded — choose again.'
            );
          } else {
            this.rollToast.showMessage(
              '⚠️ RESOLUTION FAILED',
              'Could not apply conflict resolution. Try syncing again.'
            );
          }
        },
      });
  }
}
