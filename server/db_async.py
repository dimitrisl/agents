import logging

import pymongo
from motor.motor_asyncio import AsyncIOMotorClient

from server.config import settings

logger = logging.getLogger("PhyrexianForge.AsyncDB")

client: AsyncIOMotorClient = None


INDEX_DEFINITIONS = [
    # Campaign live messaging & roll requests
    (
        "campaign_whispers",
        [("campaign_name", pymongo.ASCENDING)],
        {"name": "idx_campaign_whispers_campaign_name"},
    ),
    (
        "campaign_roll_requests",
        [("campaign_name", pymongo.ASCENDING)],
        {"name": "idx_campaign_roll_requests_campaign_name"},
    ),
    (
        "campaign_roll_logs",
        [("campaign_name", pymongo.ASCENDING), ("created_at", pymongo.DESCENDING)],
        {"name": "idx_campaign_roll_logs_campaign_created"},
    ),
    # Characters: unique char_id plus query performance indexes
    ("characters", [("char_id", pymongo.ASCENDING)], {"unique": True, "name": "uniq_char_id"}),
    ("characters", [("owner_id", pymongo.ASCENDING)], {"name": "idx_characters_owner_id"}),
    (
        "characters",
        [("active_campaign", pymongo.ASCENDING)],
        {"name": "idx_characters_active_campaign"},
    ),
    (
        "characters",
        [("char_id", pymongo.ASCENDING), ("owner_id", pymongo.ASCENDING)],
        {"name": "idx_characters_char_id_owner_id"},
    ),
    # Users: globally unique username, unique id, and sparse unique Discord ID
    ("users", [("username", pymongo.ASCENDING)], {"unique": True, "name": "uniq_users_username"}),
    ("users", [("id", pymongo.ASCENDING)], {"unique": True, "name": "uniq_users_id"}),
    (
        "users",
        [("discord_id", pymongo.ASCENDING)],
        {"unique": True, "sparse": True, "name": "uniq_users_discord_id"},
    ),
    # OAuth single-use handoff JTIs (#266) — unique jti + automatic TTL cleanup
    (
        "oauth_handoffs",
        [("jti", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_oauth_handoffs_jti"},
    ),
    (
        "oauth_handoffs",
        [("expires_at", pymongo.ASCENDING)],
        {"expireAfterSeconds": 0, "name": "ttl_oauth_handoffs_expires_at"},
    ),
    # Campaigns: unique campaign_name and unique sparse invite_code
    (
        "campaigns",
        [("campaign_name", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_campaigns_campaign_name"},
    ),
    (
        "campaigns",
        [("invite_code", pymongo.ASCENDING)],
        {"unique": True, "sparse": True, "name": "uniq_campaigns_invite_code"},
    ),
    # Campaign members: compound unique index on (campaign_id, user_id) to prevent duplicate memberships
    (
        "campaign_members",
        [("campaign_id", pymongo.ASCENDING), ("user_id", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_campaign_members_campaign_user"},
    ),
    # Campaign entities: query index on campaign_name
    (
        "campaign_entities",
        [("campaign_name", pymongo.ASCENDING)],
        {"name": "idx_campaign_entities_campaign_name"},
    ),
    # Session logs: compound query index on (campaign_name ASC, session_number DESC)
    (
        "session_logs",
        [("campaign_name", pymongo.ASCENDING), ("session_number", pymongo.DESCENDING)],
        {"name": "idx_session_logs_campaign_session"},
    ),
    # Whisper TTL index (#155) - expires after WHISPER_RETENTION_DAYS unless has_open_report is True
    (
        "campaign_whispers",
        [("created_at", pymongo.ASCENDING)],
        {
            "name": "ttl_campaign_whispers_created_at",
            "expireAfterSeconds": settings.WHISPER_RETENTION_DAYS * 86400,
            "partialFilterExpression": {"has_open_report": {"$eq": False}},
        },
    ),
    # Whisper reports (#155)
    (
        "whisper_reports",
        [("report_id", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_whisper_reports_report_id"},
    ),
    (
        "whisper_reports",
        [("status", pymongo.ASCENDING), ("created_at", pymongo.DESCENDING)],
        {"name": "idx_whisper_reports_status_created"},
    ),
    # VTT Scenes, History & Assets (#156)
    (
        "campaign_scenes",
        [("scene_id", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_campaign_scenes_scene_id"},
    ),
    (
        "campaign_scenes",
        [("campaign_name", pymongo.ASCENDING), ("order", pymongo.ASCENDING)],
        {"name": "idx_campaign_scenes_campaign_order"},
    ),
    (
        "campaign_scene_history",
        [("campaign_name", pymongo.ASCENDING), ("activated_at", pymongo.DESCENDING)],
        {"name": "idx_campaign_scene_history_campaign_activated"},
    ),
    (
        "campaign_assets",
        [("filename", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_campaign_assets_filename"},
    ),
    (
        "campaign_assets",
        [("campaign_name", pymongo.ASCENDING)],
        {"name": "idx_campaign_assets_campaign_name"},
    ),
    # DM Story Scenes & Visual Handouts (#288)
    (
        "campaign_story_scenes",
        [("scene_id", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_campaign_story_scenes_scene_id"},
    ),
    (
        "campaign_story_scenes",
        [("campaign_name", pymongo.ASCENDING), ("order", pymongo.ASCENDING)],
        {"name": "idx_campaign_story_scenes_campaign_order"},
    ),
    # Bestiary: custom monsters collection (#Milestone 2)
    (
        "custom_monsters",
        [("id", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_custom_monsters_id"},
    ),
    (
        "custom_monsters",
        [("creator_dm_id", pymongo.ASCENDING)],
        {"name": "idx_custom_monsters_creator_dm_id"},
    ),
    (
        "custom_monsters",
        [("is_public", pymongo.ASCENDING)],
        {"name": "idx_custom_monsters_is_public"},
    ),
    (
        "custom_monsters",
        [("creator_dm_id", pymongo.ASCENDING), ("is_public", pymongo.ASCENDING)],
        {"name": "idx_custom_monsters_creator_public"},
    ),
    # Bestiary: official monsters collection (seeded from 2014 & 2024 Monster Manuals)
    (
        "official_monsters",
        [("id", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_official_monsters_id"},
    ),
    (
        "official_monsters",
        [
            ("edition", pymongo.ASCENDING),
            ("cr_numeric", pymongo.ASCENDING),
            ("name", pymongo.ASCENDING),
        ],
        {"name": "idx_official_monsters_edition_cr_name"},
    ),
    (
        "official_monsters",
        [("edition", pymongo.ASCENDING), ("type", pymongo.ASCENDING)],
        {"name": "idx_official_monsters_edition_type"},
    ),
    # DM Campaign Toolkit: Saved Encounter Presets, Party Treasury & Corpse/Container Loot (#276)
    (
        "campaign_encounter_presets",
        [("preset_id", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_campaign_encounter_presets_preset_id"},
    ),
    (
        "campaign_encounter_presets",
        [("campaign_name", pymongo.ASCENDING), ("updated_at", pymongo.DESCENDING)],
        {"name": "idx_campaign_encounter_presets_campaign_updated"},
    ),
    (
        "campaign_party_treasuries",
        [("campaign_name", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_campaign_party_treasuries_campaign_name"},
    ),
    (
        "campaign_loot_containers",
        [("container_id", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_campaign_loot_containers_container_id"},
    ),
    (
        "campaign_loot_containers",
        [
            ("campaign_name", pymongo.ASCENDING),
            ("is_revealed", pymongo.ASCENDING),
            ("created_at", pymongo.DESCENDING),
        ],
        {"name": "idx_campaign_loot_containers_campaign_revealed_created"},
    ),
    # Party Adventure Chronicle & Quest Log (#277)
    (
        "campaign_quests",
        [("quest_id", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_campaign_quests_quest_id"},
    ),
    (
        "campaign_quests",
        [
            ("campaign_name", pymongo.ASCENDING),
            ("is_revealed", pymongo.ASCENDING),
            ("status", pymongo.ASCENDING),
        ],
        {"name": "idx_campaign_quests_campaign_revealed_status"},
    ),
    (
        "campaign_chronicle_notes",
        [("note_id", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_campaign_chronicle_notes_note_id"},
    ),
    (
        "campaign_chronicle_notes",
        [
            ("campaign_name", pymongo.ASCENDING),
            ("pinned", pymongo.DESCENDING),
            ("created_at", pymongo.DESCENDING),
        ],
        {"name": "idx_campaign_chronicle_notes_campaign_pinned_created"},
    ),
    # Companions & Sidekicks (live instances + MongoDB-seeded catalogs)
    (
        "companions",
        [("id", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_companions_id"},
    ),
    (
        "companions",
        [("owner_id", pymongo.ASCENDING)],
        {"name": "idx_companions_owner_id"},
    ),
    (
        "companions",
        [("char_id", pymongo.ASCENDING)],
        {"name": "idx_companions_char_id"},
    ),
    (
        "companions",
        [("campaign_name", pymongo.ASCENDING)],
        {"name": "idx_companions_campaign_name"},
    ),
    (
        "companions",
        [("char_id", pymongo.ASCENDING), ("kind", pymongo.ASCENDING)],
        {"name": "idx_companions_char_kind"},
    ),
    (
        "official_sidekicks",
        [("id", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_official_sidekicks_id"},
    ),
    (
        "official_sidekicks",
        [("sidekick_class", pymongo.ASCENDING), ("edition", pymongo.ASCENDING)],
        {"name": "idx_official_sidekicks_class_edition"},
    ),
    (
        "companion_templates",
        [("id", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_companion_templates_id"},
    ),
    (
        "companion_templates",
        [("template_id", pymongo.ASCENDING), ("edition", pymongo.ASCENDING)],
        {"name": "idx_companion_templates_tpl_edition"},
    ),
    # Campaign encounters, skeletons, homebrew & messaging query/upsert indexes
    (
        "campaign_encounters",
        [("campaign_name", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_campaign_encounters_campaign_name"},
    ),
    (
        "campaign_skeletons",
        [("campaign_name", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_campaign_skeletons_campaign_name"},
    ),
    (
        "homebrew_content",
        [("campaign_id", pymongo.ASCENDING)],
        {"name": "idx_homebrew_content_campaign_id"},
    ),
    (
        "campaign_members",
        [("user_id", pymongo.ASCENDING)],
        {"name": "idx_campaign_members_user_id"},
    ),
    (
        "campaign_members",
        [("campaign_id", pymongo.ASCENDING), ("character_id", pymongo.ASCENDING)],
        {"name": "idx_campaign_members_camp_char_id"},
    ),
    (
        "campaign_whispers",
        [("id", pymongo.ASCENDING)],
        {"name": "idx_campaign_whispers_id"},
    ),
    (
        "campaign_whispers",
        [("campaign_name", pymongo.ASCENDING), ("timestamp", pymongo.DESCENDING)],
        {"name": "idx_campaign_whispers_campaign_timestamp"},
    ),
    (
        "campaign_roll_requests",
        [("campaign_name", pymongo.ASCENDING), ("id", pymongo.ASCENDING)],
        {"name": "idx_campaign_roll_requests_camp_id"},
    ),
    (
        "whisper_reports",
        [("whisper_id", pymongo.ASCENDING), ("status", pymongo.ASCENDING)],
        {"name": "idx_whisper_reports_whisper_status"},
    ),
    # Standalone Map Studio personal user maps
    (
        "user_maps",
        [("map_id", pymongo.ASCENDING)],
        {"unique": True, "name": "uniq_user_maps_map_id"},
    ),
    (
        "user_maps",
        [("owner_id", pymongo.ASCENDING), ("updated_at", pymongo.DESCENDING)],
        {"name": "idx_user_maps_owner_updated"},
    ),
]


async def init_indexes(database):
    """
    Ensure all required unique and query performance indexes exist in MongoDB.
    Each index creation is isolated in its own try/except block so that pre-existing
    duplicate entries or conflicts in one collection never crash server startup
    or block other indexes from being created.
    """
    for coll_name, keys, kwargs in INDEX_DEFINITIONS:
        idx_name = kwargs.get("name", str(keys))
        try:
            await database[coll_name].create_index(keys, **kwargs)
            logger.info("Ensured index '%s' on collection '%s'", idx_name, coll_name)
        except Exception as e:
            err_str = str(e)
            if "Index already exists with a different name" in err_str:
                logger.info(
                    "Index '%s' on collection '%s' already exists with a different name: %s",
                    idx_name,
                    coll_name,
                    e,
                )
            else:
                logger.error(
                    "Failed to create index '%s' on collection '%s' "
                    "(duplicate entries or conflict already present?): %s",
                    idx_name,
                    coll_name,
                    e,
                )


async def connect_to_mongo():
    global client
    logger.info("Connecting to MongoDB Atlas async via Motor...")
    client = AsyncIOMotorClient(settings.MONGO_URI, serverSelectionTimeoutMS=2000)

    # Defensively check connectivity before attempting to create indexes
    try:
        await client.admin.command("ping")
        database = client[settings.DATABASE_NAME]
        await init_indexes(database)
        logger.info("Async MongoDB connection and indexes initialized.")
    except Exception as e:
        logger.warning(
            "MongoDB ping/connect failed (%s). Skipping index initialization (offline/testing environment).",
            e,
        )


async def close_mongo_connection():
    global client
    logger.info("Closing async MongoDB connection...")
    if client:
        client.close()
        client = None
        logger.info("Async MongoDB connection closed.")


async def get_database():
    global client
    if client is None:
        client = AsyncIOMotorClient(settings.MONGO_URI, serverSelectionTimeoutMS=2000)
    return client[settings.DATABASE_NAME]
