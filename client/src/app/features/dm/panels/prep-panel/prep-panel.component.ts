import { Component, DestroyRef, Input, OnChanges, OnInit, SimpleChanges, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { EMPTY, Subject, catchError, switchMap, tap } from 'rxjs';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeConfirmService,
  ForgeIconComponent,
  ForgeInputDirective,
  ForgeMarkdownComponent,
  ForgeModalComponent,
  ForgeTextareaDirective,
} from '../../../../shared/ui';
import { SessionService } from '../../../../core/services/session.service';
import { SessionLog, SessionPrep } from '../../../../core/models/session.model';
import { CampaignPlotService } from '../../../../core/services/campaign-plot.service';
import { CampaignSkeleton } from '../../../../core/models/campaign-skeleton.model';
import { RollToastService } from '../../../../core/services/roll-toast.service';

@Component({
  selector: 'app-prep-panel',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ForgeBadgeComponent,
    ForgeButtonDirective,
    ForgeIconComponent,
    ForgeInputDirective,
    ForgeMarkdownComponent,
    ForgeModalComponent,
    ForgeTextareaDirective,
  ],
  templateUrl: './prep-panel.component.html',
})
export class PrepPanelComponent implements OnInit, OnChanges {
  @Input() campaignName!: string;

  sessions: SessionLog[] = [];
  prepResult: SessionPrep | null = null;
  skeleton: CampaignSkeleton | null = null;
  /** Local draft strings for line-separated editing — avoids live join/split cursor & space corruption. */
  milestonesText = '';
  plotTwistsText = '';

  isGeneratingPrep = false;
  isSavingSkeleton = false;
  processingSessionKind: 'audio' | 'text' | null = null;
  isGeneratingOutlines = false;

  get isProcessingSession(): boolean {
    return this.processingSessionKind !== null;
  }

  dmIdeas = '';
  sessionTextNotes = '';
  newSessionNumber = 1;
  selectedFile: File | null = null;

  journeyGraph: import('../../../../core/models/session.model').JourneyGraph | null = null;
  isGeneratingJourney = false;

  // Session recap editor modal (#277)
  showRecapModal = false;
  editingSessionId: string | null = null;
  recapSessionNumber = 1;
  recapTitle = '';
  recapInGameDate = '';
  recapSummary = '';
  recapHighlightsText = '';
  recapIsRevealed = false;
  isSavingRecap = false;
  togglingSessionId: string | null = null;
  private readonly destroyRef = inject(DestroyRef);
  private readonly sessionsLoad$ = new Subject<string>();
  private readonly skeletonLoad$ = new Subject<string>();

  constructor(
    private sessionService: SessionService,
    private plotService: CampaignPlotService,
    private rollToast: RollToastService,
    private confirmDialog: ForgeConfirmService
  ) {
    this.sessionsLoad$
      .pipe(
        switchMap((camp) =>
          this.sessionService.getSessions(camp).pipe(
            tap((res) => {
              if (this.campaignName !== camp) return;
              this.sessions = res;
              this.newSessionNumber =
                this.sessions.length > 0 ? this.sessions[0].session_number + 1 : 1;
            }),
            catchError((err) => {
              console.error('Failed to load sessions', err);
              this.rollToast.showMessage('⚠️ LOAD FAILED', 'Failed to load session logs.');
              return EMPTY;
            })
          )
        ),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe();

    this.skeletonLoad$
      .pipe(
        switchMap((camp) =>
          this.plotService.getSkeleton(camp).pipe(
            tap((res) => {
              if (this.campaignName === camp) this.applySkeleton(res);
            }),
            catchError((err) => {
              console.error('Failed to load skeleton', err);
              this.rollToast.showMessage('⚠️ LOAD FAILED', 'Failed to load campaign skeleton.');
              return EMPTY;
            })
          )
        ),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe();
  }

  ngOnInit(): void {
    if (this.campaignName) {
      this.loadSessions();
      this.loadSkeleton();
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['campaignName'] && !changes['campaignName'].firstChange && this.campaignName) {
      this.sessions = [];
      this.newSessionNumber = 1;
      this.prepResult = null;
      this.skeleton = null;
      this.milestonesText = '';
      this.plotTwistsText = '';
      this.journeyGraph = null;
      this.dmIdeas = '';
      this.sessionTextNotes = '';
      this.selectedFile = null;
      this.showRecapModal = false;
      this.editingSessionId = null;
      this.isGeneratingPrep = false;
      this.isSavingSkeleton = false;
      this.processingSessionKind = null;
      this.isGeneratingOutlines = false;
      this.isGeneratingJourney = false;
      this.isSavingRecap = false;
      this.togglingSessionId = null;
      this.loadSessions();
      this.loadSkeleton();
    }
  }

  loadSkeleton(): void {
    if (!this.campaignName) return;
    this.skeletonLoad$.next(this.campaignName);
  }

  private applySkeleton(res: CampaignSkeleton): void {
    this.skeleton = res;
    this.milestonesText = (res.key_milestones || []).map((s) => s.trim()).filter(Boolean).join('\n');
    this.plotTwistsText = (res.plot_twists || []).map((s) => s.trim()).filter(Boolean).join('\n');
  }

  private syncSkeletonDrafts(): CampaignSkeleton | null {
    if (!this.skeleton) return null;
    const parseLines = (text: string): string[] =>
      (text || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    const updated: CampaignSkeleton = {
      ...this.skeleton,
      max_sessions: Math.max(1, Math.min(100, Math.floor(Number(this.skeleton.max_sessions) || 10))),
      key_milestones: parseLines(this.milestonesText),
      plot_twists: parseLines(this.plotTwistsText),
    };
    this.skeleton = updated;
    return updated;
  }

  saveSkeleton(): void {
    const camp = this.campaignName;
    const payload = this.syncSkeletonDrafts();
    if (!camp || !payload || this.isSavingSkeleton) return;
    this.isSavingSkeleton = true;
    this.plotService
      .updateSkeleton(camp, payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (this.campaignName !== camp) return;
          this.isSavingSkeleton = false;
          this.applySkeleton(res);
          this.rollToast.showMessage('✅ SAVED', 'Campaign skeleton saved successfully.');
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          this.isSavingSkeleton = false;
          console.error('Failed to save skeleton', err);
          this.rollToast.showMessage('⚠️ SAVE FAILED', 'Failed to save campaign skeleton.');
        },
      });
  }

  generateOutlines(): void {
    const camp = this.campaignName;
    const payload = this.syncSkeletonDrafts();
    if (!camp || !payload || this.isGeneratingOutlines) return;
    this.isGeneratingOutlines = true;

    // First save the current state for the captured campaign, then generate outlines for that same campaign
    this.plotService
      .updateSkeleton(camp, payload)
      .pipe(
        switchMap(() => this.plotService.generateOutlines(camp)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (res) => {
          if (this.campaignName !== camp) return;
          this.applySkeleton(res);
          this.isGeneratingOutlines = false;
          this.rollToast.showMessage('✅ OUTLINES GENERATED', 'Session outlines generated successfully.');
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          console.error('Failed to generate outlines', err);
          this.isGeneratingOutlines = false;
          this.rollToast.showMessage('⚠️ GENERATION FAILED', 'Failed to generate session outlines.');
        },
      });
  }

  loadSessions(): void {
    if (!this.campaignName) return;
    this.sessionsLoad$.next(this.campaignName);
  }

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0] ?? null;
    if (input) {
      input.value = '';
    }
    if (file) {
      this.selectedFile = file;
    }
  }

  clearSelectedFile(): void {
    this.selectedFile = null;
  }

  uploadAudio(): void {
    const camp = this.campaignName;
    if (!camp || !this.selectedFile || this.isProcessingSession) return;

    this.processingSessionKind = 'audio';
    this.sessionService
      .uploadAudioSession(camp, this.newSessionNumber, this.selectedFile)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.campaignName !== camp) return;
          this.processingSessionKind = null;
          this.selectedFile = null;
          this.loadSessions(); // Reload to see the new session
          this.rollToast.showMessage('🎙️ AUDIO PROCESSED', 'Audio session processed successfully.');
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          console.error('Failed to upload audio', err);
          this.processingSessionKind = null;
          this.rollToast.showMessage('⚠️ PROCESS FAILED', 'Failed to process audio session.');
        },
      });
  }

  processTextSession(): void {
    const camp = this.campaignName;
    if (!camp || !this.sessionTextNotes.trim() || this.isProcessingSession) return;

    this.processingSessionKind = 'text';
    this.sessionService
      .processTextSession(camp, this.newSessionNumber, this.sessionTextNotes)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.campaignName !== camp) return;
          this.processingSessionKind = null;
          this.sessionTextNotes = '';
          this.loadSessions(); // Reload to see the new session
          this.rollToast.showMessage('📝 NOTES PROCESSED', 'Text notes processed successfully.');
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          console.error('Failed to process text notes', err);
          this.processingSessionKind = null;
          this.rollToast.showMessage('⚠️ PROCESS FAILED', 'Failed to process text notes.');
        },
      });
  }

  generatePrep(): void {
    const camp = this.campaignName;
    if (!camp || this.isGeneratingPrep) return;
    this.isGeneratingPrep = true;
    this.sessionService
      .generateSessionPrep(camp, this.dmIdeas)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (this.campaignName !== camp) return;
          this.prepResult = res;
          this.isGeneratingPrep = false;
          this.rollToast.showMessage('✅ PREP READY', 'Session prep generated successfully.');
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          console.error('Failed to generate prep', err);
          this.isGeneratingPrep = false;
          this.rollToast.showMessage('⚠️ PREP FAILED', 'Failed to generate session prep.');
        },
      });
  }

  generateJourney(): void {
    const camp = this.campaignName;
    if (!camp || this.isGeneratingJourney) return;
    this.isGeneratingJourney = true;
    this.sessionService
      .generateJourneyGraph(camp)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (this.campaignName !== camp) return;
          this.journeyGraph = res;
          this.isGeneratingJourney = false;
          this.rollToast.showMessage('🗺️ JOURNEY READY', 'Journey graph generated successfully.');
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          console.error('Failed to generate journey', err);
          this.isGeneratingJourney = false;
          this.rollToast.showMessage('⚠️ JOURNEY FAILED', 'Failed to generate journey graph.');
        },
      });
  }

  formatSessionHeading(session: SessionLog): string {
    const title = (session.title || '').trim();
    const prefix = `Session ${session.session_number}`;
    if (!title) return prefix;
    const duplicatePrefix = new RegExp(`^session\\s+#?${session.session_number}(?:\\b|\\s*[:\\-–—])`, 'i');
    return duplicatePrefix.test(title) ? title : `${prefix}: ${title}`;
  }

  openManualRecapModal(): void {
    this.editingSessionId = null;
    this.recapSessionNumber = this.newSessionNumber;
    this.recapTitle = '';
    this.recapInGameDate = '';
    this.recapSummary = '';
    this.recapHighlightsText = '';
    this.recapIsRevealed = true;
    this.showRecapModal = true;
  }

  openEditSessionModal(session: SessionLog): void {
    if (!session.id) return;
    this.editingSessionId = session.id;
    this.recapSessionNumber = session.session_number;
    this.recapTitle = session.title;
    this.recapInGameDate = session.in_game_date || '';
    this.recapSummary = session.summary || '';
    this.recapHighlightsText = (session.highlights || []).join('\n');
    this.recapIsRevealed = !!session.is_revealed;
    this.showRecapModal = true;
  }

  saveRecapModal(): void {
    const camp = this.campaignName;
    const title = this.recapTitle.trim();
    if (!camp || !title || this.isSavingRecap) return;
    const highlights = this.recapHighlightsText
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const payload = {
      session_number: Math.max(1, Math.floor(Number(this.recapSessionNumber) || 1)),
      title,
      summary: this.recapSummary.trim(),
      highlights,
      in_game_date: this.recapInGameDate.trim() || null,
      is_revealed: this.recapIsRevealed,
    };
    this.isSavingRecap = true;
    const req$ = this.editingSessionId
      ? this.sessionService.updateSession(camp, this.editingSessionId, payload)
      : this.sessionService.createSession(camp, payload);

    req$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        if (this.campaignName !== camp) return;
        this.isSavingRecap = false;
        this.showRecapModal = false;
        this.loadSessions();
        this.rollToast.showMessage('📜 RECAP SAVED', 'Session recap saved to chronicle.');
      },
      error: (err) => {
        if (this.campaignName !== camp) return;
        console.error('Failed to save session recap', err);
        this.isSavingRecap = false;
        this.rollToast.showMessage('⚠️ SAVE FAILED', 'Failed to save session recap.');
      },
    });
  }

  toggleSessionReveal(session: SessionLog): void {
    const camp = this.campaignName;
    if (!camp || !session.id || this.togglingSessionId) return;
    const nextRevealed = !session.is_revealed;
    this.togglingSessionId = session.id;
    this.sessionService
      .updateSession(camp, session.id, { is_revealed: nextRevealed })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          if (this.campaignName !== camp) return;
          this.togglingSessionId = null;
          this.sessions = this.sessions.map((s) => (s.id === updated.id ? updated : s));
          this.rollToast.showMessage(
            nextRevealed ? '👁️ PUBLISHED' : '🔒 HIDDEN',
            nextRevealed
              ? `Session ${updated.session_number} is now visible in the Party Chronicle.`
              : `Session ${updated.session_number} is hidden from players.`
          );
        },
        error: (err) => {
          if (this.campaignName !== camp) return;
          console.error('Failed to toggle session reveal', err);
          this.togglingSessionId = null;
          this.rollToast.showMessage('⚠️ UPDATE FAILED', 'Could not update session visibility.');
        },
      });
  }

  async deleteSessionLog(session: SessionLog): Promise<void> {
    const camp = this.campaignName;
    if (!session.id || !camp) return;
    const ok = await this.confirmDialog.ask({
      title: 'Delete Session Recap?',
      message: `Permanently delete Session ${session.session_number}: "${session.title}"?`,
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok || this.campaignName !== camp) return;
    this.sessionService
      .deleteSession(camp, session.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: () => {
        if (this.campaignName !== camp) return;
        this.sessions = this.sessions.filter((s) => s.id !== session.id);
        this.rollToast.showMessage('🗑️ DELETED', 'Session recap deleted.');
      },
      error: (err) => {
        if (this.campaignName !== camp) return;
        console.error('Failed to delete session', err);
        this.rollToast.showMessage('⚠️ DELETE FAILED', 'Failed to delete session recap.');
      },
    });
  }
}
