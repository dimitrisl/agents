import { HttpClient } from '@angular/common/http';
import { DestroyRef, Injectable, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  EncounterDifficulty,
  EncounterResponse,
  NpcResponse,
} from '../../../core/models/dm-tools.model';
import type { PartyMember } from '../../../core/models/party.model';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { environment } from '../../../../environments/environment';
import { copyTextWithFallback } from './dm-workspace.utils';

@Injectable()
export class DmGeneratorsService {
  private readonly destroyRef = inject(DestroyRef);
  private readonly http = inject(HttpClient);
  private readonly rollToast = inject(RollToastService);

  avgLevelOverride: number | null = null;
  location = 'Crypt';
  encounterDifficulty: EncounterDifficulty = 'Medium';
  encounterResult: EncounterResponse | null = null;
  isGeneratingEncounter = false;

  npcConcept = 'Shady underworld broker';
  npcResult = '';
  isGeneratingNpc = false;

  riddleTheme = '';
  riddleResult = '';
  isGeneratingRiddle = false;

  private generationEpoch = 0;

  reset(): void {
    this.generationEpoch += 1;
    this.avgLevelOverride = null;
    this.riddleResult = '';
    this.riddleTheme = '';
    this.encounterResult = null;
    this.npcResult = '';
    this.isGeneratingEncounter = false;
    this.isGeneratingNpc = false;
    this.isGeneratingRiddle = false;
  }

  generateEncounter(partyMembers: PartyMember[], avgLevel: number, activeEdition: string): void {
    if (partyMembers.length === 0) {
      this.rollToast.showMessage(
        '⚠️ NO PARTY',
        'Add at least one hero to the roster — an encounter cannot be balanced for an empty table.'
      );
      return;
    }
    const epoch = this.generationEpoch;
    this.isGeneratingEncounter = true;
    this.http
      .post<EncounterResponse>(`${environment.apiBaseUrl}/dm/encounter`, {
        party_size: partyMembers.length,
        avg_level: avgLevel,
        location: this.location,
        edition: activeEdition,
        difficulty: this.encounterDifficulty,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (epoch !== this.generationEpoch) return;
          this.encounterResult = res;
          this.isGeneratingEncounter = false;
        },
        error: () => {
          if (epoch !== this.generationEpoch) return;
          this.isGeneratingEncounter = false;
        },
      });
  }

  generateNpc(activeEdition: string): void {
    const epoch = this.generationEpoch;
    this.isGeneratingNpc = true;
    this.http
      .post<NpcResponse>(`${environment.apiBaseUrl}/dm/npc`, {
        npc_concept: this.npcConcept,
        edition: activeEdition,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (epoch !== this.generationEpoch) return;
          this.npcResult = res.npc_markdown;
          this.isGeneratingNpc = false;
        },
        error: () => {
          if (epoch !== this.generationEpoch) return;
          this.isGeneratingNpc = false;
        },
      });
  }

  generateRiddle(activeEdition: string): void {
    const epoch = this.generationEpoch;
    this.isGeneratingRiddle = true;
    this.http
      .post<any>(`${environment.apiBaseUrl}/dm/riddle`, {
        location: this.riddleTheme,
        edition: activeEdition,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (epoch !== this.generationEpoch) return;
          this.riddleResult = res.riddle_markdown;
          this.isGeneratingRiddle = false;
        },
        error: () => {
          if (epoch !== this.generationEpoch) return;
          this.isGeneratingRiddle = false;
        },
      });
  }

  copyRiddleToClipboard(): void {
    if (!this.riddleResult) return;
    copyTextWithFallback(
      this.riddleResult,
      () => this.rollToast.showMessage('📋 COPIED', 'Riddle markdown copied to clipboard.'),
      () => this.rollToast.showMessage('⚠️ COPY FAILED', 'Could not copy riddle markdown to clipboard.')
    );
  }

  buildPinnedRiddleMarkdown(): string | null {
    if (!this.riddleResult) return null;
    const title = this.riddleTheme.trim()
      ? `Riddle / Trap: ${this.riddleTheme.trim()}`
      : 'Generated Riddle / Trap';
    return `\n\n### 🧩 ${title}\n\n${this.riddleResult}`;
  }
}
