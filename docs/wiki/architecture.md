# 🏛️ Global Architecture (`docs/wiki/architecture.md`)

## 📌 Executive Summary
**Phyrexian Forge** is a specialized D&D (5e & 5.5e) suite providing AI-assisted character forging, strategic build validation, live Virtual Tabletop (VTT), combat initiative tracking, and real-time DM-player interaction.

The system is designed with a strict **layered architecture** and a clear separation of concerns between deterministic game mechanics and non-deterministic AI generation.

---

## 🛠️ Technology Stack

| Layer | Technology | Key Responsibility |
| :--- | :--- | :--- |
| **Frontend** | Angular 19 (Signals, RxJS, Tailwind v4 CSS-first tokens, `@angular/service-worker`) | Reactive Desktop VTT (`>= 1024px`) & Mobile Companion (`< 1024px`) UI, PWA installability & offline cached vault/dice mode, client-side state, 3D dice rendering, VTT grid, and WebSocket client. |
| **Backend Transport** | FastAPI, Python 3.13+ | RESTful endpoints (`/api/v1`, `/api/v1/health`), WebSocket channels (`/ws`), dependency injection, authentication. |
| **Persistence** | MongoDB Atlas (via Motor async driver) | Persistent storage for users, characters, campaigns, members, entities, and logs. |
| **Deployment** | Docker Compose (`Dockerfile.backend`, `Dockerfile.frontend`, `client/nginx.conf`, `docker-compose.yml`) | Multi-container production topology (MongoDB 7, non-root Python 3.13 Uvicorn API, Nginx reverse-proxy serving built Angular PWA + `/api/` & `/ws/` upgrades with persistent media volumes). |
| **Rules Engine** | Static JSON (`data/rules/`) + `RulesRepository` | Immutable source of truth for D&D 2014 & 2024 classes, spells, feats, and items. |
| **Calculation Engine** | `backend/services/stats_service.py` (facade over `backend/services/stats/`) | Single source of truth for derived statistics (AC, HP, Save DCs, Proficiencies). |
| **AI Engine** | Universal LangChain Engine (`langchain-core`, `gemini-3.5-flash` default) supporting Gemini, Claude, OpenAI, Groq, Ollama (local offline), and Custom OpenAI-compatible BYOK | Thematic generation, structured Pydantic `.with_structured_output()`, multimodal photo import, PDF module RAG (`ModuleDocumentStore`), and Gemini voice session processing. |

---

## 🧱 Layered Responsibility & Flow

```
[ Angular 19 Client ]
        │  ▲
        │  │ HTTP (REST) & WebSockets
        ▼  │
[ FastAPI Transport Layer ] (server/main.py, routers/, dependencies/)
        │  ▲
        │  │ Validated Schemas (backend/core/schemas.py)
        ▼  │
[ Business Services ] (backend/services/ - stats, validation, forge, vtt)
     │            │             │
     ▼            ▼             ▼
[ AI Engine ]  [ MongoDB ]  [ Rules Repository ]
(LangChain)   (Motor Async)   (data/rules/*.json)
```

1. **Client Layer:** Renders the dark "Phyrexian" aesthetic UI. Manages transient state using Angular 19 Signals in `CharacterStateService` and `CampaignStateService`.
2. **API Layer (`server/`):** Validates incoming requests via Pydantic schemas, verifies JWT credentials, enforces campaign RBAC roles (`require_campaign_role("dm")`), and delegates all domain work to services.
3. **Domain Service Layer (`backend/services/`):** Contains pure business logic decoupled from HTTP frameworks.
4. **Data Access Layer:**
   - **Dynamic Data:** Persisted asynchronously in MongoDB.
   - **Static Rules:** Loaded synchronously on startup into in-memory dictionaries with LRU caching.

---

## 🔒 Collaboration & Branching Rules
- **Full-Stack Delivery:** Features and bug fixes span both backend (`backend/`, `server/`) and frontend (`client/`), keeping deterministic rules synchronized across Python and `client/src/app/core/rules/`.
- **Git Branching Strategy:** All feature development merges via Pull Request into `dev`. Production releases target `main`. Normal development never commits directly to `dev` or `main`.
