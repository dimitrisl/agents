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
import { SessionLog } from '../../../../core/models/session.model';
import {
  CampaignQuest,
  ChronicleNote,
  ChronicleNoteCategory,
  ChronicleNoteCreateRequest,
  ChronicleNoteUpdateRequest,
  QuestStatus,
} from '../../../../core/models/chronicle.model';

export type PlayerChronicleSection = 'recaps' | 'quests' | 'lore' | 'notes';

@Component({
  selector: 'app-party-chronicle-panel',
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
  templateUrl: './party-chronicle-panel.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PartyChroniclePanelComponent implements OnChanges {
  @Input() campaignName = '';
  @Input() heroId: string | null = null;
  @Input() heroName = '';
  @Input() currentUserId = '';
  @Input() compactMobile = false;

  @Input() sessions: SessionLog[] = [];
  @Input() entities: CampaignEntity[] = [];
  @Input() resolvedEntityImages: Record<string, string> = {};
  @Input() quests: CampaignQuest[] = [];
  @Input() notes: ChronicleNote[] = [];
  @Input() loading = false;
  @Input() busyKeys: ReadonlySet<string> = new Set();
  @Input() saveSuccessSeq = 0;

  @Output() createNote = new EventEmitter<ChronicleNoteCreateRequest>();
  @Output() updateNote = new EventEmitter<{ noteId: string; payload: ChronicleNoteUpdateRequest }>();
  @Output() deleteNote = new EventEmitter<string>();

  activeSection: PlayerChronicleSection = 'recaps';
  questStatusFilter: 'all' | QuestStatus = 'all';
  loreTypeFilter = 'all';
  searchQuery = '';

  // Note composer modal state
  showNoteModal = false;
  editingNoteId: string | null = null;
  noteTitle = '';
  noteContent = '';
  noteCategory: ChronicleNoteCategory = 'note';

  private lastSaveSuccessSeq = 0;

  ngOnChanges(changes: SimpleChanges): void {
    if (
      (changes['campaignName'] && !changes['campaignName'].firstChange) ||
      (changes['heroId'] && !changes['heroId'].firstChange)
    ) {
      this.showNoteModal = false;
      this.editingNoteId = null;
      this.searchQuery = '';
      this.questStatusFilter = 'all';
      this.loreTypeFilter = 'all';
    }
    if (changes['saveSuccessSeq']) {
      if (changes['saveSuccessSeq'].firstChange) {
        this.lastSaveSuccessSeq = this.saveSuccessSeq;
      } else if (this.saveSuccessSeq !== this.lastSaveSuccessSeq) {
        this.lastSaveSuccessSeq = this.saveSuccessSeq;
        this.showNoteModal = false;
        this.editingNoteId = null;
      }
    }
  }

  isBusy(key: string): boolean {
    return this.busyKeys.has(key);
  }

  canManageNote(note: ChronicleNote): boolean {
    return !!this.currentUserId && note.author_user_id === this.currentUserId;
  }

  get activeQuestCount(): number {
    return this.quests.filter((q) => q.status === 'active').length;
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

  get filteredQuests(): CampaignQuest[] {
    const q = this.searchQuery.trim().toLowerCase();
    return this.quests.filter((quest) => {
      if (this.questStatusFilter !== 'all' && quest.status !== this.questStatusFilter) return false;
      if (!q) return true;
      return (
        quest.title.toLowerCase().includes(q) ||
        (quest.summary || '').toLowerCase().includes(q) ||
        (quest.giver || '').toLowerCase().includes(q) ||
        (quest.location || '').toLowerCase().includes(q)
      );
    });
  }

  get availableLoreTypes(): string[] {
    const set = new Set<string>();
    for (const e of this.entities) {
      if (e.type) set.add(e.type.toLowerCase());
    }
    return ['all', ...Array.from(set).sort()];
  }

  get filteredEntities(): CampaignEntity[] {
    const q = this.searchQuery.trim().toLowerCase();
    return this.entities.filter((e) => {
      if (this.loreTypeFilter !== 'all' && (e.type || '').toLowerCase() !== this.loreTypeFilter) {
        return false;
      }
      if (!q) return true;
      return (
        e.name.toLowerCase().includes(q) ||
        (e.content || '').toLowerCase().includes(q) ||
        (e.tags || []).some((t) => t.toLowerCase().includes(q))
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

  entityDisplayImage(ent: CampaignEntity): string | null {
    if (ent.id && this.resolvedEntityImages[ent.id]) {
      return this.resolvedEntityImages[ent.id];
    }
    const raw = (ent.image_url || '').trim();
    if (!raw || raw.includes('/assets/')) {
      return null;
    }
    return raw;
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

  openCreateNote(): void {
    this.editingNoteId = null;
    this.noteTitle = '';
    this.noteContent = '';
    this.noteCategory = 'note';
    this.showNoteModal = true;
  }

  openEditNote(note: ChronicleNote): void {
    if (!this.canManageNote(note)) return;
    this.editingNoteId = note.note_id;
    this.noteTitle = note.title;
    this.noteContent = note.content;
    this.noteCategory = note.category;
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
        },
      });
    } else {
      this.createNote.emit({
        title,
        content,
        category: this.noteCategory,
        author_char_id: this.heroId || null,
      });
    }
  }
}
