"""Campaign notes, world-lore entities, and story skeleton outlines."""

import datetime
import logging
import sys
from typing import List

from fastapi import APIRouter, Depends, HTTPException, Request
from motor.motor_asyncio import AsyncIOMotorDatabase

from backend.core.schemas import (
    CampaignEntitySchema,
    CampaignSkeletonSchema,
    PasteExtractionRequest,
    SessionOutlineSchema,
    SuccessResponseSchema,
)
from backend.services.session_service import SessionService
from server.config import settings
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.dependencies.campaign import require_campaign_member, require_campaign_role
from server.rate_limiter import limiter
from server.routers.campaign.schemas import CampaignNotesRequest

logger = logging.getLogger("PhyrexianForge.CampaignChronicle")
router = APIRouter()
session_service = SessionService()
_DEFAULT_SESSION_SERVICE = session_service


def _get_session_service() -> SessionService:
    """Resolve `session_service`, preferring direct submodule patches over facade patches."""
    if session_service is not _DEFAULT_SESSION_SERVICE:
        return session_service
    facade = sys.modules.get("server.routers.campaign_router")
    if facade is not None:
        facade_service = getattr(facade, "session_service", _DEFAULT_SESSION_SERVICE)
        if facade_service is not _DEFAULT_SESSION_SERVICE:
            return facade_service
    return session_service


@router.post("/{name}/notes", response_model=SuccessResponseSchema)
async def save_campaign_notes(
    name: str,
    payload: CampaignNotesRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    await db["campaigns"].update_one({"campaign_name": name}, {"$set": {"notes": payload.notes}})
    return {"success": True, "message": "Notes saved successfully"}


@router.get("/{name}/entities", response_model=List[CampaignEntitySchema])
async def get_campaign_entities(
    name: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    """Retrieve all campaign entities (NPCs, Villains, Lore, etc.)"""
    # Verify campaign exists
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    cursor = db["campaign_entities"].find({"campaign_name": name})
    entities = await cursor.to_list(length=None)

    if member.get("role") != "dm":
        from backend.services.chronicle_service import redact_entity_for_player

        entities = [
            redact_entity_for_player({**e, "id": str(e.get("_id", ""))})
            for e in entities
            if e.get("is_revealed", False)
        ]
        return entities

    # Map _id to id
    for ent in entities:
        ent["id"] = str(ent.pop("_id", ""))

    return entities


@router.post("/{name}/entities", response_model=CampaignEntitySchema)
async def create_campaign_entity(
    name: str,
    payload: CampaignEntitySchema,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """Create a new campaign entity (DM only)"""
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    entity_dict = payload.model_dump(exclude={"id", "created_at"}, exclude_unset=True)
    entity_dict["campaign_name"] = name
    entity_dict["created_at"] = datetime.datetime.now(datetime.timezone.utc)

    result = await db["campaign_entities"].insert_one(entity_dict)
    entity_dict["id"] = str(result.inserted_id)

    from backend.services.chronicle_service import broadcast_chronicle_update

    await broadcast_chronicle_update(
        name, "entities", "created", dm_only=not bool(entity_dict.get("is_revealed", False))
    )
    return entity_dict


@router.post("/{name}/entities/extract", response_model=CampaignEntitySchema)
@limiter.limit(settings.AI_RATE_LIMIT)
async def extract_campaign_entity(
    request: Request,
    name: str,
    payload: PasteExtractionRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """
    Paste & Go feature: Parses raw text via AI into a CampaignEntitySchema.
    Does NOT save it to the database automatically.
    """
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    # Run the extraction in a threadpool if it's blocking (generate_ai_json is sync)
    from fastapi.concurrency import run_in_threadpool

    from backend.services.lore_service import extract_entity_from_text

    extracted_data = await run_in_threadpool(extract_entity_from_text, payload.raw_text, name)

    # Return as schema (FastAPI handles validation)
    return extracted_data


@router.put("/{name}/entities/{entity_id}", response_model=CampaignEntitySchema)
async def update_campaign_entity(
    name: str,
    entity_id: str,
    payload: CampaignEntitySchema,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """Update a campaign entity (DM only)"""
    from bson.errors import InvalidId
    from bson.objectid import ObjectId

    try:
        obj_id = ObjectId(entity_id)
    except InvalidId:
        raise HTTPException(status_code=400, detail="Invalid entity ID")

    update_data = payload.model_dump(
        exclude={"id", "campaign_name", "created_at"}, exclude_unset=True
    )

    from pymongo import ReturnDocument as _ReturnDocument

    before_doc = await db["campaign_entities"].find_one_and_update(
        {"_id": obj_id, "campaign_name": name},
        {"$set": update_data},
        return_document=_ReturnDocument.BEFORE,
    )

    if not before_doc:
        raise HTTPException(status_code=404, detail="Entity not found")

    updated_doc = dict(before_doc)
    updated_doc.update(update_data)
    updated_doc["id"] = str(updated_doc.pop("_id"))

    from backend.services.chronicle_service import broadcast_chronicle_update

    was_rev = bool(before_doc.get("is_revealed", False))
    now_rev = bool(updated_doc.get("is_revealed", False))
    await broadcast_chronicle_update(
        name, "entities", "updated", dm_only=(not was_rev and not now_rev)
    )
    return updated_doc


@router.delete("/{name}/entities/{entity_id}", response_model=SuccessResponseSchema)
async def delete_campaign_entity(
    name: str,
    entity_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """Delete a campaign entity (DM only)"""
    from bson.errors import InvalidId
    from bson.objectid import ObjectId

    try:
        obj_id = ObjectId(entity_id)
    except InvalidId:
        raise HTTPException(status_code=400, detail="Invalid entity ID")

    deleted_doc = await db["campaign_entities"].find_one_and_delete(
        {"_id": obj_id, "campaign_name": name}
    )
    if not deleted_doc:
        raise HTTPException(status_code=404, detail="Entity not found")

    from backend.services.chronicle_service import broadcast_chronicle_update

    await broadcast_chronicle_update(
        name, "entities", "deleted", dm_only=not bool(deleted_doc.get("is_revealed", False))
    )
    return {"success": True, "message": "Entity deleted successfully"}


@router.get("/{name}/skeleton", response_model=CampaignSkeletonSchema)
async def get_campaign_skeleton(
    name: str,
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Retrieve the campaign skeleton."""
    skeleton = await db.campaign_skeletons.find_one({"campaign_name": name})
    if not skeleton:
        # Return an empty skeleton instead of 404 to initialize UI
        return CampaignSkeletonSchema(campaign_name=name, concept="", tone="", max_sessions=10)

    skeleton["id"] = str(skeleton.pop("_id"))
    return skeleton


@router.post("/{name}/skeleton", response_model=CampaignSkeletonSchema)
async def update_campaign_skeleton(
    name: str,
    skeleton_data: CampaignSkeletonSchema,
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Create or update the campaign skeleton."""
    data = skeleton_data.model_dump(exclude={"id"})
    data["campaign_name"] = name
    data["updated_at"] = datetime.datetime.now(datetime.timezone.utc)
    if "created_at" not in data or not data["created_at"]:
        data["created_at"] = data["updated_at"]

    await db.campaign_skeletons.update_one({"campaign_name": name}, {"$set": data}, upsert=True)

    saved = await db.campaign_skeletons.find_one({"campaign_name": name})
    saved["id"] = str(saved.pop("_id"))
    return saved


@router.post("/{name}/skeleton/generate-outlines", response_model=CampaignSkeletonSchema)
@limiter.limit(settings.AI_RATE_LIMIT)
async def generate_campaign_outlines(
    request: Request,
    name: str,
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Generate session outlines based on the campaign skeleton."""
    skeleton = await db.campaign_skeletons.find_one({"campaign_name": name})
    if not skeleton:
        raise HTTPException(
            status_code=404, detail="Campaign skeleton not found. Please create one first."
        )

    try:
        from fastapi.concurrency import run_in_threadpool

        outlines_data = await run_in_threadpool(
            _get_session_service().generate_campaign_outlines, skeleton
        )
        outlines = [SessionOutlineSchema(**o) for o in outlines_data]

        await db.campaign_skeletons.update_one(
            {"campaign_name": name},
            {
                "$set": {
                    "generated_outlines": [o.model_dump() for o in outlines],
                    "updated_at": datetime.datetime.now(datetime.timezone.utc),
                }
            },
        )

        updated = await db.campaign_skeletons.find_one({"campaign_name": name})
        updated["id"] = str(updated.pop("_id"))
        return updated

    except Exception as e:
        logger.error("Failed to generate story outlines for '%s': %s", name, e, exc_info=True)
        raise HTTPException(
            status_code=500, detail="Failed to generate story outlines due to an internal error."
        )
