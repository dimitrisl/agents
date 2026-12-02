"""DM-only REST router for Saved Encounter Presets (Encounter Library, #276)."""

from __future__ import annotations

import datetime
import inspect
import uuid
from typing import Any, Dict, List

from fastapi import APIRouter, Depends, HTTPException, status
from motor.motor_asyncio import AsyncIOMotorDatabase

from backend.core.schemas import (
    EncounterPresetCreateRequest,
    EncounterPresetLoadRequest,
    EncounterPresetLoadResponse,
    EncounterPresetSchema,
    EncounterPresetUpdateRequest,
    SuccessResponseSchema,
)
from backend.services.campaign_loot_service import (
    broadcast_loot_containers_update,
    build_encounter_from_preset,
    list_containers,
    normalize_stash_item,
)
from backend.services.encounter_service import calculate_danger_indicator
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.dependencies.campaign import require_campaign_role

router = APIRouter(prefix="/campaigns/{name}/encounter-presets", tags=["Encounter Presets"])


def _utc_now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


async def _cursor_to_list(cursor: Any) -> List[Dict[str, Any]]:
    if hasattr(cursor, "to_list"):
        return await cursor.to_list(length=None)
    if hasattr(cursor, "__aiter__"):
        return [doc async for doc in cursor]
    return list(cursor)


async def _require_campaign(db: AsyncIOMotorDatabase, name: str) -> Dict[str, Any]:
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Campaign not found")
    return camp


def _normalize_preset_combatants(raw_combatants: List[Any]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for mob in raw_combatants:
        d = mob.model_dump() if hasattr(mob, "model_dump") else dict(mob)
        d["loot_items"] = [
            normalize_stash_item(it, added_by="DM", regenerate_id=False)
            for it in (d.get("loot_items") or [])
        ]
        out.append(d)
    return out


@router.get("", response_model=List[EncounterPresetSchema])
async def list_encounter_presets(
    name: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """List all saved encounter presets for a campaign (DM only)."""
    await _require_campaign(db, name)
    cursor = db["campaign_encounter_presets"].find({"campaign_name": name}).sort("updated_at", -1)
    docs = await _cursor_to_list(cursor)
    presets: List[EncounterPresetSchema] = []
    for doc in docs:
        doc.pop("_id", None)
        presets.append(EncounterPresetSchema.model_validate(doc))
    return presets


@router.post("", response_model=EncounterPresetSchema, status_code=status.HTTP_201_CREATED)
async def create_encounter_preset(
    name: str,
    payload: EncounterPresetCreateRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Save a new reusable encounter preset with optional pre-seeded monster corpse loot (DM only)."""
    await _require_campaign(db, name)
    now = _utc_now_iso()
    preset_doc: Dict[str, Any] = {
        "preset_id": str(uuid.uuid4()),
        "campaign_name": name,
        "name": payload.name.strip(),
        "description": (payload.description or "").strip(),
        "difficulty_hint": payload.difficulty_hint,
        "combatants": _normalize_preset_combatants(payload.combatants),
        "created_at": now,
        "updated_at": now,
    }
    await db["campaign_encounter_presets"].insert_one(dict(preset_doc))
    return EncounterPresetSchema.model_validate(preset_doc)


@router.put("/{preset_id}", response_model=EncounterPresetSchema)
async def update_encounter_preset(
    name: str,
    preset_id: str,
    payload: EncounterPresetUpdateRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Update an existing saved encounter preset (DM only)."""
    await _require_campaign(db, name)
    existing = await db["campaign_encounter_presets"].find_one(
        {"preset_id": preset_id, "campaign_name": name}
    )
    if not existing:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Encounter preset not found"
        )

    updates: Dict[str, Any] = {"updated_at": _utc_now_iso()}
    if payload.name is not None:
        cleaned = payload.name.strip()
        if not cleaned:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Preset name cannot be blank.",
            )
        updates["name"] = cleaned
    if payload.description is not None:
        updates["description"] = payload.description.strip()
    if payload.difficulty_hint is not None:
        updates["difficulty_hint"] = payload.difficulty_hint
    if payload.combatants is not None:
        updates["combatants"] = _normalize_preset_combatants(payload.combatants)

    await db["campaign_encounter_presets"].update_one(
        {"preset_id": preset_id, "campaign_name": name},
        {"$set": updates},
    )
    merged = {**existing, **updates}
    merged.pop("_id", None)
    return EncounterPresetSchema.model_validate(merged)


@router.delete("/{preset_id}", response_model=SuccessResponseSchema)
async def delete_encounter_preset(
    name: str,
    preset_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Delete a saved encounter preset (DM only)."""
    await _require_campaign(db, name)
    res = await db["campaign_encounter_presets"].delete_one(
        {"preset_id": preset_id, "campaign_name": name}
    )
    if getattr(res, "deleted_count", 0) == 0:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Encounter preset not found"
        )
    return {"success": True, "message": "Encounter preset deleted."}


@router.post("/{preset_id}/load", response_model=EncounterPresetLoadResponse)
async def load_encounter_preset(
    name: str,
    preset_id: str,
    payload: EncounterPresetLoadRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """
    Loads a saved encounter preset into the campaign's live Initiative Tracker,
    recalculates `danger_indicator` for the campaign's 2014/2024 edition,
    spawns hidden linked corpse loot containers for monsters with pre-seeded loot,
    and broadcasts `encounter_update` (+ `loot_containers_update` when containers spawn).
    """
    camp = await _require_campaign(db, name)
    preset = await db["campaign_encounter_presets"].find_one(
        {"preset_id": preset_id, "campaign_name": name}
    )
    if not preset:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Encounter preset not found"
        )

    existing_enc = await db["campaign_encounters"].find_one({"campaign_name": name})
    existing_combatants = list((existing_enc or {}).get("combatants") or [])

    party_chars: List[Dict[str, Any]] = []
    if payload.include_party:
        chars_cursor = db["characters"].find({"active_campaign": name})
        party_chars = await _cursor_to_list(chars_cursor)

    combatants, spawned_containers = build_encounter_from_preset(
        preset,
        existing_combatants,
        party_chars,
        campaign_name=name,
        mode=payload.mode,
        include_party=payload.include_party,
    )

    edition = (
        camp.get("dnd_edition")
        or camp.get("ruleset_version")
        or camp.get("edition")
        or "2014 Edition"
    )
    danger_indicator = await calculate_danger_indicator(combatants, db, edition=edition)

    round_num = int((existing_enc or {}).get("round") or 0) if payload.mode == "append" else 0
    active_id = (existing_enc or {}).get("activeCombatantId") if payload.mode == "append" else None

    enc_doc: Dict[str, Any] = {
        "campaign_name": name,
        "round": round_num,
        "activeCombatantId": active_id,
        "combatants": combatants,
        "danger_indicator": danger_indicator,
    }
    await db["campaign_encounters"].update_one(
        {"campaign_name": name},
        {"$set": enc_doc},
        upsert=True,
    )

    if spawned_containers:
        for cdoc in spawned_containers:
            await db["campaign_loot_containers"].insert_one(dict(cdoc))
        all_containers = await list_containers(db, name, is_dm=True)
        await broadcast_loot_containers_update(name, all_containers)

    # Broadcast live encounter update (redacting enemy HP for players)
    from server.routers.campaign_router import _redact_encounter_for_player
    from server.routers.websocket_router import manager

    params = inspect.signature(manager.broadcast).parameters
    if "dm_only" in params and "player_only" in params:
        await manager.broadcast(
            name, {"type": "encounter_update", "payload": enc_doc}, dm_only=True
        )
        await manager.broadcast(
            name,
            {"type": "encounter_update", "payload": _redact_encounter_for_player(enc_doc)},
            player_only=True,
        )
    else:
        await manager.broadcast(
            name,
            {"type": "encounter_update", "payload": _redact_encounter_for_player(enc_doc)},
        )

    return {
        "success": True,
        "message": f"Loaded encounter preset '{preset.get('name', 'Preset')}'.",
        "encounter": enc_doc,
        "spawned_containers_count": len(spawned_containers),
        "danger_indicator": danger_indicator,
    }
