import {
  ChangeDetectionStrategy,
  Component,
  EventEmitter,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeEmptyStateComponent,
  ForgeIconComponent,
  ForgeInputDirective,
  ForgeMarkdownComponent,
  ForgeModalComponent,
  ForgeSelectDirective,
  ForgeSkeletonComponent,
  ForgeTextareaDirective,
} from '../../../../shared/ui';
import { CampaignEntity } from '../../../../core/models/campaign-entity.model';
import { SessionCreateRequest, SessionLog, SessionUpdateRequest } from '../../../../core/models/session.model';
import {
  CampaignQuest,
  ChronicleNote,
  ChronicleNoteCategory,
  ChronicleNoteCreateRequest,
  ChronicleNoteUpdateRequest,
  QuestCreateRequest,
  QuestObjective,
  QuestStatus,
  QuestUpdateRequest,
} from '../../../../core/models/chronicle.model';

export type DmChronicleSection = 'quests' | 'recaps' | 'lore' | 'notes';

@Component({
  selector: 'app-dm-chronicle-panel',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ForgeBadgeComponent,
    ForgeButtonDirective,
    ForgeEmptyStateComponent,
    ForgeIconComponent,
    ForgeInputDirective,
    ForgeMarkdownComponent,
    ForgeModalComponent,
    ForgeSelectDirective,
    ForgeSkeletonComponent,
    ForgeTextareaDirective,
  ],
  templateUrl: './dm-chronicle-panel.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DmChroniclePanelComponent implements OnChanges {
  @Input() campaignName = '';
  @Input() sessions: SessionLog[] = [];
  @Input() entities: CampaignEntity[] = [];
  @Input() quests: CampaignQuest[] = [];
  @Input() notes: ChronicleNote[] = [];
  @Input() loading = false;
  @Input() busyKeys: ReadonlySet<string> = new Set();
  @Input() saveSuccessSeq = 0;

  @Output() createQuest = new EventEmitter<QuestCreateRequest>();
  @Output() updateQuest = new EventEmitter<{ questId: string; payload: QuestUpdateRequest }>();
  @Output() deleteQuest = new EventEmitter<string>();

  @Output() createSession = new EventEmitter<SessionCreateRequest>();
  @Output() updateSession = new EventEmitter<{ sessionId: string; payload: SessionUpdateRequest }>();
  @Output() deleteSession = new EventEmitter<string>();

  @Output() toggleEntityReveal = new EventEmitter<{ entityId: string; isRevealed: boolean }>();

  @Output() createNote = new EventEmitter<ChronicleNoteCreateRequest>();
  @Output() updateNote = new EventEmitter<{ noteId: string; payload: ChronicleNoteUpdateRequest }>();
  @Output() deleteNote = new EventEmitter<string>();

  activeSection: DmChronicleSection = 'quests';
  questStatusFilter: 'all' | QuestStatus = 'all';
  loreFilter: 'all' | 'revealed' | 'hidden' = 'all';
  searchQuery = '';

  // Quest modal state
  showQuestModal = false;
  editingQuestId: string | null = null;
  questTitle = '';
  questStatus: QuestStatus = 'active';
  questGiver = '';
  questLocation = '';
  questSummary = '';
  questDmNotes = '';
  questIsRevealed = true;
  questObjectives: QuestObjective[] = [];
  draftObjectiveText = '';

  // Session recap modal state
  showSessionModal = false;
  editingSessionId: string | null = null;
  sessionNumber = 1;
  sessionTitle = '';
  sessionInGameDate = '';
  sessionSummary = '';
  sessionHighlightsText = '';
  sessionIsRevealed = false;

  // Note modal state
  showNoteModal = false;
  editingNoteId: string | null = null;
  noteTitle = '';
  noteContent = '';
  noteCategory: ChronicleNoteCategory = 'note';
  notePinned = false;

  private lastSaveSuccessSeq = 0;

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['campaignName'] && !changes['campaignName'].firstChange) {
      this.closeAllModals();
      this.searchQuery = '';
      this.questStatusFilter = 'all';
      this.loreFilter = 'all';
    }
    if (changes['saveSuccessSeq']) {
      if (changes['saveSuccessSeq'].firstChange) {
        this.lastSaveSuccessSeq = this.saveSuccessSeq;
      } else if (this.saveSuccessSeq !== this.lastSaveSuccessSeq) {
        this.lastSaveSuccessSeq = this.saveSuccessSeq;
        this.closeAllModals();
      }
    }
  }

  isBusy(key: string): boolean {
    return this.busyKeys.has(key);
  }

  get revealedSessionCount(): number {
    return this.sessions.filter((s) => s.is_revealed).length;
  }

  get revealedEntityCount(): number {
    return this.entities.filter((e) => e.is_revealed).length;
  }

  get activeQuestCount(): number {
    return this.quests.filter((q) => q.status === 'active').length;
  }

  get filteredQuests(): CampaignQuest[] {
    const q = this.searchQuery.trim().toLowerCase();
    return this.quests.filter((quest) => {
      if (this.questStatusFilter !== 'all' && quest.status !== this.questStatusFilter) {
        return false;
      }
      if (!q) return true;
      return (
        quest.title.toLowerCase().includes(q) ||
        (quest.summary || '').toLowerCase().includes(q) ||
        (quest.giver || '').toLowerCase().includes(q) ||
        (quest.location || '').toLowerCase().includes(q)
      );
    });
  }

  get filteredSessions(): SessionLog[] {
    const q = this.searchQuery.trim().toLowerCase();
    if (!q) return this.sessions;
    return this.sessions.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        (s.summary || '').toLowerCase().includes(q) ||
        (s.in_game_date || '').toLowerCase().includes(q)
    );
  }

  get filteredEntities(): CampaignEntity[] {
    const q = this.searchQuery.trim().toLowerCase();
    return this.entities.filter((e) => {
      if (this.loreFilter === 'revealed' && !e.is_revealed) return false;
      if (this.loreFilter === 'hidden' && e.is_revealed) return false;
      if (!q) return true;
      return (
        e.name.toLowerCase().includes(q) ||
        (e.type || '').toLowerCase().includes(q) ||
        (e.content || '').toLowerCase().includes(q)
      );
    });
  }

  get filteredNotes(): ChronicleNote[] {
    const q = this.searchQuery.trim().toLowerCase();
    if (!q) return this.notes;
    return this.notes.filter(
      (n) =>
        n.title.toLowerCase().includes(q) ||
        n.content.toLowerCase().includes(q) ||
        (n.author_char_name || n.author_username || '').toLowerCase().includes(q)
    );
  }

  questStatusTone(status: QuestStatus): 'accent' | 'success' | 'danger' | 'muted' {
    if (status === 'active') return 'accent';
    if (status === 'completed') return 'success';
    return 'danger';
  }

  noteCategoryLabel(cat: ChronicleNoteCategory): string {
    switch (cat) {
      case 'theory':
        return 'Theory';
      case 'lead':
        return 'Lead';
      case 'quote':
        return 'Quote';
      default:
        return 'Note';
    }
  }

  // ---- Quest Modal ----
  openCreateQuest(): void {
    this.editingQuestId = null;
    this.questTitle = '';
    this.questStatus = 'active';
    this.questGiver = '';
    this.questLocation = '';
    this.questSummary = '';
    this.questDmNotes = '';
    this.questIsRevealed = true;
    this.questObjectives = [];
    this.draftObjectiveText = '';
    this.showQuestModal = true;
  }

  openEditQuest(quest: CampaignQuest): void {
    this.editingQuestId = quest.quest_id;
    this.questTitle = quest.title;
    this.questStatus = quest.status;
    this.questGiver = quest.giver || '';
    this.questLocation = quest.location || '';
    this.questSummary = quest.summary || '';
    this.questDmNotes = quest.dm_notes || '';
    this.questIsRevealed = !!quest.is_revealed;
    this.questObjectives = (quest.objectives || []).map((o) => ({ ...o }));
    this.draftObjectiveText = '';
    this.showQuestModal = true;
  }

  addDraftObjective(): void {
    const text = this.draftObjectiveText.trim();
    if (!text) return;
    this.questObjectives = [
      ...this.questObjectives,
      { id: `obj-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, text, completed: false },
    ];
    this.draftObjectiveText = '';
  }

  removeObjective(index: number): void {
    this.questObjectives = this.questObjectives.filter((_, i) => i !== index);
  }

  toggleDraftObjective(index: number): void {
    this.questObjectives = this.questObjectives.map((obj, i) =>
      i === index ? { ...obj, completed: !obj.completed } : obj
    );
  }

  submitQuest(): void {
    const title = this.questTitle.trim();
    if (!title) return;
    if (this.draftObjectiveText.trim()) {
      this.addDraftObjective();
    }
    const payload: QuestCreateRequest = {
      title,
      status: this.questStatus,
      summary: this.questSummary.trim(),
      giver: this.questGiver.trim() || null,
      location: this.questLocation.trim() || null,
      objectives: this.questObjectives,
      is_revealed: this.questIsRevealed,
      dm_notes: this.questDmNotes.trim() || null,
    };
    if (this.editingQuestId) {
      this.updateQuest.emit({ questId: this.editingQuestId, payload });
    } else {
      this.createQuest.emit(payload);
    }
  }

  onToggleQuestObjective(quest: CampaignQuest, objectiveId: string): void {
    const updated = (quest.objectives || []).map((o) =>
      o.id === objectiveId ? { ...o, completed: !o.completed } : o
    );
    this.updateQuest.emit({ questId: quest.quest_id, payload: { objectives: updated } });
  }

  onToggleQuestReveal(quest: CampaignQuest): void {
    this.updateQuest.emit({
      questId: quest.quest_id,
      payload: { is_revealed: !quest.is_revealed },
    });
  }

  onQuickQuestStatus(quest: CampaignQuest, status: QuestStatus): void {
    if (quest.status === status) return;
    this.updateQuest.emit({ questId: quest.quest_id, payload: { status } });
  }

  // ---- Session Recap Modal ----
  openCreateSession(): void {
    this.editingSessionId = null;
    const maxNum = this.sessions.reduce((acc, s) => Math.max(acc, s.session_number || 0), 0);
    this.sessionNumber = maxNum + 1;
    this.sessionTitle = '';
    this.sessionInGameDate = '';
    this.sessionSummary = '';
    this.sessionHighlightsText = '';
    this.sessionIsRevealed = true;
    this.showSessionModal = true;
  }

  openEditSession(session: SessionLog): void {
    if (!session.id) return;
    this.editingSessionId = session.id;
    this.sessionNumber = session.session_number;
    this.sessionTitle = session.title;
    this.sessionInGameDate = session.in_game_date || '';
    this.sessionSummary = session.summary || '';
    this.sessionHighlightsText = (session.highlights || []).join('\n');
    this.sessionIsRevealed = !!session.is_revealed;
    this.showSessionModal = true;
  }

  submitSession(): void {
    const title = this.sessionTitle.trim();
    if (!title) return;
    const highlights = this.sessionHighlightsText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const payload: SessionCreateRequest = {
      session_number: Math.max(1, Math.floor(Number(this.sessionNumber) || 1)),
      title,
      summary: this.sessionSummary.trim(),
      highlights,
      in_game_date: this.sessionInGameDate.trim() || null,
      is_revealed: this.sessionIsRevealed,
    };
    if (this.editingSessionId) {
      this.updateSession.emit({ sessionId: this.editingSessionId, payload });
    } else {
      this.createSession.emit(payload);
    }
  }

  onToggleSessionReveal(session: SessionLog): void {
    if (!session.id) return;
    this.updateSession.emit({
      sessionId: session.id,
      payload: { is_revealed: !session.is_revealed },
    });
  }

  // ---- Note Modal ----
  openCreateNote(): void {
    this.editingNoteId = null;
    this.noteTitle = '';
    this.noteContent = '';
    this.noteCategory = 'note';
    this.notePinned = false;
    this.showNoteModal = true;
  }

  openEditNote(note: ChronicleNote): void {
    this.editingNoteId = note.note_id;
    this.noteTitle = note.title;
    this.noteContent = note.content;
    this.noteCategory = note.category;
    this.notePinned = !!note.pinned;
    this.showNoteModal = true;
  }

  submitNote(): void {
    const title = this.noteTitle.trim();
    const content = this.noteContent.trim();
    if (!title || !content) return;
    if (this.editingNoteId) {
      this.updateNote.emit({
        noteId: this.editingNoteId,
        payload: {
          title,
          content,
          category: this.noteCategory,
          pinned: this.notePinned,
        },
      });
    } else {
      this.createNote.emit({
        title,
        content,
        category: this.noteCategory,
        pinned: this.notePinned,
      });
    }
  }

  onToggleNotePin(note: ChronicleNote): void {
    this.updateNote.emit({
      noteId: note.note_id,
      payload: { pinned: !note.pinned },
    });
  }

  private closeAllModals(): void {
    this.showQuestModal = false;
    this.showSessionModal = false;
    this.showNoteModal = false;
  }
}
