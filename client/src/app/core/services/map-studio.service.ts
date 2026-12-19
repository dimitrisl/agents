import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map, of } from 'rxjs';
import { environment } from '../../../environments/environment';
import { MapAiGenerateResponse, MapTheme, UserMap } from '../models/map-studio.model';
import { VTTScene } from '../models/vtt.model';

@Injectable({
  providedIn: 'root',
})
export class MapStudioService {
  private readonly baseUrl = `${environment.apiBaseUrl}/maps`;

  constructor(private http: HttpClient) {}

  listMaps(): Observable<UserMap[]> {
    return this.http.get<UserMap[]>(this.baseUrl);
  }

  getMap(mapId: string): Observable<UserMap> {
    return this.http.get<UserMap>(`${this.baseUrl}/${encodeURIComponent(mapId)}`);
  }

  createMap(payload: Partial<UserMap> & { name: string }): Observable<UserMap> {
    return this.http.post<UserMap>(this.baseUrl, payload);
  }

  updateMap(
    mapId: string,
    payload: Partial<UserMap> & { clear_base_image?: boolean }
  ): Observable<UserMap> {
    return this.http.put<UserMap>(`${this.baseUrl}/${encodeURIComponent(mapId)}`, payload);
  }

  deleteMap(mapId: string): Observable<{ status: string; map_id: string }> {
    return this.http.delete<{ status: string; map_id: string }>(
      `${this.baseUrl}/${encodeURIComponent(mapId)}`
    );
  }

  duplicateMap(mapId: string): Observable<UserMap> {
    return this.http.post<UserMap>(
      `${this.baseUrl}/${encodeURIComponent(mapId)}/duplicate`,
      {}
    );
  }

  aiGenerate(payload: {
    prompt: string;
    theme: MapTheme;
    width: number;
    height: number;
    seed?: number;
  }): Observable<MapAiGenerateResponse> {
    return this.http.post<MapAiGenerateResponse>(`${this.baseUrl}/ai-generate`, payload);
  }

  uploadBaseImage(mapId: string, file: File): Observable<UserMap> {
    const formData = new FormData();
    formData.append('file', file);
    return this.http.post<UserMap>(
      `${this.baseUrl}/${encodeURIComponent(mapId)}/upload-image`,
      formData
    );
  }

  importUvtt(file: File): Observable<UserMap> {
    const formData = new FormData();
    formData.append('file', file);
    return this.http.post<UserMap>(`${this.baseUrl}/import-uvtt`, formData);
  }

  fetchProtectedImageBlob(mapId: string): Observable<string | null> {
    return this.http
      .get(`${this.baseUrl}/${encodeURIComponent(mapId)}/image`, { responseType: 'blob' })
      .pipe(
        map((blob) => {
          if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
            return null;
          }
          return URL.createObjectURL(blob);
        })
      );
  }

  sendToCampaign(
    mapId: string,
    payload: { campaign_name: string; scene_name?: string; image_data_url?: string }
  ): Observable<VTTScene> {
    return this.http.post<VTTScene>(
      `${this.baseUrl}/${encodeURIComponent(mapId)}/send-to-campaign`,
      payload
    );
  }

  loadImageElement(src: string | null | undefined): Observable<HTMLImageElement | null> {
    if (!src || typeof Image === 'undefined') return of(null);
    return new Observable((observer) => {
      const img = new Image();
      img.onload = () => {
        observer.next(img);
        observer.complete();
      };
      img.onerror = () => {
        observer.next(null);
        observer.complete();
      };
      img.src = src;
    });
  }
}
