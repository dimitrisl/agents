import logging
from datetime import datetime, timezone
from typing import List

from bson.errors import InvalidId
from bson.objectid import ObjectId
from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile, status
from motor.motor_asyncio import AsyncIOMotorDatabase
from pydantic import BaseModel
from pymongo import ReturnDocument

from backend.core.schemas import (
    CampaignEntitySchema,
    SessionCreateRequest,
    SessionLogSchema,
    SessionPrepSchema,
    SessionUpdateRequest,
    SuccessResponseSchema,
)
from backend.services.chronicle_service import (
    broadcast_chronicle_update,
    redact_session_for_player,
)
from backend.services.session_service import SessionService
from backend.utils.audio_validator import format_file_size_limit, validate_audio_metadata
from server.config import settings
from server.db_async import get_database
from server.dependencies.campaign import require_campaign_member, require_campaign_role
from server.rate_limiter import limiter

logger = logging.getLogger(__name__)


class PrepRequest(BaseModel):
    dm_ideas: str = ""


class TextSessionRequest(BaseModel):
    session_number: int
    notes: str


router = APIRouter(tags=["sessions"])
session_service = SessionService()


async def _persist_extracted_entities(
    db: AsyncIOMotorDatabase,
    campaign_name: str,
    raw_entities: List[dict],
    *,
    include_location: bool = False,
) -> List[CampaignEntitySchema]:
    """Persist genuinely new AI-extracted entities while deduplicating against existing campaign lore."""
    if not isinstance(raw_entities, list) or not raw_entities:
        return []

    existing_cursor = db.campaign_entities.find(
        {"campaign_name": campaign_name},
        {
            "_id": 1,
            "name": 1,
            "type": 1,
            "content": 1,
            "tags": 1,
            "is_revealed": 1,
            "created_at": 1,
            "current_location_id": 1,
        },
    )
    existing_docs = await existing_cursor.to_list(length=2000)
    existing_by_key: dict[tuple[str, str], dict] = {}
    for doc in existing_docs:
        k_name = str(doc.get("name") or "").strip().lower()
        k_type = str(doc.get("type") or "lore").strip().lower()
        if k_name:
            existing_by_key.setdefault((k_name, k_type), doc)

    extracted_entities: List[CampaignEntitySchema] = []
    new_schemas: List[CampaignEntitySchema] = []
    docs_to_insert: List[dict] = []
    seen_batch_keys: set[tuple[str, str]] = set()
    now = datetime.now(timezone.utc)

    for ent_data in raw_entities:
        if not isinstance(ent_data, dict):
            continue
        ent_name = str(ent_data.get("name") or "Unknown Entity").strip() or "Unknown Entity"
        ent_type = str(ent_data.get("type") or "lore").strip().lower() or "lore"
        key = (ent_name.lower(), ent_type)
        if key in seen_batch_keys:
            continue
        seen_batch_keys.add(key)

        existing = existing_by_key.get(key)
        if existing is not None:
            raw_existing_tags = existing.get("tags")
            clean_existing_tags = (
                [str(t) for t in raw_existing_tags if t is not None]
                if isinstance(raw_existing_tags, list)
                else []
            )
            extracted_entities.append(
                CampaignEntitySchema(
                    id=str(existing.get("_id", "")),
                    campaign_name=campaign_name,
                    name=str(existing.get("name") or ent_name),
                    type=str(existing.get("type") or ent_type),
                    content=str(existing.get("content") or ""),
                    tags=clean_existing_tags,
                    is_revealed=bool(existing.get("is_revealed", False)),
                    current_location_id=existing.get("current_location_id"),
                    created_at=existing.get("created_at") or now,
                )
            )
            continue

        raw_tags = ent_data.get("tags")
        clean_tags = (
            [str(t) for t in raw_tags if t is not None] if isinstance(raw_tags, list) else []
        )
        kwargs = {
            "campaign_name": campaign_name,
            "name": ent_name,
            "type": ent_type,
            "content": str(ent_data.get("content") or ""),
            "tags": clean_tags,
            "created_at": now,
        }
        if include_location:
            raw_loc = ent_data.get("current_location_id")
            kwargs["current_location_id"] = str(raw_loc) if raw_loc is not None else None
        ent_schema = CampaignEntitySchema(**kwargs)
        extracted_entities.append(ent_schema)
        new_schemas.append(ent_schema)
        docs_to_insert.append(ent_schema.model_dump(exclude={"id"}))

    if docs_to_insert:
        result = await db.campaign_entities.insert_many(docs_to_insert)
        for schema, inserted_id in zip(new_schemas, result.inserted_ids):
            schema.id = str(inserted_id)

    return extracted_entities


@router.get("/campaigns/{name}/sessions", response_model=List[SessionLogSchema])
async def get_sessions(
    name: str,
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm", "player")),
):
    """Get session logs for a campaign (DM sees all; players see only revealed logs with redacted entities)."""
    is_dm = campaign_member.get("role") == "dm"
    query: dict = {"campaign_name": name}
    if not is_dm:
        query["is_revealed"] = True

    cursor = db.session_logs.find(query).sort("session_number", -1)
    sessions = await cursor.to_list(length=100)

    revealed_ids: set[str] = set()
    revealed_names: set[str] = set()
    if not is_dm and sessions:
        ent_cursor = db.campaign_entities.find(
            {"campaign_name": name, "is_revealed": True}, {"_id": 1, "name": 1}
        )
        for ent in await ent_cursor.to_list(length=500):
            if ent.get("_id") is not None:
                revealed_ids.add(str(ent["_id"]))
            if ent.get("name"):
                revealed_names.add(str(ent["name"]).strip().lower())

    # Map _id to id and redact for players
    result_sessions: list[dict] = []
    for s in sessions:
        s["id"] = str(s.pop("_id"))
        if not is_dm:
            s = redact_session_for_player(s, revealed_ids, revealed_names)
        result_sessions.append(s)

    return result_sessions


@router.post("/campaigns/{name}/sessions", response_model=SessionLogSchema, status_code=201)
async def create_manual_session(
    name: str,
    payload: SessionCreateRequest,
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Create a manual DM session recap without AI audio/text processing."""
    now = datetime.now(timezone.utc)
    session_log = SessionLogSchema(
        campaign_name=name,
        session_number=payload.session_number,
        title=payload.title,
        session_type="manual",
        summary=payload.summary,
        highlights=payload.highlights,
        in_game_date=(payload.in_game_date.strip() or None)
        if payload.in_game_date is not None
        else None,
        real_world_date=now,
        is_revealed=payload.is_revealed,
        created_at=now,
        updated_at=now,
    )
    result = await db.session_logs.insert_one(session_log.model_dump(exclude={"id"}))
    session_log.id = str(result.inserted_id)

    await broadcast_chronicle_update(name, "sessions", "created", dm_only=not payload.is_revealed)
    return session_log


@router.patch("/campaigns/{name}/sessions/{session_id}", response_model=SessionLogSchema)
async def update_session(
    name: str,
    session_id: str,
    payload: SessionUpdateRequest,
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Update a session log's title, recap, highlights, in-game date, or player visibility (DM only)."""
    try:
        obj_id = ObjectId(session_id)
    except InvalidId:
        raise HTTPException(status_code=400, detail="Invalid session ID.")

    updates = payload.model_dump(exclude_unset=True)
    if "in_game_date" in updates and updates["in_game_date"] is not None:
        updates["in_game_date"] = updates["in_game_date"].strip() or None
    updates["updated_at"] = datetime.now(timezone.utc)

    before = await db.session_logs.find_one_and_update(
        {"_id": obj_id, "campaign_name": name},
        {"$set": updates},
        return_document=ReturnDocument.BEFORE,
    )
    if not before:
        raise HTTPException(status_code=404, detail="Session log not found.")

    after = dict(before)
    after.update(updates)
    after["id"] = str(after.pop("_id"))
    was_revealed = bool(before.get("is_revealed", False))
    now_revealed = bool(after.get("is_revealed", False))
    dm_only = (not was_revealed) and (not now_revealed)

    await broadcast_chronicle_update(
        name,
        "sessions",
        "revealed" if (not was_revealed and now_revealed) else "updated",
        dm_only=dm_only,
    )
    return after


@router.delete("/campaigns/{name}/sessions/{session_id}", response_model=SuccessResponseSchema)
async def delete_session(
    name: str,
    session_id: str,
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Delete a session log (DM only)."""
    try:
        obj_id = ObjectId(session_id)
    except InvalidId:
        raise HTTPException(status_code=400, detail="Invalid session ID.")

    deleted = await db.session_logs.find_one_and_delete({"_id": obj_id, "campaign_name": name})
    if not deleted:
        raise HTTPException(status_code=404, detail="Session log not found.")

    await broadcast_chronicle_update(
        name, "sessions", "deleted", dm_only=not bool(deleted.get("is_revealed", False))
    )
    return {"success": True, "message": "Session log deleted."}


@router.post("/campaigns/{name}/sessions/audio", response_model=SessionLogSchema)
@limiter.limit(settings.AUDIO_SESSION_RATE_LIMIT)
async def process_audio_session(
    request: Request,
    name: str,
    session_number: int = Form(...),
    audio_file: UploadFile = File(...),
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Upload an audio file, generate transcription and extract entities via AI."""
    # Fast reject if Content-Length header is present and exceeds max cap
    content_length_header = request.headers.get("content-length")
    if content_length_header:
        try:
            if int(content_length_header) > settings.MAX_AUDIO_FILE_SIZE_BYTES:
                limit_str = format_file_size_limit(settings.MAX_AUDIO_FILE_SIZE_BYTES)
                raise HTTPException(
                    status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                    detail=f"File size exceeds the maximum allowed limit of {limit_str}.",
                )
        except ValueError:
            pass

    # Validate file extension and MIME type
    validate_audio_metadata(audio_file)

    try:
        # Process audio and extract data
        ai_result = await session_service.process_audio_session(
            campaign_name=name, session_number=session_number, audio_file=audio_file
        )

        extracted_entities = await _persist_extracted_entities(
            db, name, ai_result.get("extracted_entities", []), include_location=False
        )

        # Create session log
        session_log = SessionLogSchema(
            campaign_name=name,
            session_number=session_number,
            title=ai_result.get("title", f"Session {session_number}"),
            summary=ai_result.get("summary", ""),
            real_world_date=datetime.now(timezone.utc),
            extracted_entities=extracted_entities,
            audio_file_id=ai_result.get("audio_file_id"),
            created_at=datetime.now(timezone.utc),
        )

        result = await db.session_logs.insert_one(session_log.model_dump(exclude={"id"}))
        session_log.id = str(result.inserted_id)

        await broadcast_chronicle_update(name, "sessions", "created", dm_only=True)
        return session_log

    except HTTPException:
        raise
    except Exception as e:
        logger.error("Failed to process audio session: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to process audio session.")


@router.post("/campaigns/{name}/sessions/text", response_model=SessionLogSchema)
@limiter.limit(settings.AI_RATE_LIMIT)
async def process_text_session(
    request: Request,
    name: str,
    payload: TextSessionRequest,
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Process raw text session notes, generate a structured log and extract entities via AI."""
    try:
        # Process text and extract data
        ai_result = await session_service.process_text_session(
            campaign_name=name, session_number=payload.session_number, notes=payload.notes
        )

        extracted_entities = await _persist_extracted_entities(
            db, name, ai_result.get("extracted_entities", []), include_location=True
        )

        # Create session log
        session_log = SessionLogSchema(
            campaign_name=name,
            session_number=payload.session_number,
            title=ai_result.get("title", f"Session {payload.session_number}"),
            session_type="text",
            summary=ai_result.get("summary", ""),
            real_world_date=datetime.now(timezone.utc),
            extracted_entities=extracted_entities,
            created_at=datetime.now(timezone.utc),
        )

        result = await db.session_logs.insert_one(session_log.model_dump(exclude={"id"}))
        session_log.id = str(result.inserted_id)

        await broadcast_chronicle_update(name, "sessions", "created", dm_only=True)
        return session_log

    except HTTPException:
        raise
    except Exception as e:
        logger.error("Failed to process text session: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to process text session.")


@router.post("/campaigns/{name}/sessions/prep", response_model=SessionPrepSchema)
@limiter.limit(settings.AI_RATE_LIMIT)
async def generate_prep(
    request: Request,
    name: str,
    payload: PrepRequest,
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Generate session prep based on past sessions and active entities."""
    try:
        from fastapi.concurrency import run_in_threadpool

        # Fetch last 3 sessions
        cursor = db.session_logs.find({"campaign_name": name}).sort("session_number", -1).limit(3)
        past_sessions = await cursor.to_list(length=3)

        # Fetch key entities (villains, npcs)
        ent_cursor = db.campaign_entities.find(
            {"campaign_name": name, "type": {"$in": ["villain", "npc", "faction", "location"]}}
        ).limit(20)
        active_entities = await ent_cursor.to_list(length=20)

        prep_data = await run_in_threadpool(
            session_service.generate_session_forge_prep,
            past_sessions=past_sessions,
            active_entities=active_entities,
            dm_ideas=payload.dm_ideas,
        )

        return SessionPrepSchema(**prep_data)

    except HTTPException:
        raise
    except Exception as e:
        logger.error("Failed to generate session prep: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to generate session prep.")


@router.post("/campaigns/{name}/sessions/journey", response_model=dict)
@limiter.limit(settings.AI_RATE_LIMIT)
async def generate_journey(
    request: Request,
    name: str,
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_member()),
):
    """Generate a chronological graph of visited locations."""
    try:
        from fastapi.concurrency import run_in_threadpool

        # Fetch all sessions in chronological order (oldest first); filter unrevealed DM notes for players
        query: dict = {"campaign_name": name}
        if campaign_member.get("role") != "dm":
            query["is_revealed"] = True
        cursor = db.session_logs.find(query).sort("session_number", 1)
        past_sessions = await cursor.to_list(length=100)

        if not past_sessions:
            return {"nodes": []}

        graph_data = await run_in_threadpool(session_service.generate_journey_graph, past_sessions)
        return graph_data
    except HTTPException:
        raise
    except Exception as e:
        logger.error("Failed to generate journey graph: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to generate journey graph.")
