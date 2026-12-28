import copy
import io
import json
import logging
import os
import re
import urllib.parse
import uuid
from functools import partial
from typing import Dict, List, Literal, Optional

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    UploadFile,
    status,
)
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import StreamingResponse
from motor.motor_asyncio import AsyncIOMotorDatabase
from pydantic import BaseModel, Field
from pymongo.errors import DuplicateKeyError

from backend.core.schemas import CharacterSchema, PortraitResponse, SuccessResponseSchema
from backend.services.campaign_service import build_party_update_payload
from backend.services.character_import_service import (
    CharacterImportService,
    DndBeyondImportError,
    DndBeyondInvalidUrlError,
    DndBeyondNotFoundError,
    DndBeyondPrivateError,
    DndBeyondUpstreamError,
)
from backend.services.companion_service import (
    cleanup_companions_for_character,
    load_character_companions_from_db,
    sync_character_companions_to_db,
)
from backend.services.forge_service import process_character_update
from backend.services.homebrew_service import HomebrewService
from backend.services.rest_service import (
    apply_long_rest,
    apply_short_rest,
    dm_control_reset_fields,
    is_deceased_by_exhaustion,
)
from backend.services.rules_service import parse_character_from_text
from backend.services.stats_service import hydrate_character_spellcasting_and_resources
from backend.utils.image_utils import (
    PORTRAIT_DIR,
    _secure_filename,
    promote_preview_portrait,
    stream_validated_image_upload,
)
from backend.utils.import_utils import FoundryImportError, import_vtt_character
from backend.utils.path_safety import safe_path
from backend.utils.pdf_exporter import export_character_to_pdf, export_companion_to_pdf
from backend.utils.pdf_importer import (
    PDFPageLimitExceededError,
    extract_text_and_fields_from_pdf,
)
from server.config import settings
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.rate_limiter import limiter

homebrew_service = HomebrewService()


router = APIRouter(prefix="/characters", tags=["Characters"])
logger = logging.getLogger("PhyrexianForge.CharacterRouter")


class ImportCharacterResponse(CharacterSchema):
    warnings: List[str] = Field(default_factory=list)


class DndBeyondImportRequest(BaseModel):
    url_or_id: str


class UnreadableCharacterSchema(BaseModel):
    char_id: Optional[str] = None
    char_name: Optional[str] = None
    reason: str


class CharacterListResponse(BaseModel):
    characters: List[CharacterSchema]
    unreadable: List[UnreadableCharacterSchema]


@router.get("", response_model=CharacterListResponse)
async def list_characters(
    current_user: dict = Depends(get_current_user), db: AsyncIOMotorDatabase = Depends(get_database)
):
    cursor = db["characters"].find({"owner_id": current_user["id"]})
    characters = []
    unreadable = []
    hb_cache: dict[str, list] = {}
    async for doc in cursor:
        doc.pop("_id", None)
        try:
            camp_id = doc.get("active_campaign")
            homebrew_items = []
            if camp_id:
                if camp_id not in hb_cache:
                    hb_cache[camp_id] = await _get_homebrew_for_character(db, camp_id)
                homebrew_items = hb_cache[camp_id]
            await load_character_companions_from_db(db, doc)
            hydrate_character_spellcasting_and_resources(
                doc, homebrew_content=homebrew_items or None
            )
            characters.append(CharacterSchema.model_validate(doc, strict=False))
        except Exception as e:
            logger.warning("Skipping legacy character %s: %s", doc.get("char_name", "Unknown"), e)
            unreadable.append(
                UnreadableCharacterSchema(
                    char_id=doc.get("char_id"),
                    char_name=doc.get("char_name", "Unknown"),
                    reason=str(e),
                )
            )
    return CharacterListResponse(characters=characters, unreadable=unreadable)


async def _get_homebrew_for_character(db: AsyncIOMotorDatabase, campaign_id: str) -> list:
    homebrew_items = []
    if campaign_id:
        cursor = db["homebrew_content"].find({"campaign_id": campaign_id})
        async for doc in cursor:
            doc["_id"] = str(doc["_id"])
            homebrew_items.append(doc)
    return homebrew_items


async def _save_owned_character(db: AsyncIOMotorDatabase, char_dict: dict, owner_id: str) -> None:
    """
    Upserts a character that belongs to ``owner_id``.

    The filter includes ``owner_id`` so a char_id owned by somebody else never matches
    (and is therefore never overwritten). In that case the upsert tries to insert, and
    the unique index on ``char_id`` rejects it, which is what closes the race between
    the ownership pre-check and the write.
    """
    try:
        await db["characters"].update_one(
            {"char_id": char_dict["char_id"], "owner_id": owner_id},
            {"$set": char_dict},
            upsert=True,
        )
    except DuplicateKeyError:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Cannot overwrite a character owned by another user.",
        )


@router.post("", response_model=CharacterSchema, status_code=status.HTTP_201_CREATED)
async def create_character(
    char_in: CharacterSchema,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    char_dict = char_in.model_dump()
    char_dict["owner_id"] = current_user["id"]

    # #233: Verify active_campaign membership before linking or loading homebrew
    requested_camp = char_dict.get("active_campaign")
    if requested_camp:
        membership = await db["campaign_members"].find_one(
            {"campaign_id": requested_camp, "user_id": current_user["id"]}
        )
        if not membership:
            char_dict["active_campaign"] = None

    # New characters always start with clean DM-control defaults.
    char_dict.update(dm_control_reset_fields())

    # #221: Omitted hp_max must be calculated by stats_service rather than stuck at schema default 10
    hp_max_explicit = (
        "hp_max" in char_in.model_fields_set and char_in.hp_max is not None and char_in.hp_max > 0
    )
    hp_current_explicit = (
        "hp_current" in char_in.model_fields_set and char_in.hp_current is not None
    )
    if not hp_max_explicit:
        char_dict["hp_max"] = None

    if not char_dict.get("char_id"):
        char_dict["char_id"] = str(uuid.uuid4())
    else:
        existing = await db["characters"].find_one({"char_id": char_dict["char_id"]})
        if existing and existing.get("owner_id") != current_user["id"]:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Cannot overwrite a character owned by another user.",
            )

    old_preview_filename: str | None = None
    if char_dict.get("char_portrait"):
        promoted_url, old_preview_filename = await run_in_threadpool(
            promote_preview_portrait, char_dict.get("char_portrait"), char_dict["char_id"]
        )
        char_dict["char_portrait"] = promoted_url

    homebrew_items = await _get_homebrew_for_character(db, char_dict.get("active_campaign"))

    # Ensure stats & derived properties are synchronized
    char_dict = await run_in_threadpool(
        partial(process_character_update, char_dict, homebrew_content=homebrew_items)
    )
    if not hp_current_explicit or char_dict.get("hp_current") is None:
        char_dict["hp_current"] = char_dict.get("hp_max", 10)

    await _save_owned_character(db, char_dict, current_user["id"])
    await sync_character_companions_to_db(db, char_dict)

    if old_preview_filename:
        try:
            ref_count = await db["characters"].count_documents(
                {
                    "$or": [
                        {"char_portrait": old_preview_filename},
                        {
                            "char_portrait": {
                                "$regex": rf"(^|[/\\]){re.escape(old_preview_filename)}$"
                            }
                        },
                    ]
                }
            )
            if ref_count == 0:
                old_preview_path = safe_path(
                    os.path.join(PORTRAIT_DIR, old_preview_filename), scope="portraits"
                )
                if os.path.isfile(old_preview_path):
                    await run_in_threadpool(os.remove, old_preview_path)
        except Exception as e:
            logger.warning("Could not prune promoted preview %s: %s", old_preview_filename, e)

    return CharacterSchema.model_validate(char_dict, strict=False)


@router.get("/{char_id}", response_model=CharacterSchema)
async def get_character(
    char_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    doc = await db["characters"].find_one({"char_id": char_id, "owner_id": current_user["id"]})
    if not doc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Character not found")
    doc.pop("_id", None)
    await load_character_companions_from_db(db, doc)
    homebrew_items = await _get_homebrew_for_character(db, doc.get("active_campaign"))
    hydrate_character_spellcasting_and_resources(doc, homebrew_content=homebrew_items or None)
    return CharacterSchema.model_validate(doc, strict=False)


class ShortRestRequest(BaseModel):
    dice_to_spend: int = Field(default=0, ge=0, le=20)
    die_size: Optional[int] = Field(default=None, ge=4, le=12)
    hp_healed: int = Field(default=0, ge=0, le=2000)
    arcane_recovery_slots: Dict[str, int] = Field(default_factory=dict)
    natural_recovery_slots: Dict[str, int] = Field(default_factory=dict)
    harness_divine_power_slot: Optional[int] = Field(default=None, ge=1, le=3)
    expected_version: Optional[int] = None


class LongRestRequest(BaseModel):
    expected_version: Optional[int] = None


def _has_active_campaign(char_doc: dict) -> bool:
    return bool(str(char_doc.get("active_campaign") or "").strip())


def _version_cas_filter(char_id: str, owner_id: str, raw_version: object) -> dict:
    version_num = int(raw_version or 0)
    if raw_version in (None, 0):
        return {
            "char_id": char_id,
            "owner_id": owner_id,
            "$or": [{"version": 0}, {"version": None}, {"version": {"$exists": False}}],
        }
    return {"char_id": char_id, "owner_id": owner_id, "version": version_num}


@router.put("/{char_id}", response_model=CharacterSchema)
async def update_character(
    char_id: str,
    char_in: CharacterSchema,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    existing = await db["characters"].find_one({"char_id": char_id, "owner_id": current_user["id"]})
    if not existing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Character not found")

    char_dict = char_in.model_dump()
    char_dict["char_id"] = char_id
    char_dict["owner_id"] = current_user["id"]

    # Campaign membership cannot be forged, attached, or detached via PUT /{char_id};
    # join/add/remove/delete campaign endpoints own `active_campaign`.
    char_dict["active_campaign"] = existing.get("active_campaign")

    # Enforce DM-only campaign authority: inside an active campaign, players cannot spoof
    # exhaustion, bypass, magic suppression, custom DM modifiers, unlocks, or level changes.
    if _has_active_campaign(existing):
        char_dict["exhaustion_level"] = int(existing.get("exhaustion_level", 0) or 0)
        char_dict["exhaustion_bypass"] = bool(existing.get("exhaustion_bypass", False))
        char_dict["magic_items_suppressed"] = bool(existing.get("magic_items_suppressed", False))
        char_dict["dm_modifiers"] = (
            existing.get("dm_modifiers") or dm_control_reset_fields()["dm_modifiers"]
        )
        char_dict["dm_short_rest_unlocked"] = bool(existing.get("dm_short_rest_unlocked", False))
        char_dict["dm_long_rest_unlocked"] = bool(existing.get("dm_long_rest_unlocked", False))
        char_dict["dm_level_up_unlocked"] = bool(existing.get("dm_level_up_unlocked", False))
        char_dict["dm_hp_bonus_applied"] = int(existing.get("dm_hp_bonus_applied", 0) or 0)
        char_dict["base_hp_max"] = existing.get("base_hp_max")
        char_dict["pre_dm_hp_max"] = existing.get("pre_dm_hp_max")
        char_dict["char_level"] = int(existing.get("char_level", 1) or 1)
        char_dict["classes"] = copy.deepcopy(existing.get("classes") or [])

    homebrew_items = await _get_homebrew_for_character(db, char_dict.get("active_campaign"))

    # Re-calculate and sync stats using threadpool to prevent blocking the async event loop
    char_dict = await run_in_threadpool(
        partial(process_character_update, char_dict, homebrew_content=homebrew_items)
    )

    client_version = int(char_dict.get("version") or 0)
    if int(existing.get("version") or 0) > client_version:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Conflict: Character was modified elsewhere. Please refresh.",
        )

    char_dict["version"] = client_version + 1

    result = await db["characters"].update_one(
        _version_cas_filter(char_id, current_user["id"], existing.get("version")),
        {"$set": char_dict},
    )
    if result.modified_count == 0 and result.matched_count == 0:
        # It means the version in the database is no longer client_version
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Conflict: Character was modified concurrently during processing. Please refresh.",
        )

    await sync_character_companions_to_db(db, char_dict)

    active_camp = char_dict.get("active_campaign")
    if active_camp:
        from server.routers.websocket_router import manager

        await manager.broadcast(
            active_camp,
            {
                "type": "party_update",
                "payload": build_party_update_payload(char_dict, source="player"),
            },
        )

    return CharacterSchema.model_validate(char_dict, strict=False)


@router.post("/{char_id}/short-rest", response_model=CharacterSchema)
async def player_short_rest(
    char_id: str,
    payload: ShortRestRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    existing = await db["characters"].find_one({"char_id": char_id, "owner_id": current_user["id"]})
    if not existing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Character not found")

    active_camp = str(existing.get("active_campaign") or "").strip()
    if active_camp and not bool(existing.get("dm_short_rest_unlocked", False)):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Short Rest is currently locked by the DM.",
        )

    raw_version = existing.get("version")
    current_version = int(raw_version or 0)
    if payload.expected_version is not None and payload.expected_version != current_version:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Conflict: Character was modified elsewhere. Please refresh.",
        )

    homebrew_items = await _get_homebrew_for_character(db, active_camp or None)
    await load_character_companions_from_db(db, existing)
    try:
        updated_doc = await run_in_threadpool(
            partial(
                apply_short_rest,
                existing,
                dice_to_spend=payload.dice_to_spend,
                die_size=payload.die_size,
                hp_healed=payload.hp_healed,
                arcane_recovery_slots=payload.arcane_recovery_slots,
                natural_recovery_slots=payload.natural_recovery_slots,
                harness_divine_power_slot=payload.harness_divine_power_slot,
                homebrew_content=homebrew_items,
            )
        )
    except ValueError as err:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(err)) from err

    updated_doc.pop("_id", None)
    updated_doc["version"] = current_version + 1
    res = await db["characters"].update_one(
        _version_cas_filter(char_id, current_user["id"], raw_version),
        {"$set": updated_doc},
    )
    if res.modified_count == 0 and res.matched_count == 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Conflict: Character was modified concurrently during Short Rest.",
        )

    if active_camp:
        from server.routers.websocket_router import manager

        await manager.broadcast(
            active_camp,
            {
                "type": "party_update",
                "payload": build_party_update_payload(
                    updated_doc, source="player", action="short_rest"
                ),
            },
        )

    return CharacterSchema.model_validate(updated_doc, strict=False)


@router.post("/{char_id}/long-rest", response_model=CharacterSchema)
async def player_long_rest(
    char_id: str,
    payload: Optional[LongRestRequest] = None,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    existing = await db["characters"].find_one({"char_id": char_id, "owner_id": current_user["id"]})
    if not existing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Character not found")

    active_camp = str(existing.get("active_campaign") or "").strip()
    if active_camp and not bool(existing.get("dm_long_rest_unlocked", False)):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Long Rest is currently locked by the DM.",
        )

    if is_deceased_by_exhaustion(existing):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Dead characters (Exhaustion Level 6) cannot benefit from a Long Rest unless waived by the DM.",
        )

    raw_version = existing.get("version")
    current_version = int(raw_version or 0)
    if (
        payload
        and payload.expected_version is not None
        and payload.expected_version != current_version
    ):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Conflict: Character was modified elsewhere. Please refresh.",
        )

    homebrew_items = await _get_homebrew_for_character(db, active_camp or None)
    await load_character_companions_from_db(db, existing)
    updated_doc = await run_in_threadpool(
        partial(apply_long_rest, existing, homebrew_content=homebrew_items)
    )
    updated_doc.pop("_id", None)
    updated_doc["version"] = current_version + 1
    res = await db["characters"].update_one(
        _version_cas_filter(char_id, current_user["id"], raw_version),
        {"$set": updated_doc},
    )
    if res.modified_count == 0 and res.matched_count == 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Conflict: Character was modified concurrently during Long Rest.",
        )

    await sync_character_companions_to_db(db, updated_doc)

    if active_camp:
        from server.routers.websocket_router import manager

        await manager.broadcast(
            active_camp,
            {
                "type": "party_update",
                "payload": build_party_update_payload(
                    updated_doc, source="player", action="long_rest"
                ),
            },
        )

    return CharacterSchema.model_validate(updated_doc, strict=False)


@router.post("/{char_id}/portrait-upload", response_model=PortraitResponse)
@limiter.limit("15/minute")
async def upload_character_portrait(
    char_id: str,
    request: Request,
    file: UploadFile = File(...),
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    char_doc = await db["characters"].find_one({"char_id": char_id, "owner_id": current_user["id"]})
    if not char_doc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Character not found")

    if not file.content_type or not file.content_type.startswith("image/"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Only image files are allowed.",
        )

    raw_filename = file.filename or ""
    file_extension = os.path.splitext(raw_filename)[1].lower()
    os.makedirs(PORTRAIT_DIR, exist_ok=True)
    unique_filename = f"{uuid.uuid4().hex}{file_extension}"
    file_path = safe_path(os.path.join(PORTRAIT_DIR, unique_filename), scope="portraits")

    await stream_validated_image_upload(file, file_path, file_extension)

    portrait_url = f"{settings.API_V1_STR}/portraits/{unique_filename}"
    raw_version = char_doc.get("version")
    old_version = int(raw_version or 0)
    new_version = old_version + 1
    old_portrait = char_doc.get("char_portrait")

    version_filter = (
        {"$or": [{"version": 0}, {"version": None}, {"version": {"$exists": False}}]}
        if raw_version in (None, 0)
        else {"version": old_version}
    )

    update_res = await db["characters"].update_one(
        {"char_id": char_id, "owner_id": current_user["id"], **version_filter},
        {"$set": {"char_portrait": portrait_url, "version": new_version}},
    )
    if (
        getattr(update_res, "matched_count", 0) == 0
        and getattr(update_res, "modified_count", 0) == 0
    ):
        if os.path.exists(file_path):
            try:
                os.remove(file_path)
            except OSError:
                pass
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Conflict: Character was modified concurrently. Please refresh.",
        )

    if old_portrait:
        await _cleanup_character_portraits(db, char_id, old_portrait)

    return {
        "success": True,
        "portrait_url": portrait_url,
        "version": new_version,
    }


@router.post("/{char_id}/homebrew/{item_id}", response_model=CharacterSchema)
async def add_homebrew_to_character(
    char_id: str,
    item_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    char_doc = await db["characters"].find_one({"char_id": char_id, "owner_id": current_user["id"]})
    if not char_doc:
        raise HTTPException(status_code=404, detail="Character not found")

    campaign_id = char_doc.get("active_campaign")
    if not campaign_id:
        raise HTTPException(status_code=400, detail="Character is not in an active campaign")

    item_doc = await homebrew_service.get_homebrew_item(db, item_id, campaign_id)
    if not item_doc:
        raise HTTPException(status_code=404, detail="Homebrew item not found in this campaign")

    # Add to character based on type
    htype = item_doc.get("homebrew_type")
    if htype == "monster":
        raise HTTPException(
            status_code=400, detail="Monsters cannot be added to a character sheet."
        )
    if htype not in {"weapon", "item", "spell", "feat", "feature"}:
        raise HTTPException(status_code=400, detail=f"Unsupported homebrew type: {htype}")

    from backend.core.schemas import EquipmentItem, FeatureTrait, Weapon

    # Use CharacterSchema to structure
    char = CharacterSchema(**char_doc)

    if htype == "weapon":
        char.weapons.append(Weapon.model_validate(item_doc))
    elif htype == "item":
        char.equipment.append(EquipmentItem.model_validate(item_doc))
    elif htype == "spell":
        level = item_doc.get("level", 0)
        lvl_key = "cantrips" if level == 0 else f"level_{level}"
        spell_name = item_doc.get("name")
        if spell_name:
            if hasattr(char.spells, lvl_key):
                lvl_list = getattr(char.spells, lvl_key)
                if spell_name not in lvl_list:
                    lvl_list.append(spell_name)
            if spell_name not in char.prepared_spells:
                char.prepared_spells.append(spell_name)
    elif htype in ("feat", "feature"):
        default_name = "Unknown Feat" if htype == "feat" else "Unknown Feature"
        char.features_traits.append(
            FeatureTrait.model_validate(
                {
                    "name": item_doc.get("name", default_name),
                    "description": item_doc.get("description", ""),
                    "source": "Homebrew",
                }
            )
        )

    # Process updates (handles stats, max hp, etc.)
    char_dict = char.model_dump(by_alias=True)

    homebrew_items = await _get_homebrew_for_character(db, campaign_id)

    updated_char = await run_in_threadpool(
        partial(process_character_update, char_dict, homebrew_content=homebrew_items)
    )

    raw_version = char_doc.get("version")
    updated_char["version"] = (raw_version + 1) if isinstance(raw_version, int) else 1

    result = await db["characters"].update_one(
        _version_cas_filter(char_id, current_user["id"], raw_version),
        {"$set": updated_char},
    )
    if result.modified_count == 0 and result.matched_count == 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Conflict: Character was modified concurrently. Please refresh.",
        )

    return CharacterSchema.model_validate(updated_char, strict=False)


DEFAULT_PORTRAIT_NAMES = {
    "default.png",
    "default.jpg",
    "default.jpeg",
    "default.webp",
    "default_portrait.png",
    "default_portrait.jpg",
    "placeholder.png",
    "placeholder.jpg",
    "placeholder.webp",
    "anvil.png",
    "knight.png",
    "logo.png",
}


def _get_coll(db: AsyncIOMotorDatabase, name: str):
    """Safely retrieves a collection from db whether db is AsyncIOMotorDatabase or dict mock."""
    if isinstance(db, dict):
        return db.get(name)
    try:
        return db[name]
    except (KeyError, TypeError):
        return None


def _is_default_or_shared_asset_name(filename: str) -> bool:
    """Returns True if the filename corresponds to a default or shared template asset."""
    if not filename or filename == ".gitkeep":
        return True
    lower = filename.lower().strip()
    if lower in DEFAULT_PORTRAIT_NAMES:
        return True
    base_name, _ = os.path.splitext(lower)
    if base_name in {"default", "placeholder", "anvil", "knight", "logo"}:
        return True
    if base_name.startswith("default_") or base_name.startswith("placeholder_"):
        return True
    return False


async def _cleanup_character_portraits(
    db: AsyncIOMotorDatabase,
    char_id: str,
    char_portrait: Optional[str],
) -> None:
    """
    Cleans up any local portrait image files on disk associated with the character,
    ensuring shared assets (used by other characters) or default placeholder assets
    are not deleted.
    """
    safe_char_id = _secure_filename(char_id)
    candidate_filenames = set()

    # 1. From char_portrait field
    if char_portrait and isinstance(char_portrait, str):
        trimmed = char_portrait.strip()
        # Skip inline data URIs
        if not trimmed.startswith("data:"):
            parsed = urllib.parse.urlparse(trimmed)
            is_http = trimmed.startswith("http://") or trimmed.startswith("https://")
            path = parsed.path
            is_local = (
                not is_http
                or path.startswith(f"{settings.API_V1_STR}/portraits/")
                or path.startswith("/api/v1/portraits/")
                or "/portraits/" in path
            )
            if is_local and path:
                fname = os.path.basename(path)
                fname = _secure_filename(fname)
                if fname and not _is_default_or_shared_asset_name(fname):
                    candidate_filenames.add(fname)

    # 2. Standard safe_char_id.png
    if safe_char_id and not _is_default_or_shared_asset_name(f"{safe_char_id}.png"):
        candidate_filenames.add(f"{safe_char_id}.png")

    # 3. Any files on disk matching safe_char_id.* or safe_char_id_*.*
    if safe_char_id and os.path.exists(PORTRAIT_DIR) and os.path.isdir(PORTRAIT_DIR):
        try:
            for disk_file in os.listdir(PORTRAIT_DIR):
                if disk_file.startswith(f"{safe_char_id}.") or disk_file.startswith(
                    f"{safe_char_id}_"
                ):
                    if not _is_default_or_shared_asset_name(disk_file):
                        candidate_filenames.add(disk_file)
        except Exception as e:
            logger.warning("Error scanning portrait directory %s: %s", PORTRAIT_DIR, e)

    char_coll = _get_coll(db, "characters")

    # For each candidate, check if it's referenced by any OTHER character in the database
    for fname in candidate_filenames:
        try:
            if char_coll is not None:
                # Path-delimited regex so "hero.png" doesn't falsely match "test_hero.png"
                regex_pattern = rf"(^|[/\\]){re.escape(fname)}$"
                shared_count = await char_coll.count_documents(
                    {
                        "char_id": {"$ne": char_id},
                        "$or": [
                            {"char_portrait": fname},
                            {"char_portrait": f"{settings.API_V1_STR}/portraits/{fname}"},
                            {"char_portrait": f"data/portraits/{fname}"},
                            {"char_portrait": {"$regex": regex_pattern}},
                        ],
                    }
                )
                if shared_count > 0:
                    logger.info(
                        "Skipping portrait deletion for %s: shared by %d other character(s)",
                        fname,
                        shared_count,
                    )
                    continue

            # Ensure path is safely within the portraits directory
            full_path = safe_path(os.path.join(PORTRAIT_DIR, fname), scope="portraits")
            if os.path.exists(full_path) and os.path.isfile(full_path):
                os.remove(full_path)
                logger.info("Deleted character portrait: %s", full_path)
        except Exception as e:
            logger.warning("Failed to delete portrait %s for %s: %s", fname, char_id, e)


async def _cleanup_campaign_references(
    db: AsyncIOMotorDatabase,
    char_id: str,
    char: dict,
    owner_id: str,
) -> None:
    """
    Cascading cleanup of campaign party membership, VTT tokens, encounters,
    roll requests, and campaign membership records.
    """
    pattern = rf"(^|[_]){re.escape(char_id)}(\.json)?$"
    active_campaign = char.get("active_campaign")
    char_name = char.get("char_name")
    slug_name = char_name.lower().replace(" ", "_") if char_name else ""
    standard_filename = f"{slug_name}_{char_id}.json" if slug_name else f"{char_id}.json"

    camp_coll = _get_coll(db, "campaigns")
    enc_coll = _get_coll(db, "campaign_encounters")
    req_coll = _get_coll(db, "campaign_roll_requests")
    mem_coll = _get_coll(db, "campaign_members")
    char_coll = _get_coll(db, "characters")

    # 1. Locate all campaigns that reference this character in their party or active_campaign
    affected_campaigns = set()
    if active_campaign:
        affected_campaigns.add(active_campaign)

    if camp_coll is not None:
        try:
            campaign_query = {
                "$or": [
                    {"party": {"$regex": pattern}},
                    {"party": char_id},
                    {"party": f"{char_id}.json"},
                    {"party": standard_filename},
                ]
            }
            if active_campaign:
                campaign_query["$or"].append({"campaign_name": active_campaign})

            cursor = camp_coll.find(campaign_query)
            async for camp in cursor:
                camp_name = camp.get("campaign_name")
                if camp_name:
                    affected_campaigns.add(camp_name)
                party = camp.get("party") or []
                to_remove = [
                    item
                    for item in party
                    if item == char_id
                    or item == f"{char_id}.json"
                    or item == standard_filename
                    or item.endswith(f"_{char_id}.json")
                    or bool(re.search(pattern, item))
                ]
                if to_remove:
                    update_filter = (
                        {"_id": camp["_id"]} if "_id" in camp else {"campaign_name": camp_name}
                    )
                    await camp_coll.update_one(
                        update_filter,
                        {"$pull": {"party": {"$in": to_remove}}},
                    )
        except Exception as e:
            logger.warning("Error during campaign party cleanup for %s: %s", char_id, e)

        # 2. Blanket update to pull any remaining character ID references in party
        try:
            blanket_pull_targets = [char_id, f"{char_id}.json"]
            if standard_filename not in blanket_pull_targets:
                blanket_pull_targets.append(standard_filename)
            await camp_coll.update_many(
                {"party": {"$in": blanket_pull_targets}},
                {"$pull": {"party": {"$in": blanket_pull_targets}}},
            )
        except Exception as e:
            logger.warning("Error running blanket party update for %s: %s", char_id, e)

        # 3. Clean up VTT state tokens
        try:
            await camp_coll.update_many(
                {"vtt_state.tokens.id": char_id},
                {"$pull": {"vtt_state.tokens": {"id": char_id}}},
            )
        except Exception as e:
            logger.warning("Error removing VTT tokens for %s: %s", char_id, e)

    # 4. Clean up campaign encounters
    if enc_coll is not None:
        try:
            await enc_coll.update_many(
                {"combatants.char_id": char_id},
                {"$pull": {"combatants": {"char_id": char_id}}},
            )
            await enc_coll.update_many(
                {"combatants.id": char_id},
                {"$pull": {"combatants": {"id": char_id}}},
            )
            await enc_coll.update_many(
                {"activeCombatantId": char_id},
                {"$set": {"activeCombatantId": None}},
            )
        except Exception as e:
            logger.warning("Error removing combatants for %s: %s", char_id, e)

    # 5. Clean up pending campaign roll requests
    if req_coll is not None:
        try:
            await req_coll.delete_many(
                {
                    "$or": [
                        {"char_filename": {"$regex": pattern}},
                        {"char_filename": char_id},
                        {"char_filename": f"{char_id}.json"},
                        {"char_filename": standard_filename},
                    ]
                }
            )
        except Exception as e:
            logger.warning("Error deleting campaign roll requests for %s: %s", char_id, e)

    # 6. Reconcile campaign_members records
    if mem_coll is not None:
        # 6a. Any records explicitly pointing at character_id == char_id or character_ids containing char_id
        try:
            cursor_members = mem_coll.find(
                {"$or": [{"character_id": char_id}, {"character_ids": char_id}]}
            )
            async for member_doc in cursor_members:
                m_camp = member_doc.get("campaign_id")
                m_user = member_doc.get("user_id")
                if m_camp:
                    affected_campaigns.add(m_camp)
                filter_doc = (
                    {"_id": member_doc["_id"]}
                    if "_id" in member_doc
                    else {"campaign_id": m_camp, "user_id": m_user}
                )
                if member_doc.get("role") != "dm":
                    other_count = (
                        await char_coll.count_documents(
                            {
                                "owner_id": m_user,
                                "active_campaign": m_camp,
                                "char_id": {"$ne": char_id},
                            }
                        )
                        if char_coll is not None
                        else 0
                    )
                    if other_count == 0:
                        await mem_coll.delete_one(filter_doc)
                    else:
                        other_char = (
                            await char_coll.find_one(
                                {
                                    "owner_id": m_user,
                                    "active_campaign": m_camp,
                                    "char_id": {"$ne": char_id},
                                }
                            )
                            if char_coll is not None
                            else None
                        )
                        update_doc: dict = {"$pull": {"character_ids": char_id}}
                        if member_doc.get("character_id") == char_id or not member_doc.get(
                            "character_id"
                        ):
                            update_doc["$set"] = {
                                "character_id": other_char["char_id"] if other_char else None
                            }
                        await mem_coll.update_one(filter_doc, update_doc)
                else:
                    # DM membership is preserved; clear pointer if needed and pull from character_ids
                    dm_update: dict = {"$pull": {"character_ids": char_id}}
                    if member_doc.get("character_id") == char_id:
                        dm_update["$set"] = {"character_id": None}
                    await mem_coll.update_one(filter_doc, dm_update)
        except Exception as e:
            logger.warning("Error reconciling campaign_members character_id for %s: %s", char_id, e)

        # 6b. For the character's owner across all affected campaigns, clean up membership if they have no remaining characters
        try:
            for camp_name in list(affected_campaigns):
                member_doc = await mem_coll.find_one(
                    {
                        "campaign_id": camp_name,
                        "user_id": owner_id,
                    }
                )
                if member_doc and member_doc.get("role") != "dm":
                    other_count = (
                        await char_coll.count_documents(
                            {
                                "owner_id": owner_id,
                                "active_campaign": camp_name,
                                "char_id": {"$ne": char_id},
                            }
                        )
                        if char_coll is not None
                        else 0
                    )
                    filter_doc = (
                        {"_id": member_doc["_id"]}
                        if "_id" in member_doc
                        else {"campaign_id": camp_name, "user_id": owner_id}
                    )
                    if other_count == 0:
                        await mem_coll.delete_one(filter_doc)
                    elif not member_doc.get("character_id"):
                        other_char = (
                            await char_coll.find_one(
                                {
                                    "owner_id": owner_id,
                                    "active_campaign": camp_name,
                                    "char_id": {"$ne": char_id},
                                }
                            )
                            if char_coll is not None
                            else None
                        )
                        if other_char:
                            await mem_coll.update_one(
                                filter_doc,
                                {"$set": {"character_id": other_char["char_id"]}},
                            )
        except Exception as e:
            logger.warning(
                "Error reconciling campaign_members for affected campaigns %s: %s",
                affected_campaigns,
                e,
            )

    # 7. Broadcast websocket update to all affected campaigns
    try:
        from server.routers.websocket_router import manager

        for camp_name in affected_campaigns:
            await manager.broadcast(
                camp_name,
                {"type": "party_update", "payload": {"action": "removed", "char_id": char_id}},
            )
            if char_name:
                await manager.broadcast(
                    camp_name,
                    {
                        "type": "presence_update",
                        "payload": {"character": char_name, "status": "offline"},
                    },
                )
    except Exception as e:
        logger.warning("Error broadcasting websocket party update for %s: %s", char_id, e)


@router.delete("/{char_id}", response_model=SuccessResponseSchema)
async def delete_character(
    char_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    char_coll = _get_coll(db, "characters")
    if char_coll is None:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Database error"
        )

    char = await char_coll.find_one({"char_id": char_id, "owner_id": current_user["id"]})
    if not char:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Character not found")

    result = await char_coll.delete_one({"char_id": char_id, "owner_id": current_user["id"]})
    if result.deleted_count == 0:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Character not found")

    try:
        await _cleanup_character_portraits(db, char_id, char.get("char_portrait"))
    except Exception as e:
        logger.warning("Failed cascading portrait cleanup for %s: %s", char_id, e)

    try:
        await cleanup_companions_for_character(db, char_id)
    except Exception as e:
        logger.warning("Failed cascading companion cleanup for %s: %s", char_id, e)

    try:
        await _cleanup_campaign_references(db, char_id, char, current_user["id"])
    except Exception as e:
        logger.warning("Failed cascading campaign cleanup for %s: %s", char_id, e)

    return {"success": True, "message": f"Character {char_id} deleted."}


async def _load_synced_owned_character_for_pdf(
    char_id: str,
    current_user: dict,
    db: AsyncIOMotorDatabase,
) -> dict:
    doc = await db["characters"].find_one({"char_id": char_id, "owner_id": current_user["id"]})
    if not doc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Character not found")
    doc.pop("_id", None)
    await load_character_companions_from_db(db, doc)
    char_dict = CharacterSchema.model_validate(doc, strict=False).model_dump()
    homebrew_items = await _get_homebrew_for_character(db, char_dict.get("active_campaign"))
    return await run_in_threadpool(
        partial(process_character_update, char_dict, homebrew_content=homebrew_items)
    )


def _safe_pdf_filename(raw: str, suffix: str) -> str:
    slug = re.sub(r"[^a-z0-9_]+", "_", str(raw or "sheet").strip().lower()).strip("_") or "sheet"
    return f"{slug}_{suffix}.pdf"


@router.post("/{char_id}/export-pdf", response_class=StreamingResponse)
@limiter.limit("20/minute")
async def export_pdf(
    request: Request,
    char_id: str,
    layout: Literal["vector", "fillable"] = Query("vector"),
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    char_dict = await _load_synced_owned_character_for_pdf(char_id, current_user, db)

    pdf_bytes = await run_in_threadpool(
        partial(
            export_character_to_pdf,
            char_dict,
            "data/pdf_mappings/5E_CharacterSheet_Fillable.pdf",
            layout=layout,
        )
    )
    if not pdf_bytes:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to generate character PDF",
        )

    filename = _safe_pdf_filename(char_dict.get("char_name", "hero"), "sheet")
    return StreamingResponse(
        io.BytesIO(pdf_bytes),
        media_type="application/pdf",
        headers={"Content-Disposition": f"attachment; filename={filename}"},
    )


@router.post("/{char_id}/companions/{companion_id}/export-pdf", response_class=StreamingResponse)
@limiter.limit("20/minute")
async def export_companion_pdf(
    request: Request,
    char_id: str,
    companion_id: str,
    layout: Literal["vector", "fillable"] = Query("vector"),
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    char_dict = await _load_synced_owned_character_for_pdf(char_id, current_user, db)
    companions = char_dict.get("companions") or []
    companion = next(
        (c for c in companions if isinstance(c, dict) and str(c.get("id") or "") == companion_id),
        None,
    )
    if not companion:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Companion not found")

    pdf_bytes = await run_in_threadpool(
        partial(
            export_companion_to_pdf,
            char_dict,
            companion,
            "data/pdf_mappings/5E_CharacterSheet_Fillable.pdf",
            is_wild_shape=False,
            layout=layout,
        )
    )
    if not pdf_bytes:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to generate companion PDF",
        )

    filename = _safe_pdf_filename(companion.get("name", "companion"), "companion_sheet")
    return StreamingResponse(
        io.BytesIO(pdf_bytes),
        media_type="application/pdf",
        headers={"Content-Disposition": f"attachment; filename={filename}"},
    )


@router.post("/{char_id}/wild-shape/export-pdf", response_class=StreamingResponse)
@limiter.limit("20/minute")
async def export_wild_shape_pdf(
    request: Request,
    char_id: str,
    layout: Literal["vector", "fillable"] = Query("vector"),
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    char_dict = await _load_synced_owned_character_for_pdf(char_id, current_user, db)
    ws = char_dict.get("wild_shape")
    if not isinstance(ws, dict) or not ws.get("active"):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No active Wild Shape form on this character",
        )

    pdf_bytes = await run_in_threadpool(
        partial(
            export_companion_to_pdf,
            char_dict,
            ws,
            "data/pdf_mappings/5E_CharacterSheet_Fillable.pdf",
            is_wild_shape=True,
            layout=layout,
        )
    )
    if not pdf_bytes:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to generate Wild Shape PDF",
        )

    filename = _safe_pdf_filename(ws.get("beast_name", "wild_shape"), "wild_shape_sheet")
    return StreamingResponse(
        io.BytesIO(pdf_bytes),
        media_type="application/pdf",
        headers={"Content-Disposition": f"attachment; filename={filename}"},
    )


@router.post("/import-pdf", response_model=ImportCharacterResponse)
@limiter.limit("5/minute")
async def import_pdf(
    request: Request,
    file: UploadFile = File(...),
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    if not (file.filename or "").lower().endswith(".pdf"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Uploaded file must be a PDF.",
        )

    # Chunked read to enforce size limit before memory exhaustion
    total_bytes = 0
    buffer = io.BytesIO()
    while chunk := await file.read(1024 * 1024):
        total_bytes += len(chunk)
        if total_bytes > settings.MAX_PDF_IMPORT_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail=f"PDF file size exceeds maximum limit of {settings.MAX_PDF_IMPORT_BYTES // (1024 * 1024)} MB.",
            )
        buffer.write(chunk)

    buffer.seek(0)
    magic_bytes = buffer.read(5)
    if magic_bytes != b"%PDF-":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid PDF file format (missing PDF header magic bytes).",
        )
    buffer.seek(0)

    try:
        sheet_text = await run_in_threadpool(
            extract_text_and_fields_from_pdf,
            buffer,
            max_pages=settings.MAX_PDF_IMPORT_PAGES,
        )
    except PDFPageLimitExceededError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        )
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Could not read PDF contents: {exc}",
        )

    if not sheet_text or not sheet_text.strip():
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Could not extract text from PDF.",
        )

    if len(sheet_text) > settings.MAX_PDF_TEXT_CHARS:
        logger.warning(
            "Extracted PDF sheet text (%d chars) exceeds MAX_PDF_TEXT_CHARS (%d); truncating.",
            len(sheet_text),
            settings.MAX_PDF_TEXT_CHARS,
        )
        sheet_text = sheet_text[: settings.MAX_PDF_TEXT_CHARS]

    parsed_char = await run_in_threadpool(parse_character_from_text, sheet_text)
    if not parsed_char:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Could not parse character data from PDF text.",
        )

    parsed_char["owner_id"] = current_user["id"]
    parsed_char["user_id"] = current_user["id"]
    parsed_char.setdefault("race", "Unknown")
    parsed_char.setdefault("background", "Unknown")
    parsed_char.setdefault("alignment", "Neutral")
    # Always assign fresh UUID for imported character to avoid collisions/overwrites
    parsed_char["char_id"] = str(uuid.uuid4())

    homebrew_items = await _get_homebrew_for_character(db, parsed_char.get("active_campaign"))
    parsed_char = await run_in_threadpool(
        partial(process_character_update, parsed_char, homebrew_content=homebrew_items)
    )
    await _save_owned_character(db, parsed_char, current_user["id"])
    return ImportCharacterResponse(**parsed_char, warnings=[])


@router.post("/import-dndbeyond", response_model=ImportCharacterResponse)
@limiter.limit(settings.DNDBEYOND_IMPORT_RATE_LIMIT)
async def import_dndbeyond(
    request: Request,
    payload: DndBeyondImportRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    try:
        ddb_data = await CharacterImportService.fetch_dndbeyond_character(payload.url_or_id)
        char_dict, warnings = CharacterImportService.parse_dndbeyond_character(ddb_data)
        saved_char = await CharacterImportService.finalize_and_save_imported_character(
            char_dict, current_user["id"], db, sync_stats=True
        )
        return ImportCharacterResponse(**saved_char.model_dump(), warnings=warnings)
    except DndBeyondInvalidUrlError as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e),
        )
    except DndBeyondPrivateError as e:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(e),
        )
    except DndBeyondNotFoundError as e:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(e),
        )
    except DndBeyondUpstreamError as e:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(e),
        )
    except DndBeyondImportError as e:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(e),
        )
    except Exception as e:
        logger.error(f"Failed to import character from D&D Beyond: {e}", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="An unexpected error occurred while importing from D&D Beyond.",
        )


@router.post("/import-foundry", response_model=ImportCharacterResponse)
@limiter.limit("10/minute")
async def import_foundry(
    request: Request,
    file: UploadFile = File(...),
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    if not (file.filename or "").lower().endswith(".json"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Uploaded file must be a JSON file.",
        )

    total_bytes = 0
    buffer = io.BytesIO()
    while chunk := await file.read(1024 * 1024):
        total_bytes += len(chunk)
        if total_bytes > settings.MAX_FOUNDRY_IMPORT_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail=f"Foundry export exceeds maximum limit of {settings.MAX_FOUNDRY_IMPORT_BYTES // (1024 * 1024)} MB.",
            )
        buffer.write(chunk)

    try:
        buffer.seek(0)
        vtt_data = json.loads(buffer.read().decode("utf-8"))
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Uploaded file contains invalid JSON: {exc}",
        )

    try:
        char_dict, warnings = import_vtt_character(vtt_data)
        saved_char = await CharacterImportService.finalize_and_save_imported_character(
            char_dict, current_user["id"], db, sync_stats=True
        )
        return ImportCharacterResponse(**saved_char.model_dump(), warnings=warnings)
    except FoundryImportError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        )
    except Exception as exc:
        logger.error(f"Failed to import Foundry character: {exc}", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="An unexpected error occurred while importing the Foundry character.",
        )


@router.post("/import-photo", response_model=ImportCharacterResponse)
@limiter.limit("5/minute")
async def import_photo_sheet(
    request: Request,
    files: List[UploadFile] = File(...),
    edition: Optional[str] = Form(default=None),
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    """Import a Player Paper Character Sheet from 1-4 photos/scans via multimodal Vision OCR (#278)."""
    from backend.services.photo_import_service import (
        MAX_PHOTO_IMPORT_COUNT,
        MAX_PHOTO_IMPORT_FILE_BYTES,
        MAX_PHOTO_IMPORT_TOTAL_BYTES,
        PhotoImportError,
        extract_character_from_photo_files,
        resolve_photo_extension,
        save_temp_photo_file,
        validate_photo_bytes,
    )

    if not files or len(files) == 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Please upload at least 1 character sheet photo.",
        )
    if len(files) > MAX_PHOTO_IMPORT_COUNT:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"You can upload at most {MAX_PHOTO_IMPORT_COUNT} photos per import.",
        )

    temp_paths: List[str] = []
    total_bytes = 0
    try:
        for idx, upload in enumerate(files):
            ext = resolve_photo_extension(upload.filename, upload.content_type)
            fname = (upload.filename or "").strip() or f"sheet_page_{idx + 1}{ext}"
            buf = bytearray()
            while chunk := await upload.read(1024 * 1024):
                buf.extend(chunk)
                total_bytes += len(chunk)
                if len(buf) > MAX_PHOTO_IMPORT_FILE_BYTES:
                    mb = MAX_PHOTO_IMPORT_FILE_BYTES // (1024 * 1024)
                    raise PhotoImportError(
                        413, f"Image '{fname}' exceeds the {mb} MB per-file limit."
                    )
                if total_bytes > MAX_PHOTO_IMPORT_TOTAL_BYTES:
                    mb = MAX_PHOTO_IMPORT_TOTAL_BYTES // (1024 * 1024)
                    raise PhotoImportError(
                        413, f"Combined photo upload exceeds the {mb} MB total limit."
                    )
            raw_bytes = bytes(buf)
            validate_photo_bytes(raw_bytes, ext, fname)
            saved_path = await run_in_threadpool(save_temp_photo_file, raw_bytes, ext)
            temp_paths.append(saved_path)

        char_dict, warnings, handwritten_ac = await run_in_threadpool(
            extract_character_from_photo_files,
            temp_paths,
            edition,
        )
        saved_char = await CharacterImportService.finalize_and_save_imported_character(
            char_dict, current_user["id"], db, sync_stats=True
        )
        if handwritten_ac is not None and saved_char.armor_class != handwritten_ac:
            warnings.append(
                f"Recalculated Armor Class from {handwritten_ac} (handwritten) to "
                f"{saved_char.armor_class} based on equipped armor & DEX — verify on your sheet."
            )
        return ImportCharacterResponse(**saved_char.model_dump(), warnings=warnings)
    except PhotoImportError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail)
    except HTTPException:
        raise
    except Exception as exc:
        logger.error("Failed to import paper character sheet photo: %s", exc, exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="An error occurred while scanning your character sheet photos.",
        )
    finally:
        for path in temp_paths:
            if os.path.exists(path):
                try:
                    os.remove(path)
                except OSError:
                    pass
