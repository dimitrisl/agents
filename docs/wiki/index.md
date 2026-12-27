# 🧠 Phyrexian Forge — LLM Wiki & Knowledge Vault

Welcome to the centralized **LLM Wiki** for **Phyrexian Forge**. This knowledge base provides an architectural, operational, and procedural reference for AI assistants, agents, and developers navigating the codebase.

---

## 🗺️ Master Catalog & Routing Table

When investigating, planning, or executing tasks across the repository, consult the relevant wiki pages below:

### 🏛️ Core Architecture & Cross-Cutting Concepts
* **[Global Architecture](architecture.md):** 30,000-foot view of layers, tech stack, data flow, and state boundaries.
* **[Deterministic Rules Engine vs. AI](concepts/rules-engine.md):** The bio-mechanical boundary between static JSON rules and generative AI.
* **[Real-Time WebSockets](concepts/realtime-websockets.md):** Connection manager, auth frames, channel isolation, and broadcast mechanics.
* **[Authentication & Security](concepts/auth-and-security.md):** JWT authentication, RBAC authorization, and path safety sanitizers.
* **[Database Strategy & Race Condition Defenses](concepts/database-and-indexes.md):** MongoDB schema, collections, unique/query index catalog, and atomic operators.

---

### 📦 Subsystem Modules
* **[Server Core (`server/`)](modules/server.md):** FastAPI app factory, lifespan, config, and async Motor connection.
* **[Server Routers (`server/routers/`)](modules/server-routers.md):** REST and WebSocket endpoints, error handling, and payload schemas.
* **[Server Dependencies (`server/dependencies/`)](modules/server-dependencies.md):** Auth extraction and campaign RBAC access guards.
* **[Backend Core (`backend/core/`)](modules/backend-core.md):** Domain schemas (`schemas.py`), prompts, constants, and GenAI provider factory.
* **[Backend Services (`backend/services/`)](modules/backend-services.md):** Domain logic: calculation authority (`stats_service`), validation, character forge, and VTT service.
* **[Backend Repositories (`backend/repositories/`)](modules/backend-repositories.md):** Cached in-memory repository for static 2014 & 2024 D&D rulesets.
* **[Backend Utilities (`backend/utils/`)](modules/backend-utils.md):** Path & URL safety, audio/image validation, character import normalization, and PDF export/import engines.
* **[Static Rules Data (`data/rules/`)](modules/data-rules.md):** 2014 & 2024 JSON rule data catalog (classes, spells, feats, backgrounds, species).
* **[Maintenance & Setup Scripts (`scripts/`, Root)](modules/scripts.md):** One-click cross-platform setup/start scripts (Linux, macOS, Windows), dependency sync, catalog seeding, QA simulators, and bestiary import utilities.
* **[Frontend Architecture, DM Workspace & Forge (`client/src/app/`)](modules/client-architecture.md):** Angular 19 core state (`CharacterStateService`, Signals, optimistic locking), pure client rules (`core/rules/`), DM Workspace & VTT, Character Forge, Settings/Admin, and shared Phyrexian UI primitives.
* **[Player Companion & Character Sheet (`client/src/app/features/player/`)](modules/client-player.md):** Angular 19 reactive player sheet, portrait system (AI, URL, File Upload), multi-level build advisor, combat breakdown, and skills matrix.
* **[Testing Architecture (`tests/`)](modules/testing.md):** Test suite layout, fixtures, integration flows, and race condition tests.
