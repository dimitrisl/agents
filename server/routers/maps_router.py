"""Standalone Map Studio Router (`/api/v1/maps`) — personal user battlemap library & editor."""

from __future__ import annotations

import base64
import datetime
import os
import shutil
import uuid
from typing import Any, Dict, List
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
from motor.motor_asyncio import AsyncIOMotorDatabase
from pymongo import ReturnDocument

from backend.core.map_studio_schemas import (
    MAX_USER_MAP_LIGHTS,
    MAX_USER_MAP_PROPS,
    MAX_USER_MAP_WALLS,
    MapAiGenerateRequest,
    MapAiGenerateResponse,
    SendMapToCampaignRequest,
    UserMapCreateRequest,
    UserMapSchema,
    UserMapUpdateRequest,
)
from backend.core.schemas import VTTSceneSchema
from backend.services.map_studio_service import generate_map_blueprint, sanitize_tiles
from backend.services.uvtt_import_service import (
    ASSETS_DIR,
    MAX_UVTT_RAW_BYTES,
    UVTTImportError,
    parse_uvtt_json,
    save_uvtt_map_image,
)
from backend.utils.image_utils import stream_validated_image_upload
from backend.utils.path_safety import safe_path
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.rate_limiter import get_user_or_ip_key, limiter

router = APIRouter(prefix="/maps", tags=["Map Studio"])

MAX_MAP_UPLOAD_BYTES = 35 * 1024 * 1024  # 35 MB
MAX_EXPORT_IMAGE_BYTES = 25 * 1024 * 1024  # 25 MB
_PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
os.makedirs(ASSETS_DIR, exist_ok=True)


def _is_valid_webp(data: bytes) -> bool:
    return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"


def _iso_now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def _serialize_map(doc: Dict[str, Any]) -> UserMapSchema:
    return UserMapSchema(
        map_id=doc["map_id"],
        owner_id=doc["owner_id"],
        name=doc.get("name", "Untitled Map"),
        width=int(doc.get("width", 24)),
        height=int(doc.get("height", 18)),
        cell_size=int(doc.get("cell_size", 50)),
        theme=doc.get("theme", "dungeon"),
        base_image_url=doc.get("base_image_url", ""),
        tiles=doc.get("tiles") or {},
        walls=doc.get("walls") or [],
        lights=doc.get("lights") or [],
        props=doc.get("props") or [],
        notes=doc.get("notes", ""),
        created_at=doc["created_at"].isoformat()
        if isinstance(doc.get("created_at"), datetime.datetime)
        else str(doc.get("created_at", "")),
        updated_at=doc["updated_at"].isoformat()
        if isinstance(doc.get("updated_at"), datetime.datetime)
        else str(doc.get("updated_at", "")),
    )


def _upload_path(filename: str) -> str:
    return safe_path(os.path.join(ASSETS_DIR, filename), scope="uploads")


def _remove_file_if_exists(filename: str) -> None:
    if not filename or os.path.basename(filename) != filename:
        return
    try:
        path = _upload_path(filename)
        if os.path.exists(path):
            os.remove(path)
    except Exception:
        pass


def _copy_upload_file(src_filename: str, dst_filename: str) -> bool:
    src_path = _upload_path(src_filename)
    if not os.path.exists(src_path):
        return False
    dst_path = _upload_path(dst_filename)
    shutil.copyfile(src_path, dst_path)
    return True


def _decode_and_write_export_image(
    raw_data: str,
    expected_format: str,
    asset_filename: str,
) -> None:
    b64 = raw_data.split(",", 1)[1]
    try:
        img_bytes = base64.b64decode(b64, validate=True)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid base64 image payload.",
        ) from exc
    valid_magic = (
        _is_valid_webp(img_bytes) if expected_format == "webp" else img_bytes.startswith(_PNG_MAGIC)
    )
    if len(img_bytes) > MAX_EXPORT_IMAGE_BYTES or not valid_magic:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid or oversized WebP/PNG map snapshot.",
        )
    dst_path = _upload_path(asset_filename)
    with open(dst_path, "wb") as f:
        f.write(img_bytes)


@router.get("", response_model=List[UserMapSchema])
async def list_user_maps(
    db: AsyncIOMotorDatabase = Depends(get_database),
    user: dict = Depends(get_current_user),
):
    """List personal maps belonging strictly to the authenticated user."""
    cursor = db["user_maps"].find({"owner_id": user["id"]}).sort("updated_at", -1)
    docs = await cursor.to_list(length=200)
    return [_serialize_map(d) for d in docs]


@router.post("", response_model=UserMapSchema, status_code=status.HTTP_201_CREATED)
async def create_user_map(
    payload: UserMapCreateRequest,
    db: AsyncIOMotorDatabase = Depends(get_database),
    user: dict = Depends(get_current_user),
):
    """Create a new personal Map Studio map."""
    now = datetime.datetime.now(datetime.timezone.utc)
    map_id = f"map_{uuid.uuid4().hex[:12]}"
    doc: Dict[str, Any] = {
        "map_id": map_id,
        "owner_id": user["id"],
        "name": payload.name.strip()[:120],
        "width": payload.width,
        "height": payload.height,
        "cell_size": payload.cell_size,
        "theme": payload.theme,
        "base_image_url": "",
        "base_image_filename": "",
        "tiles": sanitize_tiles(payload.tiles, payload.width, payload.height),
        "walls": [w.model_dump() for w in payload.walls[:MAX_USER_MAP_WALLS]],
        "lights": [lt.model_dump() for lt in payload.lights[:MAX_USER_MAP_LIGHTS]],
        "props": [p.model_dump() for p in payload.props[:MAX_USER_MAP_PROPS]],
        "notes": payload.notes[:2000],
        "created_at": now,
        "updated_at": now,
    }
    await db["user_maps"].insert_one(doc)
    return _serialize_map(doc)


@router.post("/ai-generate", response_model=MapAiGenerateResponse)
@limiter.limit("12/minute", key_func=get_user_or_ip_key)
async def ai_generate_map(
    request: Request,
    payload: MapAiGenerateRequest,
    user: dict = Depends(get_current_user),
):
    """Generate an editable tactical map blueprint using AI with deterministic procedural fallback."""
    return await run_in_threadpool(
        generate_map_blueprint,
        payload.prompt,
        payload.theme,
        payload.width,
        payload.height,
        payload.seed,
    )


@router.post("/import-uvtt", response_model=UserMapSchema, status_code=status.HTTP_201_CREATED)
@limiter.limit("10/minute", key_func=get_user_or_ip_key)
async def import_uvtt_to_user_map(
    request: Request,
    file: UploadFile = File(...),
    db: AsyncIOMotorDatabase = Depends(get_database),
    user: dict = Depends(get_current_user),
):
    """Import a .dd2vtt / .uvtt file into the user's personal Map Studio library."""
    raw = await file.read(MAX_UVTT_RAW_BYTES + 1)
    if len(raw) > MAX_UVTT_RAW_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail="UVTT file exceeds maximum allowed size.",
        )

    fallback_name = os.path.splitext(os.path.basename(file.filename or "Imported Map"))[0]
    fallback_name = fallback_name.replace("_", " ").strip() or "Imported Map"

    try:
        scene_fields, image_result = await run_in_threadpool(parse_uvtt_json, raw, fallback_name)
    except UVTTImportError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

    saved_filename = ""
    base_image_url = ""
    map_id = f"map_{uuid.uuid4().hex[:12]}"
    if image_result is not None:
        image_bytes, image_ext = image_result
        saved_filename, _unused_url = await run_in_threadpool(
            save_uvtt_map_image,
            image_bytes,
            image_ext,
            user["id"],
        )
        base_image_url = f"/api/v1/maps/{map_id}/image"

    now = datetime.datetime.now(datetime.timezone.utc)
    grid = scene_fields.get("grid") or {}
    width = max(5, min(80, int(grid.get("width", 24))))
    height = max(5, min(80, int(grid.get("height", 18))))
    cell_size = max(20, min(120, int(grid.get("cell_size", 50))))

    doc: Dict[str, Any] = {
        "map_id": map_id,
        "owner_id": user["id"],
        "name": str(scene_fields.get("name") or fallback_name)[:120],
        "width": width,
        "height": height,
        "cell_size": cell_size,
        "theme": "dungeon",
        "base_image_url": base_image_url,
        "base_image_filename": saved_filename,
        "tiles": {},
        "walls": (scene_fields.get("walls") or [])[:MAX_USER_MAP_WALLS],
        "lights": (scene_fields.get("lights") or [])[:MAX_USER_MAP_LIGHTS],
        "props": [],
        "notes": "Imported from .dd2vtt / .uvtt",
        "created_at": now,
        "updated_at": now,
    }
    try:
        await db["user_maps"].insert_one(doc)
    except Exception:
        if saved_filename:
            _remove_file_if_exists(saved_filename)
        raise
    return _serialize_map(doc)


@router.get("/{map_id}", response_model=UserMapSchema)
async def get_user_map(
    map_id: str,
    db: AsyncIOMotorDatabase = Depends(get_database),
    user: dict = Depends(get_current_user),
):
    doc = await db["user_maps"].find_one({"map_id": map_id, "owner_id": user["id"]})
    if not doc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Map not found")
    return _serialize_map(doc)


@router.put("/{map_id}", response_model=UserMapSchema)
async def update_user_map(
    map_id: str,
    payload: UserMapUpdateRequest,
    db: AsyncIOMotorDatabase = Depends(get_database),
    user: dict = Depends(get_current_user),
):
    existing = await db["user_maps"].find_one({"map_id": map_id, "owner_id": user["id"]})
    if not existing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Map not found")

    width = payload.width if payload.width is not None else int(existing.get("width", 24))
    height = payload.height if payload.height is not None else int(existing.get("height", 18))
    now = datetime.datetime.now(datetime.timezone.utc)
    updates: Dict[str, Any] = {"updated_at": now}

    if payload.name is not None:
        updates["name"] = payload.name.strip()[:120]
    if payload.width is not None:
        updates["width"] = width
    if payload.height is not None:
        updates["height"] = height
    if payload.cell_size is not None:
        updates["cell_size"] = payload.cell_size
    if payload.theme is not None:
        updates["theme"] = payload.theme
    if payload.notes is not None:
        updates["notes"] = payload.notes[:2000]
    if payload.tiles is not None:
        updates["tiles"] = sanitize_tiles(payload.tiles, width, height)
    elif payload.width is not None or payload.height is not None:
        updates["tiles"] = sanitize_tiles(existing.get("tiles") or {}, width, height)
    if payload.walls is not None:
        updates["walls"] = [w.model_dump() for w in payload.walls[:MAX_USER_MAP_WALLS]]
    if payload.lights is not None:
        updates["lights"] = [lt.model_dump() for lt in payload.lights[:MAX_USER_MAP_LIGHTS]]
    if payload.props is not None:
        updates["props"] = [p.model_dump() for p in payload.props[:MAX_USER_MAP_PROPS]]

    if payload.clear_base_image:
        updates["base_image_url"] = ""
        updates["base_image_filename"] = ""

    previous = await db["user_maps"].find_one_and_update(
        {"map_id": map_id, "owner_id": user["id"]},
        {"$set": updates},
        return_document=ReturnDocument.BEFORE,
    )
    if not previous:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Map not found")

    if payload.clear_base_image:
        old_filename = previous.get("base_image_filename", "")
        if old_filename:
            await run_in_threadpool(_remove_file_if_exists, old_filename)

    updated = await db["user_maps"].find_one({"map_id": map_id, "owner_id": user["id"]})
    if not updated:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Map not found")
    return _serialize_map(updated)


@router.post(
    "/{map_id}/duplicate",
    response_model=UserMapSchema,
    status_code=status.HTTP_201_CREATED,
)
async def duplicate_user_map(
    map_id: str,
    db: AsyncIOMotorDatabase = Depends(get_database),
    user: dict = Depends(get_current_user),
):
    """Duplicate a personal Map Studio map (including any uploaded base image) for the owner."""
    existing = await db["user_maps"].find_one({"map_id": map_id, "owner_id": user["id"]})
    if not existing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Map not found")

    now = datetime.datetime.now(datetime.timezone.utc)
    new_map_id = f"map_{uuid.uuid4().hex[:12]}"
    base_name = (existing.get("name") or "Untitled Map").strip()
    new_name = f"{base_name[:112]} (Copy)"

    new_filename = ""
    new_image_url = ""
    src_filename = existing.get("base_image_filename", "")
    if src_filename:
        ext = os.path.splitext(src_filename)[1].lower() or ".png"
        candidate_filename = f"{uuid.uuid4().hex}{ext}"
        copied = await run_in_threadpool(_copy_upload_file, src_filename, candidate_filename)
        if copied:
            new_filename = candidate_filename
            new_image_url = f"/api/v1/maps/{new_map_id}/image"

    cloned: Dict[str, Any] = {
        "map_id": new_map_id,
        "owner_id": user["id"],
        "name": new_name,
        "width": int(existing.get("width", 24)),
        "height": int(existing.get("height", 18)),
        "cell_size": int(existing.get("cell_size", 50)),
        "theme": existing.get("theme", "dungeon"),
        "base_image_url": new_image_url,
        "base_image_filename": new_filename,
        "tiles": dict(existing.get("tiles") or {}),
        "walls": [dict(w) for w in (existing.get("walls") or [])],
        "lights": [dict(lt) for lt in (existing.get("lights") or [])],
        "props": [dict(p) for p in (existing.get("props") or [])],
        "notes": existing.get("notes", ""),
        "created_at": now,
        "updated_at": now,
    }
    try:
        await db["user_maps"].insert_one(cloned)
    except Exception:
        if new_filename:
            _remove_file_if_exists(new_filename)
        raise
    return _serialize_map(cloned)


@router.delete("/{map_id}")
async def delete_user_map(
    map_id: str,
    db: AsyncIOMotorDatabase = Depends(get_database),
    user: dict = Depends(get_current_user),
):
    deleted = await db["user_maps"].find_one_and_delete({"map_id": map_id, "owner_id": user["id"]})
    if not deleted:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Map not found")
    old_filename = deleted.get("base_image_filename", "")
    if old_filename:
        await run_in_threadpool(_remove_file_if_exists, old_filename)
    return {"status": "deleted", "map_id": map_id}


@router.post("/{map_id}/upload-image", response_model=UserMapSchema)
async def upload_map_background(
    map_id: str,
    file: UploadFile = File(...),
    db: AsyncIOMotorDatabase = Depends(get_database),
    user: dict = Depends(get_current_user),
):
    existing = await db["user_maps"].find_one({"map_id": map_id, "owner_id": user["id"]})
    if not existing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Map not found")
    if not file.content_type or not file.content_type.startswith("image/"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Only image files are allowed.",
        )

    ext = os.path.splitext(file.filename or "")[1].lower()
    unique_filename = f"{uuid.uuid4().hex}{ext}"
    file_path = _upload_path(unique_filename)
    await stream_validated_image_upload(file, file_path, ext, max_bytes=MAX_MAP_UPLOAD_BYTES)

    url = f"/api/v1/maps/{map_id}/image"
    now = datetime.datetime.now(datetime.timezone.utc)
    try:
        previous = await db["user_maps"].find_one_and_update(
            {"map_id": map_id, "owner_id": user["id"]},
            {
                "$set": {
                    "base_image_filename": unique_filename,
                    "base_image_url": url,
                    "updated_at": now,
                }
            },
            return_document=ReturnDocument.BEFORE,
        )
    except Exception:
        await run_in_threadpool(_remove_file_if_exists, unique_filename)
        raise

    if not previous:
        await run_in_threadpool(_remove_file_if_exists, unique_filename)
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Map not found")

    old_filename = previous.get("base_image_filename", "")
    if old_filename and old_filename != unique_filename:
        await run_in_threadpool(_remove_file_if_exists, old_filename)

    updated = await db["user_maps"].find_one({"map_id": map_id, "owner_id": user["id"]})
    if not updated:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Map not found")
    return _serialize_map(updated)


@router.get("/{map_id}/image")
async def get_map_background_image(
    map_id: str,
    db: AsyncIOMotorDatabase = Depends(get_database),
    user: dict = Depends(get_current_user),
):
    doc = await db["user_maps"].find_one({"map_id": map_id, "owner_id": user["id"]})
    if not doc or not doc.get("base_image_filename"):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Map image not found")
    filename = doc["base_image_filename"]
    file_path = _upload_path(filename)
    if not os.path.exists(file_path):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Map image not found")
    return FileResponse(file_path)


@router.post(
    "/{map_id}/send-to-campaign",
    response_model=VTTSceneSchema,
    status_code=status.HTTP_201_CREATED,
)
async def send_map_to_campaign_scene(
    map_id: str,
    payload: SendMapToCampaignRequest,
    db: AsyncIOMotorDatabase = Depends(get_database),
    user: dict = Depends(get_current_user),
):
    """Export a Map Studio map directly into a campaign's Map Library + Offline VTT Scene (DM only)."""
    doc = await db["user_maps"].find_one({"map_id": map_id, "owner_id": user["id"]})
    if not doc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Map not found")

    campaign_name = payload.campaign_name.strip()
    member = await db["campaign_members"].find_one(
        {"campaign_id": campaign_name, "user_id": user["id"]}
    )
    if not member or member.get("role") != "dm":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only the DM of the target campaign can import maps as scenes.",
        )

    camp = await db["campaigns"].find_one({"campaign_name": campaign_name})
    if not camp:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Campaign not found")

    scene_name = (payload.scene_name or doc.get("name") or "Studio Map").strip()[:120]
    asset_filename = ""
    bg_url = ""
    now = datetime.datetime.now(datetime.timezone.utc)

    # Prefer freshly rendered WebP (or PNG fallback) snapshot from the Map Studio canvas
    asset_ext = ".png"
    if payload.image_data_url:
        raw_data = payload.image_data_url.strip()
        if raw_data.startswith("data:image/webp;base64,"):
            expected_format = "webp"
            asset_ext = ".webp"
        elif raw_data.startswith("data:image/png;base64,"):
            expected_format = "png"
            asset_ext = ".png"
        else:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Exported map snapshot must be a WebP or PNG data URL.",
            )
        asset_filename = f"{uuid.uuid4().hex}{asset_ext}"
        try:
            await run_in_threadpool(
                _decode_and_write_export_image,
                raw_data,
                expected_format,
                asset_filename,
            )
        except Exception:
            await run_in_threadpool(_remove_file_if_exists, asset_filename)
            raise
    elif doc.get("base_image_filename"):
        src_name = doc["base_image_filename"]
        asset_ext = os.path.splitext(src_name)[1].lower() or ".png"
        candidate_filename = f"{uuid.uuid4().hex}{asset_ext}"
        copied = await run_in_threadpool(_copy_upload_file, src_name, candidate_filename)
        if copied:
            asset_filename = candidate_filename

    asset_inserted = False
    if asset_filename:
        try:
            await db["campaign_assets"].insert_one(
                {
                    "filename": asset_filename,
                    "original_name": f"{scene_name}{asset_ext}",
                    "campaign_name": campaign_name,
                    "uploaded_by_user_id": user["id"],
                    "kind": "map",
                    "map_width": int(doc.get("width", 24)),
                    "map_height": int(doc.get("height", 18)),
                    "map_cell_size": int(doc.get("cell_size", 50)),
                    "source_map_id": map_id,
                    "created_at": now,
                }
            )
            asset_inserted = True
        except Exception:
            await run_in_threadpool(_remove_file_if_exists, asset_filename)
            raise
        bg_url = f"/api/v1/campaigns/{quote(campaign_name, safe='')}/assets/{asset_filename}"

    scene_id = f"sc_{uuid.uuid4().hex[:12]}"
    count = await db["campaign_scenes"].count_documents({"campaign_name": campaign_name})
    walls = doc.get("walls") or []
    lights = doc.get("lights") or []
    scene_doc: Dict[str, Any] = {
        "scene_id": scene_id,
        "campaign_name": campaign_name,
        "name": scene_name,
        "dm_notes": doc.get("notes", ""),
        "order": int(count),
        "is_active_scene": False,
        "grid": {
            "width": int(doc.get("width", 24)),
            "height": int(doc.get("height", 18)),
            "cell_size": int(doc.get("cell_size", 50)),
            "background_image_url": bg_url,
        },
        "tokens": [],
        "fog": {"enabled": False, "revealed": []},
        "aoe_templates": [],
        "annotations": [],
        "walls": walls,
        "lights": lights,
        "dynamic_lighting_enabled": bool(walls or lights),
        "global_darkness": False,
        "created_at": now,
        "updated_at": now,
        "last_activated_at": None,
    }
    try:
        await db["campaign_scenes"].insert_one(scene_doc)
    except Exception:
        if asset_inserted and asset_filename:
            try:
                await db["campaign_assets"].delete_one(
                    {"filename": asset_filename, "campaign_name": campaign_name}
                )
            except Exception:
                pass
        if asset_filename:
            await run_in_threadpool(_remove_file_if_exists, asset_filename)
        raise
    return VTTSceneSchema(
        scene_id=scene_doc["scene_id"],
        campaign_name=scene_doc["campaign_name"],
        name=scene_doc["name"],
        dm_notes=scene_doc["dm_notes"],
        order=scene_doc["order"],
        is_active_scene=False,
        grid=scene_doc["grid"],
        tokens=[],
        fog=scene_doc["fog"],
        aoe_templates=[],
        annotations=[],
        walls=walls,
        lights=lights,
        dynamic_lighting_enabled=scene_doc["dynamic_lighting_enabled"],
        global_darkness=False,
    )
