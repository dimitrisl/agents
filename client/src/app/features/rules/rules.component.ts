import { Component, DestroyRef, OnInit, effect } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { CharacterStateService } from '../../core/services/character-state.service';
import { CharacterSchema } from '../../core/models/character.model';
import { AdvisorChatMessage, AdvisorChatResponse } from '../../core/models/advisor-chat.model';
import {
  RulesValidationResponse,
  RulesValidationResult,
  normalizeRulesValidationResult,
} from '../../core/models/rules-validation.model';
import { formatClassSummary } from '../../core/rules';
import { RollToastService } from '../../core/services/roll-toast.service';
import { environment } from '../../../environments/environment';
import { isReportedGlobally } from '../../core/interceptors/error.interceptor';
import { finalize } from 'rxjs';
import { AdvisorChatPanelComponent } from './advisor-chat-panel/advisor-chat-panel.component';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeCardComponent,
  ForgeEmptyStateComponent,
  ForgeInputDirective,
  ForgePageComponent,
  ForgeSkeletonComponent,
  ForgeSpinnerComponent,
  ForgeTab,
  ForgeTabsComponent,
  ForgeMarkdownComponent,
} from '../../shared/ui';

const ADVISOR_STORAGE_KEY = 'phyrexian_forge_advisor_chat_v1';

@Component({
  selector: 'app-rules',
  standalone: true,
  imports: [
    ForgeMarkdownComponent,
    CommonModule,
    FormsModule,
    AdvisorChatPanelComponent,
    ForgeBadgeComponent,
    ForgeButtonDirective,
    ForgeCardComponent,
    ForgeEmptyStateComponent,
    ForgeInputDirective,
    ForgePageComponent,
    ForgeSkeletonComponent,
    ForgeSpinnerComponent,
    ForgeTabsComponent,
  ],
  templateUrl: './rules.component.html',
  styleUrl: './rules.component.css',
})
export class RulesComponent implements OnInit {
  activeTab: 'oracle' | 'advisor' | 'compare' | 'validate' = 'oracle';

  readonly rulesTabs: ForgeTab[] = [
    { id: 'oracle', label: '🔮 Rules Oracle' },
    { id: 'advisor', label: '💬 Build Advisor' },
    { id: 'compare', label: '⚖️ Edition Comparator' },
    { id: 'validate', label: '🛡️ Build Inspector' },
  ];

  oracleQuery = '';
  oracleAnswer = '';

  compareQuery = 'Paladin divine smite';
  compareAnswer = '';

  validationResult: RulesValidationResult | null = null;
  auditedTargetLabel = '';
  private validationReqSeq = 0;
  private lastActiveAuditCharId: string | null = null;

  // Build Advisor Chat state (persisted locally per character)
  advisorCharId = '';
  advisorIncludeParty = true;
  advisorDraft = '';
  advisorLoading = false;
  private advisorThreads: Record<string, AdvisorChatMessage[]> = {};

  // AI calls take seconds; these drive the button spinners and answer skeletons,
  // and stop a second click (or Enter) from firing a duplicate, billed request.
  oracleLoading = false;
  compareLoading = false;
  auditLoading = false;

  constructor(
    private http: HttpClient,
    public charState: CharacterStateService,
    private rollToast: RollToastService,
    private destroyRef: DestroyRef
  ) {
    effect(() => {
      const nextId = this.charState.activeCharacter()?.char_id ?? null;
      if (this.lastActiveAuditCharId !== null && nextId !== this.lastActiveAuditCharId) {
        this.validationReqSeq++;
        this.auditLoading = false;
        this.validationResult = null;
        this.auditedTargetLabel = '';
      }
      this.lastActiveAuditCharId = nextId;
    });
  }

  ngOnInit(): void {
    this.loadAdvisorThreads();
    const active = this.charState.activeCharacter();
    if (active?.char_id) {
      this.advisorCharId = active.char_id;
    }
    if (this.charState.characters().length === 0) {
      this.charState.loadCharacters();
    }
  }

  get selectedAdvisorCharacter(): CharacterSchema | null {
    if (!this.advisorCharId) return null;
    const fromList = this.charState
      .characters()
      .find((c) => c.char_id === this.advisorCharId);
    if (fromList) return fromList;
    const active = this.charState.activeCharacter();
    return active?.char_id === this.advisorCharId ? active : null;
  }

  get advisorMessages(): AdvisorChatMessage[] {
    const key = this.advisorCharId || '__general__';
    return this.advisorThreads[key] || [];
  }

  onAdvisorCharChange(charId: string): void {
    this.advisorCharId = charId || '';
  }

  onUseAdvisorPrompt(prompt: string): void {
    this.advisorDraft = prompt;
    this.sendAdvisorMessage();
  }

  clearAdvisorChat(): void {
    if (this.advisorLoading) return;
    const key = this.advisorCharId || '__general__';
    this.advisorThreads = { ...this.advisorThreads, [key]: [] };
    this.saveAdvisorThreads();
  }

  sendAdvisorMessage(): void {
    const content = this.advisorDraft.trim();
    if (!content || this.advisorLoading) return;

    const char = this.selectedAdvisorCharacter;
    const threadKey = char?.char_id || '__general__';
    const previous = this.advisorThreads[threadKey] || [];
    const userMsg: AdvisorChatMessage = { role: 'user', content };
    const updated = [...previous, userMsg].slice(-20);

    this.advisorThreads = { ...this.advisorThreads, [threadKey]: updated };
    this.advisorDraft = '';
    this.advisorLoading = true;

    const payloadMessages = updated
      .slice(-12)
      .map((m) => ({ role: m.role, content: m.content }));

    this.http
      .post<AdvisorChatResponse>(`${environment.apiBaseUrl}/rules/advisor-chat`, {
        char_id: char?.char_id || null,
        include_party: Boolean(char?.active_campaign && this.advisorIncludeParty),
        edition: char?.dnd_edition || this.charState.dndEdition(),
        messages: payloadMessages,
      })
      .pipe(finalize(() => (this.advisorLoading = false)))
      .subscribe({
        next: (res) => {
          const assistantMsg: AdvisorChatMessage = {
            role: 'assistant',
            content: res.reply_markdown,
            partyAllies: res.party_allies || [],
            partyIncluded: Boolean(res.party_included),
            editionUsed: res.edition_used,
          };
          const current = this.advisorThreads[threadKey] || updated;
          this.advisorThreads = {
            ...this.advisorThreads,
            [threadKey]: [...current, assistantMsg].slice(-20),
          };
          this.saveAdvisorThreads();
        },
        error: (err) => {
          // Restore previous thread and draft so the user can retry cleanly
          this.advisorThreads = { ...this.advisorThreads, [threadKey]: previous };
          this.advisorDraft = content;
          this.reportFailure(
            '💬 ADVISOR UNAVAILABLE',
            'The Build Advisor could not respond. Try again.',
            err
          );
        },
      });
  }

  private loadAdvisorThreads(): void {
    try {
      const raw = localStorage.getItem(ADVISOR_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          this.advisorThreads = parsed;
        }
      }
    } catch {
      this.advisorThreads = {};
    }
  }

  private saveAdvisorThreads(): void {
    try {
      localStorage.setItem(ADVISOR_STORAGE_KEY, JSON.stringify(this.advisorThreads));
    } catch {
      // Ignore storage quota errors gracefully
    }
  }

  // --- Reference side panel (presentation only, derived from existing state) ---

  get is2024(): boolean {
    return this.charState.dndEdition().includes('2024');
  }

  get editionShort(): string {
    return this.is2024 ? '2024' : '2014';
  }

  get auditTargetLabel(): string {
    const char = this.charState.activeCharacter();
    if (!char) return 'No hero selected';
    return `${char.char_name} · ${formatClassSummary(char, 'long')}`;
  }

  searchOracle() {
    if (!this.oracleQuery || this.oracleLoading) return;
    this.oracleLoading = true;
    this.http.post<any>(`${environment.apiBaseUrl}/rules/query`, {
      query: this.oracleQuery,
      edition: this.charState.dndEdition()
    }).pipe(finalize(() => (this.oracleLoading = false))).subscribe({
      next: (res) => {
        this.oracleAnswer = res.answer_markdown;
        this.rollToast.showMessage('🔮 ORACLE SEARCH COMPLETE', `Retrieved rules for "${this.oracleQuery}".`);
      },
      error: (err) => this.reportFailure('🔮 ORACLE UNAVAILABLE', 'The Oracle could not answer. Try again.', err),
    });
  }

  compareEditions() {
    if (!this.compareQuery || this.compareLoading) return;
    this.compareLoading = true;
    this.http.post<any>(`${environment.apiBaseUrl}/rules/compare`, {
      query: this.compareQuery
    }).pipe(finalize(() => (this.compareLoading = false))).subscribe({
      next: (res) => {
        this.compareAnswer = res.comparison_markdown;
        this.rollToast.showMessage('⚖️ EDITION COMPARISON', `Compared 2014 vs 2024 rules for "${this.compareQuery}".`);
      },
      error: (err) => this.reportFailure('⚖️ COMPARISON FAILED', 'Could not compare the editions. Try again.', err),
    });
  }

  validateActiveHero() {
    const char = this.charState.activeCharacter();
    if (!char || this.auditLoading) return;
    const targetCharId = char.char_id;
    const reqSeq = ++this.validationReqSeq;
    this.auditLoading = true;
    this.validationResult = null;
    this.auditedTargetLabel = '';
    const targetLabel = this.auditTargetLabel;
    this.http
      .post<RulesValidationResponse>(`${environment.apiBaseUrl}/rules/validate`, {
        character: char,
      })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          if (reqSeq === this.validationReqSeq) {
            this.auditLoading = false;
          }
        })
      )
      .subscribe({
        next: (res) => {
          if (
            reqSeq !== this.validationReqSeq ||
            this.charState.activeCharacter()?.char_id !== targetCharId
          ) {
            return;
          }
          const normalized = normalizeRulesValidationResult(res?.validation_result);
          this.validationResult = normalized;
          this.auditedTargetLabel = targetLabel;
          const statusText = normalized.is_valid
            ? 'PASSED'
            : normalized.issues.length > 0
              ? `DISCREPANCIES DETECTED (${normalized.issues.length})`
              : 'DISCREPANCIES DETECTED';
          this.rollToast.showMessage(
            '🛡️ BUILD AUDIT COMPLETE',
            `Audit status for ${char.char_name}: ${statusText}`
          );
        },
        error: (err) => {
          if (
            reqSeq !== this.validationReqSeq ||
            this.charState.activeCharacter()?.char_id !== targetCharId
          ) {
            return;
          }
          this.reportFailure(
            '🛡️ AUDIT FAILED',
            `Could not audit ${char.char_name}. Try again.`,
            err
          );
        },
      });
  }

  private reportFailure(title: string, fallback: string, err: any) {
    // Offline / rate limit / server errors were already announced by the interceptor.
    if (isReportedGlobally(err)) return;
    this.rollToast.showMessage(title, err?.error?.detail || fallback);
  }
}
