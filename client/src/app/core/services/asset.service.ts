import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, of } from 'rxjs';
import { map } from 'rxjs/operators';
import { environment } from '../../../environments/environment';

export type CampaignAssetKind = 'map' | 'token' | 'scene';

export interface CampaignAssetItem {
  filename: string;
  original_name?: string;
  campaign_name: string;
  uploaded_by_user_id?: string;
  kind: CampaignAssetKind | string;
  map_width?: number | null;
  map_height?: number | null;
  map_cell_size?: number | null;
  source_map_id?: string | null;
  created_at: string;
  url: string;
}

export interface ResolvedDisplayImage {
  src: string;
  isObjectUrl: boolean;
}

@Injectable({
  providedIn: 'root',
})
export class AssetService {
  constructor(private http: HttpClient) {}

  uploadAsset(
    campaignName: string,
    file: File,
    kind: CampaignAssetKind = 'map',
    label?: string
  ): Observable<{ url: string; filename?: string; original_name?: string; kind?: string }> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('kind', kind);
    if (label && label.trim()) {
      formData.append('label', label.trim());
    }
    return this.http.post<{ url: string; filename?: string; original_name?: string; kind?: string }>(
      `${environment.apiBaseUrl}/campaigns/${encodeURIComponent(campaignName)}/assets`,
      formData
    );
  }

  listAssets(
    campaignName: string,
    kind: CampaignAssetKind = 'map'
  ): Observable<CampaignAssetItem[]> {
    const query = kind ? `?kind=${encodeURIComponent(kind)}` : '';
    return this.http.get<CampaignAssetItem[]>(
      `${environment.apiBaseUrl}/campaigns/${encodeURIComponent(campaignName)}/assets${query}`
    );
  }

  deleteAsset(
    campaignName: string,
    filename: string
  ): Observable<{ status: string; filename: string }> {
    return this.http.delete<{ status: string; filename: string }>(
      `${environment.apiBaseUrl}/campaigns/${encodeURIComponent(campaignName)}/assets/${encodeURIComponent(filename)}`
    );
  }

  isProtectedCampaignAssetUrl(url: string): boolean {
    const clean = (url || '').trim();
    if (!clean) return false;
    if (/^\/api\/v1\/campaigns\/[^/]+\/assets\//.test(clean)) {
      return true;
    }
    const apiBase = environment.apiBaseUrl.replace(/\/+$/, '');
    if (clean.startsWith(`${apiBase}/campaigns/`)) {
      const rest = clean.slice(`${apiBase}/campaigns/`.length);
      return /^[^/]+\/assets\//.test(rest);
    }
    return false;
  }

  resolveAssetRequestUrl(url: string): string {
    if (url.startsWith('/api/v1/') && environment.apiBaseUrl !== '/api/v1') {
      return `${environment.apiBaseUrl}${url.slice('/api/v1'.length)}`;
    }
    return url;
  }

  resolveDisplayImage(rawUrl: string | null | undefined): Observable<ResolvedDisplayImage> {
    const clean = (rawUrl || '').trim();
    if (!clean) {
      return of({ src: '', isObjectUrl: false });
    }
    if (!this.isProtectedCampaignAssetUrl(clean)) {
      return of({ src: clean, isObjectUrl: false });
    }
    const requestUrl = this.resolveAssetRequestUrl(clean);
    return this.http.get(requestUrl, { responseType: 'blob' }).pipe(
      map((blob) => {
        if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
          return { src: clean, isObjectUrl: false };
        }
        return { src: URL.createObjectURL(blob), isObjectUrl: true };
      })
    );
  }
}
