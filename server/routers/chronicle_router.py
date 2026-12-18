"""
Party Adventure Chronicle & Quest Log Router (#277).

Dedicated sub-router keeping `campaign_router.py` clean per Phase 2 modularity guardrails.
Mounts under `/api/v1` with endpoints under `/campaigns/{name}/chronicle/...`.
"""

from __future__ import annotations

from typing import List

from fastapi import APIRouter, Depends, HTTPException
from motor.motor_asyncio import AsyncIOMotorDatabase

from backend.core.schemas import (
    CampaignEntitySchema,
    CampaignQuestSchema,
    ChronicleNoteCreateRequest,
    ChronicleNoteSchema,
    ChronicleNoteUpdateRequest,
    EntityRevealUpdateRequest,
    QuestCreateRequest,
    QuestUpdateRequest,
    SuccessResponseSchema,
)
from backend.services.chronicle_service import (
    ChronicleServiceError,
    broadcast_chronicle_update,
    create_note,
    create_quest,
    delete_note,
    delete_quest,
    list_notes,
    list_quests,
    set_entity_reveal,
    update_note,
    update_quest,
)
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.dependencies.campaign import require_campaign_member, require_campaign_role

router = APIRouter(prefix="/campaigns", tags=["chronicle"])


# ==========================================
# Quests
# ==========================================
@router.get("/{name}/chronicle/quests", response_model=List[CampaignQuestSchema])
async def get_chronicle_quests(
    name: str,
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    """List quests for a campaign (DM sees all incl. dm_notes; players see only revealed quests)."""
    is_dm = member.get("role") == "dm"
    return await list_quests(db, name, is_dm=is_dm)


@router.post("/{name}/chronicle/quests", response_model=CampaignQuestSchema, status_code=201)
async def create_chronicle_quest(
    name: str,
    payload: QuestCreateRequest,
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """Create a new campaign quest (DM only)."""
    try:
        quest = await create_quest(db, name, payload)
    except ChronicleServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail)

    await broadcast_chronicle_update(
        name, "quests", "created", dm_only=not bool(quest.get("is_revealed", False))
    )
    return quest


@router.patch("/{name}/chronicle/quests/{quest_id}", response_model=CampaignQuestSchema)
async def patch_chronicle_quest(
    name: str,
    quest_id: str,
    payload: QuestUpdateRequest,
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """Update a campaign quest, objectives, status, or visibility (DM only)."""
    try:
        quest, dm_only = await update_quest(db, name, quest_id, payload)
    except ChronicleServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail)

    await broadcast_chronicle_update(name, "quests", "updated", dm_only=dm_only)
    return quest


@router.delete("/{name}/chronicle/quests/{quest_id}", response_model=SuccessResponseSchema)
async def delete_chronicle_quest(
    name: str,
    quest_id: str,
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """Delete a campaign quest (DM only)."""
    try:
        dm_only = await delete_quest(db, name, quest_id)
    except ChronicleServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail)

    await broadcast_chronicle_update(name, "quests", "deleted", dm_only=dm_only)
    return {"success": True, "message": "Quest deleted."}


# ==========================================
# Shared Party Notes
# ==========================================
@router.get("/{name}/chronicle/notes", response_model=List[ChronicleNoteSchema])
async def get_chronicle_notes(
    name: str,
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    """List shared party journal entries (pinned first, then newest)."""
    return await list_notes(db, name)


@router.post("/{name}/chronicle/notes", response_model=ChronicleNoteSchema, status_code=201)
async def create_chronicle_note(
    name: str,
    payload: ChronicleNoteCreateRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    """Create a collaborative shared party note (any verified campaign member)."""
    is_dm = member.get("role") == "dm"
    try:
        note = await create_note(db, name, current_user, is_dm=is_dm, payload=payload)
    except ChronicleServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail)

    await broadcast_chronicle_update(name, "notes", "created", dm_only=False)
    return note


@router.patch("/{name}/chronicle/notes/{note_id}", response_model=ChronicleNoteSchema)
async def patch_chronicle_note(
    name: str,
    note_id: str,
    payload: ChronicleNoteUpdateRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    """Edit a shared party note (author or DM; pinning is DM-only)."""
    is_dm = member.get("role") == "dm"
    try:
        note = await update_note(db, name, note_id, current_user, is_dm=is_dm, payload=payload)
    except ChronicleServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail)

    await broadcast_chronicle_update(name, "notes", "updated", dm_only=False)
    return note


@router.delete("/{name}/chronicle/notes/{note_id}", response_model=SuccessResponseSchema)
async def delete_chronicle_note(
    name: str,
    note_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    """Delete a shared party note (author or DM moderation)."""
    is_dm = member.get("role") == "dm"
    try:
        await delete_note(db, name, note_id, current_user, is_dm=is_dm)
    except ChronicleServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail)

    await broadcast_chronicle_update(name, "notes", "deleted", dm_only=False)
    return {"success": True, "message": "Chronicle note deleted."}


# ==========================================
# Entity Reveal Toggle (World Lore -> Party Chronicle)
# ==========================================
@router.patch("/{name}/chronicle/entities/{entity_id}/reveal", response_model=CampaignEntitySchema)
async def toggle_entity_reveal(
    name: str,
    entity_id: str,
    payload: EntityRevealUpdateRequest,
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """Publish or hide a World Lore entity from the Party Chronicle (DM only)."""
    try:
        entity, dm_only = await set_entity_reveal(db, name, entity_id, payload.is_revealed)
    except ChronicleServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail)

    await broadcast_chronicle_update(
        name, "entities", "revealed" if payload.is_revealed else "updated", dm_only=dm_only
    )
    return entity
