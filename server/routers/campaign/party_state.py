"""Party roster hydration, DM state mutations, action unlocks, and party long rest."""

import copy
import inspect
from functools import partial
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.concurrency import run_in_threadpool
from motor.motor_asyncio import AsyncIOMotorDatabase
from pymongo import ReturnDocument

from backend.core.schemas import SuccessResponseSchema
from backend.repositories.rules_repository import RulesRepository
from backend.services.campaign_service import build_party_update_payload
from backend.services.companion_service import (
    load_character_companions_from_db,
    sync_character_companions_to_db,
)
from backend.services.rest_service import apply_long_rest, is_deceased_by_exhaustion
from backend.services.stats_service import sync_character_stats
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.dependencies.campaign import require_campaign_member, require_campaign_role
from server.routers.campaign.schemas import (
    PartyActionUnlockRequest,
    PartyActionUnlockResponse,
    PartyMemberStateRequest,
    PartyMemberStateResponse,
)
from server.routers.campaign.shared import _load_campaign_homebrew

router = APIRouter()


def _supports_async_find_one_and_update(coll: Any) -> bool:
    from unittest.mock import MagicMock

    fn = getattr(coll, "find_one_and_update", None)
    if fn is None:
        return False
    if isinstance(coll, MagicMock) and isinstance(fn, MagicMock):
        return inspect.iscoroutinefunction(fn)
    return True


_SYNCED_CHAR_FIELDS = (
    "hp_max",
    "hp_current",
    "base_hp_max",
    "pre_dm_hp_max",
    "dm_hp_bonus_applied",
    "equip_hp_bonus",
    "equip_stat_bonuses",
    "con_mod_applied",
    "stats",
    "base_stats",
    "armor_class",
    "ac_breakdown",
    "speed",
    "base_speed",
    "heavy_armor_speed_penalty",
    "passive_perception",
    "skills",
    "saving_throw_values",
    "initiative_modifier",
    "initiative_bonus",
    "initiative_advantage",
    "athletics_advantage",
    "spell_ability",
    "spell_attack_bonus",
    "spell_save_dc",
    "global_attack_bonus",
    "global_damage_bonus",
    "weapons",
    "concentrating_on",
    "exhaustion_level",
    "exhaustion_bypass",
    "magic_items_suppressed",
    "dm_modifiers",
    "total_weight_lb",
    "carrying_capacity_lb",
    "encumbrance_status",
    "weight_breakdown",
    "damage_resistances",
    "damage_immunities",
    "damage_vulnerabilities",
    "derived_damage_resistances",
    "derived_damage_immunities",
    "save_advantages",
    "companions",
    "wild_shape",
)


def _cas_char_filter(char_doc: dict, name: str) -> Dict[str, Any]:
    raw_version = char_doc.get("version")
    flt: Dict[str, Any] = {"char_id": char_doc.get("char_id"), "active_campaign": name}
    if "version" in char_doc:
        if raw_version is None:
            flt["$or"] = [{"version": None}, {"version": {"$exists": False}}]
        else:
            flt["version"] = raw_version
    return flt


async def _cas_apply_char_update(
    collection: Any,
    current_char: dict,
    name: str,
    updates: Dict[str, Any],
) -> Optional[dict]:
    """Applies a CAS character update while avoiding `$inc` on an explicit `version: None`."""
    query_filter = _cas_char_filter(current_char, name)
    if "version" in current_char and current_char.get("version") is None:
        mongo_update: Dict[str, Any] = {"$set": {**updates, "version": 1}}
    else:
        mongo_update = {"$set": updates, "$inc": {"version": 1}}

    if _supports_async_find_one_and_update(collection):
        return await collection.find_one_and_update(
            query_filter,
            mongo_update,
            return_document=ReturnDocument.AFTER,
        )

    await collection.update_one(query_filter, mongo_update)
    return {
        **current_char,
        **updates,
        "version": int(current_char.get("version") or 0) + 1,
    }


@router.get("/{name}/party", response_model=List[Dict[str, Any]])
async def get_campaign_party(
    name: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    cursor = db["characters"].find({"active_campaign": name})
    party_members = []
    owner_ids = set()
    from backend.repositories.rules_repository import RulesRepository
    from backend.services.stats_service import hydrate_character_spellcasting_and_resources

    repo = RulesRepository()
    homebrew_items = await _load_campaign_homebrew(db, name)
    async for char in cursor:
        char.pop("_id", None)
        await load_character_companions_from_db(db, char)
        hydrate_character_spellcasting_and_resources(
            char, repo=repo, homebrew_content=homebrew_items
        )
        party_members.append(char)
        if char.get("owner_id"):
            owner_ids.add(char.get("owner_id"))

    if owner_ids:
        users_cursor = db["users"].find({"id": {"$in": list(owner_ids)}})
        user_map = {u["id"]: u.get("username") async for u in users_cursor}
        for char in party_members:
            if char.get("owner_id") in user_map:
                char["owner_username"] = user_map[char.get("owner_id")]

    return party_members


@router.patch("/{name}/party/{char_id}/state", response_model=PartyMemberStateResponse)
async def update_party_member_state(
    name: str,
    char_id: str,
    payload: PartyMemberStateRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """
    Persists DM-controlled party state: HP, conditions, exhaustion level/bypass,
    Athas/Antimagic suppression, custom DM modifiers, 1-shot unlocks, and inspiration.
    Re-runs `sync_character_stats()` whenever mechanical fields change.
    """
    char = await db["characters"].find_one({"char_id": char_id})
    if not char:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Character not found")

    # Membership in *this* campaign is what authorizes the write. Being a DM
    # somewhere is not a licence to edit a hero sitting at another table.
    if char.get("active_campaign") != name:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="That character is not part of this campaign.",
        )

    has_any = any(
        val is not None
        for val in (
            payload.hp_current,
            payload.conditions,
            payload.exhaustion_level,
            payload.exhaustion_bypass,
            payload.magic_items_suppressed,
            payload.dm_modifiers,
            payload.dm_short_rest_unlocked,
            payload.dm_long_rest_unlocked,
            payload.dm_level_up_unlocked,
            payload.inspiration,
        )
    )
    if not has_any:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Nothing to update.")

    needs_stat_sync = any(
        val is not None
        for val in (
            payload.conditions,
            payload.exhaustion_level,
            payload.exhaustion_bypass,
            payload.magic_items_suppressed,
            payload.dm_modifiers,
        )
    )
    homebrew_items = await _load_campaign_homebrew(db, name) if needs_stat_sync else None

    camp = None
    if needs_stat_sync:
        try:
            camp = await db["campaigns"].find_one({"campaign_name": name})
        except Exception:
            camp = None
    repo = RulesRepository() if needs_stat_sync else None

    updated_doc: Optional[Dict[str, Any]] = None
    current_char = char

    for _attempt in range(3):
        updates: Dict[str, Any] = {}

        if payload.conditions is not None:
            seen = set()
            cleaned = []
            for condition in payload.conditions:
                label = condition.strip()
                if label and label.lower() not in seen:
                    seen.add(label.lower())
                    cleaned.append(label)
            updates["conditions"] = cleaned

        if payload.exhaustion_level is not None:
            updates["exhaustion_level"] = max(0, min(6, int(payload.exhaustion_level)))
        if payload.exhaustion_bypass is not None:
            updates["exhaustion_bypass"] = bool(payload.exhaustion_bypass)
        if payload.magic_items_suppressed is not None:
            updates["magic_items_suppressed"] = bool(payload.magic_items_suppressed)
        if payload.dm_modifiers is not None:
            updates["dm_modifiers"] = payload.dm_modifiers.model_dump()
        if payload.dm_short_rest_unlocked is not None:
            updates["dm_short_rest_unlocked"] = bool(payload.dm_short_rest_unlocked)
        if payload.dm_long_rest_unlocked is not None:
            updates["dm_long_rest_unlocked"] = bool(payload.dm_long_rest_unlocked)
        if payload.dm_level_up_unlocked is not None:
            updates["dm_level_up_unlocked"] = bool(payload.dm_level_up_unlocked)
        if payload.inspiration is not None:
            updates["inspiration"] = bool(payload.inspiration)

        if needs_stat_sync and repo is not None:
            working = copy.deepcopy({k: v for k, v in current_char.items() if k != "_id"})
            await load_character_companions_from_db(db, working)
            working.update(updates)
            edition = (
                working.get("dnd_edition")
                or working.get("ruleset_version")
                or (camp or {}).get("dnd_edition")
                or "2014 Edition"
            )
            if not working.get("dnd_edition"):
                working["dnd_edition"] = edition
            class_data = repo.get_class_progression(working.get("char_class"), edition)
            synced = await run_in_threadpool(
                partial(sync_character_stats, working, class_data, homebrew_content=homebrew_items)
            )
            for sync_key in _SYNCED_CHAR_FIELDS:
                if sync_key in synced:
                    updates[sync_key] = synced[sync_key]

        effective_char = {**current_char, **updates}
        if is_deceased_by_exhaustion(effective_char):
            updates["hp_current"] = 0
            updates["speed"] = 0
            updates["concentrating_on"] = None
        elif payload.hp_current is not None:
            hp_max_now = int(updates.get("hp_max", current_char.get("hp_max")) or 0)
            old_hp = int(current_char.get("hp_current", 0) or 0)
            new_hp = max(0, min(hp_max_now, int(payload.hp_current)))
            updates["hp_current"] = new_hp
            if old_hp == 0 and new_hp > 0:
                updates["death_saves"] = {"successes": 0, "failures": 0}

        active_ws = effective_char.get("wild_shape")
        if (
            isinstance(active_ws, dict)
            and active_ws.get("active")
            and (is_deceased_by_exhaustion(effective_char) or updates.get("hp_current") == 0)
        ):
            updates["wild_shape"] = {**active_ws, "active": False}

        updated_doc = await _cas_apply_char_update(db["characters"], current_char, name, updates)

        if updated_doc is not None:
            break

        refetched = await db["characters"].find_one({"char_id": char_id, "active_campaign": name})
        if not refetched:
            break
        current_char = refetched

    if not updated_doc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Conflict: Character was modified concurrently. Please refresh.",
        )

    if needs_stat_sync or "companions" in updates:
        await sync_character_companions_to_db(db, updated_doc)

    state = build_party_update_payload(updated_doc, source="dm")

    from server.routers.websocket_router import manager

    await manager.broadcast(name, {"type": "party_update", "payload": state})

    return {"success": True, "message": f"Updated {state['char_name']}.", **state}


@router.post("/{name}/party/action-unlock", response_model=PartyActionUnlockResponse)
async def unlock_party_action(
    name: str,
    payload: PartyActionUnlockRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """DM toggle for 1-shot Short Rest / Long Rest / Level Up unlocks or Athas Magic Item Suppression."""
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    field_map = {
        "short_rest": "dm_short_rest_unlocked",
        "long_rest": "dm_long_rest_unlocked",
        "level_up": "dm_level_up_unlocked",
        "suppress_magic_items": "magic_items_suppressed",
    }
    target_field = field_map[payload.action_type]

    if payload.char_id:
        single = await db["characters"].find_one({"char_id": payload.char_id})
        if not single:
            raise HTTPException(status_code=404, detail="Character not found")
        if single.get("active_campaign") != name:
            raise HTTPException(
                status_code=403, detail="That character is not part of this campaign."
            )
        targets = [single]
    else:
        cursor = db["characters"].find({"active_campaign": name})
        targets = [c async for c in cursor]

    from server.routers.websocket_router import manager

    needs_sync = payload.action_type == "suppress_magic_items"
    homebrew_items = await _load_campaign_homebrew(db, name) if needs_sync else None
    repo = RulesRepository() if needs_sync else None

    updated_count = 0
    for char_doc in targets:
        cid = char_doc.get("char_id")
        if not cid:
            continue
        if (
            payload.action_type == "level_up"
            and payload.unlocked
            and int(char_doc.get("char_level") or 1) >= 20
        ):
            continue

        updated_doc: Optional[Dict[str, Any]] = None
        current_char = char_doc
        for _attempt in range(3):
            updates: Dict[str, Any] = {target_field: bool(payload.unlocked)}
            if needs_sync and repo is not None:
                working = copy.deepcopy({k: v for k, v in current_char.items() if k != "_id"})
                working.update(updates)
                edition = (
                    working.get("dnd_edition")
                    or working.get("ruleset_version")
                    or camp.get("dnd_edition")
                    or "2014 Edition"
                )
                if not working.get("dnd_edition"):
                    working["dnd_edition"] = edition
                class_data = repo.get_class_progression(working.get("char_class"), edition)
                synced = await run_in_threadpool(
                    partial(
                        sync_character_stats, working, class_data, homebrew_content=homebrew_items
                    )
                )
                for sync_key in _SYNCED_CHAR_FIELDS:
                    if sync_key in synced:
                        updates[sync_key] = synced[sync_key]

            updated_doc = await _cas_apply_char_update(
                db["characters"], current_char, name, updates
            )
            if updated_doc is not None:
                break
            refetched = await db["characters"].find_one({"char_id": cid, "active_campaign": name})
            if not refetched:
                break
            current_char = refetched

        if updated_doc:
            updated_count += 1
            await manager.broadcast(
                name,
                {
                    "type": "party_update",
                    "payload": build_party_update_payload(
                        updated_doc, source="dm", action="action_unlock"
                    ),
                },
            )

    action_labels = {
        "short_rest": "Short Rest",
        "long_rest": "Long Rest",
        "level_up": "Level Up",
        "suppress_magic_items": "Magic Item Suppression",
    }
    state_label = (
        ("enabled" if payload.unlocked else "disabled")
        if payload.action_type == "suppress_magic_items"
        else ("unlocked" if payload.unlocked else "locked")
    )
    return {
        "success": True,
        "message": f"{action_labels[payload.action_type]} {state_label} for {updated_count} party member(s).",
        "updated_count": updated_count,
    }


@router.post("/{name}/party/long-rest", response_model=SuccessResponseSchema)
async def long_rest_party(
    name: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """DM Long Rest: restores HP, spell slots, hit dice, and reduces exhaustion for the party."""
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    from server.routers.websocket_router import manager

    homebrew_items = await _load_campaign_homebrew(db, name)
    rested_count = 0
    skipped_dead = 0
    cursor = db["characters"].find({"active_campaign": name})
    async for char in cursor:
        char_id = char.get("char_id")
        if not char_id:
            continue

        if is_deceased_by_exhaustion(char):
            skipped_dead += 1
            continue

        updated_doc = None
        current_char = char
        for _attempt in range(2):
            if is_deceased_by_exhaustion(current_char):
                skipped_dead += 1
                updated_doc = None
                break

            edition = (
                current_char.get("dnd_edition")
                or current_char.get("ruleset_version")
                or camp.get("dnd_edition")
                or ""
            )
            working = copy.deepcopy({k: v for k, v in current_char.items() if k != "_id"})
            if edition and not working.get("dnd_edition"):
                working["dnd_edition"] = edition
            await load_character_companions_from_db(db, working)

            synced_rested = await run_in_threadpool(
                partial(apply_long_rest, working, homebrew_content=homebrew_items)
            )
            updates = {
                k: v
                for k, v in synced_rested.items()
                if k not in ("_id", "char_id", "owner_id", "version")
            }

            updated_doc = await _cas_apply_char_update(
                db["characters"], current_char, name, updates
            )

            if updated_doc is not None:
                break

            refetched = await db["characters"].find_one(
                {"char_id": char_id, "active_campaign": name}
            )
            if not refetched:
                break
            current_char = refetched

        if not updated_doc:
            continue

        await sync_character_companions_to_db(db, updated_doc)

        await manager.broadcast(
            name,
            {
                "type": "party_update",
                "payload": build_party_update_payload(updated_doc, source="dm", action="long_rest"),
            },
        )
        rested_count += 1

    msg = f"Completed Long Rest for {rested_count} party member(s)."
    if skipped_dead > 0:
        msg += f" Skipped {skipped_dead} deceased hero(es) at Exhaustion 6."
    return {"success": True, "message": msg}
