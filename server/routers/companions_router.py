"""MongoDB-backed REST API router for live Companions & Sidekicks (`/api/v1/companions`)."""

import datetime
import uuid
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from motor.motor_asyncio import AsyncIOMotorDatabase
from pymongo.errors import DuplicateKeyError

from backend.core.constants import EDITION_2014
from backend.core.schemas import (
    CompanionCatalogResponse,
    CompanionCreateRequest,
    CompanionSchema,
    CompanionUpdateRequest,
    SuccessResponseSchema,
)
from backend.services.campaign_service import build_party_update_payload
from backend.services.companion_service import (
    _collect_cursor,
    _strip_sidekick_metadata,
    compute_sidekick_state,
    load_companion_templates_from_db,
    load_sidekick_catalog_from_db,
    sync_character_companions_to_db,
)
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.routers.rules_router import parse_edition

router = APIRouter(prefix="/companions", tags=["Companions & Sidekicks"])


async def _is_campaign_dm(db: AsyncIOMotorDatabase, campaign_name: str, user_id: str) -> bool:
    camp = await db["campaigns"].find_one({"campaign_name": campaign_name})
    if camp and camp.get("owner_id") == user_id:
        return True
    mem_coll = db["campaign_members"]
    member = await mem_coll.find_one({"campaign_id": campaign_name, "user_id": user_id})
    return bool(member and member.get("role") == "dm")


async def _is_campaign_member(db: AsyncIOMotorDatabase, campaign_name: str, user_id: str) -> bool:
    camp = await db["campaigns"].find_one({"campaign_name": campaign_name})
    if camp and camp.get("owner_id") == user_id:
        return True
    member = await db["campaign_members"].find_one(
        {"campaign_id": campaign_name, "user_id": user_id}
    )
    return bool(member)


async def _resolve_edition_for_companion(
    db: AsyncIOMotorDatabase,
    hero_doc: Optional[Dict[str, Any]],
    campaign_name: Optional[str],
) -> str:
    if hero_doc:
        ed = hero_doc.get("dnd_edition") or hero_doc.get("ruleset_version")
        if ed:
            return str(ed)
    if campaign_name:
        camp = await db["campaigns"].find_one({"campaign_name": campaign_name})
        if camp:
            ed = camp.get("dnd_edition") or camp.get("ruleset_version")
            if ed:
                return str(ed)
    return EDITION_2014


def _char_cas_filter(char_id: str, raw_version: Any) -> Dict[str, Any]:
    if raw_version is None:
        return {"char_id": char_id, "$or": [{"version": None}, {"version": {"$exists": False}}]}
    return {"char_id": char_id, "version": raw_version}


async def _resync_linked_character_companion(
    db: AsyncIOMotorDatabase,
    char_id: Optional[str],
    updated_comp: Optional[Dict[str, Any]],
    remove_id: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    if not char_id:
        return None
    for _attempt in range(3):
        char_doc = await db["characters"].find_one({"char_id": char_id})
        if not char_doc:
            return None
        comps = [c for c in (char_doc.get("companions") or []) if isinstance(c, dict)]
        if remove_id:
            next_comps = [c for c in comps if str(c.get("id") or "") != remove_id]
        elif updated_comp is not None:
            cid = str(updated_comp.get("id") or "")
            replaced = False
            next_comps = []
            for c in comps:
                if str(c.get("id") or "") == cid:
                    next_comps.append(updated_comp)
                    replaced = True
                else:
                    next_comps.append(c)
            if not replaced:
                next_comps.append(updated_comp)
        else:
            return None

        raw_ver = char_doc.get("version")
        ver_num = int(raw_ver or 0)
        new_ver = ver_num + 1
        res = await db["characters"].update_one(
            _char_cas_filter(char_id, raw_ver),
            {"$set": {"companions": next_comps, "version": new_ver}},
        )
        if getattr(res, "modified_count", 0) > 0 or getattr(res, "matched_count", 0) > 0:
            next_doc = {**char_doc, "companions": next_comps, "version": new_ver}
            next_doc.pop("_id", None)
            return next_doc
    raise HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail="Conflict: Linked character was modified concurrently. Please refresh.",
    )


async def _broadcast_companion_party_update(
    hero_doc: Optional[Dict[str, Any]], campaign_name: Optional[str]
) -> None:
    if not hero_doc or not campaign_name:
        return
    from server.routers.websocket_router import manager

    await manager.broadcast(
        campaign_name,
        {
            "type": "party_update",
            "payload": build_party_update_payload(hero_doc, source="player"),
        },
    )


@router.get("/catalog", response_model=CompanionCatalogResponse)
async def get_companions_catalog(
    edition: str = Depends(parse_edition),
    char_class: str = Query("Ranger"),
    subclass: Optional[str] = Query(None),
    char_level: int = Query(3, ge=1, le=20),
    wis: int = Query(14, ge=1, le=30),
    intel: int = Query(14, ge=1, le=30),
    cha: int = Query(14, ge=1, le=30),
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
) -> CompanionCatalogResponse:
    """Return Sidekick classes & Companion templates stored in MongoDB (`official_sidekicks` & `companion_templates`)."""
    char_stub = {
        "dnd_edition": edition,
        "char_class": char_class,
        "subclass": subclass or "",
        "char_level": char_level,
        "classes": [{"class_name": char_class, "level": char_level, "subclass": subclass}],
        "stats": {"STR": 10, "DEX": 14, "CON": 14, "INT": intel, "WIS": wis, "CHA": cha},
    }
    sidekicks = await load_sidekick_catalog_from_db(db, edition=edition)
    templates = await load_companion_templates_from_db(db, char_stub, edition=edition)
    return CompanionCatalogResponse(
        edition=edition,
        official_sidekicks=sidekicks,
        companion_templates=templates,
    )


@router.get("", response_model=List[CompanionSchema])
async def list_companions(
    char_id: Optional[str] = Query(None),
    campaign_name: Optional[str] = Query(None),
    kind: Optional[str] = Query(None),
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
) -> List[CompanionSchema]:
    """List live Companions & Sidekicks from MongoDB `companions` collection with strict RBAC."""
    user_id = current_user["id"]
    query: Dict[str, Any] = {}

    if campaign_name:
        clean_camp = campaign_name.strip()
        if not await _is_campaign_member(db, clean_camp, user_id):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Not a member of this campaign.",
            )
        query["campaign_name"] = clean_camp
    else:
        query["owner_id"] = user_id

    if char_id:
        query["char_id"] = char_id
    if kind:
        query["kind"] = kind

    cursor = db["companions"].find(query)
    docs = await _collect_cursor(cursor, limit=200)
    out: List[CompanionSchema] = []
    for d in docs:
        d.pop("_id", None)
        out.append(CompanionSchema.model_validate(d, strict=False))
    return out


@router.post("", response_model=CompanionSchema, status_code=status.HTTP_201_CREATED)
async def create_companion_or_sidekick(
    payload: CompanionCreateRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
) -> CompanionSchema:
    """Persist a new Companion or Sidekick (no CR restriction) directly in MongoDB `companions`."""
    user_id = current_user["id"]
    hero_doc: Optional[Dict[str, Any]] = None

    if payload.char_id:
        hero_doc = await db["characters"].find_one({"char_id": payload.char_id})
        if not hero_doc:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Character not found."
            )
        hero_owner = hero_doc.get("owner_id")
        hero_camp = hero_doc.get("active_campaign")
        if hero_owner != user_id:
            if not (hero_camp and await _is_campaign_dm(db, hero_camp, user_id)):
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Cannot add companions to another user's character.",
                )

    req_camp = payload.campaign_name.strip() if payload.campaign_name else ""
    req_camp_or_none = req_camp or None
    hero_camp = (hero_doc.get("active_campaign") if hero_doc else None) or None
    if hero_doc:
        if req_camp_or_none and req_camp_or_none != hero_camp:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Cannot attach companion to a campaign this hero is not enrolled in.",
            )
        campaign_name = hero_camp
    else:
        campaign_name = req_camp_or_none
        if campaign_name and not await _is_campaign_dm(db, campaign_name, user_id):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Only the campaign DM can add unattached campaign sidekicks.",
            )

    comp_dict = payload.model_dump()
    clean_id = str(comp_dict.get("id") or "").strip()
    comp_dict["id"] = clean_id or str(uuid.uuid4())
    comp_dict["owner_id"] = (hero_doc or {}).get("owner_id") or user_id
    comp_dict["campaign_name"] = campaign_name
    if comp_dict.get("hp_current") is None:
        comp_dict["hp_current"] = comp_dict["hp_max"]
    comp_dict["version"] = 1
    comp_dict["updated_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat()

    edition = await _resolve_edition_for_companion(db, hero_doc, campaign_name)
    if comp_dict.get("kind") == "sidekick":
        sk_catalog = await load_sidekick_catalog_from_db(db, edition)
        comp_dict = compute_sidekick_state(
            comp_dict, hero_data=hero_doc, edition=edition, sidekick_catalog=sk_catalog
        )
    else:
        comp_dict = _strip_sidekick_metadata(comp_dict)

    validated = CompanionSchema.model_validate(comp_dict, strict=False).model_dump()
    try:
        await db["companions"].insert_one(copy_doc := dict(validated))
        copy_doc.pop("_id", None)
    except DuplicateKeyError:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Companion with this ID already exists.",
        )

    if hero_doc:
        updated_hero = await _resync_linked_character_companion(db, payload.char_id, validated)
        await _broadcast_companion_party_update(updated_hero, campaign_name)

    return CompanionSchema.model_validate(validated, strict=False)


@router.patch("/{companion_id}", response_model=CompanionSchema)
async def update_companion_or_sidekick(
    companion_id: str,
    payload: CompanionUpdateRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
) -> CompanionSchema:
    """Update HP, active status, Sidekick level/class, or Spellcaster slots atomically in MongoDB."""
    existing = await db["companions"].find_one({"id": companion_id})
    if not existing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Companion not found.")
    existing.pop("_id", None)

    user_id = current_user["id"]
    camp_name = existing.get("campaign_name")
    if existing.get("owner_id") != user_id:
        if not (camp_name and await _is_campaign_dm(db, camp_name, user_id)):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Not authorized to modify this companion.",
            )

    raw_version = existing.get("version")
    current_version = int(raw_version or 1)
    if payload.expected_version is not None and payload.expected_version != current_version:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Conflict: Companion was modified concurrently. Please refresh.",
        )

    updates = payload.model_dump(exclude_unset=True, exclude={"expected_version"})
    merged = {**existing, **updates}
    merged["version"] = current_version + 1
    merged["updated_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat()

    hero_doc = (
        await db["characters"].find_one({"char_id": merged["char_id"]})
        if merged.get("char_id")
        else None
    )
    edition = await _resolve_edition_for_companion(db, hero_doc, merged.get("campaign_name"))
    if merged.get("kind") == "sidekick":
        sk_catalog = await load_sidekick_catalog_from_db(db, edition)
        merged = compute_sidekick_state(
            merged, hero_data=hero_doc, edition=edition, sidekick_catalog=sk_catalog
        )
    elif updates.get("kind") is not None and updates.get("kind") != "sidekick":
        merged = _strip_sidekick_metadata(merged)

    validated = CompanionSchema.model_validate(merged, strict=False).model_dump()
    cas_filter: Dict[str, Any] = (
        {"id": companion_id, "$or": [{"version": None}, {"version": {"$exists": False}}]}
        if raw_version is None
        else {"id": companion_id, "version": raw_version}
    )
    res = await db["companions"].update_one(cas_filter, {"$set": validated})
    if res.matched_count == 0 and res.modified_count == 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Conflict: Companion was modified concurrently.",
        )

    if merged.get("char_id"):
        updated_hero = await _resync_linked_character_companion(db, merged["char_id"], validated)
        await _broadcast_companion_party_update(updated_hero, merged.get("campaign_name"))

    return CompanionSchema.model_validate(validated, strict=False)


@router.delete("/{companion_id}", response_model=SuccessResponseSchema)
async def delete_companion_or_sidekick(
    companion_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
) -> SuccessResponseSchema:
    """Delete a Companion or Sidekick from MongoDB `companions` and unlink from character."""
    existing = await db["companions"].find_one({"id": companion_id})
    if not existing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Companion not found.")

    user_id = current_user["id"]
    camp_name = existing.get("campaign_name")
    if existing.get("owner_id") != user_id:
        if not (camp_name and await _is_campaign_dm(db, camp_name, user_id)):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Not authorized to delete this companion.",
            )

    res = await db["companions"].delete_one({"id": companion_id})
    if getattr(res, "deleted_count", 1) == 0:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Companion not found.")

    if existing.get("char_id"):
        updated_hero = await _resync_linked_character_companion(
            db, existing["char_id"], None, remove_id=companion_id
        )
        await _broadcast_companion_party_update(updated_hero, camp_name)

    return SuccessResponseSchema(success=True, message=f"Companion {companion_id} deleted.")


__all__ = ["router", "sync_character_companions_to_db"]
