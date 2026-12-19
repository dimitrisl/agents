# 📡 Concept: Real-Time WebSockets (`docs/wiki/concepts/realtime-websockets.md`)

## 📌 Overview
Phyrexian Forge uses **FastAPI WebSockets** to maintain low-latency, bidirectional synchronization between Dungeon Masters and players during live game sessions.

Polling HTTP endpoints for live campaign state is strictly prohibited. All live combat actions, whisper messages, initiative updates, and VTT token coordinates stream across the WebSocket connection.

---

## 🏗️ Architecture & Connection Lifecycle

```
[ Player / DM Client ]
        │
        │ 1. Connect to ws://host/ws/campaigns/{campaign_id}
        ▼
[ WebSocket Endpoint ] (server/routers/websocket_router.py)
        │
        │ 2. Wait for first frame: {"type": "auth", "token": "...", "character": "..."}
        ▼
[ Token & Role Verification ]
  - Verify JWT from payload
  - Fetch member document from MongoDB (db.campaign_members)
  - Determine verified role ("dm" or "player")
  - Verify character ownership if specified
        │
        │ 3. Register with ConnectionManager
        ▼
[ ConnectionManager.connect() ]
        │
        │ 4. Bidirectional Event Loop
        ▼
  - Handle VTT moves, token changes, sync requests
  - Broadcast roll requests, results, whispers, party updates
```

---

## 🔒 Security & Privacy Guarantees

1. **Server-Side Role Authority:**
   - The connection role is determined exclusively by querying `db.campaign_members` using the user's verified JWT identity. Query parameters or client claims requesting "dm" status are ignored.

2. **Character Spoofing Defense:**
   - If an auth frame specifies a character name, the backend queries MongoDB to verify that `owner_id == user.id` and `active_campaign == campaign_id`. Spoofed character names are stripped, dropping the connection to an anonymous player.

3. **Audience-Targeted Whispers & Roll Requests (`user_ids` + `char_id`):**
   - Whispers and roll requests route by verified `user_ids` alongside `characters` (`recipient_character_id` / `target_char_id`) when targeting specific characters. This prevents homonym character collisions across different players while still reaching a multi-character player regardless of which sheet is currently active on their WebSocket connection. Other players connected to the channel receive zero network packets containing the private whisper content.

4. **VTT Redaction & Token Ownership RBAC (`VTTService.redact_for_player` / `move_token` / `move_tokens_batch`):**
   - Tokens marked with `is_hidden = True` are filtered out before sending state frames to player connections. They exist neither in the UI nor in browser network payloads.
   - `VTTService.move_token` enforces `not token.is_enemy and not token.is_hidden` alongside `token.name.lower() == character_name.lower()` for non-DM callers so a player can never move enemy or hidden tokens even if an enemy shares their character's name.
   - `vtt_tokens_move_batch` (`VTTService.move_tokens_batch`) is strictly DM-only (enforced in both `websocket_router.py` and `VTTService`), clamping coordinates to grid bounds, applying atomic per-token positional `$set` updates, and broadcasting a single `vtt_sync` frame for group drags and `Place Party` formation moves.

5. **Secret Rolls:**
   - When the DM requests a secret roll (e.g. Stealth or Insight), the prompt is sent to the player (`user_ids` + `target_char_id`), but the numerical result and dice breakdown are broadcast solely to the DM connection (`dm_only=True`).

6. **Campaign Roll Logs (`campaign_roll`) & Player Initiative Sync:**
   - Player character-sheet rolls (including player-initiated Initiative via `roll_type: "initiative"`) submitted via [`POST /api/v1/campaigns/{name}/rolls`](file:///home/dimitrisl/Public/yet_another_dnd_project/agents/server/routers/campaign/rolls.py) (mounted via [`campaign_router.py`](file:///home/dimitrisl/Public/yet_another_dnd_project/agents/server/routers/campaign_router.py)) resolve character ownership by `char_id` (with `sender_username` attached), persist to `campaign_roll_logs` first, and broadcast live as `type: "campaign_roll"` frames (`dm_only=False` for `public`, `dm_only=True` for `dm` whisper mode). [`DmComponent`](file:///home/dimitrisl/Public/yet_another_dnd_project/agents/client/src/app/features/dm/dm.component.ts) routes incoming `roll_type === "initiative"` frames into `DmCombatEngineService.applyInitiativeRollResult()`. Historical `GET /messages` replays redact `visibility == "dm"` entries for non-DM party members unless `sender_user_id == current_user_id`.

7. **Member Removal & Homonym Socket Isolation (`disconnect_campaign_member`):**
   - Removing a character via `DELETE /api/v1/campaigns/{name}/party/{char_id}` passes `owner_id` alongside `user_id` (`kicked_user_id` only when no owned characters remain) and `character_name` to [`ConnectionManager.disconnect_campaign_member`](../../../server/routers/websocket_router.py). Name-based socket closure requires `c.user_id == owner_id` when `owner_id` is present and skips teardown for unowned paper heroes, ensuring another player sharing the same `char_name` never receives a spurious `1008` closure.

8. **Live Party Join & Encounter Echo Hygiene (`party_member_joined` & `encounter_update`):**
   - Joining a campaign via [`POST /api/v1/campaigns/join`](../../../server/routers/campaign/crud.py) or adding a character via [`POST /api/v1/campaigns/{name}/party/members`](../../../server/routers/campaign/crud.py) broadcasts `type: "party_member_joined"` so the DM's live Party Roster refreshes without a manual reload.
   - [`POST /api/v1/forge/level-up-apply`](../../../server/routers/forge_router.py) atomically updates only matching combatant rows (`char_id` strictly when present, falling back to non-empty `char_name` only when unlinked) and recomputes `danger_indicator` inside `campaign_encounters` before broadcasting `party_update`, while [`DmCombatEngineService`](../../../client/src/app/features/dm/services/dm-combat-engine.service.ts) (via [`dm.component.ts`](../../../client/src/app/features/dm/dm.component.ts)) cancels stale debounced writes across campaign switches/`endCombat()` and ignores same-generation `encounter_update` echoes while a local write is pending or in flight.

9. **Session Revocation & Forced Password Rotation Guards:**
   - WebSocket handshakes enforce JWT `purpose == "access"`, `token_version` (`tv >= user.token_version`), and close with `1008` when `must_change_password` is `True`.
   - Password changes ([`auth_router.py`](file:///home/dimitrisl/Public/yet_another_dnd_project/agents/server/routers/auth_router.py)) and admin resets ([`admin_router.py`](file:///home/dimitrisl/Public/yet_another_dnd_project/agents/server/routers/admin_router.py)) invoke `manager.disconnect_user(...)` to close all active campaign WebSockets (`1008`) for that user immediately.

10. **DM Story Scenes & Ephemeral Player Pop-ups (`scene_popup` / `scene_popup_dismiss`, `#288`):**
    - [`story_scenes_router.py`](file:///home/dimitrisl/Public/yet_another_dnd_project/agents/server/routers/story_scenes_router.py) enforces `require_campaign_role("dm")` on all scene reads/writes (`campaign_story_scenes`), guaranteeing unrevealed handouts never leak to players before broadcast.
    - Casting a handout card (`POST /cast`) strips private `dm_notes` via [`build_scene_popup_payload`](file:///home/dimitrisl/Public/yet_another_dnd_project/agents/backend/services/story_scene_service.py) and broadcasts `type: "scene_popup"` either campaign-wide (`target_mode="all"`) or strictly to resolved `user_ids` + `characters` (`target_mode="selected"`).
    - Casting `type: "scene_popup_dismiss"` (`POST /dismiss`) remotely clears active player lightboxes; reveals are strictly ephemeral client-side (no player handout archive or post-refresh persistence).

11. **Per-Character Loot Distribution Payloads (`loot_distributed`):**
    - [`POST /api/v1/campaigns/{name}/loot/distribute`](../../../server/routers/campaign/encounters_loot.py) attaches `per_character: { [char_id]: { currency, items } }` (and `to_treasury: true` when routed directly into Shared Party Treasury) to `type: "loot_distributed"` broadcasts (including `leftover_cp` and item quantities) so [`PlayerCampaignSyncService`](../../../client/src/app/features/player/services/player-campaign-sync.service.ts) (via [`player.component.ts`](../../../client/src/app/features/player/player.component.ts)) renders accurate hero-specific (and sibling-hero) toasts without leaking targeted items into other recipients' notifications.

12. **Shared Party Treasury & Redacted Corpse/Container Broadcasts (`treasury_update`, `loot_containers_update`, `loot_claimed`, `#276`):**
    - [`campaign_loot_router.py`](../../../server/routers/campaign_loot_router.py) and [`encounters_loot.py`](../../../server/routers/campaign/encounters_loot.py) broadcast `treasury_update` campaign-wide whenever Shared Party Treasury coins, stash items, or withdrawal policy change.
    - [`campaign_loot_router.py`](../../../server/routers/campaign_loot_router.py) and [`encounter_presets_router.py`](../../../server/routers/encounter_presets_router.py) broadcast `loot_containers_update`: sending the full container list (including hidden corpses/chests and `dm_notes`) strictly with `dm_only=True`, while sending a redacted `is_revealed=True`-only list with `dm_notes` stripped via `player_only=True`.
    - `loot_claimed` notifies the table whenever a player or DM claims an item or coins from a revealed container or treasury (claims from hidden containers are sent strictly with `dm_only=True`, and hidden-container transfers to treasury log under `"DM Grant"` so container names never leak into the public ledger).

13. **Party Adventure Chronicle & Quest Log (`chronicle_update`, `#277`):**
    - [`chronicle_router.py`](../../../server/routers/chronicle_router.py) and [`session_router.py`](../../../server/routers/session_router.py) broadcast `type: "chronicle_update"` with `{ campaign_name, section: "sessions"|"entities"|"quests"|"notes", action }` whenever recaps, revealed lore entities, quests, or shared party notes change.
    - Mutations affecting only unrevealed DM drafts (`is_revealed == False` both before and after) broadcast strictly with `dm_only=True`, ensuring players receive zero network packets for hidden prep while live reveals/hides refresh all clients immediately.

14. **VTT Tactical Upgrades (`vtt_aoe_*`, `vtt_annotation_*`, `vtt_ping`, `vibe_shift`, `#265`):**
    - [`websocket_router.py`](../../../server/routers/websocket_router.py) and [`vtt_service.py`](../../../backend/services/vtt_service.py) handle AoE Spell Templates (`vtt_aoe_add`/`remove`/`clear`, capped at 20 per scene), Freehand Tactical Annotations (`vtt_annotation_add`/`remove`/`undo`/`clear`, capped at 60 strokes × 120 points per scene; `vtt_annotation_remove` atomically `$pull`s a targeted stroke by `id`), ephemeral Map Pings (`vtt_ping`, 400ms per-socket rate limit, server-stamped `sender`, never persisted), and DM-only Ambient Vibe Shift (`vibe_shift`, validated against an explicit allowlist and persisted on `vtt_state.vibe_preset`).
    - Non-DM callers can only remove/undo/clear their own AoE templates and annotations (`author_id === user_id`); `VTTService.redact_for_player` continues to strip hidden enemy tokens so client-side AoE token highlighting never leaks hidden creatures.

15. **VTT Scene Prep, Walls/Doors & Dynamic Lighting (`vtt_wall_*`, `vtt_door_toggle`, `vtt_lighting_config`, `vtt_token_vision`, `vtt_enemies_hide_all`, `#279`):**
    - [`websocket_router.py`](../../../server/routers/websocket_router.py) and [`vtt_service.py`](../../../backend/services/vtt_service.py) manage light-blocking walls (`MAX_WALLS=1500`), interactive doors (`is_open`), scene lighting flags (`dynamic_lighting_enabled`, `global_darkness`), 1-click `Hide/Reveal All Enemies`, and token light/vision profiles (DM can edit any token; Players can toggle carry-light presets only on their own verified hero token).
    - Offline Scene Prep edits via [`vtt_scenes_router.py`](../../../server/routers/vtt_scenes_router.py) (`PUT /vtt/scenes/{scene_id}/prep` & `POST /vtt/scenes/import-uvtt`) persist directly to `campaign_scenes` with zero player broadcasts until the scene is activated; `VTTService.redact_for_player` enforces strict stripping of `is_hidden: true` tokens across all player payloads.
    - DM Preparation's `🗺️ VTT Maps` Studio ([`dm-vtt-prep-panel.component.ts`](../../../client/src/app/features/dm/panels/dm-vtt-prep-panel/dm-vtt-prep-panel.component.ts)) integrates the Campaign Map Asset Library ([`assets_router.py`](../../../server/routers/assets_router.py) `GET`/`POST`/`DELETE /campaigns/{name}/assets`, DM-only delete RBAC + `original_name` metadata), offline scene editing with direct Bestiary & Encounter Preset token spawning, and 1-click `Launch Live` activation.
    - Standalone **Map Studio** (`/maps`, [`map-studio.component.ts`](../../../client/src/app/features/maps/map-studio.component.ts), [`maps_router.py`](../../../server/routers/maps_router.py), `user_maps` collection with strict `owner_id` isolation) lets any authenticated user paint textured terrain tiles, place props/lights, draw snap-to-grid stone masonry walls & carved oak doors, duplicate/rename personal maps, remove uploaded backgrounds, generate layouts via AI with deterministic procedural fallback, import `.dd2vtt` / images, export optimized **WebP** (with PNG fallback) images, and push grid-free snapshots + walls + lights + exact grid dimensions straight into a DM campaign's Map Library and offline VTT scenes via `POST /api/v1/maps/{map_id}/send-to-campaign`.
