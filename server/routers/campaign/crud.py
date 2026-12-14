"""Campaign lifecycle, membership, and invite-code endpoints."""

import datetime
import re
import secrets
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, status
from motor.motor_asyncio import AsyncIOMotorDatabase
from pymongo.errors import DuplicateKeyError

from backend.core.schemas import InviteCodeResponse, SuccessResponseSchema
from backend.services.companion_service import sync_companions_campaign_for_character
from backend.services.rest_service import dm_control_reset_fields, reset_campaign_dm_controls
from backend.services.vtt_service import VTTService
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.dependencies.campaign import require_campaign_role
from server.rate_limiter import limiter
from server.routers.campaign.schemas import (
    AddMemberRequest,
    CampaignSchema,
    JoinCampaignRequest,
    PlayerCampaignSchema,
)
from server.routers.campaign.shared import _member_character_ids

router = APIRouter()


async def _extract_character_id(
    char_filename: Optional[str],
    character_id: Optional[str],
    user_id: str,
    db: AsyncIOMotorDatabase,
) -> tuple[str, Optional[dict]]:
    """
    Safely resolves character_id from explicit character_id or char_filename.
    Returns (resolved_char_id, char_doc).
    """
    if character_id:
        char = await db["characters"].find_one({"char_id": character_id, "owner_id": user_id})
        return character_id, char

    if not char_filename:
        return "", None

    raw = char_filename.removesuffix(".json") if char_filename.endswith(".json") else char_filename

    # 1. Exact match against owned character char_id
    char = await db["characters"].find_one({"char_id": raw, "owner_id": user_id})
    if char and char.get("char_id") == raw:
        return raw, char

    # 2. Match standard UUID in filename if present
    uuid_match = re.search(
        r"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})", raw
    )
    if uuid_match:
        candidate_id = uuid_match.group(1)
        char = await db["characters"].find_one({"char_id": candidate_id, "owner_id": user_id})
        if char and char.get("char_id") == candidate_id:
            return candidate_id, char

    # 3. Multi-part underscore candidates from longest to shortest
    parts = raw.split("_")
    for i in range(1, len(parts)):
        candidate = "_".join(parts[i:])
        char = await db["characters"].find_one({"char_id": candidate, "owner_id": user_id})
        if char:
            return candidate, char

    # 4. Final fallback
    fallback_id = parts[-1] if len(parts) > 1 else raw
    char = await db["characters"].find_one({"char_id": fallback_id, "owner_id": user_id})
    return fallback_id, char


def _build_canonical_party_filename(
    char: dict, char_id: str, provided_filename: Optional[str]
) -> str:
    safe_name = re.sub(r"\s+", "_", (char.get("char_name") or "").strip().lower())
    canonical = f"{safe_name}_{char_id}.json" if safe_name else f"{char_id}.json"
    if not provided_filename:
        return canonical
    raw_fn = provided_filename.removesuffix(".json")
    if raw_fn == char_id or raw_fn.endswith(f"_{char_id}"):
        return f"{raw_fn}.json"
    return canonical


@router.get("/", response_model=List[Any])
async def list_campaigns(
    current_user: dict = Depends(get_current_user), db: AsyncIOMotorDatabase = Depends(get_database)
):
    members_cursor = db["campaign_members"].find({"user_id": current_user["id"]})
    user_roles = {}
    async for member in members_cursor:
        user_roles[member["campaign_id"]] = member.get("role", "player")

    if not user_roles:
        return []

    campaign_names = list(user_roles.keys())
    member_counts: Dict[str, int] = {}
    all_members_cursor = db["campaign_members"].find({"campaign_id": {"$in": campaign_names}})
    async for m in all_members_cursor:
        cid = m.get("campaign_id")
        if cid:
            member_counts[cid] = member_counts.get(cid, 0) + 1

    cursor = db["campaigns"].find({"campaign_name": {"$in": campaign_names}})
    campaigns = []
    async for doc in cursor:
        doc.pop("_id", None)
        role = user_roles.get(doc["campaign_name"], "player")
        doc["role"] = role
        doc["member_count"] = member_counts.get(doc["campaign_name"], 1)
        if role == "dm":
            campaigns.append(CampaignSchema(**doc).model_dump())
        else:
            player_doc = PlayerCampaignSchema(**doc)
            if player_doc.vtt_state:
                player_doc.vtt_state = VTTService.redact_for_player(player_doc.vtt_state)
            campaigns.append(player_doc.model_dump())
    return campaigns


@router.post("/", response_model=CampaignSchema)
async def save_campaign(
    payload: CampaignSchema,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    existing = await db["campaigns"].find_one({"campaign_name": payload.campaign_name})

    camp_dict = payload.model_dump()
    # VTT state is owned by VTTService (atomic updates); a campaign save must never
    # overwrite it, nor write a null that would block later dotted updates.
    camp_dict.pop("vtt_state", None)
    if camp_dict.get("invite_code") is None:
        camp_dict.pop("invite_code", None)
    if existing:
        member = await db["campaign_members"].find_one(
            {"campaign_id": payload.campaign_name, "user_id": current_user["id"]}
        )
        if not member or member.get("role") != "dm":
            raise HTTPException(status_code=403, detail="Not authorized to edit this campaign")

        camp_updates = {
            "notes": payload.notes,
            "dnd_edition": payload.dnd_edition,
        }
        camp_dict = {
            "campaign_name": payload.campaign_name,
            "owner_id": existing.get("owner_id") or current_user["id"],
            "role": existing.get("role", "dm"),
            "notes": payload.notes,
            "party": existing.get("party", []),
            "dnd_edition": payload.dnd_edition,
            "member_count": existing.get("member_count", 1),
        }
        if "invite_code" in existing:
            camp_dict["invite_code"] = existing["invite_code"]

        try:
            await db["campaigns"].update_one(
                {"campaign_name": payload.campaign_name}, {"$set": camp_updates}
            )
        except DuplicateKeyError as e:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Campaign '{payload.campaign_name}' conflict.",
            ) from e
    else:
        # #233: Allowlist safe fields on creation instead of trusting client role/party/member_count
        camp_dict = {
            "campaign_name": payload.campaign_name,
            "owner_id": current_user["id"],
            "role": "dm",
            "notes": payload.notes,
            "party": [],
            "dnd_edition": payload.dnd_edition,
            "member_count": 1,
        }
        doc_to_insert = dict(camp_dict)
        try:
            await db["campaigns"].insert_one(doc_to_insert)
        except DuplicateKeyError as e:
            if "invite_code" in str(e):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Campaign invite code collision.",
                ) from e
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Campaign '{payload.campaign_name}' already exists.",
            ) from e

        try:
            await db["campaign_members"].insert_one(
                {
                    "campaign_id": payload.campaign_name,
                    "user_id": current_user["id"],
                    "role": "dm",
                    "character_id": None,
                    "joined_at": datetime.datetime.now(datetime.timezone.utc),
                }
            )
        except DuplicateKeyError:
            await db["campaign_members"].update_one(
                {"campaign_id": payload.campaign_name, "user_id": current_user["id"]},
                {"$set": {"role": "dm"}},
            )

    return CampaignSchema(**camp_dict)


async def _detach_character_from_prior_campaign(
    db: AsyncIOMotorDatabase,
    char_id: str,
    party_filename: str,
    prior_campaign: str,
    user_id: str,
) -> None:
    """Remove character & stale non-DM membership from its previous campaign when switching."""
    prior_camp = await db["campaigns"].find_one({"campaign_name": prior_campaign})
    pull_targets = {char_id, f"{char_id}.json", party_filename}
    if prior_camp:
        for entry in prior_camp.get("party") or []:
            if (
                entry == char_id
                or entry == f"{char_id}.json"
                or entry == party_filename
                or str(entry).endswith(f"_{char_id}.json")
            ):
                pull_targets.add(entry)
    await db["campaigns"].update_one(
        {"campaign_name": prior_campaign},
        {
            "$pull": {
                "party": {"$in": list(pull_targets)},
                "vtt_state.tokens": {"id": char_id},
            }
        },
    )

    prior_member = await db["campaign_members"].find_one(
        {"campaign_id": prior_campaign, "user_id": user_id}
    )
    if not prior_member:
        return
    remaining_ids = [cid for cid in _member_character_ids(prior_member) if cid != char_id]
    if not remaining_ids and prior_member.get("role") != "dm":
        await db["campaign_members"].delete_one({"campaign_id": prior_campaign, "user_id": user_id})
    else:
        next_primary = remaining_ids[0] if remaining_ids else None
        upd: Dict[str, Any] = {"$set": {"character_ids": remaining_ids}}
        if prior_member.get("character_id") == char_id:
            upd["$set"]["character_id"] = next_primary
        await db["campaign_members"].update_one(
            {"campaign_id": prior_campaign, "user_id": user_id},
            upd,
        )


@router.post("/join", response_model=Dict[str, Any])
@limiter.limit("5/minute")
async def join_campaign_by_code(
    request: Request,
    payload: JoinCampaignRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    code = payload.invite_code.strip()
    camp = await db["campaigns"].find_one({"invite_code": code})
    if not camp and code:
        camp = await db["campaigns"].find_one(
            {"invite_code": re.compile(f"^{re.escape(code)}$", re.IGNORECASE)}
        )
    if not camp:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Invalid invite code.")

    if not payload.char_filename and not payload.character_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Either char_filename or character_id must be provided.",
        )

    char_id, char = await _extract_character_id(
        payload.char_filename, payload.character_id, current_user["id"], db
    )
    if not char or char.get("owner_id") != current_user["id"]:
        raise HTTPException(status_code=403, detail="Character not found or you do not own it.")

    party_filename = _build_canonical_party_filename(char, char_id, payload.char_filename)
    party_entries = camp.get("party") or []
    char_in_party = any(
        entry == party_filename
        or entry == char_id
        or entry == f"{char_id}.json"
        or entry.endswith(f"_{char_id}.json")
        for entry in party_entries
    )

    target_name = camp["campaign_name"]
    prior_campaign = str(char.get("active_campaign") or "").strip()

    existing_member = await db["campaign_members"].find_one(
        {"campaign_id": target_name, "user_id": current_user["id"]}
    )
    if existing_member:
        member_char_ids = _member_character_ids(existing_member)
        if (
            char_id in member_char_ids
            or char.get("active_campaign") == camp["campaign_name"]
            or char_in_party
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    f"Character '{char.get('char_name') or char_id}' is already a member "
                    f"of campaign '{camp['campaign_name']}'."
                ),
            )

        member_update: Dict[str, Any] = {"$addToSet": {"character_ids": char_id}}
        if not existing_member.get("character_id") and existing_member.get("role") != "dm":
            member_update["$set"] = {"character_id": char_id}
        await db["campaign_members"].update_one(
            {"campaign_id": camp["campaign_name"], "user_id": current_user["id"]},
            member_update,
        )
    else:
        try:
            await db["campaign_members"].insert_one(
                {
                    "campaign_id": camp["campaign_name"],
                    "user_id": current_user["id"],
                    "role": "player",
                    "character_id": char_id,
                    "character_ids": [char_id],
                    "joined_at": datetime.datetime.now(datetime.timezone.utc),
                }
            )
        except DuplicateKeyError as e:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"User is already a member of campaign '{camp['campaign_name']}'.",
            ) from e

    if prior_campaign and prior_campaign != target_name:
        await _detach_character_from_prior_campaign(
            db, char_id, party_filename, prior_campaign, current_user["id"]
        )

    await db["campaigns"].update_one(
        {"campaign_name": camp["campaign_name"]}, {"$addToSet": {"party": party_filename}}
    )

    join_updates = {**dm_control_reset_fields(), "active_campaign": camp["campaign_name"]}
    if (
        char
        and char.get("stats")
        and (
            char.get("exhaustion_bypass")
            or char.get("magic_items_suppressed")
            or any(v for k, v in (char.get("dm_modifiers") or {}).items() if k != "note" and v)
        )
    ):
        resynced = reset_campaign_dm_controls(char)
        resynced.pop("_id", None)
        join_updates = {**resynced, **join_updates}

    char_update_ops: Dict[str, Any]
    if isinstance(char.get("version"), int):
        char_update_ops = {"$set": join_updates, "$inc": {"version": 1}}
    else:
        join_updates["version"] = 1
        char_update_ops = {"$set": join_updates}

    await db["characters"].update_one(
        {"char_id": char_id, "owner_id": current_user["id"]},
        char_update_ops,
    )
    await sync_companions_campaign_for_character(db, char_id, camp["campaign_name"])

    from server.routers.websocket_router import manager

    await manager.broadcast(
        camp["campaign_name"],
        {
            "type": "party_member_joined",
            "payload": {
                "campaign_name": camp["campaign_name"],
                "char_id": char_id,
                "char_name": char.get("char_name", "Unknown"),
            },
        },
    )

    return {
        "success": True,
        "campaign_name": camp["campaign_name"],
        "error": None,
    }


@router.post("/{name}/party/members", response_model=SuccessResponseSchema)
async def add_party_member(
    name: str,
    payload: AddMemberRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    if not payload.char_filename and not payload.character_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Either char_filename or character_id must be provided.",
        )

    char_id, char = await _extract_character_id(
        payload.char_filename, payload.character_id, current_user["id"], db
    )
    if not char or char.get("owner_id") != current_user["id"]:
        raise HTTPException(status_code=403, detail="Character not found or you do not own it.")

    party_filename = _build_canonical_party_filename(char, char_id, payload.char_filename)
    prior_campaign = str(char.get("active_campaign") or "").strip()
    if prior_campaign and prior_campaign != name:
        await _detach_character_from_prior_campaign(
            db, char_id, party_filename, prior_campaign, current_user["id"]
        )

    await db["campaigns"].update_one(
        {"campaign_name": name}, {"$addToSet": {"party": party_filename}}
    )

    add_updates = {**dm_control_reset_fields(), "active_campaign": name}
    if char.get("stats") and (
        char.get("exhaustion_bypass")
        or char.get("magic_items_suppressed")
        or any(v for k, v in (char.get("dm_modifiers") or {}).items() if k != "note" and v)
    ):
        resynced = reset_campaign_dm_controls(char)
        resynced.pop("_id", None)
        add_updates = {**resynced, **add_updates}

    add_ops: Dict[str, Any]
    if isinstance(char.get("version"), int):
        add_ops = {"$set": add_updates, "$inc": {"version": 1}}
    else:
        add_updates["version"] = 1
        add_ops = {"$set": add_updates}

    await db["characters"].update_one(
        {"char_id": char_id, "owner_id": current_user["id"]},
        add_ops,
    )
    await sync_companions_campaign_for_character(db, char_id, name)

    # Note: Since the DM is adding their own character, they are already a member (role='dm').
    # Keep character_ids updated without overwriting role='dm'.
    await db["campaign_members"].update_one(
        {"campaign_id": name, "user_id": current_user["id"]},
        {"$addToSet": {"character_ids": char_id}},
    )

    from server.routers.websocket_router import manager

    await manager.broadcast(
        name,
        {
            "type": "party_member_joined",
            "payload": {
                "campaign_name": name,
                "char_id": char_id,
                "char_name": char.get("char_name", "Unknown"),
            },
        },
    )

    return {"success": True, "message": "Member added successfully."}


@router.delete("/{name}/party/{char_id}", response_model=SuccessResponseSchema)
async def remove_party_member(
    name: str,
    char_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    char = await db["characters"].find_one({"char_id": char_id})
    if not char:
        raise HTTPException(status_code=404, detail="Character not found")

    char_filename = f"{char.get('char_name', '').lower().replace(' ', '_')}_{char_id}.json"

    # In case the filename format is not exactly that, we can also search the party array
    # for the filename that ends with char_id.json
    actual_filename = None
    for filename in camp.get("party", []):
        if filename.endswith(f"_{char_id}.json") or filename == f"{char_id}.json":
            actual_filename = filename
            break

    # Membership in *this* campaign is what authorizes the removal. Being a DM
    # somewhere is not a licence to evict a hero sitting at another table.
    if char.get("active_campaign") != name and not actual_filename:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="That character is not part of this campaign.",
        )

    if not actual_filename:
        actual_filename = char_filename  # fallback

    # 1. Remove from campaign's party array
    await db["campaigns"].update_one({"campaign_name": name}, {"$pull": {"party": actual_filename}})

    # 2. Remove active_campaign and clear DM campaign controls + re-sync solo stats
    detach_set = dm_control_reset_fields()
    if char.get("stats"):
        resynced = reset_campaign_dm_controls(char)
        resynced.pop("_id", None)
        resynced.pop("active_campaign", None)
        detach_set = resynced

    await db["characters"].update_one(
        {"char_id": char_id, "active_campaign": name},
        {"$unset": {"active_campaign": ""}, "$set": detach_set},
    )
    await sync_companions_campaign_for_character(db, char_id, None)

    # 3. Reconcile campaign_members record
    owner_id = char.get("owner_id")
    if owner_id:
        member_doc = await db["campaign_members"].find_one(
            {"campaign_id": name, "user_id": owner_id}
        )
        if member_doc:
            member_filter = (
                {"_id": member_doc["_id"]}
                if "_id" in member_doc
                else {"campaign_id": name, "user_id": owner_id}
            )
            if member_doc.get("role") != "dm":
                # Check if this user has any other active characters in this campaign
                other_active_chars = await db["characters"].count_documents(
                    {
                        "owner_id": owner_id,
                        "active_campaign": name,
                    }
                )

                if other_active_chars == 0:
                    await db["campaign_members"].delete_one(member_filter)
                else:
                    update_ops: Dict[str, Any] = {"$pull": {"character_ids": char_id}}
                    if member_doc.get("character_id") == char_id:
                        remaining = await db["characters"].find_one(
                            {
                                "owner_id": owner_id,
                                "active_campaign": name,
                                "char_id": {"$ne": char_id},
                            }
                        )
                        update_ops["$set"] = {
                            "character_id": remaining.get("char_id") if remaining else None
                        }
                    await db["campaign_members"].update_one(member_filter, update_ops)
            else:
                update_ops = {"$pull": {"character_ids": char_id}}
                if member_doc.get("character_id") == char_id:
                    update_ops["$set"] = {"character_id": None}
                await db["campaign_members"].update_one(member_filter, update_ops)

    from server.routers.websocket_router import manager

    kicked_user_id = None
    if owner_id:
        remaining_member = await db["campaign_members"].find_one(
            {"campaign_id": name, "user_id": owner_id}
        )
        if not remaining_member:
            kicked_user_id = owner_id

    if owner_id and hasattr(manager, "disconnect_campaign_member"):
        await manager.disconnect_campaign_member(
            name,
            user_id=kicked_user_id,
            character_name=char.get("char_name"),
            owner_id=owner_id,
        )

    await manager.broadcast(
        name, {"type": "party_update", "payload": {"action": "removed", "char_id": char_id}}
    )

    return {"success": True, "message": "Member removed successfully."}


@router.post("/{name}/invite-code", response_model=InviteCodeResponse)
async def generate_invite_code(
    name: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    if camp.get("invite_code"):
        return {"invite_code": camp["invite_code"]}

    code = secrets.token_urlsafe(12)
    await db["campaigns"].update_one({"campaign_name": name}, {"$set": {"invite_code": code}})
    return {"invite_code": code}


@router.post("/{name}/invite-code/rotate", response_model=InviteCodeResponse)
async def rotate_invite_code(
    name: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    code = secrets.token_urlsafe(12)
    await db["campaigns"].update_one({"campaign_name": name}, {"$set": {"invite_code": code}})
    return {"invite_code": code}


@router.delete("/{name}", response_model=SuccessResponseSchema)
async def delete_campaign(
    name: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    if camp.get("owner_id") != current_user["id"]:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only the campaign creator can delete this campaign.",
        )

    from backend.services.campaign_service import delete_campaign_cascade

    await delete_campaign_cascade(db, name, broadcast=True)

    return {"success": True, "message": "Campaign deleted successfully."}
