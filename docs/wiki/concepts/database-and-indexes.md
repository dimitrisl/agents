# 🗄️ Concept: Database Strategy & Race Condition Defenses (`docs/wiki/concepts/database-and-indexes.md`)

## 📌 Overview
Phyrexian Forge uses **MongoDB Atlas** accessed asynchronously via **Motor** (`AsyncIOMotorClient`). All dynamic entities (users, characters, campaigns, members, entities, session logs, whispers, roll requests) reside in a single database named `phyrexian_forge` (configurable via `settings.DATABASE_NAME`).

---

## 🗂️ Core Collections Schema

| Collection | Key Fields | Purpose |
| :--- | :--- | :--- |
| `users` | `id`, `username`, `password_hash`, `email`, `discord_id`, `token_version`, `must_change_password`, `is_demo`, `created_at` | User accounts, password/token-rotation credentials, and optional OAuth links. |
| `oauth_handoffs` | `jti`, `expires_at` | Single-use Discord OAuth2 `#code` handoff tracking with TTL expiration. |
| `characters` | `char_id`, `owner_id`, `char_name`, `char_class`, `char_level`, `stats`, `version`, `active_campaign` | Full character sheet documents. |
| `campaigns` | `campaign_name`, `owner_id`, `edition`, `invite_code`, `party`, `vtt_state` | Campaign metadata, party roster, and VTT grid state. |
| `campaign_story_scenes` | `scene_id`, `campaign_name`, `title`, `dm_notes`, `order`, `cards` | DM-only prepared narrative Story Scenes and ordered Visual Handout cards (`#288`). |
| `campaign_encounter_presets` | `preset_id`, `campaign_name`, `name`, `combatants` (with optional `loot_currency`/`loot_items`), `updated_at` | Reusable DM Encounter Library presets with optional pre-seeded monster corpse loot (`#276`). |
| `campaign_party_treasuries` | `campaign_name`, `currency`, `items`, `allow_player_withdraw`, `ledger` | Campaign-scoped Shared Party Treasury coin pool, unclaimed item stash, and audit ledger (`#276`). |
| `campaign_loot_containers` | `container_id`, `campaign_name`, `name`, `kind`, `combatant_id`, `is_revealed`, `is_locked`, `dm_notes`, `currency`, `items`, `version` | Corpse, chest, and stash loot containers with strict player redaction, optimistic `version` CAS & atomic claims (`#276`). |
| `campaign_quests` | `quest_id`, `campaign_name`, `title`, `status`, `summary`, `giver`, `location`, `objectives`, `is_revealed`, `dm_notes` | Campaign quest/milestone log curated by DM with strict player redaction of hidden quests and `dm_notes` (`#277`). |
| `campaign_chronicle_notes` | `note_id`, `campaign_name`, `title`, `content`, `category`, `pinned`, `author_user_id`, `author_char_id`, `created_at` | Collaborative shared party journal entries with verified hero attribution, author-scoped edit/delete & DM pinning (`#277`). |
| `campaign_members` | `campaign_id`, `user_id`, `role` (`dm`\|`player`), `character_id`, `character_ids`, `joined_at` | Campaign membership, permissions, and multi-character enrollment per user. |
| `campaign_entities` | `campaign_name`, `name`, `type`, `content`, `tags`, `created_at` | NPCs, locations, factions, and lore cards. |
| `session_logs` | `campaign_name`, `session_number`, `title`, `summary`, `real_world_date` | Chronological session recaps and journal. |
| `campaign_whispers` | `campaign_name`, `sender`, `sender_user_id`, `sender_character_id`, `recipient`, `recipient_user_id`, `recipient_character_id`, `message`, `timestamp` | In-game text messages and ID-disambiguated whispers. |
| `campaign_roll_requests` | `campaign_name`, `char_filename`, `target_char_id`, `target_owner_id`, `roll_type`, `stat`, `status`, `result` | Dice roll requests issued by DM. |
| `campaign_roll_logs` | `id`, `campaign_name`, `sender_user_id`, `sender_username`, `char_id`, `char_name`, `roll_label`, `roll_type`, `formula`, `total`, `visibility`, `created_at` | Persistent log of player sheet rolls (`public` or `dm`-whispered). |
| `homebrew_content` | `campaign_name`, `creator_dm_id`, `type`, `item_data` | Custom weapons, spells, and items scoped to a campaign. |
| `custom_monsters` | `id`, `name`, `creator_dm_id`, `is_public`, `cr_numeric`, `edition` | Custom DM and community homebrew monsters. |
| `official_monsters` | `id`, `name`, `edition`, `cr_numeric`, `type`, `stats`, `actions` | Scaled database vault of official 2014 & 2024 monsters. |
| `companions` | `id`, `owner_id`, `char_id`, `campaign_name`, `kind`, `sidekick_class`, `sidekick_subclass`, `sidekick_level`, `base_hp_max`, `base_ac`, `base_stats`, `spell_slots`, `version` | Live Companions, Summons & D&D Sidekicks synced with `characters` (`expected_version` CAS, zero CR limit). |
| `official_sidekicks` | `id`, `sidekick_class`, `edition`, `roles`, `asi_levels`, `features`, `slot_table` | Canonical 2014 & 2024 Sidekick classes (*Warrior*, *Expert*, *Spellcaster*) seeded in MongoDB (no static JSON in `data/rules/`). |
| `companion_templates` | `id`, `template_id`, `edition`, `kind`, `required_class`, `required_subclass`, `auto_scale` | Class companion blueprints (*Primal Companion*, *Steel Defender*, *Drake Companion*, *Eldritch Cannon*, *Steed*, *Familiar*) seeded in MongoDB. |
| `user_maps` | `map_id`, `owner_id`, `name`, `width`, `height`, `cell_size`, `theme`, `tiles`, `walls`, `lights`, `props`, `base_image_filename`, `updated_at` | Personal standalone Map Studio battlemaps (`/maps`) strictly isolated by `owner_id`. |
| `campaign_assets` | `filename`, `original_name`, `campaign_name`, `uploaded_by_user_id`, `kind`, `map_width`, `map_height`, `map_cell_size`, `source_map_id`, `created_at` | Campaign map/token/scene asset metadata including Map Studio grid dimensions for exact VTT alignment. |

---

## 🛡️ Index Catalog (`server/db_async.py`)

All collections are indexed defensively during startup via `init_indexes(database)`:

```python
INDEX_DEFINITIONS = [
    # Live messaging & rolls
    ("campaign_whispers", [("campaign_name", 1)], {"name": "idx_campaign_whispers_campaign_name"}),
    ("campaign_roll_requests", [("campaign_name", 1)], {"name": "idx_campaign_roll_requests_campaign_name"}),
    ("campaign_roll_logs", [("campaign_name", 1), ("created_at", -1)], {"name": "idx_campaign_roll_logs_campaign_created"}),

    # Characters: unique char_id plus query performance
    ("characters", [("char_id", 1)], {"unique": True, "name": "uniq_char_id"}),
    ("characters", [("owner_id", 1)], {"name": "idx_characters_owner_id"}),
    ("characters", [("active_campaign", 1)], {"name": "idx_characters_active_campaign"}),
    ("characters", [("char_id", 1), ("owner_id", 1)], {"name": "idx_characters_char_id_owner_id"}),

    # Users: unique username, unique id, and sparse unique discord_id
    ("users", [("username", 1)], {"unique": True, "name": "uniq_users_username"}),
    ("users", [("id", 1)], {"unique": True, "name": "uniq_users_id"}),
    ("users", [("discord_id", 1)], {"unique": True, "sparse": True, "name": "uniq_users_discord_id"}),

    # OAuth single-use handoff JTIs
    ("oauth_handoffs", [("jti", 1)], {"unique": True, "name": "uniq_oauth_handoffs_jti"}),
    ("oauth_handoffs", [("expires_at", 1)], {"expireAfterSeconds": 0, "name": "ttl_oauth_handoffs_expires_at"}),

    # Campaigns: unique campaign_name
    ("campaigns", [("campaign_name", 1)], {"unique": True, "name": "uniq_campaigns_campaign_name"}),

    # Campaign members: compound unique index to prevent duplicate joins
    ("campaign_members", [("campaign_id", 1), ("user_id", 1)], {"unique": True, "name": "uniq_campaign_members_campaign_user"}),

    # Entities, logs and DM story scenes
    ("campaign_entities", [("campaign_name", 1)], {"name": "idx_campaign_entities_campaign_name"}),
    ("session_logs", [("campaign_name", 1), ("session_number", -1)], {"name": "idx_session_logs_campaign_session"}),
    ("campaign_story_scenes", [("scene_id", 1)], {"unique": True, "name": "uniq_campaign_story_scenes_scene_id"}),
    ("campaign_story_scenes", [("campaign_name", 1), ("order", 1)], {"name": "idx_campaign_story_scenes_campaign_order"}),

    # Bestiary: custom monsters collection
    ("custom_monsters", [("id", 1)], {"unique": True, "name": "uniq_custom_monsters_id"}),
    ("custom_monsters", [("creator_dm_id", 1)], {"name": "idx_custom_monsters_creator_dm_id"}),
    ("custom_monsters", [("is_public", 1)], {"name": "idx_custom_monsters_is_public"}),
    ("custom_monsters", [("creator_dm_id", 1), ("is_public", 1)], {"name": "idx_custom_monsters_creator_public"}),

    # Bestiary: official monsters collection (seeded from 2014 & 2024 Monster Manuals)
    ("official_monsters", [("id", 1)], {"unique": True, "name": "uniq_official_monsters_id"}),
    ("official_monsters", [("edition", 1), ("cr_numeric", 1), ("name", 1)], {"name": "idx_official_monsters_edition_cr_name"}),
    ("official_monsters", [("edition", 1), ("type", 1)], {"name": "idx_official_monsters_edition_type"}),

    # DM Campaign Toolkit: Encounter Presets, Party Treasury & Corpse/Container Loot (#276)
    ("campaign_encounter_presets", [("preset_id", 1)], {"unique": True, "name": "uniq_campaign_encounter_presets_preset_id"}),
    ("campaign_encounter_presets", [("campaign_name", 1), ("updated_at", -1)], {"name": "idx_campaign_encounter_presets_campaign_updated"}),
    ("campaign_party_treasuries", [("campaign_name", 1)], {"unique": True, "name": "uniq_campaign_party_treasuries_campaign_name"}),
    ("campaign_loot_containers", [("container_id", 1)], {"unique": True, "name": "uniq_campaign_loot_containers_container_id"}),
    ("campaign_loot_containers", [("campaign_name", 1), ("is_revealed", 1), ("created_at", -1)], {"name": "idx_campaign_loot_containers_campaign_revealed_created"}),

    # Party Adventure Chronicle & Quest Log (#277)
    ("campaign_quests", [("quest_id", 1)], {"unique": True, "name": "uniq_campaign_quests_quest_id"}),
    ("campaign_quests", [("campaign_name", 1), ("is_revealed", 1), ("status", 1)], {"name": "idx_campaign_quests_campaign_revealed_status"}),
    ("campaign_chronicle_notes", [("note_id", 1)], {"unique": True, "name": "uniq_campaign_chronicle_notes_note_id"}),
    ("campaign_chronicle_notes", [("campaign_name", 1), ("pinned", -1), ("created_at", -1)], {"name": "idx_campaign_chronicle_notes_campaign_pinned_created"}),

    # Companions & Sidekicks (live instances + MongoDB-seeded catalogs)
    ("companions", [("id", 1)], {"unique": True, "name": "uniq_companions_id"}),
    ("companions", [("owner_id", 1)], {"name": "idx_companions_owner_id"}),
    ("companions", [("char_id", 1)], {"name": "idx_companions_char_id"}),
    ("companions", [("campaign_name", 1)], {"name": "idx_companions_campaign_name"}),
    ("companions", [("char_id", 1), ("kind", 1)], {"name": "idx_companions_char_kind"}),
    ("official_sidekicks", [("id", 1)], {"unique": True, "name": "uniq_official_sidekicks_id"}),
    ("official_sidekicks", [("sidekick_class", 1), ("edition", 1)], {"name": "idx_official_sidekicks_class_edition"}),
    ("companion_templates", [("id", 1)], {"unique": True, "name": "uniq_companion_templates_id"}),
    ("companion_templates", [("template_id", 1), ("edition", 1)], {"name": "idx_companion_templates_tpl_edition"}),

    # Campaign encounters, skeletons, homebrew & messaging query/upsert indexes
    ("campaign_encounters", [("campaign_name", 1)], {"unique": True, "name": "uniq_campaign_encounters_campaign_name"}),
    ("campaign_skeletons", [("campaign_name", 1)], {"unique": True, "name": "uniq_campaign_skeletons_campaign_name"}),
    ("homebrew_content", [("campaign_id", 1)], {"name": "idx_homebrew_content_campaign_id"}),
    ("campaign_members", [("user_id", 1)], {"name": "idx_campaign_members_user_id"}),
    ("campaign_members", [("campaign_id", 1), ("character_id", 1)], {"name": "idx_campaign_members_camp_char_id"}),
    ("campaign_whispers", [("id", 1)], {"name": "idx_campaign_whispers_id"}),
    ("campaign_whispers", [("campaign_name", 1), ("timestamp", -1)], {"name": "idx_campaign_whispers_campaign_timestamp"}),
    ("campaign_roll_requests", [("campaign_name", 1), ("id", 1)], {"name": "idx_campaign_roll_requests_camp_id"}),
    ("whisper_reports", [("whisper_id", 1), ("status", 1)], {"name": "idx_whisper_reports_whisper_status"}),

    # Standalone Map Studio personal user maps
    ("user_maps", [("map_id", 1)], {"unique": True, "name": "uniq_user_maps_map_id"}),
    ("user_maps", [("owner_id", 1), ("updated_at", -1)], {"name": "idx_user_maps_owner_updated"}),
]
```

---

## ⚡ Concurrency & Race Condition Invariants

1. **Defensive Index Startup:**
   - Index creation catches errors in individual `try/except` blocks. Pre-existing duplicates log an error but never crash server startup.

2. **DuplicateKeyError Handling:**
   - `auth_router.register`: Catches `DuplicateKeyError` and returns `HTTP 400 Bad Request`.
   - `campaign/crud.save_campaign` (re-exported via `campaign_router`): Uses `insert_one` for new campaigns and catches `DuplicateKeyError` to return `HTTP 409 Conflict`.
   - `campaign/crud.join_campaign_by_code` (re-exported via `campaign_router`): Checks existing membership in `campaign_members`. If the user has not joined yet, it executes `insert_one` with `character_id` and `character_ids` **before** updating `campaigns.party` or `characters.active_campaign` (catching `DuplicateKeyError` on races -> `HTTP 409 Conflict`). If the user is already a member and supplies a different owned character, it atomically enrolls the additional `char_id` via `$addToSet` on `character_ids` (rejecting duplicate enrollment of the *same* character with `HTTP 409 Conflict`).

3. **Optimistic Locking on Character Edits:**
   - Characters include an integer `version` field.
   - `PUT /characters/{char_id}` checks `{"version": client_version}` and increments on save (`$inc: {"version": 1}`). Concurrent writes trigger `HTTP 409 Conflict`.

4. **Atomic Positional Updates for VTT:**
   - Token moves in `vtt_service.py` use positional operator `vtt_state.tokens.$.x` rather than blind document replacement.

5. **Atomic Loot Claim & Treasury Transfers (`#276`):**
   - [`campaign_loot_service.py`](../../../backend/services/campaign_loot_service.py) uses atomic `find_one_and_update(..., return_document=ReturnDocument.BEFORE)` with `$pull` on `items.item_id` (and `$gte` coin filters with `$inc: {-amt}`) for both Shared Party Treasury claims/withdrawals and Corpse/Chest container claims, guaranteeing zero duplicate claims under concurrent player requests (`HTTP 409 Conflict` on losers) and rolling back the pull if character crediting fails.
