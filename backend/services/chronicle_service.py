"""
Party Adventure Chronicle & Quest Log Service (#277).

Provides:
- Anti-spoiler player redaction for Session Logs, Campaign Entities, and Quests.
- Atomic CRUD for Campaign Quests (DM-curated, optionally revealed to players).
- Collaborative Shared Party Notes with verified character attribution, author-scoped
  edit/delete, and DM moderation/pinning.
- Role-scoped real-time WebSocket broadcasts (`chronicle_update`) that never leak
  unrevealed DM prep mutations to players.
"""

from __future__ import annotations

import logging
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Set, Tuple

from bson.errors import InvalidId
from bson.objectid import ObjectId
from motor.motor_asyncio import AsyncIOMotorDatabase
from pymongo import ReturnDocument

from backend.core.schemas import (
    CampaignQuestSchema,
    ChronicleNoteCreateRequest,
    ChronicleNoteSchema,
    ChronicleNoteUpdateRequest,
    QuestCreateRequest,
    QuestUpdateRequest,
)

logger = logging.getLogger("PhyrexianForge.ChronicleService")

MAX_QUESTS_PER_CAMPAIGN = 200
MAX_NOTES_PER_CAMPAIGN = 300

_QUEST_STATUS_ORDER = {"active": 0, "completed": 1, "failed": 2}


class ChronicleServiceError(Exception):
    """Domain error with HTTP status code for Chronicle operations."""

    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _created_at_ts(val: Any) -> float:
    """Safely convert ISO string or native BSON datetime to Unix timestamp for sorting."""
    if isinstance(val, datetime):
        return val.timestamp()
    if isinstance(val, str) and val:
        try:
            return datetime.fromisoformat(val).timestamp()
        except ValueError:
            return 0.0
    return 0.0


def _dedupe_objectives(objectives: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Ensure every objective has a unique non-empty id."""
    seen: Set[str] = set()
    cleaned: List[Dict[str, Any]] = []
    for obj in objectives or []:
        oid = str(obj.get("id") or "").strip()
        if not oid or oid in seen:
            oid = str(uuid.uuid4())
        seen.add(oid)
        cleaned.append(
            {
                "id": oid,
                "text": str(obj.get("text") or "").strip()[:300],
                "completed": bool(obj.get("completed", False)),
            }
        )
    return cleaned


def redact_quest_for_player(quest_doc: Dict[str, Any]) -> Dict[str, Any]:
    """Return a player-safe copy of a quest document with DM-only notes removed."""
    safe = dict(quest_doc)
    safe.pop("_id", None)
    safe["dm_notes"] = None
    return safe


def redact_entity_for_player(entity_doc: Dict[str, Any]) -> Dict[str, Any]:
    """Return a player-safe copy of a revealed campaign entity with DM statblocks removed."""
    safe = dict(entity_doc)
    safe.pop("_id", None)
    safe["stats"] = None
    return safe


def redact_session_for_player(
    session_doc: Dict[str, Any],
    revealed_entity_ids: Set[str],
    revealed_entity_names: Set[str],
) -> Dict[str, Any]:
    """
    Return a player-safe copy of a revealed session log:
    - Strips internal `audio_file_id`.
    - Filters embedded `extracted_entities` so unrevealed entities never leak into
      a published session recap.
    - Strips DM statblock `stats` from embedded entities.
    """
    safe = dict(session_doc)
    safe["audio_file_id"] = None

    raw_entities = safe.get("extracted_entities") or []
    filtered_entities: List[Dict[str, Any]] = []
    for ent in raw_entities:
        if not isinstance(ent, dict):
            continue
        ent_id = str(ent.get("id") or ent.get("_id") or "").strip()
        ent_name = str(ent.get("name") or "").strip().lower()
        is_allowed = (ent_id and ent_id in revealed_entity_ids) or (
            not ent_id and ent_name in revealed_entity_names
        )
        if not is_allowed:
            continue
        safe_ent = dict(ent)
        safe_ent.pop("_id", None)
        safe_ent["stats"] = None
        safe_ent["is_revealed"] = True
        filtered_entities.append(safe_ent)

    safe["extracted_entities"] = filtered_entities
    return safe


async def broadcast_chronicle_update(
    campaign_name: str,
    section: str,
    action: str,
    *,
    dm_only: bool = False,
) -> None:
    """Broadcast a lightweight chronicle refresh event via WebSockets."""
    try:
        from server.routers.websocket_router import manager

        await manager.broadcast(
            campaign_name,
            {
                "type": "chronicle_update",
                "payload": {
                    "campaign_name": campaign_name,
                    "section": section,
                    "action": action,
                },
            },
            dm_only=dm_only,
        )
    except Exception as exc:
        logger.warning(
            "Failed to broadcast chronicle_update for %s (%s/%s): %s",
            campaign_name,
            section,
            action,
            exc,
        )


# ==========================================
# Quests
# ==========================================
async def list_quests(
    db: AsyncIOMotorDatabase,
    campaign_name: str,
    *,
    is_dm: bool,
) -> List[Dict[str, Any]]:
    query: Dict[str, Any] = {"campaign_name": campaign_name}
    if not is_dm:
        query["is_revealed"] = True

    cursor = db["campaign_quests"].find(query)
    docs = await cursor.to_list(length=MAX_QUESTS_PER_CAMPAIGN)

    cleaned: List[Dict[str, Any]] = []
    for doc in docs:
        doc.pop("_id", None)
        cleaned.append(doc if is_dm else redact_quest_for_player(doc))

    cleaned.sort(
        key=lambda q: (
            _QUEST_STATUS_ORDER.get(q.get("status", "active"), 99),
            -_created_at_ts(q.get("created_at")),
        )
    )
    return cleaned


async def create_quest(
    db: AsyncIOMotorDatabase,
    campaign_name: str,
    payload: QuestCreateRequest,
) -> Dict[str, Any]:
    count = await db["campaign_quests"].count_documents({"campaign_name": campaign_name})
    if count >= MAX_QUESTS_PER_CAMPAIGN:
        raise ChronicleServiceError(
            400, f"Campaign quest limit reached ({MAX_QUESTS_PER_CAMPAIGN})."
        )

    now = _now_iso()
    quest = CampaignQuestSchema(
        campaign_name=campaign_name,
        title=payload.title,
        status=payload.status,
        summary=payload.summary,
        giver=(payload.giver.strip() or None) if payload.giver is not None else None,
        location=(payload.location.strip() or None) if payload.location is not None else None,
        objectives=_dedupe_objectives([o.model_dump() for o in payload.objectives]),
        is_revealed=payload.is_revealed,
        dm_notes=payload.dm_notes,
        created_at=now,
        updated_at=now,
    )
    doc = quest.model_dump()
    await db["campaign_quests"].insert_one(dict(doc))
    return doc


async def update_quest(
    db: AsyncIOMotorDatabase,
    campaign_name: str,
    quest_id: str,
    payload: QuestUpdateRequest,
) -> Tuple[Dict[str, Any], bool]:
    """
    Atomically update a quest and return `(updated_doc, dm_only_broadcast)`.
    `dm_only_broadcast` is True only when the quest was hidden both before and after.
    """
    updates = payload.model_dump(exclude_unset=True)
    if "giver" in updates and updates["giver"] is not None:
        updates["giver"] = updates["giver"].strip() or None
    if "location" in updates and updates["location"] is not None:
        updates["location"] = updates["location"].strip() or None
    if "objectives" in updates and updates["objectives"] is not None:
        updates["objectives"] = _dedupe_objectives(updates["objectives"])
    updates["updated_at"] = _now_iso()

    before = await db["campaign_quests"].find_one_and_update(
        {"quest_id": quest_id, "campaign_name": campaign_name},
        {"$set": updates},
        return_document=ReturnDocument.BEFORE,
    )
    if not before:
        raise ChronicleServiceError(404, "Quest not found.")

    after = await db["campaign_quests"].find_one(
        {"quest_id": quest_id, "campaign_name": campaign_name}
    )
    if not after:
        merged = dict(before)
        merged.update(updates)
        after = merged

    after.pop("_id", None)
    was_revealed = bool(before.get("is_revealed", False))
    now_revealed = bool(after.get("is_revealed", False))
    dm_only = (not was_revealed) and (not now_revealed)
    return after, dm_only


async def delete_quest(
    db: AsyncIOMotorDatabase,
    campaign_name: str,
    quest_id: str,
) -> bool:
    """Delete a quest and return `dm_only_broadcast`."""
    deleted = await db["campaign_quests"].find_one_and_delete(
        {"quest_id": quest_id, "campaign_name": campaign_name}
    )
    if not deleted:
        raise ChronicleServiceError(404, "Quest not found.")
    return not bool(deleted.get("is_revealed", False))


# ==========================================
# Shared Party Notes
# ==========================================
async def list_notes(
    db: AsyncIOMotorDatabase,
    campaign_name: str,
) -> List[Dict[str, Any]]:
    cursor = (
        db["campaign_chronicle_notes"]
        .find({"campaign_name": campaign_name})
        .sort([("pinned", -1), ("created_at", -1)])
    )
    docs = await cursor.to_list(length=MAX_NOTES_PER_CAMPAIGN)
    for doc in docs:
        doc.pop("_id", None)
    return docs


async def create_note(
    db: AsyncIOMotorDatabase,
    campaign_name: str,
    user: Dict[str, Any],
    *,
    is_dm: bool,
    payload: ChronicleNoteCreateRequest,
) -> Dict[str, Any]:
    if payload.pinned and not is_dm:
        raise ChronicleServiceError(403, "Only the DM can pin chronicle notes.")

    count = await db["campaign_chronicle_notes"].count_documents({"campaign_name": campaign_name})
    if count >= MAX_NOTES_PER_CAMPAIGN:
        raise ChronicleServiceError(
            400, f"Campaign chronicle note limit reached ({MAX_NOTES_PER_CAMPAIGN})."
        )

    author_char_id: Optional[str] = None
    author_char_name: Optional[str] = None
    if payload.author_char_id:
        char_doc = await db["characters"].find_one({"char_id": payload.author_char_id})
        if not char_doc or char_doc.get("active_campaign") != campaign_name:
            raise ChronicleServiceError(403, "Selected character does not belong to this campaign.")
        if not is_dm and char_doc.get("owner_id") != user.get("id"):
            raise ChronicleServiceError(403, "You can only attribute notes to your own character.")
        author_char_id = char_doc["char_id"]
        author_char_name = char_doc.get("char_name") or None

    now = _now_iso()
    note = ChronicleNoteSchema(
        campaign_name=campaign_name,
        title=payload.title,
        content=payload.content,
        category=payload.category,
        pinned=bool(payload.pinned and is_dm),
        author_user_id=str(user.get("id") or ""),
        author_username=str(user.get("username") or "Adventurer"),
        author_char_id=author_char_id,
        author_char_name=author_char_name,
        created_at=now,
        updated_at=now,
    )
    doc = note.model_dump()
    await db["campaign_chronicle_notes"].insert_one(dict(doc))
    return doc


async def update_note(
    db: AsyncIOMotorDatabase,
    campaign_name: str,
    note_id: str,
    user: Dict[str, Any],
    *,
    is_dm: bool,
    payload: ChronicleNoteUpdateRequest,
) -> Dict[str, Any]:
    existing = await db["campaign_chronicle_notes"].find_one(
        {"note_id": note_id, "campaign_name": campaign_name}
    )
    if not existing:
        raise ChronicleServiceError(404, "Chronicle note not found.")

    if not is_dm and existing.get("author_user_id") != str(user.get("id") or ""):
        raise ChronicleServiceError(403, "You can only edit your own chronicle notes.")

    updates = payload.model_dump(exclude_unset=True)
    if "pinned" in updates and not is_dm:
        raise ChronicleServiceError(403, "Only the DM can pin or unpin chronicle notes.")

    updates["updated_at"] = _now_iso()
    updated = await db["campaign_chronicle_notes"].find_one_and_update(
        {"note_id": note_id, "campaign_name": campaign_name},
        {"$set": updates},
        return_document=ReturnDocument.AFTER,
    )
    if not updated:
        raise ChronicleServiceError(404, "Chronicle note not found.")
    updated.pop("_id", None)
    return updated


async def delete_note(
    db: AsyncIOMotorDatabase,
    campaign_name: str,
    note_id: str,
    user: Dict[str, Any],
    *,
    is_dm: bool,
) -> None:
    existing = await db["campaign_chronicle_notes"].find_one(
        {"note_id": note_id, "campaign_name": campaign_name}
    )
    if not existing:
        raise ChronicleServiceError(404, "Chronicle note not found.")

    if not is_dm and existing.get("author_user_id") != str(user.get("id") or ""):
        raise ChronicleServiceError(403, "You can only delete your own chronicle notes.")

    result = await db["campaign_chronicle_notes"].delete_one(
        {"note_id": note_id, "campaign_name": campaign_name}
    )
    if result.deleted_count == 0:
        raise ChronicleServiceError(404, "Chronicle note not found.")


# ==========================================
# Entity Reveal Toggle
# ==========================================
async def set_entity_reveal(
    db: AsyncIOMotorDatabase,
    campaign_name: str,
    entity_id: str,
    is_revealed: bool,
) -> Tuple[Dict[str, Any], bool]:
    """
    Toggle `is_revealed` on a campaign entity.
    Returns `(updated_entity_doc, dm_only_broadcast)`.
    """
    try:
        obj_id = ObjectId(entity_id)
    except InvalidId:
        raise ChronicleServiceError(400, "Invalid entity ID.")

    before = await db["campaign_entities"].find_one_and_update(
        {"_id": obj_id, "campaign_name": campaign_name},
        {"$set": {"is_revealed": bool(is_revealed)}},
        return_document=ReturnDocument.BEFORE,
    )
    if not before:
        raise ChronicleServiceError(404, "Entity not found.")

    after = await db["campaign_entities"].find_one({"_id": obj_id, "campaign_name": campaign_name})
    if not after:
        after = dict(before)
        after["is_revealed"] = bool(is_revealed)

    after["id"] = str(after.pop("_id"))
    was_revealed = bool(before.get("is_revealed", False))
    now_revealed = bool(after.get("is_revealed", False))
    dm_only = (not was_revealed) and (not now_revealed)
    return after, dm_only
