"""
Dedicated VTT Scene Prep & Universal VTT (.dd2vtt / .uvtt) Import Router (#279).

Mounted under `/api/v1/campaigns/{name}/vtt/scenes` to uphold the Phase 2
modularity guardrail (zero new endpoints added to `campaign_router.py`).
"""

from __future__ import annotations

import datetime
import os
import uuid
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile, status
from fastapi.concurrency import run_in_threadpool
from motor.motor_asyncio import AsyncIOMotorDatabase
from pydantic import BaseModel

from backend.core.schemas import (
    VTTAnnotationSchema,
    VTTAoeTemplateSchema,
    VTTFogSchema,
    VTTGridSchema,
    VTTLightSourceSchema,
    VTTSceneSchema,
    VTTTokenSchema,
    VTTWallSchema,
)
from backend.services.uvtt_import_service import (
    ASSETS_DIR,
    MAX_UVTT_RAW_BYTES,
    UVTTImportError,
    parse_uvtt_json,
    save_uvtt_map_image,
)
from backend.services.vtt_service import (
    MAX_ANNOTATIONS,
    MAX_AOE_TEMPLATES,
    MAX_LIGHTS,
    MAX_WALLS,
    VTTService,
)
from backend.utils.path_safety import safe_path
from server.db_async import get_database
from server.dependencies.campaign import require_campaign_role
from server.rate_limiter import get_user_or_ip_key, limiter

router = APIRouter(prefix="/campaigns/{name}/vtt/scenes", tags=["VTT Scenes & Prep"])


class ScenePrepSaveRequest(BaseModel):
    name: Optional[str] = None
    dm_notes: Optional[str] = None
    grid: Optional[VTTGridSchema] = None
    tokens: Optional[List[VTTTokenSchema]] = None
    fog: Optional[VTTFogSchema] = None
    aoe_templates: Optional[List[VTTAoeTemplateSchema]] = None
    annotations: Optional[List[VTTAnnotationSchema]] = None
    walls: Optional[List[VTTWallSchema]] = None
    lights: Optional[List[VTTLightSourceSchema]] = None
    dynamic_lighting_enabled: Optional[bool] = None
    global_darkness: Optional[bool] = None


async def _broadcast_active_vtt_sync(campaign_name: str, state) -> None:
    from server.routers.websocket_router import manager

    connections = manager.active_connections.get(campaign_name)
    if not connections:
        return
    state_dump = state.model_dump()
    dead = []
    for conn in list(connections):
        payload = (
            state_dump
            if conn.is_dm
            else VTTService.redact_for_player(
                state, player_character_name=conn.character
            ).model_dump()
        )
        try:
            await conn.websocket.send_json({"type": "vtt_sync", "payload": payload})
        except Exception:
            dead.append(conn)
    for conn in dead:
        await manager.disconnect(campaign_name, conn.websocket)


@router.post(
    "/import-uvtt",
    response_model=VTTSceneSchema,
    status_code=status.HTTP_201_CREATED,
)
@limiter.limit("10/minute", key_func=get_user_or_ip_key)
async def import_uvtt_scene(
    request: Request,
    name: str,
    file: UploadFile = File(...),
    scene_name: Optional[str] = Form(None),
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Import a Dungeon Alchemist / Dungeondraft .dd2vtt / .uvtt file as an offline scene (DM only)."""
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    raw_filename = (file.filename or "").strip()
    ext = os.path.splitext(raw_filename)[1].lower()
    if ext not in (".dd2vtt", ".uvtt", ".json"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Only .dd2vtt, .uvtt, or .json Universal VTT files are supported.",
        )

    # Stream file with hard cap before parsing
    buf = bytearray()
    chunk_size = 1024 * 1024
    while chunk := await file.read(chunk_size):
        buf.extend(chunk)
        if len(buf) > MAX_UVTT_RAW_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                detail=f"Universal VTT file exceeds the {MAX_UVTT_RAW_BYTES // (1024 * 1024)} MB limit.",
            )

    default_title = (
        (scene_name or "").strip()
        or os.path.splitext(os.path.basename(raw_filename))[0].replace("_", " ").strip()
        or "Imported Battlemap"
    )

    try:
        scene_fields, image_result = await run_in_threadpool(
            parse_uvtt_json, bytes(buf), default_title
        )
    except UVTTImportError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

    saved_filename: Optional[str] = None
    asset_doc_inserted = False
    now = datetime.datetime.now(datetime.timezone.utc)
    try:
        if image_result is not None:
            image_bytes, image_ext = image_result
            saved_filename, map_url = await run_in_threadpool(
                save_uvtt_map_image, image_bytes, image_ext, name
            )
            scene_fields["grid"]["background_image_url"] = map_url
            await db["campaign_assets"].insert_one(
                {
                    "filename": saved_filename,
                    "campaign_name": name,
                    "uploaded_by_user_id": campaign_member.get("user_id", ""),
                    "kind": "map",
                    "created_at": now,
                }
            )
            asset_doc_inserted = True

        scene_id = str(uuid.uuid4())
        count = await db["campaign_scenes"].count_documents({"campaign_name": name})
        scene_doc = {
            "scene_id": scene_id,
            "campaign_name": name,
            "name": scene_fields["name"],
            "dm_notes": "",
            "grid": scene_fields["grid"],
            "tokens": [],
            "fog": {"enabled": False, "revealed": []},
            "aoe_templates": [],
            "annotations": [],
            "walls": scene_fields["walls"],
            "lights": scene_fields["lights"],
            "dynamic_lighting_enabled": scene_fields["dynamic_lighting_enabled"],
            "global_darkness": scene_fields["global_darkness"],
            "order": count,
            "created_at": now,
            "updated_at": now,
            "last_activated_at": None,
        }
        await db["campaign_scenes"].insert_one(scene_doc)
        scene_doc.pop("_id", None)
        scene_doc["is_active_scene"] = False
        return VTTSceneSchema(**scene_doc)
    except Exception:
        if saved_filename:
            if asset_doc_inserted:
                try:
                    await db["campaign_assets"].delete_one(
                        {"filename": saved_filename, "campaign_name": name}
                    )
                except Exception:
                    pass
            try:
                orphan = safe_path(os.path.join(ASSETS_DIR, saved_filename), scope="uploads")
                if os.path.exists(orphan):
                    os.remove(orphan)
            except Exception:
                pass
        raise


@router.put("/{scene_id}/prep", response_model=VTTSceneSchema)
async def save_scene_prep(
    name: str,
    scene_id: str,
    payload: ScenePrepSaveRequest,
    db: AsyncIOMotorDatabase = Depends(get_database),
    campaign_member: dict = Depends(require_campaign_role("dm")),
):
    """Save full Scene Prep state (tokens, walls, lights, fog, lighting flags) for a scene (DM only).

    Offline scenes persist silently with zero player WebSocket broadcasts.
    Active scenes broadcast a redacted `vtt_sync` so hidden tokens never leak.
    """
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    scene = await db["campaign_scenes"].find_one({"campaign_name": name, "scene_id": scene_id})
    if not scene:
        raise HTTPException(status_code=404, detail="Scene not found")

    now = datetime.datetime.now(datetime.timezone.utc)
    update_data: Dict[str, Any] = {"updated_at": now}

    if payload.name is not None:
        cleaned = payload.name.strip()
        if cleaned:
            update_data["name"] = cleaned[:120]
    if payload.dm_notes is not None:
        update_data["dm_notes"] = payload.dm_notes[:5000]
    if payload.tokens is not None:
        update_data["tokens"] = [t.model_dump() for t in payload.tokens[:200]]
    if payload.aoe_templates is not None:
        update_data["aoe_templates"] = [
            a.model_dump() for a in payload.aoe_templates[:MAX_AOE_TEMPLATES]
        ]
    if payload.annotations is not None:
        update_data["annotations"] = [a.model_dump() for a in payload.annotations[:MAX_ANNOTATIONS]]
    if payload.walls is not None:
        update_data["walls"] = [w.model_dump() for w in payload.walls[:MAX_WALLS]]
    if payload.lights is not None:
        update_data["lights"] = [lt.model_dump() for lt in payload.lights[:MAX_LIGHTS]]
    if payload.dynamic_lighting_enabled is not None:
        update_data["dynamic_lighting_enabled"] = bool(payload.dynamic_lighting_enabled)
    if payload.global_darkness is not None:
        update_data["global_darkness"] = bool(payload.global_darkness)
    new_w: Optional[int] = None
    new_h: Optional[int] = None
    old_grid = scene.get("grid") or {}
    old_w = int(old_grid.get("width", 30))
    old_h = int(old_grid.get("height", 30))
    effective_w = old_w
    effective_h = old_h

    if payload.grid is not None:
        new_grid_dict = payload.grid.model_dump()
        update_data["grid"] = new_grid_dict
        new_w = int(new_grid_dict.get("width", old_w))
        new_h = int(new_grid_dict.get("height", old_h))
        effective_w = new_w
        effective_h = new_h
        if payload.fog is None and (old_w != new_w or old_h != new_h):
            cur_fog = (scene.get("fog") or {}).get("revealed", [])
            update_data["fog.revealed"] = VTTService.remap_fog_indices(
                cur_fog, old_w, old_h, new_w, new_h
            )

    if payload.fog is not None:
        max_cells = max(1, effective_w * effective_h)
        seen_cells: set[int] = set()
        valid_revealed: list[int] = []
        for idx in payload.fog.revealed or []:
            if isinstance(idx, int) and not isinstance(idx, bool) and 0 <= idx < max_cells:
                if idx not in seen_cells:
                    seen_cells.add(idx)
                    valid_revealed.append(idx)
        update_data["fog"] = {"enabled": bool(payload.fog.enabled), "revealed": valid_revealed}

    await db["campaign_scenes"].update_one(
        {"campaign_name": name, "scene_id": scene_id},
        {"$set": update_data},
    )
    if new_w is not None and new_h is not None:
        VTTService.set_grid_dims(scene_id, new_w, new_h)

    updated = await db["campaign_scenes"].find_one({"campaign_name": name, "scene_id": scene_id})
    if not updated:
        raise HTTPException(status_code=404, detail="Scene not found")
    updated.pop("_id", None)
    active_scene_id = (camp.get("vtt_state") or {}).get("active_scene_id")
    is_active = scene_id == active_scene_id
    updated["is_active_scene"] = is_active

    if is_active:
        vtt_srv = VTTService()
        new_state = await vtt_srv.get_vtt_state(db, name)
        await _broadcast_active_vtt_sync(name, new_state)

    return VTTSceneSchema(**updated)
