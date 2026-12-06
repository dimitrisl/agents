"""Persistent VTT scenes CRUD, activation, and history."""

import asyncio
import datetime
import logging
import os
import re
import uuid
from typing import Any, Dict, List
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, status
from motor.motor_asyncio import AsyncIOMotorDatabase

from backend.core.schemas import (
    SuccessResponseSchema,
    VTTGridSchema,
    VTTSceneHistorySchema,
    VTTSceneSchema,
    VTTStateSchema,
)
from backend.services.vtt_service import VTTService
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.dependencies.campaign import require_campaign_role
from server.routers.campaign.schemas import SceneCreateRequest, SceneUpdateRequest

logger = logging.getLogger(__name__)
router = APIRouter()


@router.get("/{name}/scenes", response_model=List[VTTSceneSchema])
async def list_campaign_scenes(
    name: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Retrieve all scenes for a campaign (DM only)."""
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    vtt_srv = VTTService()
    active_scene_id = await vtt_srv._ensure_state(db, name)

    cursor = db["campaign_scenes"].find({"campaign_name": name}).sort("order", 1)
    scenes = []
    if hasattr(cursor, "__aiter__"):
        async for s in cursor:
            s.pop("_id", None)
            s["is_active_scene"] = s.get("scene_id") == active_scene_id
            scenes.append(VTTSceneSchema(**s))

    return scenes


@router.get("/{name}/scenes/history", response_model=List[VTTSceneHistorySchema])
async def get_campaign_scenes_history(
    name: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Retrieve scene activation history for the campaign (DM only)."""
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    cursor = (
        db["campaign_scene_history"]
        .find({"campaign_name": name})
        .sort("activated_at", -1)
        .limit(50)
    )
    history = []
    if hasattr(cursor, "__aiter__"):
        async for h in cursor:
            h.pop("_id", None)
            history.append(VTTSceneHistorySchema(**h))

    return history


@router.post("/{name}/scenes", response_model=VTTSceneSchema, status_code=status.HTTP_201_CREATED)
async def create_campaign_scene(
    name: str,
    payload: SceneCreateRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Create a new offline/unactivated scene for a campaign (DM only)."""
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    now = datetime.datetime.now(datetime.timezone.utc)
    scene_id = str(uuid.uuid4())
    count = await db["campaign_scenes"].count_documents({"campaign_name": name})

    grid_dict = payload.grid.model_dump() if payload.grid else VTTGridSchema().model_dump()
    tokens_list = [t.model_dump() for t in payload.tokens] if payload.tokens else []

    scene_doc = {
        "scene_id": scene_id,
        "campaign_name": name,
        "name": payload.name.strip() or "New Scene",
        "dm_notes": payload.dm_notes or "",
        "grid": grid_dict,
        "tokens": tokens_list,
        "fog": {"enabled": False, "revealed": []},
        "order": count,
        "created_at": now,
        "updated_at": now,
        "last_activated_at": None,
    }

    await db["campaign_scenes"].insert_one(scene_doc)
    scene_doc.pop("_id", None)
    scene_doc["is_active_scene"] = False
    return VTTSceneSchema(**scene_doc)


@router.put("/{name}/scenes/{scene_id}", response_model=VTTSceneSchema)
async def update_campaign_scene(
    name: str,
    scene_id: str,
    payload: SceneUpdateRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Update a scene's properties, grid, tokens, or order (DM only)."""
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    scene = await db["campaign_scenes"].find_one({"campaign_name": name, "scene_id": scene_id})
    if not scene:
        raise HTTPException(status_code=404, detail="Scene not found")

    now = datetime.datetime.now(datetime.timezone.utc)
    update_data: Dict[str, Any] = {"updated_at": now}

    if payload.name is not None:
        update_data["name"] = payload.name.strip()
    if payload.dm_notes is not None:
        update_data["dm_notes"] = payload.dm_notes
    if payload.order is not None:
        update_data["order"] = payload.order
    if payload.tokens is not None:
        update_data["tokens"] = [t.model_dump() for t in payload.tokens]

    if payload.grid is not None:
        new_grid_dict = payload.grid.model_dump()
        update_data["grid"] = new_grid_dict

        # Remap fog indices if grid dimensions changed
        old_grid = scene.get("grid") or {}
        old_w = old_grid.get("width", 30)
        old_h = old_grid.get("height", 30)
        new_w = new_grid_dict.get("width", old_w)
        new_h = new_grid_dict.get("height", old_h)

        if old_w != new_w or old_h != new_h:
            cur_fog = (scene.get("fog") or {}).get("revealed", [])
            remapped = VTTService.remap_fog_indices(cur_fog, old_w, old_h, new_w, new_h)
            update_data["fog.revealed"] = remapped

    await db["campaign_scenes"].update_one(
        {"scene_id": scene_id},
        {"$set": update_data},
    )
    if "grid" in update_data:
        VTTService.set_grid_dims(scene_id, new_w, new_h)

    updated = await db["campaign_scenes"].find_one({"scene_id": scene_id})
    updated.pop("_id", None)
    active_scene_id = (camp.get("vtt_state") or {}).get("active_scene_id")
    is_active = scene_id == active_scene_id
    updated["is_active_scene"] = is_active

    # Broadcast ONLY if the modified scene is currently active!
    if is_active:
        from server.routers.websocket_router import manager

        vtt_srv = VTTService()
        new_state = await vtt_srv.get_vtt_state(db, name)
        await _broadcast_vtt_sync(manager, name, new_state)

    return VTTSceneSchema(**updated)


@router.post(
    "/{name}/scenes/{scene_id}/duplicate",
    response_model=VTTSceneSchema,
    status_code=status.HTTP_201_CREATED,
)
async def duplicate_campaign_scene(
    name: str,
    scene_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Clone an existing scene into a new offline scene (DM only)."""
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    scene = await db["campaign_scenes"].find_one({"campaign_name": name, "scene_id": scene_id})
    if not scene:
        raise HTTPException(status_code=404, detail="Scene not found")

    now = datetime.datetime.now(datetime.timezone.utc)
    new_scene_id = str(uuid.uuid4())
    count = await db["campaign_scenes"].count_documents({"campaign_name": name})

    cloned_doc = {
        "scene_id": new_scene_id,
        "campaign_name": name,
        "name": f"{scene.get('name', 'Scene')} (Copy)",
        "dm_notes": scene.get("dm_notes", ""),
        "grid": scene.get("grid") or VTTGridSchema().model_dump(),
        "tokens": scene.get("tokens") or [],
        "fog": scene.get("fog") or {"enabled": False, "revealed": []},
        "aoe_templates": scene.get("aoe_templates") or [],
        "annotations": scene.get("annotations") or [],
        "walls": scene.get("walls") or [],
        "lights": scene.get("lights") or [],
        "dynamic_lighting_enabled": bool(scene.get("dynamic_lighting_enabled", False)),
        "global_darkness": bool(scene.get("global_darkness", False)),
        "order": count,
        "created_at": now,
        "updated_at": now,
        "last_activated_at": None,
    }

    await db["campaign_scenes"].insert_one(cloned_doc)
    cloned_doc.pop("_id", None)
    cloned_doc["is_active_scene"] = False
    return VTTSceneSchema(**cloned_doc)


@router.delete("/{name}/scenes/{scene_id}", response_model=SuccessResponseSchema)
async def delete_campaign_scene(
    name: str,
    scene_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Delete a scene. Active scenes cannot be deleted (returns 409)."""
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    active_scene_id = (camp.get("vtt_state") or {}).get("active_scene_id")
    if scene_id == active_scene_id:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Cannot delete the currently active scene. Activate another scene first.",
        )

    scene = await db["campaign_scenes"].find_one({"campaign_name": name, "scene_id": scene_id})
    if not scene:
        raise HTTPException(status_code=404, detail="Scene not found")

    # Clean up uploaded map file if no other scene in this campaign references it
    map_url = (scene.get("grid") or {}).get("background_image_url") or ""
    encoded_name = quote(name, safe="")
    if f"/campaigns/{name}/assets/" in map_url or f"/campaigns/{encoded_name}/assets/" in map_url:
        filename = os.path.basename(map_url.rsplit("/", 1)[-1].split("?", 1)[0])
        other_scene = await db["campaign_scenes"].find_one(
            {
                "campaign_name": name,
                "scene_id": {"$ne": scene_id},
                "grid.background_image_url": {"$regex": f"/assets/{re.escape(filename)}$"},
            }
        )
        if filename and not other_scene:
            asset_owner = await db["campaign_assets"].find_one({"filename": filename})
            if not asset_owner or asset_owner.get("campaign_name") == name:
                uploads_base = os.path.abspath(os.path.join("data", "uploads"))
                file_path = os.path.abspath(os.path.join(uploads_base, filename))
                if os.path.commonpath([uploads_base, file_path]) == uploads_base and os.path.exists(
                    file_path
                ):
                    try:
                        os.remove(file_path)
                    except Exception as e:
                        logger.warning("Failed removing map asset file %s: %s", file_path, e)
                await db["campaign_assets"].delete_one(
                    {"campaign_name": name, "filename": filename}
                )

    await db["campaign_scenes"].delete_one({"scene_id": scene_id})
    return {"success": True, "message": f"Scene {scene_id} deleted."}


@router.post("/{name}/scenes/{scene_id}/activate", response_model=SuccessResponseSchema)
async def activate_campaign_scene(
    name: str,
    scene_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Activate a scene for all players, recording activation history and broadcasting vtt_sync."""
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    scene = await db["campaign_scenes"].find_one({"campaign_name": name, "scene_id": scene_id})
    if not scene:
        raise HTTPException(status_code=404, detail="Scene not found")

    now = datetime.datetime.now(datetime.timezone.utc)
    await db["campaigns"].update_one(
        {"campaign_name": name},
        {"$set": {"vtt_state.active_scene_id": scene_id, "vtt_state.is_active": True}},
    )
    await db["campaign_scenes"].update_one(
        {"scene_id": scene_id},
        {"$set": {"last_activated_at": now}},
    )

    history_entry = {
        "campaign_name": name,
        "scene_id": scene_id,
        "scene_name": scene.get("name", "Untitled"),
        "activated_at": now,
        "activated_by_user_id": current_user["id"],
    }
    await db["campaign_scene_history"].insert_one(history_entry)

    # Broadcast vtt_sync to all room participants
    from server.routers.websocket_router import manager

    vtt_srv = VTTService()
    new_state = await vtt_srv.get_vtt_state(db, name)
    await _broadcast_vtt_sync(manager, name, new_state)

    return {"success": True, "message": f"Scene '{scene.get('name')}' activated."}


async def _broadcast_vtt_sync(manager: Any, campaign_name: str, state: VTTStateSchema) -> None:
    """Concurrently send redacted/full vtt_sync payloads to connected room clients."""
    connections = list(manager.active_connections.get(campaign_name) or [])
    if not connections:
        return
    state_dump = state.model_dump()

    async def _dispatch(conn: Any) -> None:
        payload = (
            state_dump
            if conn.is_dm
            else VTTService.redact_for_player(state, conn.character).model_dump()
        )
        await conn.websocket.send_json({"type": "vtt_sync", "payload": payload})

    await asyncio.gather(*(_dispatch(c) for c in connections), return_exceptions=True)
