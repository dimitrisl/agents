"""Modular REST router for Shared Party Treasury & Corpse/Container Loot (#276)."""

from __future__ import annotations

import datetime
import uuid
from typing import Any, Dict, List

from bson import ObjectId
from bson.errors import InvalidId
from fastapi import APIRouter, Depends, HTTPException, status
from motor.motor_asyncio import AsyncIOMotorDatabase
from pymongo import ReturnDocument

from backend.core.schemas import (
    LootContainerCreateRequest,
    LootContainerCurrencyClaimRequest,
    LootContainerItemClaimRequest,
    LootContainerSchema,
    LootContainerUpdateRequest,
    PartyTreasurySchema,
    SuccessResponseSchema,
    TreasuryDepositRequest,
    TreasuryItemClaimRequest,
    TreasuryPolicyUpdateRequest,
    TreasuryWithdrawRequest,
)
from backend.services.campaign_loot_service import (
    LootServiceError,
    award_to_character,
    broadcast_loot_claimed,
    broadcast_loot_containers_update,
    broadcast_party_update,
    broadcast_treasury_update,
    claim_container_currency,
    claim_container_item,
    claim_item_from_treasury,
    deduct_currency_from_character,
    deposit_to_treasury,
    format_currency_summary,
    get_or_init_treasury,
    has_currency,
    list_containers,
    normalize_currency,
    normalize_stash_item,
    normalize_stash_items,
    pull_hero_item_for_deposit,
    remove_item_from_treasury,
    rollback_container_currency,
    rollback_container_item,
    rollback_hero_pulled_item,
    rollback_treasury_currency,
    rollback_treasury_item,
    sanitize_container_doc,
    set_treasury_policy,
    withdraw_currency_from_treasury,
)
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.dependencies.campaign import require_campaign_member, require_campaign_role

router = APIRouter(prefix="/campaigns/{name}", tags=["Campaign Treasury & Loot"])


def _utc_now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


async def _require_campaign(db: AsyncIOMotorDatabase, name: str) -> Dict[str, Any]:
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Campaign not found")
    return camp


async def _verify_character_access(
    db: AsyncIOMotorDatabase,
    campaign_name: str,
    char_id: str,
    current_user: dict,
    *,
    is_dm: bool,
) -> Dict[str, Any]:
    """Ensures target character belongs to this campaign and (for non-DMs) is owned by the caller."""
    char = await db["characters"].find_one({"char_id": char_id, "active_campaign": campaign_name})
    if not char:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Character not found in this campaign.",
        )
    if not is_dm and char.get("owner_id") != current_user.get("id"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You can only claim or transfer loot for your own character.",
        )
    return char


# ==============================================================================
# SHARED PARTY TREASURY ENDPOINTS
# ==============================================================================


@router.get("/treasury", response_model=PartyTreasurySchema)
async def get_party_treasury(
    name: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    """Fetch the Shared Party Treasury (coins, unclaimed stash items, policy, and recent ledger)."""
    await _require_campaign(db, name)
    return await get_or_init_treasury(db, name)


@router.patch("/treasury/policy", response_model=PartyTreasurySchema)
async def update_treasury_policy(
    name: str,
    payload: TreasuryPolicyUpdateRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """Toggle whether players may freely withdraw coins or claim items from the Party Treasury (DM only)."""
    await _require_campaign(db, name)
    treasury = await set_treasury_policy(
        db,
        name,
        allow_player_withdraw=payload.allow_player_withdraw,
        actor=current_user.get("username") or "DM",
    )
    await broadcast_treasury_update(name, treasury)
    return treasury


@router.post("/treasury/deposit", response_model=PartyTreasurySchema)
async def deposit_party_treasury(
    name: str,
    payload: TreasuryDepositRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    """
    Deposit coins and/or items into the Shared Party Treasury.
    - DM without `char_id`: grants directly from thin air (with optional homebrew_item_ids).
    - Player (or DM with `char_id`): atomically deducts coins / pulls item from the owned hero sheet first.
    """
    await _require_campaign(db, name)
    is_dm = member.get("role") == "dm"
    norm_curr = normalize_currency(payload.currency)
    items_to_add: List[Dict[str, Any]] = []
    actor_name = current_user.get("username") or ("DM" if is_dm else "Player")

    deducted_coins = False
    pulled_rollback_meta: Dict[str, Any] | None = None
    updated_hero_doc: Dict[str, Any] | None = None

    try:
        if not is_dm and not payload.char_id:
            raise LootServiceError(400, "Players must specify their char_id to deposit loot.")

        if payload.hero_equipment_index is not None and payload.hero_weapon_index is not None:
            raise LootServiceError(
                400, "Specify only one of hero_equipment_index or hero_weapon_index per deposit."
            )

        if payload.char_id:
            char = await _verify_character_access(
                db, name, payload.char_id, current_user, is_dm=is_dm
            )
            actor_name = char.get("char_name") or actor_name

            # Players cannot invent arbitrary items; they transfer from their sheet
            if not is_dm and (payload.items or payload.homebrew_item_ids):
                raise LootServiceError(
                    403,
                    "Players must deposit existing sheet items via hero_equipment_index or hero_weapon_index.",
                )

            if is_dm and payload.homebrew_item_ids:
                raise LootServiceError(
                    400,
                    "Deposit homebrew items directly without char_id, or transfer items from the hero sheet.",
                )

            if (
                not has_currency(norm_curr)
                and payload.hero_equipment_index is None
                and payload.hero_weapon_index is None
                and not (is_dm and payload.items)
            ):
                raise LootServiceError(
                    400, "Provide coins or an item to deposit into the Party Treasury."
                )

            if has_currency(norm_curr):
                updated_hero_doc = await deduct_currency_from_character(
                    db, name, payload.char_id, norm_curr
                )
                deducted_coins = True

            if payload.hero_equipment_index is not None or payload.hero_weapon_index is not None:
                (
                    pulled_item,
                    updated_hero_doc,
                    pulled_rollback_meta,
                ) = await pull_hero_item_for_deposit(
                    db,
                    name,
                    payload.char_id,
                    equipment_index=payload.hero_equipment_index,
                    weapon_index=payload.hero_weapon_index,
                    actor_name=actor_name,
                )
                items_to_add.append(pulled_item)

            if is_dm and payload.items:
                items_to_add.extend(
                    normalize_stash_items(payload.items, added_by=actor_name, regenerate_id=True)
                )
            action = "deposit"
        else:
            # DM direct grant into Party Treasury
            if payload.items:
                items_to_add.extend(
                    normalize_stash_items(payload.items, added_by=actor_name, regenerate_id=True)
                )
            for hb_id in payload.homebrew_item_ids:
                try:
                    oid = ObjectId(hb_id)
                except InvalidId:
                    continue
                hb_doc = await db["homebrew_content"].find_one({"_id": oid, "campaign_id": name})
                if not hb_doc:
                    continue
                hb_type = str(hb_doc.get("homebrew_type") or hb_doc.get("type") or "item").lower()
                if hb_type not in ("weapon", "item"):
                    raise LootServiceError(
                        400,
                        "Only weapons and equipment items can be deposited into the Party Treasury.",
                    )
                hb_copy = dict(hb_doc)
                hb_copy["_id"] = str(hb_copy["_id"])
                items_to_add.append(
                    normalize_stash_item(
                        {
                            "name": str(hb_copy.get("name") or "Homebrew Item")[:200],
                            "item_type": "weapon" if hb_type == "weapon" else "homebrew",
                            "quantity": 1,
                            "description": str(hb_copy.get("description") or "")[:2000],
                            "weight": hb_copy.get("weight")
                            if isinstance(hb_copy.get("weight"), (int, float))
                            else None,
                            "rarity": hb_copy.get("rarity"),
                            "data": hb_copy,
                            "added_by": actor_name,
                        },
                        added_by=actor_name,
                        regenerate_id=True,
                    )
                )
            action = "dm_grant"

        treasury = await deposit_to_treasury(
            db,
            name,
            currency=norm_curr,
            items=items_to_add,
            actor=actor_name,
            action=action,
            reason=payload.reason or "",
        )
    except Exception as exc:
        if payload.char_id:
            if pulled_rollback_meta is not None:
                await rollback_hero_pulled_item(db, name, payload.char_id, pulled_rollback_meta)
            if deducted_coins:
                try:
                    await award_to_character(db, name, payload.char_id, currency=norm_curr)
                except Exception:
                    pass
        if isinstance(exc, LootServiceError):
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
        raise

    await broadcast_treasury_update(name, treasury)
    if updated_hero_doc is not None:
        await broadcast_party_update(name, updated_hero_doc, source="dm" if is_dm else "player")
    return treasury


@router.post("/treasury/withdraw", response_model=PartyTreasurySchema)
async def withdraw_party_treasury(
    name: str,
    payload: TreasuryWithdrawRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    """Atomically withdraw coins from the Shared Party Treasury onto an owned campaign hero."""
    await _require_campaign(db, name)
    is_dm = member.get("role") == "dm"
    norm_curr = normalize_currency(payload.currency)

    if not is_dm and not payload.char_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Players must specify their char_id to withdraw coins.",
        )

    actor_name = current_user.get("username") or "DM"
    if payload.char_id:
        char = await _verify_character_access(db, name, payload.char_id, current_user, is_dm=is_dm)
        actor_name = char.get("char_name") or actor_name

    created_ledger_ids: List[str] = []
    try:
        treasury = await withdraw_currency_from_treasury(
            db,
            name,
            norm_curr,
            actor=actor_name,
            is_dm=is_dm,
            reason=payload.reason or "",
            created_ledger_id_out=created_ledger_ids,
        )
    except LootServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

    updated_hero_doc: Dict[str, Any] | None = None
    if payload.char_id:
        try:
            updated_hero_doc = await award_to_character(
                db, name, payload.char_id, currency=norm_curr
            )
        except Exception as exc:
            await rollback_treasury_currency(
                db,
                name,
                norm_curr,
                ledger_entry_id=created_ledger_ids[0] if created_ledger_ids else None,
            )
            if isinstance(exc, LootServiceError):
                raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
            raise

    await broadcast_treasury_update(name, treasury)
    if updated_hero_doc is not None:
        await broadcast_party_update(name, updated_hero_doc, source="dm" if is_dm else "player")
    return treasury


@router.post("/treasury/claim-item", response_model=PartyTreasurySchema)
async def claim_party_treasury_item(
    name: str,
    payload: TreasuryItemClaimRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    """Atomically claim a stashed item from the Shared Party Treasury onto a hero sheet."""
    await _require_campaign(db, name)
    is_dm = member.get("role") == "dm"
    char = await _verify_character_access(db, name, payload.char_id, current_user, is_dm=is_dm)
    actor_name = char.get("char_name") or current_user.get("username") or "Hero"

    created_ledger_ids: List[str] = []
    try:
        claimed_item, treasury = await claim_item_from_treasury(
            db,
            name,
            payload.item_id,
            actor=actor_name,
            is_dm=is_dm,
            created_ledger_id_out=created_ledger_ids,
        )
    except LootServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

    try:
        updated_hero_doc = await award_to_character(
            db, name, payload.char_id, stash_item=claimed_item
        )
    except Exception as exc:
        await rollback_treasury_item(
            db,
            name,
            claimed_item,
            ledger_entry_id=created_ledger_ids[0] if created_ledger_ids else None,
        )
        if isinstance(exc, LootServiceError):
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
        raise

    await broadcast_treasury_update(name, treasury)
    await broadcast_party_update(name, updated_hero_doc, source="dm" if is_dm else "player")
    await broadcast_loot_claimed(
        name,
        {
            "claimant_name": actor_name,
            "char_id": payload.char_id,
            "container_name": "Shared Party Treasury",
            "summary": claimed_item.get("name", "Item"),
            "target": "character",
        },
    )
    return treasury


@router.delete("/treasury/items/{item_id}", response_model=PartyTreasurySchema)
async def delete_party_treasury_item(
    name: str,
    item_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """Remove an unclaimed item from the Shared Party Treasury (DM only)."""
    await _require_campaign(db, name)
    try:
        treasury = await remove_item_from_treasury(
            db, name, item_id, actor=current_user.get("username") or "DM"
        )
    except LootServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    await broadcast_treasury_update(name, treasury)
    return treasury


# ==============================================================================
# CORPSE / CONTAINER LOOT ENDPOINTS
# ==============================================================================


@router.get("/loot-containers", response_model=List[LootContainerSchema])
async def get_loot_containers(
    name: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    """
    List loot containers (corpses, chests, stashes).
    - DM receives all containers (hidden + revealed, with `dm_notes`).
    - Players strictly receive only `is_revealed=True` containers with `dm_notes` redacted.
    """
    await _require_campaign(db, name)
    return await list_containers(db, name, is_dm=member.get("role") == "dm")


@router.post(
    "/loot-containers",
    response_model=LootContainerSchema,
    status_code=status.HTTP_201_CREATED,
)
async def create_loot_container(
    name: str,
    payload: LootContainerCreateRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """Create a corpse, chest, or stash loot container (DM only)."""
    await _require_campaign(db, name)
    now = _utc_now_iso()
    actor = current_user.get("username") or "DM"
    doc: Dict[str, Any] = {
        "container_id": str(uuid.uuid4()),
        "campaign_name": name,
        "name": payload.name.strip(),
        "kind": payload.kind,
        "combatant_id": payload.combatant_id,
        "combatant_name": payload.combatant_name,
        "is_revealed": bool(payload.is_revealed),
        "is_locked": bool(payload.is_locked),
        "dm_notes": (payload.dm_notes or "").strip(),
        "currency": normalize_currency(payload.currency),
        "items": normalize_stash_items(payload.items, added_by=actor, regenerate_id=True),
        "version": 1,
        "created_at": now,
        "updated_at": now,
    }
    await db["campaign_loot_containers"].insert_one(dict(doc))
    all_containers = await list_containers(db, name, is_dm=True)
    await broadcast_loot_containers_update(name, all_containers)
    return sanitize_container_doc(doc)


@router.patch("/loot-containers/{container_id}", response_model=LootContainerSchema)
async def update_loot_container(
    name: str,
    container_id: str,
    payload: LootContainerUpdateRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """Update a loot container (reveal/hide, lock/unlock, edit coins/items/notes; DM only)."""
    await _require_campaign(db, name)
    existing = await db["campaign_loot_containers"].find_one(
        {"container_id": container_id, "campaign_name": name}
    )
    if not existing:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Loot container not found"
        )

    updates: Dict[str, Any] = {"updated_at": _utc_now_iso()}
    if payload.name is not None:
        cleaned = payload.name.strip()
        if not cleaned:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Container name cannot be blank.",
            )
        updates["name"] = cleaned
    if payload.kind is not None:
        updates["kind"] = payload.kind
    if payload.combatant_id is not None:
        updates["combatant_id"] = payload.combatant_id
    if payload.combatant_name is not None:
        updates["combatant_name"] = payload.combatant_name
    if payload.is_revealed is not None:
        updates["is_revealed"] = bool(payload.is_revealed)
    if payload.is_locked is not None:
        updates["is_locked"] = bool(payload.is_locked)
    if payload.dm_notes is not None:
        updates["dm_notes"] = payload.dm_notes.strip()
    if payload.currency is not None:
        updates["currency"] = normalize_currency(payload.currency)
    if payload.items is not None:
        actor = current_user.get("username") or "DM"
        updates["items"] = normalize_stash_items(payload.items, added_by=actor, regenerate_id=False)

    cas_query: Dict[str, Any] = {"container_id": container_id, "campaign_name": name}
    if payload.expected_version is not None:
        if payload.expected_version == 1:
            cas_query["$or"] = [
                {"version": 1},
                {"version": {"$exists": False}},
                {"version": None},
            ]
        else:
            cas_query["version"] = int(payload.expected_version)

    update_ops: Dict[str, Any] = {"$set": updates}
    if existing.get("version") is None:
        updates["version"] = 2
    else:
        update_ops["$inc"] = {"version": 1}

    updated_doc = await db["campaign_loot_containers"].find_one_and_update(
        cas_query,
        update_ops,
        return_document=ReturnDocument.AFTER,
    )
    if not updated_doc:
        if payload.expected_version is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="This loot container changed while you were editing (e.g. a player looted it). Refresh and try again.",
            )
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Loot container not found"
        )
    merged = sanitize_container_doc(updated_doc)
    all_containers = await list_containers(db, name, is_dm=True)
    await broadcast_loot_containers_update(name, all_containers)
    return merged


@router.delete("/loot-containers/{container_id}", response_model=SuccessResponseSchema)
async def delete_loot_container(
    name: str,
    container_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """Delete a loot container (DM only)."""
    await _require_campaign(db, name)
    res = await db["campaign_loot_containers"].delete_one(
        {"container_id": container_id, "campaign_name": name}
    )
    if getattr(res, "deleted_count", 0) == 0:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Loot container not found"
        )
    all_containers = await list_containers(db, name, is_dm=True)
    await broadcast_loot_containers_update(name, all_containers)
    return {"success": True, "message": "Loot container deleted."}


@router.post("/loot-containers/{container_id}/claim-item")
async def claim_item_from_container(
    name: str,
    container_id: str,
    payload: LootContainerItemClaimRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    """
    Atomically loot a single item from a revealed & unlocked corpse/chest,
    sending it either to an owned campaign character (`target="character"`)
    or directly into the Shared Party Treasury (`target="treasury"`).
    """
    await _require_campaign(db, name)
    is_dm = member.get("role") == "dm"

    claimant_name = current_user.get("username") or ("DM" if is_dm else "Hero")
    if payload.target == "character":
        if not payload.char_id:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="char_id is required when claiming an item to a character.",
            )
        char = await _verify_character_access(db, name, payload.char_id, current_user, is_dm=is_dm)
        claimant_name = char.get("char_name") or claimant_name
    elif payload.char_id:
        char = await _verify_character_access(db, name, payload.char_id, current_user, is_dm=is_dm)
        claimant_name = char.get("char_name") or claimant_name

    try:
        claimed_item, updated_container = await claim_container_item(
            db, name, container_id, payload.item_id, is_dm=is_dm
        )
    except LootServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

    treasury = None
    updated_hero_doc: Dict[str, Any] | None = None
    is_revealed = bool(updated_container.get("is_revealed"))
    try:
        if payload.target == "treasury":
            treasury = await deposit_to_treasury(
                db,
                name,
                items=[claimed_item],
                actor=claimant_name,
                action="corpse_to_treasury" if is_revealed else "dm_grant",
                reason=updated_container.get("name", "Loot Container")
                if is_revealed
                else "DM Grant",
            )
        else:
            updated_hero_doc = await award_to_character(
                db, name, payload.char_id or "", stash_item=claimed_item
            )
    except Exception as exc:
        await rollback_container_item(db, name, container_id, claimed_item)
        if isinstance(exc, LootServiceError):
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
        raise

    all_containers = await list_containers(db, name, is_dm=True)
    await broadcast_loot_containers_update(name, all_containers)
    if treasury is not None:
        await broadcast_treasury_update(name, treasury)
    if updated_hero_doc is not None:
        await broadcast_party_update(name, updated_hero_doc, source="dm" if is_dm else "player")

    await broadcast_loot_claimed(
        name,
        {
            "claimant_name": claimant_name,
            "char_id": payload.char_id,
            "container_id": container_id,
            "container_name": updated_container.get("name", "Container"),
            "summary": claimed_item.get("name", "Item"),
            "target": payload.target,
        },
        dm_only=not bool(updated_container.get("is_revealed")),
    )

    return {
        "success": True,
        "claimed_item": claimed_item,
        "container": updated_container if is_dm else {**updated_container, "dm_notes": ""},
        "treasury": treasury,
    }


@router.post("/loot-containers/{container_id}/claim-currency")
async def claim_currency_from_container(
    name: str,
    container_id: str,
    payload: LootContainerCurrencyClaimRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    """
    Atomically loot coins from a revealed & unlocked corpse/chest
    into an owned campaign character (`target="character"`) or the Shared Party Treasury (`target="treasury"`).
    """
    await _require_campaign(db, name)
    is_dm = member.get("role") == "dm"

    claimant_name = current_user.get("username") or ("DM" if is_dm else "Hero")
    if payload.target == "character":
        if not payload.char_id:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="char_id is required when claiming coins to a character.",
            )
        char = await _verify_character_access(db, name, payload.char_id, current_user, is_dm=is_dm)
        claimant_name = char.get("char_name") or claimant_name
    elif payload.char_id:
        char = await _verify_character_access(db, name, payload.char_id, current_user, is_dm=is_dm)
        claimant_name = char.get("char_name") or claimant_name

    try:
        claimed_curr, updated_container = await claim_container_currency(
            db,
            name,
            container_id,
            requested_currency=normalize_currency(payload.currency) if payload.currency else None,
            take_all=payload.take_all,
            is_dm=is_dm,
        )
    except LootServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

    treasury = None
    updated_hero_doc: Dict[str, Any] | None = None
    is_revealed = bool(updated_container.get("is_revealed"))
    try:
        if payload.target == "treasury":
            treasury = await deposit_to_treasury(
                db,
                name,
                currency=claimed_curr,
                actor=claimant_name,
                action="corpse_to_treasury" if is_revealed else "dm_grant",
                reason=updated_container.get("name", "Loot Container")
                if is_revealed
                else "DM Grant",
            )
        else:
            updated_hero_doc = await award_to_character(
                db, name, payload.char_id or "", currency=claimed_curr
            )
    except Exception as exc:
        await rollback_container_currency(db, name, container_id, claimed_curr)
        if isinstance(exc, LootServiceError):
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
        raise

    all_containers = await list_containers(db, name, is_dm=True)
    await broadcast_loot_containers_update(name, all_containers)
    if treasury is not None:
        await broadcast_treasury_update(name, treasury)
    if updated_hero_doc is not None:
        await broadcast_party_update(name, updated_hero_doc, source="dm" if is_dm else "player")

    await broadcast_loot_claimed(
        name,
        {
            "claimant_name": claimant_name,
            "char_id": payload.char_id,
            "container_id": container_id,
            "container_name": updated_container.get("name", "Container"),
            "summary": format_currency_summary(claimed_curr),
            "target": payload.target,
        },
        dm_only=not bool(updated_container.get("is_revealed")),
    )

    return {
        "success": True,
        "claimed_currency": claimed_curr,
        "container": updated_container if is_dm else {**updated_container, "dm_notes": ""},
        "treasury": treasury,
    }
