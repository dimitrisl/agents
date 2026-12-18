import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, signal } from '@angular/core';
import { Observable, catchError, finalize, tap, throwError } from 'rxjs';
import { environment } from '../../../environments/environment';
import {
  CharacterSchema,
  Companion,
  CompanionCatalogResponse,
  OfficialSidekickDoc,
} from '../models/character.model';
import { abilityModifierOf, classLevelFor, is2024Edition } from '../rules/ability';

export type CompanionCreatePayload = Partial<Companion> & {
  name: string;
  kind?: Companion['kind'];
  char_id?: string | null;
  campaign_name?: string | null;
};

export type CompanionUpdatePayload = Partial<Companion> & {
  expected_version?: number | null;
};

@Injectable({
  providedIn: 'root',
})
export class CompanionService {
  private readonly baseUrl = `${environment.apiBaseUrl}/companions`;

  readonly sidekickCatalog = signal<OfficialSidekickDoc[]>([]);
  readonly companionTemplates = signal<Companion[]>([]);
  readonly catalogLoading = signal<boolean>(false);
  readonly error = signal<string | null>(null);

  constructor(private http: HttpClient) {}

  fetchCatalog(
    char?: CharacterSchema | null,
    explicitEdition?: string | null
  ): Observable<CompanionCatalogResponse> {
    const edition =
      explicitEdition || (char && is2024Edition(char) ? '2024 Revision (5.5e)' : '2014 Edition');
    let params = new HttpParams().set('edition', edition);

    if (char) {
      const charClass = char.char_class || '';
      const subclass = char.subclass || '';
      const rangerLvl = classLevelFor(char, 'ranger');
      const artLvl = classLevelFor(char, 'artificer');
      const palLvl = classLevelFor(char, 'paladin');
      const effClass =
        rangerLvl > 0
          ? 'Ranger'
          : artLvl > 0
            ? 'Artificer'
            : palLvl > 0
              ? 'Paladin'
              : charClass;
      const effSub =
        char.classes?.find((c) => (c.class_name || '').toLowerCase() === effClass.toLowerCase())
          ?.subclass || subclass;

      const effLevel =
        rangerLvl > 0
          ? rangerLvl
          : artLvl > 0
            ? artLvl
            : palLvl > 0
              ? palLvl
              : char.char_level || 1;

      params = params
        .set('char_class', effClass)
        .set('subclass', effSub)
        .set('char_level', String(effLevel))
        .set('wis', String(char.stats?.WIS ?? 10))
        .set('intel', String(char.stats?.INT ?? 10))
        .set('cha', String(char.stats?.CHA ?? 10));
    }

    this.catalogLoading.set(true);
    this.error.set(null);

    return this.http.get<CompanionCatalogResponse>(`${this.baseUrl}/catalog`, { params }).pipe(
      tap((res) => {
        this.sidekickCatalog.set(res.official_sidekicks || []);
        this.companionTemplates.set(res.companion_templates || []);
      }),
      catchError((err) => {
        this.error.set('Failed to load Sidekick & Companion catalog from MongoDB.');
        return throwError(() => err);
      }),
      finalize(() => this.catalogLoading.set(false))
    );
  }

  listCompanions(filters: {
    char_id?: string;
    campaign_name?: string;
    kind?: string;
  } = {}): Observable<Companion[]> {
    let params = new HttpParams();
    if (filters.char_id) params = params.set('char_id', filters.char_id);
    if (filters.campaign_name) params = params.set('campaign_name', filters.campaign_name);
    if (filters.kind) params = params.set('kind', filters.kind);
    return this.http.get<Companion[]>(this.baseUrl, { params });
  }

  createCompanion(payload: CompanionCreatePayload): Observable<Companion> {
    return this.http.post<Companion>(this.baseUrl, payload);
  }

  updateCompanion(companionId: string, payload: CompanionUpdatePayload): Observable<Companion> {
    return this.http.patch<Companion>(
      `${this.baseUrl}/${encodeURIComponent(companionId)}`,
      payload
    );
  }

  deleteCompanion(
    companionId: string
  ): Observable<{ success: boolean; message?: string }> {
    return this.http.delete<{ success: boolean; message?: string }>(
      `${this.baseUrl}/${encodeURIComponent(companionId)}`
    );
  }
}
