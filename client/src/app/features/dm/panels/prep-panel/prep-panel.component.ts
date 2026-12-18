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

  isGeneratingPrep = false;
  isProcessingSession = false;
  isGeneratingOutlines = false;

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
              if (this.sessions.length > 0) {
                this.newSessionNumber = this.sessions[0].session_number + 1;
              }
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
              if (this.campaignName === camp) this.skeleton = res;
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
      this.prepResult = null;
      this.journeyGraph = null;
      this.dmIdeas = '';
      this.sessionTextNotes = '';
      this.selectedFile = null;
      this.showRecapModal = false;
      this.editingSessionId = null;
      this.isGeneratingPrep = false;
      this.isProcessingSession = false;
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

  saveSkeleton(): void {
    if (!this.skeleton) return;
    this.plotService.updateSkeleton(this.campaignName, this.skeleton).subscribe({
      next: (res) => {
        this.skeleton = res;
        this.rollToast.showMessage('✅ SAVED', 'Campaign skeleton saved successfully.');
      },
      error: (err) => {
        console.error('Failed to save skeleton', err);
        this.rollToast.showMessage('⚠️ SAVE FAILED', 'Failed to save campaign skeleton.');
      }
    });
  }

  generateOutlines(): void {
    if (!this.skeleton) return;
    this.isGeneratingOutlines = true;

    // First save the current state, then generate
    this.plotService.updateSkeleton(this.campaignName, this.skeleton).subscribe({
      next: () => {
        this.plotService.generateOutlines(this.campaignName).subscribe({
          next: (res) => {
            this.skeleton = res;
            this.isGeneratingOutlines = false;
            this.rollToast.showMessage('✅ OUTLINES GENERATED', 'Session outlines generated successfully.');
          },
          error: (err) => {
            console.error('Failed to generate outlines', err);
            this.isGeneratingOutlines = false;
            this.rollToast.showMessage('⚠️ GENERATION FAILED', 'Failed to generate session outlines.');
          }
        });
      },
      error: (err) => {
        console.error('Failed to save before generating', err);
        this.isGeneratingOutlines = false;
        this.rollToast.showMessage('⚠️ SAVE FAILED', 'Failed to save skeleton before generating outlines.');
      }
    });
  }

  loadSessions(): void {
    if (!this.campaignName) return;
    this.sessionsLoad$.next(this.campaignName);
  }

  onFileSelected(event: any): void {
    const file: File = event.target.files[0];
    if (file) {
      this.selectedFile = file;
    }
  }

  uploadAudio(): void {
    if (!this.selectedFile) return;

    this.isProcessingSession = true;
    this.sessionService.uploadAudioSession(this.campaignName, this.newSessionNumber, this.selectedFile).subscribe({
      next: (res) => {
        this.isProcessingSession = false;
        this.selectedFile = null;
        this.loadSessions(); // Reload to see the new session
        this.rollToast.showMessage('🎙️ AUDIO PROCESSED', 'Audio session processed successfully.');
      },
      error: (err) => {
        console.error('Failed to upload audio', err);
        this.isProcessingSession = false;
        this.rollToast.showMessage('⚠️ PROCESS FAILED', 'Failed to process audio session.');
      }
    });
  }

  processTextSession(): void {
    if (!this.sessionTextNotes) return;

    this.isProcessingSession = true;
    this.sessionService.processTextSession(this.campaignName, this.newSessionNumber, this.sessionTextNotes).subscribe({
      next: (res) => {
        this.isProcessingSession = false;
        this.sessionTextNotes = '';
        this.loadSessions(); // Reload to see the new session
        this.rollToast.showMessage('📝 NOTES PROCESSED', 'Text notes processed successfully.');
      },
      error: (err) => {
        console.error('Failed to process text notes', err);
        this.isProcessingSession = false;
        this.rollToast.showMessage('⚠️ PROCESS FAILED', 'Failed to process text notes.');
      }
    });
  }

  generatePrep(): void {
    this.isGeneratingPrep = true;
    this.sessionService.generateSessionPrep(this.campaignName, this.dmIdeas).subscribe({
      next: (res) => {
        this.prepResult = res;
        this.isGeneratingPrep = false;
        this.rollToast.showMessage('✅ PREP READY', 'Session prep generated successfully.');
      },
      error: (err) => {
        console.error('Failed to generate prep', err);
        this.isGeneratingPrep = false;
        this.rollToast.showMessage('⚠️ PREP FAILED', 'Failed to generate session prep.');
      }
    });
  }

  generateJourney(): void {
    this.isGeneratingJourney = true;
    this.sessionService.generateJourneyGraph(this.campaignName).subscribe({
      next: (res) => {
        this.journeyGraph = res;
        this.isGeneratingJourney = false;
        this.rollToast.showMessage('🗺️ JOURNEY READY', 'Journey graph generated successfully.');
      },
      error: (err) => {
        console.error('Failed to generate journey', err);
        this.isGeneratingJourney = false;
        this.rollToast.showMessage('⚠️ JOURNEY FAILED', 'Failed to generate journey graph.');
      }
    });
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

    req$.subscribe({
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
    this.sessionService.deleteSession(camp, session.id).subscribe({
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
