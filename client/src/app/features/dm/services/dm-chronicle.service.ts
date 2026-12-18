import { DestroyRef, Injectable, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize } from 'rxjs/operators';
import type {
  ChronicleNoteCreateRequest,
  ChronicleNoteUpdateRequest,
  QuestCreateRequest,
  QuestUpdateRequest,
} from '../../../core/models/chronicle.model';
import type { SessionCreateRequest, SessionUpdateRequest } from '../../../core/models/session.model';
import { ChronicleService } from '../../../core/services/chronicle.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { ForgeConfirmService } from '../../../shared/ui';
import { formatApiError } from './dm-workspace.utils';

export interface DmChronicleHost {
  getCampaignName: () => string;
}

@Injectable()
export class DmChronicleService {
  private readonly destroyRef = inject(DestroyRef);
  private readonly chronicleService = inject(ChronicleService);
  private readonly confirmDialog = inject(ForgeConfirmService);
  private readonly rollToast = inject(RollToastService);

  private host!: DmChronicleHost;

  chronicleBusyKeys: ReadonlySet<string> = new Set();
  chronicleSaveSuccessSeq = 0;
  private loadedChronicleCampaign: string | null = null;
  private opEpoch = 0;

  bindHost(host: DmChronicleHost): void {
    this.host = host;
  }

  reset(campaignName: string | null): void {
    this.opEpoch += 1;
    this.chronicleBusyKeys = new Set();
    this.loadedChronicleCampaign = null;
    this.chronicleService.reset(campaignName);
  }

  invalidateCampaign(campaignName: string): void {
    if (this.loadedChronicleCampaign === campaignName) {
      this.loadedChronicleCampaign = null;
    }
  }

  private setChronicleBusy(key: string, busy: boolean): void {
    const next = new Set(this.chronicleBusyKeys);
    if (busy) next.add(key);
    else next.delete(key);
    this.chronicleBusyKeys = next;
  }

  private clearChronicleBusyIfCurrent(epoch: number, camp: string, ...keys: string[]): void {
    if (this.opEpoch !== epoch || this.host.getCampaignName() !== camp) return;
    for (const key of keys) {
      this.setChronicleBusy(key, false);
    }
  }

  ensureChronicleLoaded(force = false): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    if (!force && this.loadedChronicleCampaign === camp) return;
    this.loadedChronicleCampaign = camp;
    this.chronicleService.loadSessions(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    this.chronicleService.loadEntities(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    this.chronicleService.loadQuests(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    this.chronicleService.loadNotes(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
  }

  refreshChronicleSection(section?: string): void {
    const camp = this.host.getCampaignName();
    if (!camp || this.loadedChronicleCampaign !== camp) return;
    if (!section || section === 'sessions') {
      this.chronicleService.loadSessions(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    }
    if (!section || section === 'entities') {
      this.chronicleService.loadEntities(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    }
    if (!section || section === 'quests') {
      this.chronicleService.loadQuests(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    }
    if (!section || section === 'notes') {
      this.chronicleService.loadNotes(camp).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({ error: () => {} });
    }
  }

  onDmCreateQuest(payload: QuestCreateRequest): void {
    const camp = this.host.getCampaignName();
    if (!camp || this.chronicleBusyKeys.has('save-quest')) return;
    const epoch = this.opEpoch;
    this.setChronicleBusy('save-quest', true);
    this.chronicleService
      .createQuest(camp, payload)
      .pipe(
        finalize(() => this.clearChronicleBusyIfCurrent(epoch, camp, 'save-quest')),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (q) => {
          if (this.host.getCampaignName() !== camp) return;
          this.chronicleSaveSuccessSeq += 1;
          this.rollToast.showMessage('🧭 QUEST CREATED', `Created quest "${q.title}".`);
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('⚠️ QUEST FAILED', formatApiError(err, 'Could not create quest.'));
        },
      });
  }

  onDmUpdateQuest(event: { questId: string; payload: QuestUpdateRequest }): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const key = `quest:${event.questId}`;
    if (this.chronicleBusyKeys.has(key)) return;
    const epoch = this.opEpoch;
    this.setChronicleBusy(key, true);
    this.setChronicleBusy('save-quest', true);
    this.chronicleService
      .updateQuest(camp, event.questId, event.payload)
      .pipe(
        finalize(() => this.clearChronicleBusyIfCurrent(epoch, camp, key, 'save-quest')),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (q) => {
          if (this.host.getCampaignName() !== camp) return;
          this.chronicleSaveSuccessSeq += 1;
          this.rollToast.showMessage('🧭 QUEST UPDATED', `Updated "${q.title}".`);
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('⚠️ UPDATE FAILED', formatApiError(err, 'Could not update quest.'));
        },
      });
  }

  async onDmDeleteQuest(questId: string): Promise<void> {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const ok = await this.confirmDialog.ask({
      title: 'Delete Quest?',
      message: 'Remove this quest from the campaign chronicle?',
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok || this.host.getCampaignName() !== camp) return;
    const epoch = this.opEpoch;
    const key = `del-quest:${questId}`;
    this.setChronicleBusy(key, true);
    this.chronicleService
      .deleteQuest(camp, questId)
      .pipe(
        finalize(() => this.clearChronicleBusyIfCurrent(epoch, camp, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('🗑️ QUEST DELETED', 'Quest removed from chronicle.');
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('⚠️ DELETE FAILED', formatApiError(err, 'Could not delete quest.'));
        },
      });
  }

  onDmCreateSession(payload: SessionCreateRequest): void {
    const camp = this.host.getCampaignName();
    if (!camp || this.chronicleBusyKeys.has('save-session')) return;
    const epoch = this.opEpoch;
    this.setChronicleBusy('save-session', true);
    this.chronicleService
      .createSession(camp, payload)
      .pipe(
        finalize(() => this.clearChronicleBusyIfCurrent(epoch, camp, 'save-session')),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (s) => {
          if (this.host.getCampaignName() !== camp) return;
          this.chronicleSaveSuccessSeq += 1;
          this.rollToast.showMessage('📖 RECAP SAVED', `Saved Session ${s.session_number}: ${s.title}.`);
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('⚠️ SAVE FAILED', formatApiError(err, 'Could not create session recap.'));
        },
      });
  }

  onDmUpdateSession(event: { sessionId: string; payload: SessionUpdateRequest }): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const key = `session:${event.sessionId}`;
    if (this.chronicleBusyKeys.has(key)) return;
    const epoch = this.opEpoch;
    this.setChronicleBusy(key, true);
    this.setChronicleBusy('save-session', true);
    this.chronicleService
      .updateSession(camp, event.sessionId, event.payload)
      .pipe(
        finalize(() => this.clearChronicleBusyIfCurrent(epoch, camp, key, 'save-session')),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (s) => {
          if (this.host.getCampaignName() !== camp) return;
          this.chronicleSaveSuccessSeq += 1;
          this.rollToast.showMessage('📖 RECAP UPDATED', `Updated Session ${s.session_number}.`);
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('⚠️ UPDATE FAILED', formatApiError(err, 'Could not update session recap.'));
        },
      });
  }

  async onDmDeleteSession(sessionId: string): Promise<void> {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const ok = await this.confirmDialog.ask({
      title: 'Delete Session Recap?',
      message: 'Remove this session recap from the campaign?',
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok || this.host.getCampaignName() !== camp) return;
    const epoch = this.opEpoch;
    const key = `del-session:${sessionId}`;
    this.setChronicleBusy(key, true);
    this.chronicleService
      .deleteSession(camp, sessionId)
      .pipe(
        finalize(() => this.clearChronicleBusyIfCurrent(epoch, camp, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('🗑️ RECAP DELETED', 'Session recap deleted.');
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('⚠️ DELETE FAILED', formatApiError(err, 'Could not delete session recap.'));
        },
      });
  }

  onDmToggleEntityReveal(event: { entityId: string; isRevealed: boolean }): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const epoch = this.opEpoch;
    const key = `entity:${event.entityId}`;
    this.setChronicleBusy(key, true);
    this.chronicleService
      .toggleEntityReveal(camp, event.entityId, event.isRevealed)
      .pipe(
        finalize(() => this.clearChronicleBusyIfCurrent(epoch, camp, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (ent) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage(
            ent.is_revealed ? '👁️ LORE REVEALED' : '🔒 LORE HIDDEN',
            `${ent.name} is now ${ent.is_revealed ? 'visible to players' : 'hidden from players'}.`
          );
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('⚠️ UPDATE FAILED', formatApiError(err, 'Could not update entity visibility.'));
        },
      });
  }

  onDmCreateChronicleNote(payload: ChronicleNoteCreateRequest): void {
    const camp = this.host.getCampaignName();
    if (!camp || this.chronicleBusyKeys.has('save-note')) return;
    const epoch = this.opEpoch;
    this.setChronicleBusy('save-note', true);
    this.chronicleService
      .createNote(camp, payload)
      .pipe(
        finalize(() => this.clearChronicleBusyIfCurrent(epoch, camp, 'save-note')),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (n) => {
          if (this.host.getCampaignName() !== camp) return;
          this.chronicleSaveSuccessSeq += 1;
          this.rollToast.showMessage('📝 NOTE POSTED', `Posted "${n.title}".`);
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('⚠️ NOTE FAILED', formatApiError(err, 'Could not post note.'));
        },
      });
  }

  onDmUpdateChronicleNote(event: { noteId: string; payload: ChronicleNoteUpdateRequest }): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const key = `pin-note:${event.noteId}`;
    if (this.chronicleBusyKeys.has(key)) return;
    const epoch = this.opEpoch;
    this.setChronicleBusy(key, true);
    this.setChronicleBusy('save-note', true);
    this.chronicleService
      .updateNote(camp, event.noteId, event.payload)
      .pipe(
        finalize(() => this.clearChronicleBusyIfCurrent(epoch, camp, key, 'save-note')),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (n) => {
          if (this.host.getCampaignName() !== camp) return;
          this.chronicleSaveSuccessSeq += 1;
          this.rollToast.showMessage('📝 NOTE UPDATED', `Updated "${n.title}".`);
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('⚠️ UPDATE FAILED', formatApiError(err, 'Could not update note.'));
        },
      });
  }

  async onDmDeleteChronicleNote(noteId: string): Promise<void> {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const ok = await this.confirmDialog.ask({
      title: 'Delete Party Note?',
      message: 'Remove this note from the shared party journal?',
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok || this.host.getCampaignName() !== camp) return;
    const epoch = this.opEpoch;
    const key = `del-note:${noteId}`;
    this.setChronicleBusy(key, true);
    this.chronicleService
      .deleteNote(camp, noteId)
      .pipe(
        finalize(() => this.clearChronicleBusyIfCurrent(epoch, camp, key)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: () => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('🗑️ NOTE DELETED', 'Removed note from party journal.');
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.rollToast.showMessage('⚠️ DELETE FAILED', formatApiError(err, 'Could not delete note.'));
        },
      });
  }
}
