import { Injectable, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, tap } from 'rxjs';
import { environment } from '../../../environments/environment';
import { CampaignEntity } from '../models/campaign-entity.model';
import { SessionLog, SessionCreateRequest, SessionUpdateRequest } from '../models/session.model';
import {
  CampaignQuest,
  ChronicleNote,
  ChronicleNoteCreateRequest,
  ChronicleNoteUpdateRequest,
  QuestCreateRequest,
  QuestUpdateRequest,
} from '../models/chronicle.model';

@Injectable({ providedIn: 'root' })
export class ChronicleService {
  readonly activeCampaign = signal<string | null>(null);

  readonly sessions = signal<SessionLog[]>([]);
  readonly entities = signal<CampaignEntity[]>([]);
  readonly quests = signal<CampaignQuest[]>([]);
  readonly notes = signal<ChronicleNote[]>([]);

  readonly sessionsLoading = signal<boolean>(false);
  readonly entitiesLoading = signal<boolean>(false);
  readonly questsLoading = signal<boolean>(false);
  readonly notesLoading = signal<boolean>(false);

  private sessionsReqSeq = 0;
  private entitiesReqSeq = 0;
  private questsReqSeq = 0;
  private notesReqSeq = 0;

  constructor(private http: HttpClient) {}

  private campaignUrl(campaignName: string, suffix: string): string {
    return `${environment.apiBaseUrl}/campaigns/${encodeURIComponent(campaignName)}${suffix}`;
  }

  reset(campaignName: string | null = null): void {
    this.sessionsReqSeq++;
    this.entitiesReqSeq++;
    this.questsReqSeq++;
    this.notesReqSeq++;
    this.activeCampaign.set(campaignName);
    this.sessions.set([]);
    this.entities.set([]);
    this.quests.set([]);
    this.notes.set([]);
    this.sessionsLoading.set(false);
    this.entitiesLoading.set(false);
    this.questsLoading.set(false);
    this.notesLoading.set(false);
  }

  // ==========================================
  // Sessions
  // ==========================================
  loadSessions(campaignName: string): Observable<SessionLog[]> {
    const reqSeq = ++this.sessionsReqSeq;
    this.activeCampaign.set(campaignName);
    this.sessionsLoading.set(true);
    return this.http.get<SessionLog[]>(this.campaignUrl(campaignName, '/sessions')).pipe(
      tap({
        next: (list) => {
          if (reqSeq !== this.sessionsReqSeq) return;
          this.sessions.set(Array.isArray(list) ? list : []);
          this.sessionsLoading.set(false);
        },
        error: () => {
          if (reqSeq === this.sessionsReqSeq) this.sessionsLoading.set(false);
        },
      })
    );
  }

  createSession(campaignName: string, payload: SessionCreateRequest): Observable<SessionLog> {
    return this.http.post<SessionLog>(this.campaignUrl(campaignName, '/sessions'), payload).pipe(
      tap((created) => {
        if (this.activeCampaign() !== campaignName) return;
        this.sessions.update((list) => {
          const without = list.filter((s) => s.id !== created.id);
          return [created, ...without].sort((a, b) => b.session_number - a.session_number);
        });
      })
    );
  }

  updateSession(
    campaignName: string,
    sessionId: string,
    payload: SessionUpdateRequest
  ): Observable<SessionLog> {
    return this.http
      .patch<SessionLog>(
        this.campaignUrl(campaignName, `/sessions/${encodeURIComponent(sessionId)}`),
        payload
      )
      .pipe(
        tap((updated) => {
          if (this.activeCampaign() !== campaignName) return;
          this.sessions.update((list) =>
            list
              .map((s) => (s.id === updated.id ? updated : s))
              .sort((a, b) => b.session_number - a.session_number)
          );
        })
      );
  }

  deleteSession(campaignName: string, sessionId: string): Observable<{ success: boolean; message: string }> {
    return this.http
      .delete<{ success: boolean; message: string }>(
        this.campaignUrl(campaignName, `/sessions/${encodeURIComponent(sessionId)}`)
      )
      .pipe(
        tap(() => {
          if (this.activeCampaign() !== campaignName) return;
          this.sessions.update((list) => list.filter((s) => s.id !== sessionId));
        })
      );
  }

  // ==========================================
  // Revealed Lore Entities
  // ==========================================
  loadEntities(campaignName: string): Observable<CampaignEntity[]> {
    const reqSeq = ++this.entitiesReqSeq;
    this.activeCampaign.set(campaignName);
    this.entitiesLoading.set(true);
    return this.http.get<CampaignEntity[]>(this.campaignUrl(campaignName, '/entities')).pipe(
      tap({
        next: (list) => {
          if (reqSeq !== this.entitiesReqSeq) return;
          this.entities.set(Array.isArray(list) ? list : []);
          this.entitiesLoading.set(false);
        },
        error: () => {
          if (reqSeq === this.entitiesReqSeq) this.entitiesLoading.set(false);
        },
      })
    );
  }

  toggleEntityReveal(
    campaignName: string,
    entityId: string,
    isRevealed: boolean
  ): Observable<CampaignEntity> {
    return this.http
      .patch<CampaignEntity>(
        this.campaignUrl(campaignName, `/chronicle/entities/${encodeURIComponent(entityId)}/reveal`),
        { is_revealed: isRevealed }
      )
      .pipe(
        tap((updated) => {
          if (this.activeCampaign() !== campaignName) return;
          this.entities.update((list) =>
            list.map((e) => (e.id === updated.id ? updated : e))
          );
        })
      );
  }

  // ==========================================
  // Quests
  // ==========================================
  loadQuests(campaignName: string): Observable<CampaignQuest[]> {
    const reqSeq = ++this.questsReqSeq;
    this.activeCampaign.set(campaignName);
    this.questsLoading.set(true);
    return this.http.get<CampaignQuest[]>(this.campaignUrl(campaignName, '/chronicle/quests')).pipe(
      tap({
        next: (list) => {
          if (reqSeq !== this.questsReqSeq) return;
          this.quests.set(Array.isArray(list) ? list : []);
          this.questsLoading.set(false);
        },
        error: () => {
          if (reqSeq === this.questsReqSeq) this.questsLoading.set(false);
        },
      })
    );
  }

  createQuest(campaignName: string, payload: QuestCreateRequest): Observable<CampaignQuest> {
    return this.http
      .post<CampaignQuest>(this.campaignUrl(campaignName, '/chronicle/quests'), payload)
      .pipe(
        tap((created) => {
          if (this.activeCampaign() !== campaignName) return;
          this.quests.update((list) => [created, ...list.filter((q) => q.quest_id !== created.quest_id)]);
        })
      );
  }

  updateQuest(
    campaignName: string,
    questId: string,
    payload: QuestUpdateRequest
  ): Observable<CampaignQuest> {
    return this.http
      .patch<CampaignQuest>(
        this.campaignUrl(campaignName, `/chronicle/quests/${encodeURIComponent(questId)}`),
        payload
      )
      .pipe(
        tap((updated) => {
          if (this.activeCampaign() !== campaignName) return;
          this.quests.update((list) =>
            list.map((q) => (q.quest_id === updated.quest_id ? updated : q))
          );
        })
      );
  }

  deleteQuest(campaignName: string, questId: string): Observable<{ success: boolean; message: string }> {
    return this.http
      .delete<{ success: boolean; message: string }>(
        this.campaignUrl(campaignName, `/chronicle/quests/${encodeURIComponent(questId)}`)
      )
      .pipe(
        tap(() => {
          if (this.activeCampaign() !== campaignName) return;
          this.quests.update((list) => list.filter((q) => q.quest_id !== questId));
        })
      );
  }

  // ==========================================
  // Shared Party Notes
  // ==========================================
  loadNotes(campaignName: string): Observable<ChronicleNote[]> {
    const reqSeq = ++this.notesReqSeq;
    this.activeCampaign.set(campaignName);
    this.notesLoading.set(true);
    return this.http.get<ChronicleNote[]>(this.campaignUrl(campaignName, '/chronicle/notes')).pipe(
      tap({
        next: (list) => {
          if (reqSeq !== this.notesReqSeq) return;
          this.notes.set(Array.isArray(list) ? list : []);
          this.notesLoading.set(false);
        },
        error: () => {
          if (reqSeq === this.notesReqSeq) this.notesLoading.set(false);
        },
      })
    );
  }

  createNote(campaignName: string, payload: ChronicleNoteCreateRequest): Observable<ChronicleNote> {
    return this.http
      .post<ChronicleNote>(this.campaignUrl(campaignName, '/chronicle/notes'), payload)
      .pipe(
        tap((created) => {
          if (this.activeCampaign() !== campaignName) return;
          this.notes.update((list) => this.sortNotes([created, ...list.filter((n) => n.note_id !== created.note_id)]));
        })
      );
  }

  updateNote(
    campaignName: string,
    noteId: string,
    payload: ChronicleNoteUpdateRequest
  ): Observable<ChronicleNote> {
    return this.http
      .patch<ChronicleNote>(
        this.campaignUrl(campaignName, `/chronicle/notes/${encodeURIComponent(noteId)}`),
        payload
      )
      .pipe(
        tap((updated) => {
          if (this.activeCampaign() !== campaignName) return;
          this.notes.update((list) =>
            this.sortNotes(list.map((n) => (n.note_id === updated.note_id ? updated : n)))
          );
        })
      );
  }

  deleteNote(campaignName: string, noteId: string): Observable<{ success: boolean; message: string }> {
    return this.http
      .delete<{ success: boolean; message: string }>(
        this.campaignUrl(campaignName, `/chronicle/notes/${encodeURIComponent(noteId)}`)
      )
      .pipe(
        tap(() => {
          if (this.activeCampaign() !== campaignName) return;
          this.notes.update((list) => list.filter((n) => n.note_id !== noteId));
        })
      );
  }

  private sortNotes(notes: ChronicleNote[]): ChronicleNote[] {
    return [...notes].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      const ta = a.created_at ? Date.parse(a.created_at) : 0;
      const tb = b.created_at ? Date.parse(b.created_at) : 0;
      return tb - ta;
    });
  }
}
