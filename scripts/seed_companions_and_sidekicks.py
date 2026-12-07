#!/usr/bin/env python3
"""Seed MongoDB `official_sidekicks` & `companion_templates` and optionally backfill `companions`."""

import argparse
import asyncio
import datetime
import uuid
from typing import Any

from backend.core.schemas import CompanionSchema
from backend.services.companion_catalog_seed import (
    build_companion_template_docs,
    build_official_sidekick_docs,
    ensure_companion_catalog_seeded,
)
from backend.services.companion_service import sync_character_companions
from server.db_async import close_mongo_connection, connect_to_mongo, get_database, init_indexes


async def seed_into_db(db: Any, backfill_characters: bool = False) -> dict[str, int]:
    """Seed MongoDB catalog collections and optionally backfill embedded character companions."""
    counts = await ensure_companion_catalog_seeded(db, force=True)
    backfilled = 0
    if backfill_characters:
        now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
        cursor = db["characters"].find({"companions.0": {"$exists": True}})
        chars = await cursor.to_list(length=5000)
        for char_doc in chars:
            char_id = char_doc.get("char_id")
            owner_id = char_doc.get("owner_id")
            campaign_name = char_doc.get("active_campaign")
            had_missing_id = any(
                isinstance(c, dict) and not c.get("id") for c in (char_doc.get("companions") or [])
            )
            synced_char = sync_character_companions(char_doc)
            if had_missing_id and char_id:
                await db["characters"].update_one(
                    {"char_id": char_id},
                    {"$set": {"companions": synced_char.get("companions") or []}},
                )
            for comp in synced_char.get("companions") or []:
                if not comp.get("id"):
                    comp["id"] = str(uuid.uuid4())
                comp["char_id"] = char_id
                comp["owner_id"] = comp.get("owner_id") or owner_id
                if campaign_name and not comp.get("campaign_name"):
                    comp["campaign_name"] = campaign_name
                comp["updated_at"] = comp.get("updated_at") or now_iso
                validated = CompanionSchema.model_validate(comp, strict=False).model_dump()
                res = await db["companions"].update_one(
                    {"id": validated["id"]},
                    {"$setOnInsert": validated},
                    upsert=True,
                )
                if (
                    getattr(res, "upserted_id", None) is not None
                    or getattr(res, "matched_count", 0) == 0
                ):
                    backfilled += 1
        print(f"Backfilled {backfilled} companions across {len(chars)} characters.")
    return {
        "official_sidekicks": counts["official_sidekicks"],
        "companion_templates": counts["companion_templates"],
        "backfilled_companions": backfilled,
    }


async def seed_catalog_and_backfill(backfill_characters: bool = False) -> dict[str, int]:
    await connect_to_mongo()
    try:
        db = await get_database()
        await init_indexes(db)
        result = await seed_into_db(db, backfill_characters=backfill_characters)
        print(
            f"Seeded {len(build_official_sidekick_docs())} official_sidekicks "
            f"and {len(build_companion_template_docs())} companion_templates into MongoDB."
        )
        return result
    finally:
        await close_mongo_connection()


def main() -> None:
    parser = argparse.ArgumentParser(description="Seed Companion & Sidekick MongoDB collections")
    parser.add_argument(
        "--backfill-characters",
        action="store_true",
        help="Migrate existing embedded characters.companions into db['companions'].",
    )
    args = parser.parse_args()
    asyncio.run(seed_catalog_and_backfill(backfill_characters=args.backfill_characters))


if __name__ == "__main__":
    main()
