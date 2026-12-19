import { Injectable, effect, inject, signal } from '@angular/core';
import {
  VTTAnnotationPoint,
  VTTAoeTemplate,
  VTTGrid,
  VTTState,
  VTTToken,
  VTTVibePreset,
  VTTWall,
} from '../models/vtt.model';
import { Subject } from 'rxjs';
import { environment } from '../../../environments/environment';
import { AuthService } from './auth.service';
import { RollToastService } from './roll-toast.service';

export type WsConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'unauthorized';

export interface WsMessage {
  type: 'whisper' | 'roll_request' | 'roll_result' | 'party_update' | 'vtt_sync' | string;
  sender?: string;
  recipient?: string;
  message?: string;
  payload?: any;
  [key: string]: any;
}

/**
 * Who is behind this socket. The server routes private traffic with it, so a
 * whisper for one hero never reaches the rest of the table.
 */
export interface WsIdentity {
  character?: string;
}

/** How often the client pings to keep the tunnel from idling the socket out. */
const HEARTBEAT_INTERVAL = 25000;
/** No frame at all for this long means the connection is dead, `close` or not. */
const SILENCE_TIMEOUT = 70000;

@Injectable({
  providedIn: 'root'
})
export class WebSocketService {
  private auth = inject(AuthService);
  private toast = inject(RollToastService, { optional: true });

  private socket: WebSocket | null = null;
  private currentCampaignId: string | null = null;
  private currentIdentity: WsIdentity | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private onlineListener: (() => void) | null = null;
  private reconnectAttempts = 0;
  private manuallyClosed = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastMessageAt = 0;
  private lastOfflineToastAt = 0;

  public messages$ = new Subject<WsMessage>();
  public vttState = signal<VTTState | null>(null);
  public activeVibePreset = signal<VTTVibePreset | null>(null);
  public readonly connectionStatus = signal<WsConnectionStatus>('disconnected');

  /**
   * Fires every time the channel comes up — first connect and every reconnect.
   * Subscribers use it to re-sync whatever they missed while it was down.
   */
  public opened$ = new Subject<string>();

  constructor() {
    effect(() => {
      if (!this.auth.token() && (this.socket || this.currentCampaignId)) {
        this.disconnect();
      }
    });
  }

  public connect(campaignId: string, identity: WsIdentity): void {
    this.clearReconnectTimer();
    this.manuallyClosed = false;

    // CONNECTING counts as connected here: tearing a socket down mid-handshake
    // just to open an identical one is pure churn.
    const alive =
      this.socket?.readyState === WebSocket.OPEN ||
      this.socket?.readyState === WebSocket.CONNECTING;

    // A changed identity (the player swapped hero) has to be re-announced, so
    // that only counts as "already connected" when it matches too.
    if (this.currentCampaignId === campaignId && this.isSameIdentity(identity) && alive) {
      return; // Already connected (or connecting) to this campaign
    }

    // The handshake is authenticated, so a tokenless attempt would just be closed
    // by the server with 1008. Bail out without claiming the campaign id, so a
    // later call (once the session is restored) still gets to connect.
    const token = this.auth.token();
    if (!token) {
      console.warn('[WebSocket] No auth token available, skipping connection');
      this.disconnect();
      return;
    }

    this.closeSocket();
    this.currentCampaignId = campaignId;
    this.currentIdentity = identity;

    // Construct absolute WebSocket URL
    let wsUrl = environment.apiBaseUrl;

    // If apiBaseUrl is relative (e.g. /api/v1), prepend the current origin
    if (wsUrl.startsWith('/')) {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      wsUrl = `${protocol}//${window.location.host}${wsUrl}`;
    } else {
      wsUrl = wsUrl.replace('http://', 'ws://').replace('https://', 'wss://');
    }

    // Remove the /api/v1 suffix to get the root ws path
    wsUrl = wsUrl.replace('/api/v1', '');
    const fullUrl = `${wsUrl}/ws/campaigns/${encodeURIComponent(campaignId)}`;

    this.connectionStatus.set('connecting');
    const socket = new WebSocket(fullUrl);
    this.socket = socket;

    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.connectionStatus.set('open');
      // Send auth payload immediately
      socket.send(
        JSON.stringify({
          type: 'auth',
          token: token,
          character: identity.character || null,
        })
      );
      // Immediately request VTT state
      socket.send(JSON.stringify({ type: 'vtt_request_sync' }));

      this.reconnectAttempts = 0;
      console.log(`[WebSocket] Connected to campaign channel: ${campaignId}`);
      this.startHeartbeat(socket);
      // Anything that happened while the socket was down was missed entirely, so
      // subscribers get a chance to re-read the history instead of showing a gap
      // until someone hits refresh.
      this.opened$.next(campaignId);
    };

    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.lastMessageAt = Date.now();
      try {
        const data: WsMessage = JSON.parse(event.data);
        if (data.type === 'pong') return; // Heartbeat only, nothing to show.

        if (data.type === 'vtt_sync' && data.payload) {
          const state = data.payload as VTTState;
          this.vttState.set(state);
          this.activeVibePreset.set(state.vibe_preset ?? null);
        } else if (data.type === 'vibe_shift') {
          const preset = (data.payload?.preset as VTTVibePreset) ?? null;
          this.activeVibePreset.set(preset);
          this.vttState.update((s) => (s ? { ...s, vibe_preset: preset } : s));
        }

        this.messages$.next(data);
      } catch (e) {
        console.error('[WebSocket] Failed to parse message', event.data);
      }
    };

    socket.onclose = (event) => {
      // A socket that has already been replaced (campaign switch, hero swap) must
      // not resurrect itself and fight the connection that superseded it.
      const isCurrent = this.socket === socket;
      if (isCurrent) {
        this.socket = null;
      }

      // 1008 is what the server sends back when the JWT is missing or expired,
      // which otherwise looks identical to a plain disconnect in the console.
      if (event.code === 1008) {
        console.warn(`[WebSocket] Rejected by server (unauthorized): ${campaignId}`);
        if (isCurrent) {
          this.stopHeartbeat();
          this.vttState.set(null);
          this.activeVibePreset.set(null);
          this.connectionStatus.set('unauthorized');
          this.currentCampaignId = null;
          this.currentIdentity = null;
          this.toast?.showMessage(
            '🔒 CHANNEL UNAUTHORIZED',
            'Your session expired or campaign access was revoked.'
          );
          const sessionCheck$ = this.auth.fetchCurrentUser?.();
          if (sessionCheck$ && typeof sessionCheck$.subscribe === 'function') {
            sessionCheck$.subscribe({
              error: () => {
                this.auth.logout?.();
              },
            });
          }
        }
        return;
      }
      console.log(`[WebSocket] Disconnected from campaign channel: ${campaignId}`);

      if (isCurrent && !this.manuallyClosed && this.currentCampaignId === campaignId) {
        this.scheduleReconnect(campaignId, identity);
      }
    };

    socket.onerror = (error) => {
      console.error('[WebSocket] Error', error);
    };
  }

  public disconnect(): void {
    this.manuallyClosed = true;
    this.clearReconnectTimer();
    this.closeSocket();
    this.currentCampaignId = null;
    this.currentIdentity = null;
    this.vttState.set(null);
    this.activeVibePreset.set(null);
    this.connectionStatus.set('disconnected');
  }

  private isSameIdentity(identity: WsIdentity): boolean {
    return (
      (this.currentIdentity?.character || '') === (identity.character || '')
    );
  }

  private closeSocket(): void {
    this.stopHeartbeat();
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
  }

  /**
   * A socket can die without ever firing `close` — a proxy or tunnel drops it and
   * the browser keeps believing it is OPEN, so messages simply stop arriving and
   * the page looks frozen until someone reloads. The ping keeps the tunnel warm,
   * and the silence watchdog tears down a connection that has gone quiet so the
   * normal reconnect path can take over.
   */
  private startHeartbeat(socket: WebSocket): void {
    this.stopHeartbeat();
    this.lastMessageAt = Date.now();

    this.heartbeatTimer = setInterval(() => {
      if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) {
        this.stopHeartbeat();
        return;
      }

      if (Date.now() - this.lastMessageAt > SILENCE_TIMEOUT) {
        console.warn('[WebSocket] Channel went silent, reconnecting');
        this.stopHeartbeat();
        socket.close();
        return;
      }

      socket.send(JSON.stringify({ type: 'ping' }));
    }, HEARTBEAT_INTERVAL);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(campaignId: string, identity: WsIdentity): void {
    this.clearReconnectTimer();
    this.connectionStatus.set('reconnecting');

    if (typeof navigator !== 'undefined' && navigator.onLine === false && typeof window !== 'undefined') {
      const handleOnline = () => {
        this.onlineListener = null;
        if (!this.manuallyClosed && this.currentCampaignId === campaignId) {
          this.connect(campaignId, identity);
        }
      };
      this.onlineListener = handleOnline;
      window.addEventListener('online', handleOnline, { once: true });
      return;
    }

    const baseDelay = Math.min(1000 * 2 ** this.reconnectAttempts, 10000);
    const jitter = Math.floor(Math.random() * 400);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      if (!this.manuallyClosed && this.currentCampaignId === campaignId) {
        this.connect(campaignId, identity);
      }
    }, baseDelay + jitter);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.onlineListener && typeof window !== 'undefined') {
      window.removeEventListener('online', this.onlineListener);
      this.onlineListener = null;
    }
  }

  public sendMessage(msg: WsMessage): boolean {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(msg));
      return true;
    }
    console.warn(`[WebSocket] Cannot send '${msg.type}' message, socket is not open`);
    if (msg.type !== 'ping') {
      const now = Date.now();
      if (now - this.lastOfflineToastAt > 5000) {
        this.lastOfflineToastAt = now;
        this.toast?.showMessage(
          '⚠️ LIVE TABLE OFFLINE',
          'Action was not sent to the live table — connection is offline.'
        );
      }
    }
    return false;
  }

  // --- VTT Helpers ---
  public sendVttToggle(isActive: boolean): boolean {
    return this.sendMessage({ type: 'vtt_toggle', payload: { is_active: isActive } });
  }

  public sendVttMove(tokenId: string, x: number, y: number): boolean {
    return this.sendMessage({ type: 'vtt_token_move', payload: { token_id: tokenId, x, y } });
  }

  public sendVttMoveBatch(moves: Array<{ token_id: string; x: number; y: number }>): boolean {
    if (!moves || moves.length === 0) return false;
    return this.sendMessage({ type: 'vtt_tokens_move_batch', payload: { moves } });
  }

  public sendVttAddToken(token: VTTToken): boolean {
    return this.sendMessage({ type: 'vtt_add_token', payload: { token } });
  }

  public sendVttRemoveToken(tokenId: string): boolean {
    return this.sendMessage({ type: 'vtt_remove_token', payload: { token_id: tokenId } });
  }

  public sendVttUpdateGrid(grid: Partial<VTTGrid>): boolean {
    return this.sendMessage({ type: 'vtt_update_grid', payload: { grid } });
  }

  public sendVttFogToggle(enabled: boolean): boolean {
    return this.sendMessage({ type: 'vtt_fog_toggle', payload: { enabled } });
  }

  public sendVttFogReveal(cells?: number[][], rect?: { x: number; y: number; w: number; h: number }): boolean {
    return this.sendMessage({ type: 'vtt_fog_reveal', payload: { cells, rect } });
  }

  public sendVttFogHide(cells?: number[][], rect?: { x: number; y: number; w: number; h: number }): boolean {
    return this.sendMessage({ type: 'vtt_fog_hide', payload: { cells, rect } });
  }

  public sendVttFogRevealAll(): boolean {
    return this.sendMessage({ type: 'vtt_fog_reveal_all', payload: {} });
  }

  public sendVttFogHideAll(): boolean {
    return this.sendMessage({ type: 'vtt_fog_hide_all', payload: {} });
  }

  // --- VTT Tactical Upgrades (#265) ---
  public sendVttAoeAdd(template: Partial<VTTAoeTemplate>): boolean {
    return this.sendMessage({ type: 'vtt_aoe_add', payload: template });
  }

  public sendVttAoeRemove(id: string): boolean {
    return this.sendMessage({ type: 'vtt_aoe_remove', payload: { id } });
  }

  public sendVttAoeClear(): boolean {
    return this.sendMessage({ type: 'vtt_aoe_clear', payload: {} });
  }

  public sendVttAnnotationAdd(annotation: {
    points: VTTAnnotationPoint[];
    color: string;
    stroke_width?: number;
  }): boolean {
    return this.sendMessage({ type: 'vtt_annotation_add', payload: annotation });
  }

  public sendVttAnnotationUndo(): boolean {
    return this.sendMessage({ type: 'vtt_annotation_undo', payload: {} });
  }

  public sendVttAnnotationRemove(id: string): boolean {
    return this.sendMessage({ type: 'vtt_annotation_remove', payload: { id } });
  }

  public sendVttAnnotationClear(): boolean {
    return this.sendMessage({ type: 'vtt_annotation_clear', payload: {} });
  }

  public sendVttPing(x: number, y: number, color = '#f59e0b'): boolean {
    return this.sendMessage({ type: 'vtt_ping', payload: { x, y, color } });
  }

  public sendVibeShift(preset: VTTVibePreset | null): boolean {
    return this.sendMessage({ type: 'vibe_shift', payload: { preset } });
  }

  // --- VTT Scene Prep, Walls/Doors & Dynamic Lighting (#279) ---
  public sendVttWallAdd(wall: Partial<VTTWall>): boolean {
    return this.sendMessage({ type: 'vtt_wall_add', payload: wall });
  }

  public sendVttWallRemove(id: string): boolean {
    return this.sendMessage({ type: 'vtt_wall_remove', payload: { id } });
  }

  public sendVttDoorToggle(id: string): boolean {
    return this.sendMessage({ type: 'vtt_door_toggle', payload: { id } });
  }

  public sendVttWallsClear(): boolean {
    return this.sendMessage({ type: 'vtt_walls_clear', payload: {} });
  }

  public sendVttLightingConfig(config: {
    dynamic_lighting_enabled?: boolean;
    global_darkness?: boolean;
  }): boolean {
    return this.sendMessage({ type: 'vtt_lighting_config', payload: config });
  }

  public sendVttTokenVision(
    tokenId: string,
    vision: {
      vision_ft?: number;
      darkvision_ft?: number;
      light_bright_ft?: number;
      light_dim_ft?: number;
    }
  ): boolean {
    return this.sendMessage({
      type: 'vtt_token_vision',
      payload: { token_id: tokenId, ...vision },
    });
  }

  public sendVttEnemiesHideAll(hidden: boolean): boolean {
    return this.sendMessage({ type: 'vtt_enemies_hide_all', payload: { hidden } });
  }
}
