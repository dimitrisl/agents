"""Encounter state synchronization (with player redaction) and loot distribution."""

import copy
import inspect
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from motor.motor_asyncio import AsyncIOMotorDatabase

from backend.core.schemas import (
    EncounterStateSchema,
    EncounterSyncResponseSchema,
    SuccessResponseSchema,
)
from backend.services.encounter_service import calculate_danger_indicator
from backend.services.stats_service import apply_character_weapon_modifiers, calculate_weapon_stats
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.dependencies.campaign import require_campaign_member, require_campaign_role
from server.routers.campaign.schemas import LootDistributionRequest
from server.routers.campaign.shared import _load_campaign_homebrew

router = APIRouter()


def _compute_health_status(hp: Optional[int], max_hp: Optional[int]) -> str:
    hp_val = int(hp or 0)
    max_val = int(max_hp or 0)
    if hp_val <= 0:
        return "down"
    if max_val > 0 and hp_val <= (max_val // 2):
        return "bloodied"
    return "healthy"


def _redact_encounter_for_player(enc: Dict[str, Any]) -> Dict[str, Any]:
    """Strip secret monster stats while preserving party state and visual health status."""
    redacted = copy.deepcopy(enc)
    combatants = redacted.get("combatants") or []
    for c in combatants:
        if not c.get("health_status"):
            c["health_status"] = _compute_health_status(c.get("hp"), c.get("max_hp"))
        if not c.get("is_player"):
            c["hp"] = None
            c["max_hp"] = None
            c["ac"] = None
            c["statblock"] = None
            c["stats"] = None
            c["traits"] = None
            c["actions"] = None
            c["legendary_actions"] = None
            c["cr"] = None
            c["xp"] = None
    return redacted


@router.get("/{name}/encounter", response_model=Optional[EncounterStateSchema])
async def get_encounter_state(
    name: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    encounter = await db["campaign_encounters"].find_one({"campaign_name": name})
    if not encounter:
        return None

    encounter.pop("_id", None)
    for c in encounter.get("combatants") or []:
        if not c.get("health_status"):
            c["health_status"] = _compute_health_status(c.get("hp"), c.get("max_hp"))

    if member.get("role") != "dm":
        return _redact_encounter_for_player(encounter)
    return encounter


@router.post("/{name}/encounter", response_model=EncounterSyncResponseSchema)
async def update_encounter_state(
    name: str,
    payload: EncounterStateSchema,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    enc_dict = payload.model_dump()
    for c in enc_dict.get("combatants") or []:
        c["health_status"] = _compute_health_status(c.get("hp"), c.get("max_hp"))

    # Calculate Danger Indicator dynamically
    enc_dict["danger_indicator"] = await calculate_danger_indicator(
        enc_dict.get("combatants", []), db, edition=camp.get("dnd_edition", "2014 Edition")
    )

    enc_dict["campaign_name"] = name

    await db["campaign_encounters"].update_one(
        {"campaign_name": name}, {"$set": enc_dict}, upsert=True
    )

    from server.routers.websocket_router import manager

    params = inspect.signature(manager.broadcast).parameters
    if "dm_only" in params and "player_only" in params:
        await manager.broadcast(
            name, {"type": "encounter_update", "payload": enc_dict}, dm_only=True
        )
        await manager.broadcast(
            name,
            {"type": "encounter_update", "payload": _redact_encounter_for_player(enc_dict)},
            player_only=True,
        )
    else:
        await manager.broadcast(name, {"type": "encounter_update", "payload": enc_dict})

    return {
        "success": True,
        "message": "Encounter state updated",
        "danger_indicator": enc_dict.get("danger_indicator"),
    }


@router.delete("/{name}/encounter", response_model=SuccessResponseSchema)
async def clear_encounter_state(
    name: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    await db["campaign_encounters"].delete_one({"campaign_name": name})

    from server.routers.websocket_router import manager

    # Broadcast null to signal combat end
    await manager.broadcast(name, {"type": "encounter_update", "payload": None})

    return {"success": True, "message": "Encounter state cleared"}


def _resolve_item_recipient(
    raw_item: Dict[str, Any],
    default_recipient_id: Optional[str],
    fallback_first_char_id: Optional[str],
) -> Optional[str]:
    """Return the target char_id for an awarded loot item, or None for party-wide delivery."""
    explicit_id = raw_item.get("recipient_id") or raw_item.get("recipient_char_id")
    if isinstance(explicit_id, str) and explicit_id.strip():
        return explicit_id.strip()
    if default_recipient_id:
        return default_recipient_id
    if raw_item.get("requires_attunement") or raw_item.get("attuned") or raw_item.get("unique"):
        return fallback_first_char_id
    return None


@router.post("/{name}/loot/distribute")
async def distribute_loot(
    name: str,
    payload: LootDistributionRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    """Distribute currency and/or items to selected campaign characters and broadcast via WebSocket."""
    from pydantic import ValidationError

    from backend.core.schemas import EquipmentItem, FeatureTrait, SpellSchema, Weapon

    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    unique_char_ids = list(dict.fromkeys(cid for cid in (payload.character_ids or []) if cid))
    if not payload.to_treasury and not unique_char_ids:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="At least one character must be selected to receive loot.",
        )

    raw_currency = {
        "pp": max(0, payload.currency.pp) if payload.currency else 0,
        "gp": max(0, payload.currency.gp) if payload.currency else 0,
        "ep": max(0, payload.currency.ep) if payload.currency else 0,
        "sp": max(0, payload.currency.sp) if payload.currency else 0,
        "cp": max(0, payload.currency.cp) if payload.currency else 0,
    }

    # Fetch and validate items
    awarded_items: List[Dict[str, Any]] = []
    if payload.items:
        for item in payload.items:
            if not isinstance(item, dict) or not str(item.get("name") or "").strip():
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="All distributed items must have a valid name.",
                )
            if item.get("homebrew_type") == "monster" or item.get("type") == "monster":
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Monsters cannot be distributed as loot.",
                )
            awarded_items.append(item)

    if payload.homebrew_item_ids:
        from bson import ObjectId
        from bson.errors import InvalidId

        for hb_id in payload.homebrew_item_ids:
            try:
                oid = ObjectId(hb_id)
                hb_doc = await db["homebrew_content"].find_one({"_id": oid, "campaign_id": name})
                if hb_doc:
                    if hb_doc.get("homebrew_type") == "monster" or hb_doc.get("type") == "monster":
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail="Monsters cannot be distributed as loot.",
                        )
                    hb_doc["_id"] = str(hb_doc["_id"])
                    awarded_items.append(hb_doc)
            except InvalidId:
                continue

    if sum(raw_currency.values()) == 0 and not awarded_items:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="At least one currency amount or item must be provided to distribute loot.",
        )

    # Validate and classify items by schema before writing, preserving raw recipient targeting
    classified_items: List[tuple[str, Any, Dict[str, Any]]] = []

    try:
        for item in awarded_items:
            htype = item.get("homebrew_type") or item.get("type") or "item"
            if htype == "weapon":
                classified_items.append(("weapon", Weapon.model_validate(item).model_dump(), item))
            elif htype == "spell":
                classified_items.append(("spell", SpellSchema.model_validate(item), item))
            elif htype in ("feat", "feature"):
                classified_items.append(
                    (
                        "feature",
                        FeatureTrait.model_validate(
                            {
                                "name": item["name"],
                                "description": item.get("description", ""),
                                "source": item.get("source") or "Homebrew",
                            }
                        ).model_dump(),
                        item,
                    )
                )
            else:
                classified_items.append(
                    ("equipment", EquipmentItem.model_validate(item).model_dump(), item)
                )
    except ValidationError as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid loot item schema: {e.errors()}",
        ) from e

    if payload.to_treasury:
        from backend.services.campaign_loot_service import (
            LootServiceError,
            broadcast_treasury_update,
            deposit_to_treasury,
        )

        stash_items: List[Dict[str, Any]] = []
        for kind, model_data, raw_item in classified_items:
            if kind not in ("weapon", "equipment"):
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Only weapons and equipment items can be deposited into the Shared Party Treasury.",
                )
            if kind == "weapon":
                stash_items.append(
                    {
                        "name": model_data.get("name", "Weapon"),
                        "item_type": "weapon",
                        "quantity": max(1, int(raw_item.get("quantity") or 1)),
                        "description": raw_item.get("description") or "",
                        "weight": model_data.get("weight")
                        if isinstance(model_data.get("weight"), (int, float))
                        else None,
                        "rarity": raw_item.get("rarity"),
                        "data": model_data,
                    }
                )
            elif kind == "equipment":
                stash_items.append(
                    {
                        "name": model_data.get("name", "Item"),
                        "item_type": "homebrew" if raw_item.get("_id") else "equipment",
                        "quantity": max(1, int(model_data.get("quantity") or 1)),
                        "description": model_data.get("description") or "",
                        "weight": model_data.get("weight")
                        if isinstance(model_data.get("weight"), (int, float))
                        else None,
                        "rarity": raw_item.get("rarity") or model_data.get("rarity"),
                        "data": model_data,
                    }
                )

        try:
            treasury = await deposit_to_treasury(
                db,
                name,
                currency=raw_currency,
                items=stash_items,
                actor=current_user.get("username") or "DM",
                action="dm_grant",
                reason=payload.reason or "Loot Award",
            )
        except LootServiceError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
        await broadcast_treasury_update(name, treasury)

        item_names = [it.get("name", "Unknown Item") for it in awarded_items]
        from server.routers.websocket_router import manager

        await manager.broadcast(
            name,
            {
                "type": "loot_distributed",
                "payload": {
                    "to_treasury": True,
                    "character_ids": [],
                    "character_names": ["Shared Party Treasury"],
                    "currency": raw_currency,
                    "items": item_names,
                    "per_character": {},
                    "reason": payload.reason,
                },
            },
        )
        return {
            "success": True,
            "message": "Loot added to Shared Party Treasury.",
            "to_treasury": True,
            "recipients": ["Shared Party Treasury"],
            "currency_awarded": raw_currency,
            "items_awarded": item_names,
            "per_character": {},
            "treasury": treasury,
        }

    # Resolve valid campaign characters first so currency split uses valid recipients
    valid_chars: List[dict] = []
    for char_id in unique_char_ids:
        char = await db["characters"].find_one({"char_id": char_id})
        if char and char.get("active_campaign") == name:
            valid_chars.append(char)

    divisor = len(valid_chars) if (payload.split_currency and len(valid_chars) > 1) else 1
    leftover_cp = 0
    if payload.currency:
        if divisor > 1:
            pp_each, pp_rem = divmod(raw_currency["pp"], divisor)
            gp_total = raw_currency["gp"] + (pp_rem * 10)
            gp_each, gp_rem = divmod(gp_total, divisor)
            ep_each, ep_rem = divmod(raw_currency["ep"], divisor)
            sp_total = raw_currency["sp"] + (gp_rem * 10) + (ep_rem * 5)
            sp_each, sp_rem = divmod(sp_total, divisor)
            cp_total = raw_currency["cp"] + (sp_rem * 10)
            cp_each, leftover_cp = divmod(cp_total, divisor)
            char_currency: Dict[str, int] = {
                "pp": pp_each,
                "gp": gp_each,
                "ep": ep_each,
                "sp": sp_each,
                "cp": cp_each,
            }
        else:
            char_currency = dict(raw_currency)
    else:
        char_currency = {}

    total_currency_given = sum(char_currency.values()) + leftover_cp

    if total_currency_given == 0 and not awarded_items:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="At least one currency amount or item must be provided to distribute loot.",
        )

    fallback_first_char_id = valid_chars[0]["char_id"] if valid_chars else None

    updated_count = 0
    updated_character_ids: List[str] = []
    updated_character_names: List[str] = []
    per_character_awards: Dict[str, Dict[str, Any]] = {}

    if valid_chars:
        from backend.repositories.rules_repository import RulesRepository
        from backend.services.inventory_service import (
            resolve_item_unit_weight_lb,
            resolve_weapon_unit_weight_lb,
            sync_character_inventory,
        )
        from backend.services.stats_service import (
            _merge_homebrew_items,
            _merge_homebrew_weapons,
        )

        loot_repo = RulesRepository()
        camp_homebrew = await _load_campaign_homebrew(db, name)
        merged_loot_hb = list(camp_homebrew) + list(awarded_items)
        catalog_items = _merge_homebrew_items(loot_repo.get_all_items(), merged_loot_hb)
        catalog_weapons = _merge_homebrew_weapons(loot_repo.get_all_weapons(), merged_loot_hb)

    for idx, char in enumerate(valid_chars):
        char_id = char["char_id"]
        update_ops: Dict[str, Any] = {}
        inc_ops: Dict[str, int] = {}

        # Handle currency
        if total_currency_given > 0:
            if not isinstance(char.get("currency"), dict):
                await db["characters"].update_one(
                    {"char_id": char_id},
                    {"$set": {"currency": {"pp": 0, "gp": 0, "ep": 0, "sp": 0, "cp": 0}}},
                )
            for coin, amount in char_currency.items():
                bonus_cp = 1 if (coin == "cp" and idx < leftover_cp) else 0
                if amount + bonus_cp > 0:
                    inc_ops[f"currency.{coin}"] = amount + bonus_cp

        char_weapons_base: List[Dict[str, Any]] = []
        char_equip_to_push: List[Dict[str, Any]] = []
        char_feats_to_push: List[Dict[str, Any]] = []
        char_spells_to_push: List[SpellSchema] = []

        for kind, validated_data, raw_item in classified_items:
            item_target = _resolve_item_recipient(
                raw_item, payload.item_recipient_id, fallback_first_char_id
            )
            if item_target is not None and item_target != char_id:
                continue
            if kind == "weapon":
                char_weapons_base.append(validated_data)
            elif kind == "equipment":
                char_equip_to_push.append(validated_data)
            elif kind == "feature":
                char_feats_to_push.append(validated_data)
            elif kind == "spell":
                char_spells_to_push.append(validated_data)

        # Hydrate weights and compute per-character weapon stats
        for eq_item in char_equip_to_push:
            if isinstance(eq_item, dict):
                eq_item["quantity"] = max(1, int(eq_item.get("quantity") or 1))
                eq_item["resolved_weight_lb"] = round(
                    resolve_item_unit_weight_lb(eq_item, catalog_items, catalog_weapons), 2
                )

        char_weapons_to_push: List[Dict[str, Any]] = []
        if char_weapons_base:
            from backend.repositories.rules_repository import RulesRepository
            from backend.services.validation_service import get_character_weapon_proficiencies

            char_stats = char.get("stats") or {}
            char_prof = char.get("proficiency_bonus") or 2
            char_edition = char.get("dnd_edition") or char.get("ruleset_version") or "2014 Edition"
            char_is_2024 = "2024" in str(char_edition)
            char_w_profs = None
            if char.get("char_class") or char.get("classes"):
                char_cls_data = RulesRepository().get_class_progression(
                    char.get("char_class") or "Fighter", char_edition
                )
                char_w_profs = get_character_weapon_proficiencies(char, char_cls_data)
            for w_base in char_weapons_base:
                w_calc = calculate_weapon_stats(
                    dict(w_base),
                    char_stats,
                    char_prof,
                    homebrew_content=merged_loot_hb,
                    features_traits=char.get("features_traits", []),
                    suppress_magic_items=bool(char.get("magic_items_suppressed", False)),
                    weapon_proficiencies=char_w_profs,
                    is_2024=char_is_2024,
                    classes=char.get("classes"),
                    subclass=char.get("subclass"),
                )
                apply_character_weapon_modifiers(w_calc, char)
                w_calc["resolved_weight_lb"] = round(
                    resolve_weapon_unit_weight_lb(w_calc, catalog_weapons), 2
                )
                char_weapons_to_push.append(Weapon.model_validate(w_calc).model_dump())

        # Ensure arrays are initialized if missing or corrupted
        if char_weapons_to_push and not isinstance(char.get("weapons"), list):
            await db["characters"].update_one({"char_id": char_id}, {"$set": {"weapons": []}})
        if char_equip_to_push and not isinstance(char.get("equipment"), list):
            await db["characters"].update_one({"char_id": char_id}, {"$set": {"equipment": []}})
        if char_feats_to_push and not isinstance(char.get("features_traits"), list):
            await db["characters"].update_one(
                {"char_id": char_id}, {"$set": {"features_traits": []}}
            )

        push_ops: Dict[str, Any] = {}
        if char_weapons_to_push:
            push_ops["weapons"] = {"$each": char_weapons_to_push}
        if char_equip_to_push:
            push_ops["equipment"] = {"$each": char_equip_to_push}
        if char_feats_to_push:
            push_ops["features_traits"] = {"$each": char_feats_to_push}

        if push_ops:
            update_ops["$push"] = push_ops

        if char_spells_to_push:
            if not isinstance(char.get("spells"), dict):
                await db["characters"].update_one({"char_id": char_id}, {"$set": {"spells": {}}})
            if not isinstance(char.get("prepared_spells"), list):
                await db["characters"].update_one(
                    {"char_id": char_id}, {"$set": {"prepared_spells": []}}
                )
            add_to_set_ops: Dict[str, Any] = {}
            prep_names: List[str] = []
            for spell in char_spells_to_push:
                lvl_key = "cantrips" if spell.level == 0 else f"level_{spell.level}"
                add_to_set_ops.setdefault(f"spells.{lvl_key}", {"$each": []})["$each"].append(
                    spell.name
                )
                prep_names.append(spell.name)
            if prep_names:
                add_to_set_ops["prepared_spells"] = {"$each": prep_names}
            if add_to_set_ops:
                update_ops["$addToSet"] = add_to_set_ops

        if inc_ops or update_ops:
            # Recompute updated inventory summary totals atomically alongside $push/$inc/$addToSet
            working_char = copy.deepcopy(char)
            working_curr = dict(working_char.get("currency") or {})
            for coin in ("pp", "gp", "ep", "sp", "cp"):
                working_curr[coin] = max(0, int(working_curr.get(coin) or 0)) + inc_ops.get(
                    f"currency.{coin}", 0
                )
            working_char["currency"] = working_curr
            working_char["equipment"] = list(working_char.get("equipment") or []) + list(
                char_equip_to_push
            )
            working_char["weapons"] = list(working_char.get("weapons") or []) + list(
                char_weapons_to_push
            )
            sync_character_inventory(
                working_char,
                repo=loot_repo,
                all_items=catalog_items,
                all_weapons=catalog_weapons,
                preserve_existing_on_miss=False,
            )
            update_ops.setdefault("$set", {}).update(
                {
                    "total_weight_lb": working_char["total_weight_lb"],
                    "carrying_capacity_lb": working_char["carrying_capacity_lb"],
                    "encumbrance_status": working_char["encumbrance_status"],
                    "weight_breakdown": working_char["weight_breakdown"],
                }
            )
            if char.get("version") is None:
                update_ops.setdefault("$set", {})["version"] = 1
            else:
                inc_ops["version"] = 1
            if inc_ops:
                update_ops["$inc"] = inc_ops
            await db["characters"].update_one({"char_id": char_id}, update_ops)
            updated_count += 1
            updated_character_ids.append(char_id)
            updated_character_names.append(char.get("char_name", char_id))
            char_awarded_curr = {
                coin: inc_ops.get(f"currency.{coin}", 0) for coin in ("pp", "gp", "ep", "sp", "cp")
            }
            char_awarded_items = (
                [w.get("name", "Unknown Weapon") for w in char_weapons_to_push]
                + [
                    f"{eq.get('quantity', 1)}x {eq.get('name', 'Unknown Item')}"
                    if int(eq.get("quantity") or 1) > 1
                    else eq.get("name", "Unknown Item")
                    for eq in char_equip_to_push
                ]
                + [f.get("name", "Unknown Feature") for f in char_feats_to_push]
                + [s.name for s in char_spells_to_push]
            )
            per_character_awards[char_id] = {
                "currency": char_awarded_curr,
                "items": char_awarded_items,
            }

    item_names = [it.get("name", "Unknown Item") for it in awarded_items]

    # WebSocket broadcast only when at least one character was actually updated
    if updated_count > 0:
        from server.routers.websocket_router import manager

        await manager.broadcast(
            name,
            {
                "type": "loot_distributed",
                "payload": {
                    "character_ids": updated_character_ids,
                    "character_names": updated_character_names,
                    "currency": char_currency,
                    "items": item_names,
                    "per_character": per_character_awards,
                    "reason": payload.reason,
                },
            },
        )

    return {
        "success": True,
        "message": f"Loot distributed to {updated_count} character(s).",
        "recipients": updated_character_names,
        "currency_awarded": char_currency,
        "items_awarded": item_names,
        "per_character": per_character_awards,
    }
