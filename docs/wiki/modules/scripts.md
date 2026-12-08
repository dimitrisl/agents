# 📜 Subsystem: Maintenance, Migration & Lifecycle Scripts (`scripts/`, Root)

## 📌 Overview
The repository provides maintenance CLI tools in `scripts/` as well as cross-platform automated environment setup and startup orchestration scripts at the repository root.

---

## ⚡ Root Setup & Launch Automation Scripts

To ensure zero-friction onboarding across all operating systems, the root directory includes automated one-click scripts:

| Script | Platform | Key Operations |
| :--- | :--- | :--- |
| [`setup.sh`](../../../setup.sh) | Linux & macOS | 1. Checks Python 3.11+, Poetry, Node.js 18+, npm.<br>2. Generates `.env` with a secure random 64-char `JWT_SECRET_KEY` if missing.<br>3. Runs `poetry install` (backend dependencies).<br>4. Runs `npm ci` / `npm install` in `client/` (frontend dependencies) and records `.forge-deps.sha256` stamps via `scripts/sync_deps.py --stamp-only`.<br>5. Creates `data/portraits` storage directory.<br>6. Verifies MongoDB connectivity on port 27017. |
| [`start.sh`](../../../start.sh) | Linux & macOS | 1. Verifies prerequisites (invoking `./setup.sh` automatically if `.env` or `client/node_modules` are missing).<br>2. Runs `scripts/sync_deps.py` to hash `pyproject.toml`/`poetry.lock` and `client/package*.json`, automatically running `poetry install` or `npm ci` / `npm install` whenever new libraries are added.<br>3. Spawns FastAPI backend (`poetry run uvicorn server.main:app --reload --port 8000`).<br>4. Spawns Angular frontend (`npm start` on port 4200).<br>5. Attaches a POSIX `trap` on `EXIT INT TERM` to gracefully terminate all child processes upon `Ctrl+C`. |
| [`setup.ps1`](../../../setup.ps1) | Windows (PowerShell) | Full automated environment validation, `.env` generation with crypto-random JWT secret, `poetry install`, `npm ci` / `npm install`, `.forge-deps.sha256` stamp recording, and directory creation. |
| [`setup.bat`](../../../setup.bat) | Windows (Command Prompt) | Double-clickable batch wrapper around `setup.ps1` with PowerShell execution policy bypass. |
| [`start.ps1`](../../../start.ps1) | Windows (PowerShell) | Runs `scripts\sync_deps.py` to auto-install changed Poetry/npm libraries, then launches FastAPI and Angular in concurrent console windows. |
| [`start.bat`](../../../start.bat) | Windows (Command Prompt) | Checks `.env` & `client\node_modules`, runs `scripts\sync_deps.py` to auto-install changed libraries, and launches backend and frontend in dedicated console windows. |

---

## 🔑 Key Maintenance & Migration Scripts (`scripts/`)

| Script | Purpose | Command |
| :--- | :--- | :--- |
| [`sync_deps.py`](../../../scripts/sync_deps.py) | Automated SHA-256 dependency synchronizer invoked by `start.sh`/`start.ps1`/`start.bat`: hashes `pyproject.toml`/`poetry.lock` (stamp stored in active Poetry venv as `.forge-deps.sha256`) and `client/package*.json` (stamp in `client/node_modules/.forge-deps.sha256`), running `poetry install --no-interaction` or `npm ci --prefer-offline --no-audit` (with `npm install` fallback) only when manifests change. Supports `--stamp-only`. | `python3 scripts/sync_deps.py` |
| [`migrate_campaign_members.py`](../../../scripts/migrate_campaign_members.py) | Database migration: idempotently upserts embedded party records into `campaign_members` via `UpdateOne(..., {"$setOnInsert": ...}, upsert=True)` `bulk_write` (never wiping existing memberships/invitations) and ensures indexes via `server.db_async.init_indexes()`. | `poetry run python scripts/migrate_campaign_members.py` |
| [`seed_companions_and_sidekicks.py`](../../../scripts/seed_companions_and_sidekicks.py) | MongoDB catalog seeder & companion backfill: idempotently populates `official_sidekicks` and `companion_templates` across 2014 & 2024 editions and optionally migrates legacy embedded `characters.companions` into `db['companions']`. | `poetry run python scripts/seed_companions_and_sidekicks.py --backfill-characters` |
| [`cleanup_fake_users.py`](../../../scripts/cleanup_fake_users.py) | Removes synthetic QA/test user records matched by explicit `_build_fake_user_query(include_unknown=False)` patterns (`qa_`, `qadm_`, `qap*_`, `dm_vis_`, `p*_vis_`, `test_`, `@forge.dnd`/`@example.com`), cascading to campaigns, characters, and `cleanup_companions_for_user`; unknown non-allowlisted usernames require explicit `--include-unknown-users`. | `poetry run python scripts/cleanup_fake_users.py` |
| [`backfill_whisper_created_at.py`](../../../scripts/backfill_whisper_created_at.py) | Idempotently backfills BSON `created_at` timestamps on legacy whisper documents in MongoDB. | `poetry run python scripts/backfill_whisper_created_at.py` |
| [`migrate_vtt_scenes.py`](../../../scripts/migrate_vtt_scenes.py) | Migrates legacy single-map campaign VTT states into multi-scene document structures. | `poetry run python scripts/migrate_vtt_scenes.py` |
| [`promote_admin.py`](../../../scripts/promote_admin.py) | Promotes an existing user account to admin privileges via CLI. | `poetry run python scripts/promote_admin.py` |
| [`scripts/qa/simulate_session.py`](../../../scripts/qa/simulate_session.py) | Dual-mode multi-client QA session simulator (In-Person Tabletop Mobile Companion + Online VTT Desktop, including MongoDB Sidekicks, Spellcaster slot tracking, party sync, Long Rest reset, and PDF export). | `poetry run python scripts/qa/simulate_session.py --mode both` |
| [`scripts/qa/visual_party_playtest.py`](../../../scripts/qa/visual_party_playtest.py) | Concurrent headless Chromium Playwright playtest across DM (`1920x1080`), Mobile Companion (`390x844`), and Desktop VTT (`1440x900`). | `poetry run python scripts/qa/visual_party_playtest.py` |
| [`scripts/qa/e2e_browser_smoke.py`](../../../scripts/qa/e2e_browser_smoke.py) | Headless Chromium Playwright E2E smoke suite verifying `/login`, Desktop (`1440x900`) & Mobile Companion (`390x844`) Player sheets, and DM Workspace with hard fail on console/page errors (`#268`). | `poetry run python scripts/qa/e2e_browser_smoke.py` |
| [`test_gemini_connection.py`](../../../scripts/test_gemini_connection.py) | Diagnostics: tests `GEMINI_API_KEY` validity and live network communication with Google GenAI. | `poetry run python scripts/test_gemini_connection.py` |
| [`fetch_and_seed_spells.py`](../../../scripts/fetch_and_seed_spells.py) | Seeder: pulls standard 5e SRD spells from external sources into static JSON. | `poetry run python scripts/fetch_and_seed_spells.py` |
| [`update_classes_json.py`](../../../scripts/update_classes_json.py) | Updates class matrices, spell progressions, and subclass scaling definitions in `data/rules/classes.json`. | `poetry run python scripts/update_classes_json.py` |

---

## 📐 Invariants
1. **Root Import Resolution:** Scripts in `scripts/` append the project root directory to `sys.path` so they can import from `server` and `backend`.
2. **Idempotence:** Scripts are safe to execute repeatedly without duplicating records or corrupting database state.
3. **Cross-Platform Compatibility:** Setup scripts must not assume hardcoded absolute user home directories (e.g. `/home/dimitrisl`). All paths are dynamically derived from script directory anchors.
