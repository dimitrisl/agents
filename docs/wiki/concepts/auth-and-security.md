# 🛡️ Concept: Authentication & Security (`docs/wiki/concepts/auth-and-security.md`)

## 📌 Overview
Security in **Phyrexian Forge** relies on standard JWT bearer tokens, database-backed Role-Based Access Control (RBAC), owner-scoped mutations to prevent Insecure Direct Object References (IDOR), and strict filesystem path sanitization.

---

## 🔑 Authentication Architecture

1. **Password Hashing & Transparent Migration:**
   - Handled via `passlib.context.CryptContext` using `pbkdf2_sha256`.
   - Backward-compatible verification supports legacy SHA-256 hashes (`legacy_sha256_hash`).
   - **Transparent Hash Upgrade:** When a user with a legacy SHA-256 hash successfully logs in (`/api/v1/auth/login`), the server automatically upgrades their password hash to PBKDF2 (`hash_password(form_data.password)`) and persists it in MongoDB, seamlessly eliminating legacy hashes over time without requiring password resets.

2. **JWT Access Tokens & Revocation (`token_version` & `purpose`):**
   - Signed using `HS256` with `settings.SECRET_KEY` (minimum 32-byte key required by RFC 7518).
   - Payload contains `sub` (user ID), `username`, `iat`, `exp` (enforced via `options={"require": ["exp"]}` on `jwt.decode`), `purpose: "access"`, and `tv` (`token_version`, integer defaulting to `0`).
   - [`get_current_user_from_token`](../../../server/dependencies/auth.py#L97) rejects non-`"access"` tokens (preventing `discord_oauth_handoff` or `discord_oauth_state` JWTs from authenticating API/WebSocket calls), rejects tokens with `tv < user.token_version` (`HTTP 401`) or predating `created_at`, and normalizes synthesized `id` (`local_user_<username>`) for legacy id-less DB docs.
   - Default expiration is configured via `settings.ACCESS_TOKEN_EXPIRE_MINUTES` (7 days).

3. **Self-Service Password Change, Admin One-Time Reset & Forced Password Rotation:**
   - **Self-Service (`POST /api/v1/auth/change-password`):** Validates `new_password` (`8..128` chars), rejects demo accounts (`HTTP 403`), rejects mismatched `current_password` with `HTTP 400` (avoiding premature `401` auto-logout in the Angular error interceptor when typing an old password), allows passwordless OAuth users (`has_password == False`) to set an initial local password, increments `token_version`, clears `must_change_password`, and returns a rotated [`TokenResponseSchema`](../../../server/routers/auth_router.py).
   - **Admin One-Time Reset (`POST /api/v1/admin/users/{user_id}/reset-password`):** Requires [`require_admin`](../../../server/dependencies/auth.py), blocks self-resets (`400`), other admin resets (`403`), and demo accounts (`400`). Generates a CSPRNG temporary password (`secrets.token_urlsafe(10)`), stores only its PBKDF2 hash with `must_change_password: True`, increments `token_version`, writes a password-free audit entry in `admin_audit_log`, and returns the plaintext temporary password strictly once.
   - **Forced Reset Guard:** While `must_change_password` is `True`, [`get_current_user`](../../../server/dependencies/auth.py) rejects non-`/auth/` REST calls (`HTTP 403`) and [`websocket_router.py`](../../../server/routers/websocket_router.py) closes WebSocket upgrades (`1008`) until the user completes `/auth/change-password`. Both `change_password` and `reset_user_password` also invoke `manager.disconnect_user(...)` to close already-open WebSocket connections immediately.

4. **Optional Discord OAuth2 Onboarding:**
   - Active only when both `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET` are set in `.env`; otherwise `/api/v1/auth/providers` reports `{"local": true, "discord": false}` and `/auth/discord/*` returns `503`.
   - `/auth/discord/login` signs a 5-minute `state` JWT paired with an `HttpOnly`, `SameSite=Lax` CSRF nonce cookie (`pf_discord_oauth_nonce`, setting `Secure` on HTTPS or trusted-proxy `X-Forwarded-Proto: https`). `/auth/discord/callback` validates both values, looks up users strictly by `discord_id` (never auto-linking onto existing local accounts by email so account pre-hijacking is impossible, and storing Discord `email` only when `verified: true`), and redirects back to `/auth/callback#code=<handoff_jwt>` (60s single-use JTI enforced fail-closed in memory + Mongo `oauth_handoffs` via `POST /auth/discord/exchange` so long-lived JWTs never appear in URLs or work directly as Bearer tokens).

5. **Debug Mode Isolation:**
   - Demo logins (e.g. `mitsos`, `adventurer`) are explicitly tagged (`is_demo: True`) and gated behind `settings.DEBUG_MODE = True`.
   - In production environments (`DEBUG_MODE = False`), demo authentication endpoints return `HTTP 403 Forbidden`.

---

## 🛡️ Authorization & IDOR Defenses

### 1. Campaign Role Guards (`server/dependencies/campaign.py`)
- `require_campaign_role("dm")`: Verifies that the authenticated user has an active membership record in `campaign_members` with `role == "dm"`.
- `require_campaign_member()`: Verifies that the user belongs to the campaign as either a DM or a player.

### 2. Owner-Scoped Mutations (IDOR Prevention)
- Updates and deletions to characters in `character_router.py` enforce `{"char_id": char_id, "owner_id": current_user["id"]}`.
- Character creation and PDF imports generate a fresh `uuid4` if an existing `char_id` belongs to another user.
- `POST /api/v1/forge/portrait` enforces owner-scoped lookups for persisted characters and, for unsaved Forge previews, accepts only prompt-descriptive fields with a generated ephemeral `preview_*` identifier (ignoring client-supplied `char_id` and `char_portrait` to prevent portrait overwrites); saving the hero via `POST /api/v1/characters` promotes the `preview_*.png` file onto `<char_id>_<ts>.png`, while stale unreferenced `preview_*.png` files are pruned off the event loop only after consulting `db["characters"].distinct("char_portrait")`.
- A user cannot move another user's hero into a campaign during `/campaigns/join`.

### 3. File System & Path Traversal Guards (`backend/utils/path_safety.py`)
- All file reads, uploads, legacy `data/portraits/` checks in [`image_utils.py`](../../../backend/utils/image_utils.py), and image writes must pass through `safe_path(filepath, scope="portraits"|"uploads")`.
- Validates that the resolved absolute path resides strictly within the designated directory using `os.path.commonpath`. Any attempts to use `../` or absolute root paths raise an immediate `HTTP 400 Bad Request` (or block traversal in utility helpers).

### 4. Audio File Upload Security (`backend/utils/audio_validator.py`)
- **Metadata & Extension Verification:** Validates allowed extensions (`.mp3`, `.wav`, `.m4a`, `.ogg`, `.webm`, `.flac`, `.aac`) and cross-validates against compatible MIME types (including RFC standards and browser variants).
- **Magic Byte Signature Inspection:** Validates binary container headers and audio stream syncwords:
  - **MP3:** Validates ID3v2 headers (version, revision, syncsafe integer constraints) and raw MPEG-1/2 frame sync.
  - **WAV:** Verifies `RIFF`/`RIFX` header and `WAVE` format marker.
  - **OGG:** Verifies `OggS` container capture pattern.
  - **FLAC:** Requires `fLaC` stream marker (even when preceded by ID3 tags).
  - **M4A:** Inspects `ftyp` box for audio brands (`m4a `, `mp41`, etc.) while explicitly rejecting image/non-audio ISOBMFF formats (`avif`, `heic`).
  - **WebM:** Verifies EBML header `\x1a\x45\xdf\xa3` and `webm`/`matroska` DocType.
  - **AAC:** Requires genuine ADTS frame sync (`0xFFF`, layer `00`) or `ADIF` stream marker.
  - **Disallowed Signatures:** Strictly rejects disguised executables (ELF, PE/MZ, Mach-O), archives (`7z`, `RAR`, `GZIP`, `XZ`), and scripts (`#!`, `<?php`, `<script`, HTML/XML).
- **Defensive Streaming & Size Cap (100MB):** Defensively streams uploads in 1MB chunks directly to disk while counting bytes. If the file exceeds `MAX_AUDIO_FILE_SIZE_BYTES` (100MB), the stream aborts with `HTTP 413 Content Too Large` and cleans up temporary files to prevent disk/memory exhaustion.

### 5. Encrypted User API Keys at Rest & Universal AI Endpoint SSRF Guard (`server/secret_box.py`, `backend/utils/url_safety.py`)
- User-supplied third-party API keys (stored via `/api/v1/settings/ai` under `ai_settings.api_keys_enc` across Gemini, Anthropic, OpenAI, Groq, and Custom endpoints, plus legacy `anthropic_api_key_enc`) are never persisted in plaintext in MongoDB.
- Encrypted and decrypted per-request via `cryptography.fernet.Fernet` using a 32-byte key derived from `SHA-256("user-api-keys:" + settings.SECRET_KEY)` inside `user_ai_context()` (stripping all `*_enc` keys before populating `context["api_keys"]`).
- API responses only return boolean/masked indicators (`has_keys`, `key_hints`, `has_anthropic_key`, `anthropic_key_hint`), never echoing raw or encrypted keys back to clients.
- `validate_ai_base_url()` enforces strict `http://`/`https://` schemes without embedded credentials/queries/fragments and unconditionally blocks cloud metadata/link-local targets (`169.254.0.0/16`, `metadata.google.internal`, `100.100.100.200`, `0.0.0.0`), while permitting localhost & LAN LLM endpoints only when `settings.ALLOW_LOCAL_AI_ENDPOINTS` is `True` (set `False` in [`docker-compose.yml`](../../../docker-compose.yml)).

### 6. SSRF & DoS Protection in PDF Export (`backend/utils/url_safety.py`, `backend/utils/pdf_exporter.py`, `backend/utils/vector_pdf_sheet.py`)
- When fetching character portraits for PDF sheet export (`_load_portrait_bytes`), local `/api/v1/portraits/<file>` URLs resolve straight from `PORTRAIT_DIR` via `safe_path(..., scope="portraits")` strictly when the URL host is loopback or the configured `FRONTEND_URL` app origin and the path has a single filename segment (preventing external and protocol-relative `//` URLs from shadowing local files).
- External HTTP(S) URLs must pass [`resolve_public_image_url`](../../../backend/utils/url_safety.py) (fail-closed DNS resolution catching IDNA/DNS errors and requiring every resolved IP to be globally routable public unicast — blocking loopback, RFC 1918 private, link-local/IMDS `169.254.0.0/16`, CGNAT/Alibaba `100.64.0.0/10`, AWS IPv6 IMDS `fd00:ec2::254`, IPv4-mapped IPv6 private addresses, embedded credentials, and non-80/443 ports).
- Outbound fetches execute via a `requests.Session` with `trust_env = False` (blocking `HTTP_PROXY`/`HTTPS_PROXY`/`.netrc` bypass) and `_PinnedIPHTTPAdapter` (pinning TCP connections directly to interleaved IPv4/IPv6 pre-validated public IPs, overriding `request_url` to disable proxy targets, and preserving TLS SNI `server_hostname`, `assert_hostname`, and punycode `Host` header) — eliminating TOCTOU DNS rebinding completely. Requests strictly enforce `allow_redirects=False`, split timeout `(5s, 10s)`, non-identity `Content-Encoding` rejection (`gzip`/`deflate`/`br` blocked before body read so decompressors cannot stall past the deadline), single-`recv` `raw.read1(..., decode_content=False)` streaming with per-read socket timeout clamped to a 15-second wall-clock deadline against slow-read threadpool starvation, `Accept-Encoding: identity`, immediate abort on `SSLError` without IP retries, peer-IP defense-in-depth (`Connection: close` safe), non-SVG `image/*` MIME checks, a 10 MB byte cap, magic-byte validation, and Pillow normalization (EXIF transpose, $\le 25\text{ MP}$ pixel cap, RGB JPEG / RGBA PNG re-encoding).
- Vector PDF overflow continuation pages are bounded by `MAX_OVERFLOW_PAGES = 10` (emitting a truncation notice if exceeded) to prevent unbounded worker CPU/memory exhaustion, and missing PDF mapping files fail closed (`None`) rather than returning fabricated defaults.

### 7. Dice Expression Computational DoS Guard (`backend/services/dice_service.py`)
- Protects the asynchronous event loop against CPU exhaustion from unbounded dice roll expressions (e.g. `100000d100000`):
  - Limits dice count per term: `dice <= 100`.
  - Limits total dice rolled across multi-die expressions: `total_dice <= 200`.
  - Limits dice sides: `sides <= 1000`.
  - Immediately raises `ValueError` before computing or generating random numbers if any limit is exceeded.

### 8. Search Query Sanitization & ReDoS Prevention (`server/routers/admin_router.py`)
- User search queries in admin endpoints are sanitized using `re.escape(search.strip())` before constructing regex patterns for MongoDB queries (`{"$regex": re.escape(search.strip()), "$options": "i"}`).
- Protects against Regular Expression Denial of Service (ReDoS) and malformed regex injections.

### 9. Aborted Upload File System Cleanup (`server/routers/character_router.py`, `server/routers/assets_router.py`)
- File uploads for character portraits and campaign battle map assets wrap file stream writes in `try/except Exception` blocks.
- If the upload stream is truncated, the client disconnects, or subsequent database operations fail, any partially written file on disk is immediately unlinked (`os.remove`), preventing disk exhaustion from abandoned artifacts.

### 10. Whisper Privacy & MongoDB Query-Level Isolation ([`server/routers/campaign/whispers.py`](../../../server/routers/campaign/whispers.py) via [`campaign_router.py`](../../../server/routers/campaign_router.py))
- Retrieval of campaign messages and whispers via `/campaigns/{name}/messages` enforces privacy checks directly inside the MongoDB query filter, matching authenticated `user_id` (`sender_user_id`, `recipient_user_id`), DM broadcast flags, and all enrolled `character_ids` owned by the user (`sender_character_id` / `recipient_character_id`), while scoping legacy name fallbacks to un-keyed legacy rows (`user_id: None`).
- Pushing whisper authorization down to the database query prevents homonym character collisions across users, prevents confidential whispers from leaking over the wire, and eliminates post-query pagination starvation where players could receive empty message batches.

### 11. Production Secret Fail-Closed & Upload/VTT Bounds
- **Startup Secret Enforcement ([`server/config.py`](../../../server/config.py), [`server/main.py`](../../../server/main.py)):** Rejects known placeholder values (`_INSECURE_PLACEHOLDER_SECRETS`) via `@model_validator` and enforces `settings.validate_production_secrets()` in non-debug startup (`DEBUG_MODE=False`) so ephemeral fallback secrets cannot sign production JWTs.
- **Image Magic-Byte & Optimistic Version Upload Guard ([`backend/utils/image_utils.py`](../../../backend/utils/image_utils.py), [`assets_router.py`](../../../server/routers/assets_router.py), [`vtt_scenes_router.py`](../../../server/routers/vtt_scenes_router.py), [`character_router.py`](../../../server/routers/character_router.py)):** Validates PNG/JPEG/GIF/WEBP magic bytes and streams up to size limit cleanly (10 MB standard uploads; 35 MB DM-only battle map uploads when `kind="map"` and `role == "dm"`; 50 MB raw `.dd2vtt` JSON / 35 MB embedded map image on `POST /vtt/scenes/import-uvtt`, with DB + file rollback on failure) before performing atomic optimistic `version` `update_one` and unlinking any superseded portrait file.
- **VTT Anti-Spoiler & Server-Side LOS Redaction ([`backend/services/vtt_service.py`](../../../backend/services/vtt_service.py)):** `VTTService.redact_for_player()` strips DM-hidden tokens, unrevealed fog tokens, AND enemy tokens behind opaque walls/closed doors or outside player observer vision/darkvision/light when `dynamic_lighting_enabled=True` before transmitting any `vtt_sync` WebSocket frame.
- **Fog-of-War Pre-Allocation Bound ([`backend/services/vtt_service.py`](../../../backend/services/vtt_service.py)):** `_extract_valid_cell_indices()` validates non-negative rect bounds (`rw * rh <= max_limit`) and `len(cells) <= max_limit` prior to list allocation to prevent memory-exhaustion DoS.
- **VTT Map URL Scheme Sanitization ([`vtt-grid-geometry.utils.ts`](../../../client/src/app/features/campaigns/vtt-grid/vtt-grid-geometry.utils.ts) via [`vtt-map-assets.service.ts`](../../../client/src/app/features/campaigns/vtt-grid/vtt-map-assets.service.ts)):** `isSafeCssImageUrl()` permits only `http:`, `https:`, `blob:`, or relative paths for CSS `background-image` URLs.

### 12. Campaign-Only DM Authority & Action Locks
- **Active Campaign Scoped Controls ([`character_router.py`](../../../server/routers/character_router.py), [`forge_router.py`](../../../server/routers/forge_router.py), [`campaign_router.py`](../../../server/routers/campaign_router.py)):**
  - When a character has a non-empty `active_campaign`, `PUT /api/v1/characters/{id}` treats `active_campaign` as immutable (membership only changes via join/add/remove/delete campaign endpoints) and unconditionally preserves DM-controlled fields (`exhaustion_level`, `exhaustion_bypass`, `magic_items_suppressed`, `dm_modifiers`, `dm_short_rest_unlocked`, `dm_long_rest_unlocked`, `dm_level_up_unlocked`, `dm_hp_bonus_applied`, `char_level`, and `classes` even when empty) while retaining legitimate player updates (`hp_current`, slots, equipment, Heroic Inspiration spending).
  - Campaign players are blocked (`HTTP 403 Forbidden`) from `POST /characters/{id}/short-rest`, `POST /characters/{id}/long-rest`, and `POST /forge/level-up-apply` until unlocked by a verified campaign DM (`require_campaign_role("dm")` via `PATCH /{name}/party/{char_id}/state` or `POST /{name}/party/action-unlock`); each unlock auto-relocks to `False` after one use. Characters deceased by Exhaustion Level 6 (not bypassed) return `HTTP 400 Bad Request` even if unlocked.
  - **Solo Freedom & Clean Detach:** Characters with no `active_campaign` retain unrestricted control over Exhaustion, Rests, and Level Up; joining/removing a member or deleting a campaign ([`campaign_service.py`](../../../backend/services/campaign_service.py), [`rest_service.py`](../../../backend/services/rest_service.py)) clears DM lock/suppression/modifier flags (`reset_campaign_dm_controls`) and re-syncs solo stats cleanly.

---

## ⏱️ Rate Limiting & DoS / Quota Exhaustion Defenses ([`server/rate_limiter.py`](../../../server/rate_limiter.py))

To protect the server from credential brute-forcing and safeguard the Gemini API quota/wallet against infinite loops or abuse, **SlowAPI** is integrated:

### 1. Key Extraction & Isolation
- **Unauthenticated / Auth Endpoints:** Rate limited strictly per client IP address (`ip:<ip_address>`). `get_real_ip()` evaluates comma-separated `X-Forwarded-For` headers from **right to left** ahead of `X-Real-IP`, skipping configured trusted proxies (`TRUSTED_PROXY_IPS`), so spoofed left-most `X-Forwarded-For` headers cannot bypass rate limits.
- **Authenticated / AI Endpoints:** Rate limited per user (`user:<user_id>`), fast-extracted from JWT Bearer tokens without requiring synchronous DB lookups.
- **Fallback:** Defaults to client IP when no valid token is provided.

### 2. Configured Thresholds
- **Auth Login & Password Lifecycle (`/auth/login`, `/auth/demo`, `/auth/change-password`, `/auth/discord/login`, `/auth/discord/callback`, `/auth/discord/exchange`):** 5 requests / minute per IP (`AUTH_LOGIN_RATE_LIMIT`).
- **Auth Registration (`/auth/register`):** 3 requests / minute per IP.
- **AI Endpoints (`/forge/*`, `/rules/query`, `/rules/compare`, `/rules/autofix`, `/dm/*`, `/homebrew/forge`):** 10 requests / minute per authenticated user.
- **Session Audio AI Processing (`/campaigns/{name}/sessions/audio`):** 2 requests / minute per DM.
- **Universal VTT Scene Import (`/campaigns/{name}/vtt/scenes/import-uvtt`):** 10 requests / minute per DM (`get_user_or_ip_key`).
- **Global Fallback:** 100 requests / minute per user/IP (`custom_find_route_handler()` recursively unwraps nested FastAPI `_IncludedRouter` wrappers so sub-router endpoints under `/campaigns/*` retain global rate limiting and `X-RateLimit-*` headers).

### 3. Standard 429 Responses & Headers
- On limit exhaustion, returns `HTTP 429 Too Many Requests` with:
  - `Retry-After: <seconds>`
  - `X-RateLimit-Limit: <limit>`
  - `X-RateLimit-Remaining: 0`
  - `X-RateLimit-Reset: <timestamp>`
  - JSON payload: `{"detail": "Rate limit exceeded: ...", "error": "Rate limit exceeded: ..."}`
- Testing hook: `settings.RATE_LIMIT_ENABLED = False` or `limiter.enabled = False` bypasses rate limits in test environments; `limiter.reset()` clears windows between tests.
