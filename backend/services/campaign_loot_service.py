"""Domain service for DM Campaign Toolkit (#276):
- Saved Encounter Presets materialization & pre-seeded hidden corpse spawning
- Shared Party Treasury (atomic deposit/withdraw/claim + ledger)
- Corpse / Container Loot (strict player redaction + atomic item/currency claims)
- Real-time WebSocket broadcasts with role-scoped redaction
"""

from __future__ import annotations

import copy
import datetime
import inspect
import logging
import uuid
from typing import Any, Dict, List, Optional, Tuple

from pydantic import ValidationError
from pymongo import ReturnDocument

from backend.core.schemas import (
    CurrencySchema,
    EquipmentItem,
    LootContainerSchema,
    LootStashItemSchema,
    PartyTreasurySchema,
    TreasuryLedgerEntrySchema,
    Weapon,
)
from backend.repositories.rules_repository import RulesRepository
from backend.services.inventory_service import (
    resolve_item_unit_weight_lb,
    resolve_weapon_unit_weight_lb,
    sync_character_inventory,
)
from backend.services.stats_service import (
    _merge_homebrew_items,
    _merge_homebrew_weapons,
    sync_character_stats,
)

logger = logging.getLogger("PhyrexianForge.CampaignLootService")

COIN_KEYS: Tuple[str, ...] = ("pp", "gp", "ep", "sp", "cp")
MAX_LEDGER_ENTRIES = 30
MAX_TREASURY_ITEMS = 200
_DONOR_WEAPON_TRANSIENT_KEYS: Tuple[str, ...] = (
    "attack_bonus",
    "damage_bonus",
    "proficient",
    "is_custom",
    "dm_attack_bonus_applied",
    "dm_damage_bonus_applied",
    "exhaustion_attack_penalty_applied",
    "magic_bonus_suppressed_applied",
)


class LootServiceError(Exception):
    """Structured domain error mapped to HTTP status codes by routers."""

    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


def _utc_now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


async def _maybe_await(val: Any) -> Any:
    if inspect.isawaitable(val):
        return await val
    return val


async def _cursor_to_list(cursor: Any, length: Optional[int] = None) -> List[Dict[str, Any]]:
    if hasattr(cursor, "to_list"):
        return await cursor.to_list(length=length)
    if hasattr(cursor, "__aiter__"):
        return [doc async for doc in cursor]
    return list(cursor)


def normalize_currency(raw: Optional[Any]) -> Dict[str, int]:
    """Coerces a dict or CurrencySchema into a clean non-negative 5-coin dict."""
    if raw is None:
        return {k: 0 for k in COIN_KEYS}
    if isinstance(raw, CurrencySchema):
        data = raw.model_dump()
    elif isinstance(raw, dict):
        data = raw
    else:
        data = {}
    out: Dict[str, int] = {}
    for k in COIN_KEYS:
        val = data.get(k, 0)
        try:
            out[k] = max(0, int(val or 0))
        except (ValueError, TypeError):
            out[k] = 0
    return out


def has_currency(curr: Optional[Dict[str, int]]) -> bool:
    if not curr:
        return False
    return any(int(curr.get(k) or 0) > 0 for k in COIN_KEYS)


def format_currency_summary(curr: Optional[Dict[str, int]]) -> str:
    if not curr:
        return ""
    parts = [f"{int(curr[k])} {k}" for k in COIN_KEYS if int(curr.get(k) or 0) > 0]
    return ", ".join(parts)


def normalize_stash_item(
    raw: Any,
    *,
    added_by: Optional[str] = None,
    regenerate_id: bool = False,
) -> Dict[str, Any]:
    """Normalizes a raw dict or LootStashItemSchema into a clean persisted stash item dict."""
    if isinstance(raw, LootStashItemSchema):
        data = raw.model_dump()
    elif isinstance(raw, dict):
        data = dict(raw)
    else:
        raise LootServiceError(400, "Invalid loot item payload.")

    if regenerate_id or not str(data.get("item_id") or "").strip():
        data["item_id"] = str(uuid.uuid4())
    if added_by and not data.get("added_by"):
        data["added_by"] = added_by
    try:
        validated = LootStashItemSchema.model_validate(data)
    except ValidationError as exc:
        first_err = exc.errors()[0] if exc.errors() else {}
        msg = first_err.get("msg") or "Invalid loot item payload."
        raise LootServiceError(400, f"Invalid loot item: {msg}") from exc
    return validated.model_dump()


def normalize_stash_items(
    raw_items: Optional[List[Any]],
    *,
    added_by: Optional[str] = None,
    regenerate_id: bool = False,
) -> List[Dict[str, Any]]:
    """Normalizes a list of stash items and guarantees unique `item_id`s across the list."""
    seen_ids: set[str] = set()
    normalized: List[Dict[str, Any]] = []
    for raw in raw_items or []:
        item = normalize_stash_item(raw, added_by=added_by, regenerate_id=regenerate_id)
        if item["item_id"] in seen_ids:
            item["item_id"] = str(uuid.uuid4())
        seen_ids.add(item["item_id"])
        normalized.append(item)
    return normalized


def _make_ledger_entry(actor: str, action: str, summary: str) -> Dict[str, Any]:
    entry = TreasuryLedgerEntrySchema(
        id=str(uuid.uuid4()),
        actor=str(actor or "Unknown")[:120],
        action=action,  # type: ignore[arg-type]
        summary=str(summary or "")[:300],
        timestamp=_utc_now_iso(),
    )
    return entry.model_dump()


async def _load_campaign_homebrew(db: Any, campaign_name: str) -> List[Dict[str, Any]]:
    try:
        cursor = db["homebrew_content"].find({"campaign_id": campaign_name})
        return await _cursor_to_list(cursor)
    except Exception:
        return []


def _stash_item_to_character_payload(
    stash_item: Dict[str, Any],
) -> Tuple[str, Dict[str, Any]]:
    """Converts a LootStashItem dict into ('weapon' | 'equipment', unequipped dict) for a hero sheet."""
    item_type = str(stash_item.get("item_type") or "equipment").lower()
    extra = dict(stash_item.get("data") or {})
    merged: Dict[str, Any] = {
        **extra,
        "name": stash_item["name"],
    }
    if stash_item.get("description") and not merged.get("description"):
        merged["description"] = stash_item["description"]
    if stash_item.get("weight") is not None and merged.get("weight") is None:
        merged["weight"] = stash_item["weight"]
    if stash_item.get("rarity") and not merged.get("rarity"):
        merged["rarity"] = stash_item["rarity"]

    is_weapon = item_type == "weapon" or str(extra.get("homebrew_type") or "").lower() == "weapon"
    if is_weapon:
        # Leave damage_dice / damage_type unset unless explicitly specified in `extra` so
        # `sync_character_stats` -> `calculate_weapon_stats` resolves official SRD weapon
        # dice & damage types authoritatively from RulesRepository.
        if extra.get("damage_dice"):
            merged["damage_dice"] = extra["damage_dice"]
        else:
            merged.pop("damage_dice", None)
        if extra.get("damage_type"):
            merged["damage_type"] = extra["damage_type"]
        else:
            merged.pop("damage_type", None)
        # Force unequipped & clear donor hero's combat/proficiency/modifier bookkeeping
        merged["equipped"] = False
        merged["attuned"] = False
        for k in _DONOR_WEAPON_TRANSIENT_KEYS:
            merged.pop(k, None)
        merged["is_custom"] = False
        return "weapon", Weapon.model_validate(merged).model_dump()

    qty = max(1, int(stash_item.get("quantity") or 1))
    merged["quantity"] = qty
    # Always arrive unequipped & unattuned so proficiency and 3-item attunement caps are never bypassed
    merged["equipped"] = False
    merged["attuned"] = False
    return "equipment", EquipmentItem.model_validate(merged).model_dump()


async def _load_catalogs_for_char(
    db: Any,
    campaign_name: str,
    extra_homebrew: Optional[List[Dict[str, Any]]] = None,
) -> Tuple[RulesRepository, List[Dict[str, Any]], List[Dict[str, Any]], List[Dict[str, Any]]]:
    repo = RulesRepository()
    camp_hb = await _load_campaign_homebrew(db, campaign_name)
    merged_hb = list(camp_hb) + list(extra_homebrew or [])
    all_items = _merge_homebrew_items(repo.get_all_items(), merged_hb)
    all_weapons = _merge_homebrew_weapons(repo.get_all_weapons(), merged_hb)
    return repo, all_items, all_weapons, merged_hb


async def award_to_character(
    db: Any,
    campaign_name: str,
    char_id: str,
    *,
    currency: Optional[Dict[str, int]] = None,
    stash_item: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Atomically credits currency and/or a validated stash item onto a character in `campaign_name`,
    computing weapon attack/damage stats & resolved item weights, recomputing encumbrance,
    and incrementing `version`.
    """
    char = await _maybe_await(
        db["characters"].find_one({"char_id": char_id, "active_campaign": campaign_name})
    )
    if not char:
        raise LootServiceError(404, "Target character not found in this campaign.")

    norm_curr = normalize_currency(currency)
    inc_ops: Dict[str, int] = {f"currency.{k}": norm_curr[k] for k in COIN_KEYS if norm_curr[k] > 0}
    push_ops: Dict[str, Any] = {}

    if has_currency(norm_curr) and not isinstance(char.get("currency"), dict):
        await _maybe_await(
            db["characters"].update_one(
                {"char_id": char_id, "active_campaign": campaign_name},
                {"$set": {"currency": {k: 0 for k in COIN_KEYS}}},
            )
        )

    working_char = copy.deepcopy(char)
    working_curr = normalize_currency(working_char.get("currency"))
    for k in COIN_KEYS:
        working_curr[k] += norm_curr[k]
    working_char["currency"] = working_curr

    extra_hb: List[Dict[str, Any]] = []
    if stash_item is not None and isinstance(stash_item.get("data"), dict):
        extra_hb.append(dict(stash_item["data"]))

    repo, all_items, all_weapons, merged_hb = await _load_catalogs_for_char(
        db, campaign_name, extra_homebrew=extra_hb
    )

    if stash_item is not None:
        kind, validated_obj = _stash_item_to_character_payload(stash_item)
        if kind == "weapon":
            if not isinstance(char.get("weapons"), list):
                await _maybe_await(
                    db["characters"].update_one(
                        {"char_id": char_id, "active_campaign": campaign_name},
                        {"$set": {"weapons": []}},
                    )
                )
            # Recompute weapon stats via sync_character_stats so recipient class weapon
            # proficiencies (2014 & 2024), Monk Martial Arts, Bracers of Archery, DM
            # modifiers, exhaustion, and Athas magic suppression are applied identically
            # to the live character sheet.
            raw_weapon_entry = dict(validated_obj)
            for k in _DONOR_WEAPON_TRANSIENT_KEYS:
                raw_weapon_entry.pop(k, None)
            raw_weapon_entry["is_custom"] = False
            working_weapons = list(working_char.get("weapons") or [])
            working_weapons.append(raw_weapon_entry)
            working_char["weapons"] = working_weapons
            synced_char = sync_character_stats(working_char, homebrew_content=merged_hb)
            w_calc = dict((synced_char.get("weapons") or [])[-1])
            w_calc["equipped"] = False
            w_calc["resolved_weight_lb"] = round(
                resolve_weapon_unit_weight_lb(w_calc, all_weapons), 2
            )
            validated_weapon = Weapon.model_validate(w_calc).model_dump()
            weapon_qty = min(max(1, int(stash_item.get("quantity") or 1)), 20)
            if weapon_qty > 1:
                push_ops["weapons"] = {
                    "$each": [copy.deepcopy(validated_weapon) for _ in range(weapon_qty)]
                }
            else:
                push_ops["weapons"] = validated_weapon
        else:
            if not isinstance(char.get("equipment"), list):
                await _maybe_await(
                    db["characters"].update_one(
                        {"char_id": char_id, "active_campaign": campaign_name},
                        {"$set": {"equipment": []}},
                    )
                )
            validated_obj["quantity"] = max(1, int(validated_obj.get("quantity") or 1))
            validated_obj["equipped"] = False
            validated_obj["attuned"] = False
            validated_obj["resolved_weight_lb"] = round(
                resolve_item_unit_weight_lb(validated_obj, all_items, all_weapons), 2
            )
            push_ops["equipment"] = validated_obj

    inc_ops["version"] = 1
    update_ops: Dict[str, Any] = {"$inc": inc_ops}
    if push_ops:
        update_ops["$push"] = push_ops

    updated = await _maybe_await(
        db["characters"].find_one_and_update(
            {"char_id": char_id, "active_campaign": campaign_name},
            update_ops,
            return_document=ReturnDocument.AFTER,
        )
    )
    if not updated:
        raise LootServiceError(404, "Target character not found in this campaign.")

    # Compute carried weight & encumbrance against the post-update ReturnDocument.AFTER
    # snapshot so concurrent loot claims on the same hero cannot overwrite each other's weight.
    after_working = copy.deepcopy(updated)
    sync_character_inventory(
        after_working,
        repo=repo,
        all_items=all_items,
        all_weapons=all_weapons,
        preserve_existing_on_miss=False,
    )
    weight_fields = {
        "total_weight_lb": after_working["total_weight_lb"],
        "carrying_capacity_lb": after_working["carrying_capacity_lb"],
        "encumbrance_status": after_working["encumbrance_status"],
        "weight_breakdown": after_working["weight_breakdown"],
    }
    weight_filter: Dict[str, Any] = {"char_id": char_id, "active_campaign": campaign_name}
    if updated.get("version") is not None:
        weight_filter["version"] = updated["version"]
    await _maybe_await(
        db["characters"].update_one(
            weight_filter,
            {"$set": weight_fields},
        )
    )
    updated.update(weight_fields)
    updated.pop("_id", None)
    return updated


async def deduct_currency_from_character(
    db: Any,
    campaign_name: str,
    char_id: str,
    currency: Dict[str, int],
) -> Dict[str, Any]:
    """Atomically deducts coins from a character's purse using `$gte` guards."""
    norm_curr = normalize_currency(currency)
    if not has_currency(norm_curr):
        raise LootServiceError(400, "Specify at least one coin amount to deposit.")

    query: Dict[str, Any] = {"char_id": char_id, "active_campaign": campaign_name}
    inc_ops: Dict[str, int] = {"version": 1}
    for k in COIN_KEYS:
        if norm_curr[k] > 0:
            query[f"currency.{k}"] = {"$gte": norm_curr[k]}
            inc_ops[f"currency.{k}"] = -norm_curr[k]

    updated = await _maybe_await(
        db["characters"].find_one_and_update(
            query,
            {"$inc": inc_ops},
            return_document=ReturnDocument.AFTER,
        )
    )
    if not updated:
        raise LootServiceError(409, "Character does not have enough coins for this deposit.")

    working_char = copy.deepcopy(updated)
    repo, all_items, all_weapons, _ = await _load_catalogs_for_char(db, campaign_name)
    sync_character_inventory(
        working_char,
        repo=repo,
        all_items=all_items,
        all_weapons=all_weapons,
        preserve_existing_on_miss=False,
    )
    deduct_weight_filter: Dict[str, Any] = {"char_id": char_id, "active_campaign": campaign_name}
    if updated.get("version") is not None:
        deduct_weight_filter["version"] = updated["version"]
    await _maybe_await(
        db["characters"].update_one(
            deduct_weight_filter,
            {
                "$set": {
                    "total_weight_lb": working_char["total_weight_lb"],
                    "carrying_capacity_lb": working_char["carrying_capacity_lb"],
                    "encumbrance_status": working_char["encumbrance_status"],
                    "weight_breakdown": working_char["weight_breakdown"],
                }
            },
        )
    )
    updated.update(
        {
            "total_weight_lb": working_char["total_weight_lb"],
            "carrying_capacity_lb": working_char["carrying_capacity_lb"],
            "encumbrance_status": working_char["encumbrance_status"],
            "weight_breakdown": working_char["weight_breakdown"],
        }
    )
    updated.pop("_id", None)
    return updated


_DERIVED_STAT_FIELDS: Tuple[str, ...] = (
    "stats",
    "base_stats",
    "equip_stat_bonuses",
    "armor_class",
    "ac_breakdown",
    "saving_throw_values",
    "speed",
    "base_speed",
    "heavy_armor_speed_penalty",
    "initiative_modifier",
    "initiative_bonus",
    "initiative_advantage",
    "hp_max",
    "hp_current",
    "base_hp_max",
    "pre_dm_hp_max",
    "equip_hp_bonus",
    "spell_save_dc",
    "spell_attack_bonus",
    "skills",
    "passive_perception",
    "derived_damage_resistances",
    "derived_damage_immunities",
    "save_advantages",
    "global_attack_bonus",
    "global_damage_bonus",
    "athletics_advantage",
    "senses",
    "weapons",
)


async def pull_hero_item_for_deposit(
    db: Any,
    campaign_name: str,
    char_id: str,
    *,
    equipment_index: Optional[int] = None,
    weapon_index: Optional[int] = None,
    actor_name: str = "Player",
) -> Tuple[Dict[str, Any], Dict[str, Any], Dict[str, Any]]:
    """
    Atomically removes a single equipment item or weapon from an owned hero sheet
    using optimistic `version` CAS, stripping `equipped`/`attuned` state on the stashed
    copy, recalculating derived stats (if equipped/attuned) & encumbrance, and returning
    `(normalized_stash_item, updated_char, rollback_meta)`.
    """
    if equipment_index is not None and weapon_index is not None:
        raise LootServiceError(
            400, "Specify only one of hero_equipment_index or hero_weapon_index per deposit."
        )

    char = await _maybe_await(
        db["characters"].find_one({"char_id": char_id, "active_campaign": campaign_name})
    )
    if not char:
        raise LootServiceError(404, "Character not found in this campaign.")

    working = copy.deepcopy(char)
    was_equipped_or_attuned = False
    rollback_meta: Dict[str, Any]
    if equipment_index is not None:
        equip = list(working.get("equipment") or [])
        if equipment_index < 0 or equipment_index >= len(equip):
            raise LootServiceError(400, "Invalid equipment item index.")
        raw_item = equip.pop(equipment_index)
        working["equipment"] = equip
        rollback_meta = {
            "is_weapon": False,
            "index": equipment_index,
            "raw_item": copy.deepcopy(raw_item),
            "was_equipped_or_attuned": False,
        }
        if isinstance(raw_item, str):
            stash_payload: Dict[str, Any] = {
                "name": raw_item[:200],
                "item_type": "equipment",
                "quantity": 1,
                "added_by": actor_name,
            }
        else:
            item_dict = dict(raw_item)
            was_equipped_or_attuned = bool(item_dict.get("equipped") or item_dict.get("attuned"))
            rollback_meta["was_equipped_or_attuned"] = was_equipped_or_attuned
            stashed_data = copy.deepcopy(item_dict)
            stashed_data["equipped"] = False
            stashed_data["attuned"] = False
            raw_qty = item_dict.get("quantity")
            qty = 1 if raw_qty is None else int(raw_qty)
            if qty < 1:
                raise LootServiceError(400, "Cannot deposit a depleted item with quantity 0.")
            stash_payload = {
                "name": str(item_dict.get("name") or "Item")[:200],
                "item_type": "equipment",
                "quantity": qty,
                "description": str(item_dict.get("description") or "")[:2000],
                "weight": item_dict.get("weight")
                if isinstance(item_dict.get("weight"), (int, float))
                else None,
                "rarity": str(item_dict["rarity"])[:64] if item_dict.get("rarity") else None,
                "data": stashed_data,
                "added_by": actor_name,
            }
        set_field: Dict[str, Any] = {"equipment": equip}
    elif weapon_index is not None:
        weapons = list(working.get("weapons") or [])
        if weapon_index < 0 or weapon_index >= len(weapons):
            raise LootServiceError(400, "Invalid weapon index.")
        raw_weapon = dict(weapons.pop(weapon_index))
        working["weapons"] = weapons
        was_equipped_or_attuned = bool(raw_weapon.get("equipped") or raw_weapon.get("attuned"))
        rollback_meta = {
            "is_weapon": True,
            "index": weapon_index,
            "raw_item": copy.deepcopy(raw_weapon),
            "was_equipped_or_attuned": was_equipped_or_attuned,
        }
        stashed_weapon = copy.deepcopy(raw_weapon)
        stashed_weapon["equipped"] = False
        stashed_weapon["attuned"] = False
        for k in _DONOR_WEAPON_TRANSIENT_KEYS:
            stashed_weapon.pop(k, None)
        stashed_weapon["is_custom"] = False
        stash_payload = {
            "name": str(raw_weapon.get("name") or "Weapon")[:200],
            "item_type": "weapon",
            "quantity": 1,
            "description": str(raw_weapon.get("notes") or raw_weapon.get("description") or "")[
                :2000
            ],
            "weight": raw_weapon.get("weight")
            if isinstance(raw_weapon.get("weight"), (int, float))
            else None,
            "data": stashed_weapon,
            "added_by": actor_name,
        }
        set_field = {"weapons": weapons}
    else:
        raise LootServiceError(400, "Specify equipment_index or weapon_index.")

    # Validate & normalize stash item BEFORE mutating MongoDB so schema rejections
    # (e.g. quantity > 999) fail cleanly with 400 without removing the hero's item.
    normalized_item = normalize_stash_item(stash_payload, added_by=actor_name, regenerate_id=True)

    repo, all_items, all_weapons, merged_hb = await _load_catalogs_for_char(db, campaign_name)
    if was_equipped_or_attuned:
        working = sync_character_stats(working, homebrew_content=merged_hb)
        for field in _DERIVED_STAT_FIELDS:
            if field in working:
                set_field[field] = working[field]

    sync_character_inventory(
        working,
        repo=repo,
        all_items=all_items,
        all_weapons=all_weapons,
        preserve_existing_on_miss=False,
    )

    cur_version = char.get("version")
    cas_filter: Dict[str, Any] = {"char_id": char_id, "active_campaign": campaign_name}
    if cur_version is None:
        cas_filter["$or"] = [{"version": {"$exists": False}}, {"version": None}]
        update_doc: Dict[str, Any] = {
            "$set": {
                **set_field,
                "version": 1,
                "total_weight_lb": working["total_weight_lb"],
                "carrying_capacity_lb": working["carrying_capacity_lb"],
                "encumbrance_status": working["encumbrance_status"],
                "weight_breakdown": working["weight_breakdown"],
            }
        }
    else:
        cas_filter["version"] = int(cur_version)
        update_doc = {
            "$set": {
                **set_field,
                "total_weight_lb": working["total_weight_lb"],
                "carrying_capacity_lb": working["carrying_capacity_lb"],
                "encumbrance_status": working["encumbrance_status"],
                "weight_breakdown": working["weight_breakdown"],
            },
            "$inc": {"version": 1},
        }

    updated = await _maybe_await(
        db["characters"].find_one_and_update(
            cas_filter,
            update_doc,
            return_document=ReturnDocument.AFTER,
        )
    )
    if not updated:
        raise LootServiceError(409, "Character sheet changed concurrently. Please retry.")

    updated.pop("_id", None)
    return (
        normalized_item,
        updated,
        rollback_meta,
    )


async def rollback_hero_pulled_item(
    db: Any,
    campaign_name: str,
    char_id: str,
    rollback_meta: Dict[str, Any],
) -> None:
    """Best-effort rollback restoring an item pulled during a failed treasury deposit."""
    try:
        char = await _maybe_await(
            db["characters"].find_one({"char_id": char_id, "active_campaign": campaign_name})
        )
        if not char:
            return
        working = copy.deepcopy(char)
        is_weapon = bool(rollback_meta.get("is_weapon"))
        raw_item = copy.deepcopy(rollback_meta.get("raw_item"))
        idx = int(rollback_meta.get("index") or 0)
        if is_weapon:
            weapons = list(working.get("weapons") or [])
            weapons.insert(min(max(0, idx), len(weapons)), raw_item)
            working["weapons"] = weapons
            set_field: Dict[str, Any] = {"weapons": weapons}
        else:
            equip = list(working.get("equipment") or [])
            equip.insert(min(max(0, idx), len(equip)), raw_item)
            working["equipment"] = equip
            set_field = {"equipment": equip}

        repo, all_items, all_weapons, merged_hb = await _load_catalogs_for_char(db, campaign_name)
        if rollback_meta.get("was_equipped_or_attuned"):
            working = sync_character_stats(working, homebrew_content=merged_hb)
            for field in _DERIVED_STAT_FIELDS:
                if field in working:
                    set_field[field] = working[field]

        sync_character_inventory(
            working,
            repo=repo,
            all_items=all_items,
            all_weapons=all_weapons,
            preserve_existing_on_miss=False,
        )
        set_field.update(
            {
                "total_weight_lb": working["total_weight_lb"],
                "carrying_capacity_lb": working["carrying_capacity_lb"],
                "encumbrance_status": working["encumbrance_status"],
                "weight_breakdown": working["weight_breakdown"],
            }
        )
        await _maybe_await(
            db["characters"].update_one(
                {"char_id": char_id, "active_campaign": campaign_name},
                {"$set": set_field, "$inc": {"version": 1}},
            )
        )
    except Exception as exc:
        logger.error("Failed to rollback pulled hero item on %s: %s", char_id, exc)


# ==============================================================================
# SHARED PARTY TREASURY
# ==============================================================================


def _sanitize_treasury_doc(doc: Dict[str, Any], campaign_name: str) -> Dict[str, Any]:
    clean = dict(doc)
    clean.pop("_id", None)
    clean.setdefault("campaign_name", campaign_name)
    clean["currency"] = normalize_currency(clean.get("currency"))
    clean.setdefault("items", [])
    clean.setdefault("allow_player_withdraw", True)
    clean.setdefault("ledger", [])
    return PartyTreasurySchema.model_validate(clean).model_dump()


async def get_or_init_treasury(db: Any, campaign_name: str) -> Dict[str, Any]:
    """Lazily initializes and returns the campaign's Shared Party Treasury document."""
    now = _utc_now_iso()
    doc = await _maybe_await(
        db["campaign_party_treasuries"].find_one_and_update(
            {"campaign_name": campaign_name},
            {
                "$setOnInsert": {
                    "campaign_name": campaign_name,
                    "currency": {k: 0 for k in COIN_KEYS},
                    "items": [],
                    "allow_player_withdraw": True,
                    "ledger": [],
                    "updated_at": now,
                }
            },
            upsert=True,
            return_document=ReturnDocument.AFTER,
        )
    )
    return _sanitize_treasury_doc(doc, campaign_name)


async def set_treasury_policy(
    db: Any,
    campaign_name: str,
    *,
    allow_player_withdraw: bool,
    actor: str = "DM",
) -> Dict[str, Any]:
    await get_or_init_treasury(db, campaign_name)
    now = _utc_now_iso()
    state_label = "enabled" if allow_player_withdraw else "locked"
    entry = _make_ledger_entry(actor, "policy", f"Player withdrawals & item claims {state_label}")
    updated = await _maybe_await(
        db["campaign_party_treasuries"].find_one_and_update(
            {"campaign_name": campaign_name},
            {
                "$set": {"allow_player_withdraw": bool(allow_player_withdraw), "updated_at": now},
                "$push": {"ledger": {"$each": [entry], "$slice": -MAX_LEDGER_ENTRIES}},
            },
            return_document=ReturnDocument.AFTER,
        )
    )
    return _sanitize_treasury_doc(updated, campaign_name)


async def deposit_to_treasury(
    db: Any,
    campaign_name: str,
    *,
    currency: Optional[Dict[str, int]] = None,
    items: Optional[List[Dict[str, Any]]] = None,
    actor: str = "DM",
    action: str = "deposit",
    reason: str = "",
) -> Dict[str, Any]:
    """Atomically credits coins and/or stash items into the Shared Party Treasury."""
    existing = await get_or_init_treasury(db, campaign_name)
    norm_curr = normalize_currency(currency)
    norm_items = normalize_stash_items(items, added_by=actor, regenerate_id=True)
    if not has_currency(norm_curr) and not norm_items:
        raise LootServiceError(400, "Provide coins or items to add to the Party Treasury.")

    existing_count = len(existing.get("items") or [])
    if norm_items and existing_count + len(norm_items) > MAX_TREASURY_ITEMS:
        raise LootServiceError(
            400,
            f"Party Treasury cannot hold more than {MAX_TREASURY_ITEMS} unclaimed items. Claim or remove items first.",
        )

    now = _utc_now_iso()
    summary_parts: List[str] = []
    if has_currency(norm_curr):
        summary_parts.append(format_currency_summary(norm_curr))
    if norm_items:
        if len(norm_items) == 1:
            qty = norm_items[0]["quantity"]
            label = f"{qty}x {norm_items[0]['name']}" if qty > 1 else norm_items[0]["name"]
            summary_parts.append(label)
        else:
            summary_parts.append(f"{len(norm_items)} items")
    reason_suffix = f" ({reason.strip()})" if reason and reason.strip() else ""
    summary = f"Added {' & '.join(summary_parts)}{reason_suffix}"
    entry = _make_ledger_entry(actor, action, summary)

    update_ops: Dict[str, Any] = {
        "$set": {"updated_at": now},
        "$push": {"ledger": {"$each": [entry], "$slice": -MAX_LEDGER_ENTRIES}},
    }
    inc_ops = {f"currency.{k}": norm_curr[k] for k in COIN_KEYS if norm_curr[k] > 0}
    if inc_ops:
        update_ops["$inc"] = inc_ops
    if norm_items:
        update_ops["$push"]["items"] = {"$each": norm_items}

    updated = await _maybe_await(
        db["campaign_party_treasuries"].find_one_and_update(
            {"campaign_name": campaign_name},
            update_ops,
            return_document=ReturnDocument.AFTER,
        )
    )
    # Concurrent-race safety net: if parallel deposits pushed items past the cap, roll back this batch
    if norm_items and len((updated or {}).get("items") or []) > MAX_TREASURY_ITEMS:
        pushed_ids = [it["item_id"] for it in norm_items]
        rollback_ops: Dict[str, Any] = {
            "$pull": {"items": {"item_id": {"$in": pushed_ids}}, "ledger": {"id": entry["id"]}}
        }
        if inc_ops:
            rollback_ops["$inc"] = {k: -v for k, v in inc_ops.items()}
        await _maybe_await(
            db["campaign_party_treasuries"].update_one(
                {"campaign_name": campaign_name},
                rollback_ops,
            )
        )
        raise LootServiceError(
            400,
            f"Party Treasury cannot hold more than {MAX_TREASURY_ITEMS} unclaimed items. Claim or remove items first.",
        )
    return _sanitize_treasury_doc(updated, campaign_name)


async def withdraw_currency_from_treasury(
    db: Any,
    campaign_name: str,
    currency: Dict[str, int],
    *,
    actor: str,
    is_dm: bool,
    reason: str = "",
    created_ledger_id_out: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """
    Atomically withdraws coins from the Shared Party Treasury using `$gte` bounds
    and policy check (`allow_player_withdraw` when not DM).
    """
    treasury = await get_or_init_treasury(db, campaign_name)
    if not is_dm and not treasury.get("allow_player_withdraw", True):
        raise LootServiceError(403, "The DM has locked player withdrawals from the Party Treasury.")

    norm_curr = normalize_currency(currency)
    if not has_currency(norm_curr):
        raise LootServiceError(400, "Specify at least one coin amount to withdraw.")

    query: Dict[str, Any] = {"campaign_name": campaign_name}
    if not is_dm:
        query["allow_player_withdraw"] = True
    inc_ops: Dict[str, int] = {}
    for k in COIN_KEYS:
        if norm_curr[k] > 0:
            query[f"currency.{k}"] = {"$gte": norm_curr[k]}
            inc_ops[f"currency.{k}"] = -norm_curr[k]

    now = _utc_now_iso()
    reason_suffix = f" ({reason.strip()})" if reason and reason.strip() else ""
    entry = _make_ledger_entry(
        actor, "withdraw", f"Withdrew {format_currency_summary(norm_curr)}{reason_suffix}"
    )

    updated = await _maybe_await(
        db["campaign_party_treasuries"].find_one_and_update(
            query,
            {
                "$inc": inc_ops,
                "$set": {"updated_at": now},
                "$push": {"ledger": {"$each": [entry], "$slice": -MAX_LEDGER_ENTRIES}},
            },
            return_document=ReturnDocument.AFTER,
        )
    )
    if not updated:
        raise LootServiceError(
            409, "Insufficient coins in the Party Treasury (or withdrawals were locked)."
        )
    if created_ledger_id_out is not None:
        created_ledger_id_out.append(entry["id"])
    return _sanitize_treasury_doc(updated, campaign_name)


async def claim_item_from_treasury(
    db: Any,
    campaign_name: str,
    item_id: str,
    *,
    actor: str,
    is_dm: bool,
    created_ledger_id_out: Optional[List[str]] = None,
) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """
    Atomically pulls `item_id` out of the Shared Party Treasury (`ReturnDocument.BEFORE`).
    Guarantees only ONE concurrent caller can claim a given stash item.
    """
    treasury = await get_or_init_treasury(db, campaign_name)
    if not is_dm and not treasury.get("allow_player_withdraw", True):
        raise LootServiceError(403, "The DM has locked player claims from the Party Treasury.")

    query: Dict[str, Any] = {"campaign_name": campaign_name, "items.item_id": item_id}
    if not is_dm:
        query["allow_player_withdraw"] = True

    now = _utc_now_iso()
    before_doc = await _maybe_await(
        db["campaign_party_treasuries"].find_one_and_update(
            query,
            {
                "$pull": {"items": {"item_id": item_id}},
                "$set": {"updated_at": now},
            },
            return_document=ReturnDocument.BEFORE,
        )
    )
    if not before_doc:
        raise LootServiceError(409, "Item was already claimed or is no longer in the treasury.")

    claimed_item = next(
        (it for it in (before_doc.get("items") or []) if it.get("item_id") == item_id),
        None,
    )
    if not claimed_item:
        raise LootServiceError(409, "Item was already claimed.")

    entry = _make_ledger_entry(actor, "claim", f"Claimed {claimed_item.get('name', 'Item')}")
    after_doc = await _maybe_await(
        db["campaign_party_treasuries"].find_one_and_update(
            {"campaign_name": campaign_name},
            {"$push": {"ledger": {"$each": [entry], "$slice": -MAX_LEDGER_ENTRIES}}},
            return_document=ReturnDocument.AFTER,
        )
    )
    if created_ledger_id_out is not None:
        created_ledger_id_out.append(entry["id"])
    return claimed_item, _sanitize_treasury_doc(after_doc, campaign_name)


async def remove_item_from_treasury(
    db: Any,
    campaign_name: str,
    item_id: str,
    *,
    actor: str = "DM",
) -> Dict[str, Any]:
    """DM-only removal of a stash item from the Party Treasury."""
    now = _utc_now_iso()
    before_doc = await _maybe_await(
        db["campaign_party_treasuries"].find_one_and_update(
            {"campaign_name": campaign_name, "items.item_id": item_id},
            {"$pull": {"items": {"item_id": item_id}}, "$set": {"updated_at": now}},
            return_document=ReturnDocument.BEFORE,
        )
    )
    if not before_doc:
        raise LootServiceError(404, "Item not found in Party Treasury.")

    removed = next(
        (it for it in (before_doc.get("items") or []) if it.get("item_id") == item_id),
        None,
    )
    name_label = removed.get("name", "Item") if removed else "Item"
    entry = _make_ledger_entry(actor, "dm_remove", f"Removed {name_label}")
    after_doc = await _maybe_await(
        db["campaign_party_treasuries"].find_one_and_update(
            {"campaign_name": campaign_name},
            {"$push": {"ledger": {"$each": [entry], "$slice": -MAX_LEDGER_ENTRIES}}},
            return_document=ReturnDocument.AFTER,
        )
    )
    return _sanitize_treasury_doc(after_doc, campaign_name)


async def rollback_treasury_item(
    db: Any,
    campaign_name: str,
    item: Dict[str, Any],
    *,
    ledger_entry_id: Optional[str] = None,
) -> None:
    update_ops: Dict[str, Any] = {"$push": {"items": item}}
    if ledger_entry_id:
        update_ops["$pull"] = {"ledger": {"id": ledger_entry_id}}
    await _maybe_await(
        db["campaign_party_treasuries"].update_one(
            {"campaign_name": campaign_name},
            update_ops,
        )
    )


async def rollback_treasury_currency(
    db: Any,
    campaign_name: str,
    currency: Dict[str, int],
    *,
    ledger_entry_id: Optional[str] = None,
) -> None:
    inc_ops = {f"currency.{k}": currency[k] for k in COIN_KEYS if currency.get(k, 0) > 0}
    update_ops: Dict[str, Any] = {}
    if inc_ops:
        update_ops["$inc"] = inc_ops
    if ledger_entry_id:
        update_ops["$pull"] = {"ledger": {"id": ledger_entry_id}}
    if update_ops:
        await _maybe_await(
            db["campaign_party_treasuries"].update_one(
                {"campaign_name": campaign_name},
                update_ops,
            )
        )


# ==============================================================================
# CORPSE & CONTAINER LOOT
# ==============================================================================


def sanitize_container_doc(doc: Dict[str, Any]) -> Dict[str, Any]:
    clean = dict(doc)
    clean.pop("_id", None)
    clean["currency"] = normalize_currency(clean.get("currency"))
    clean.setdefault("items", [])
    clean.setdefault("dm_notes", "")
    clean.setdefault("is_revealed", False)
    clean.setdefault("is_locked", False)
    clean.setdefault("version", 1)
    return LootContainerSchema.model_validate(clean).model_dump()


def redact_container_for_player(doc: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Returns a player-safe copy of a revealed container (stripping dm_notes), or None if hidden."""
    clean = sanitize_container_doc(doc)
    if not clean.get("is_revealed"):
        return None
    clean["dm_notes"] = ""
    return clean


async def list_containers(db: Any, campaign_name: str, *, is_dm: bool) -> List[Dict[str, Any]]:
    query: Dict[str, Any] = {"campaign_name": campaign_name}
    if not is_dm:
        query["is_revealed"] = True
    cursor = db["campaign_loot_containers"].find(query).sort("created_at", -1)
    docs = await _cursor_to_list(cursor)
    if is_dm:
        return [sanitize_container_doc(d) for d in docs]
    result: List[Dict[str, Any]] = []
    for d in docs:
        redacted = redact_container_for_player(d)
        if redacted is not None:
            result.append(redacted)
    return result


async def claim_container_item(
    db: Any,
    campaign_name: str,
    container_id: str,
    item_id: str,
    *,
    is_dm: bool,
) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """
    Atomically pulls a single item from a loot container.
    Enforces `is_revealed=True` and `is_locked=False` for non-DM callers.
    """
    now = _utc_now_iso()
    query: Dict[str, Any] = {
        "container_id": container_id,
        "campaign_name": campaign_name,
        "items.item_id": item_id,
    }
    if not is_dm:
        query["is_revealed"] = True
        query["is_locked"] = False

    before_doc = await _maybe_await(
        db["campaign_loot_containers"].find_one_and_update(
            query,
            {
                "$pull": {"items": {"item_id": item_id}},
                "$set": {"updated_at": now},
                "$inc": {"version": 1},
            },
            return_document=ReturnDocument.BEFORE,
        )
    )
    if not before_doc:
        # Diagnose precise HTTP error without leaking hidden containers to players
        existing = await _maybe_await(
            db["campaign_loot_containers"].find_one(
                {"container_id": container_id, "campaign_name": campaign_name}
            )
        )
        if not existing or (not is_dm and not existing.get("is_revealed")):
            raise LootServiceError(404, "Loot container not found.")
        if not is_dm and existing.get("is_locked"):
            raise LootServiceError(403, "This loot container is locked by the DM.")
        raise LootServiceError(409, "Item has already been looted by another party member.")

    claimed_item = next(
        (it for it in (before_doc.get("items") or []) if it.get("item_id") == item_id),
        None,
    )
    if not claimed_item:
        raise LootServiceError(409, "Item has already been looted.")

    after_doc = await _maybe_await(
        db["campaign_loot_containers"].find_one(
            {"container_id": container_id, "campaign_name": campaign_name}
        )
    )
    return claimed_item, sanitize_container_doc(after_doc or before_doc)


async def rollback_container_item(
    db: Any, campaign_name: str, container_id: str, item: Dict[str, Any]
) -> None:
    await _maybe_await(
        db["campaign_loot_containers"].update_one(
            {"container_id": container_id, "campaign_name": campaign_name},
            {"$push": {"items": item}, "$inc": {"version": 1}},
        )
    )


async def claim_container_currency(
    db: Any,
    campaign_name: str,
    container_id: str,
    *,
    requested_currency: Optional[Dict[str, int]] = None,
    take_all: bool = False,
    is_dm: bool,
) -> Tuple[Dict[str, int], Dict[str, Any]]:
    """
    Atomically claims coins from a loot container using `$gte` bounds so two
    concurrent players can never duplicate coins.
    """
    existing = await _maybe_await(
        db["campaign_loot_containers"].find_one(
            {"container_id": container_id, "campaign_name": campaign_name}
        )
    )
    if not existing or (not is_dm and not existing.get("is_revealed")):
        raise LootServiceError(404, "Loot container not found.")
    if not is_dm and existing.get("is_locked"):
        raise LootServiceError(403, "This loot container is locked by the DM.")

    if take_all:
        to_claim = normalize_currency(existing.get("currency"))
    else:
        to_claim = normalize_currency(requested_currency)

    if not has_currency(to_claim):
        raise LootServiceError(409, "No coins remaining to loot from this container.")

    query: Dict[str, Any] = {"container_id": container_id, "campaign_name": campaign_name}
    if not is_dm:
        query["is_revealed"] = True
        query["is_locked"] = False
    inc_ops: Dict[str, int] = {"version": 1}
    for k in COIN_KEYS:
        if to_claim[k] > 0:
            query[f"currency.{k}"] = {"$gte": to_claim[k]}
            inc_ops[f"currency.{k}"] = -to_claim[k]

    now = _utc_now_iso()
    after_doc = await _maybe_await(
        db["campaign_loot_containers"].find_one_and_update(
            query,
            {"$inc": inc_ops, "$set": {"updated_at": now}},
            return_document=ReturnDocument.AFTER,
        )
    )
    if not after_doc:
        raise LootServiceError(409, "Coins were already looted by another party member.")
    return to_claim, sanitize_container_doc(after_doc)


async def rollback_container_currency(
    db: Any, campaign_name: str, container_id: str, currency: Dict[str, int]
) -> None:
    inc_ops = {f"currency.{k}": currency[k] for k in COIN_KEYS if currency.get(k, 0) > 0}
    if inc_ops:
        inc_ops["version"] = 1
        await _maybe_await(
            db["campaign_loot_containers"].update_one(
                {"container_id": container_id, "campaign_name": campaign_name},
                {"$inc": inc_ops},
            )
        )


# ==============================================================================
# SAVED ENCOUNTER PRESETS MATERIALIZATION
# ==============================================================================


def build_encounter_from_preset(
    preset: Dict[str, Any],
    existing_combatants: List[Dict[str, Any]],
    party_chars: List[Dict[str, Any]],
    *,
    campaign_name: str,
    mode: str = "replace",
    include_party: bool = True,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """
    Materializes an EncounterPreset into live Initiative combatants and
    hidden pre-seeded corpse LootContainers linked by spawned combatant `id`.
    """
    combatants: List[Dict[str, Any]] = (
        copy.deepcopy(existing_combatants) if mode == "append" else []
    )
    existing_player_ids = {
        c.get("char_id") for c in combatants if c.get("is_player") and c.get("char_id")
    }

    if include_party:
        for ch in party_chars:
            cid = ch.get("char_id")
            if cid and cid in existing_player_ids:
                continue
            stats = ch.get("stats") or {}
            dex_score = int(stats.get("DEX", 10) or 10)
            hp_max = max(1, int(ch.get("hp_max") or 10))
            hp_curr = int(ch.get("hp_current") if ch.get("hp_current") is not None else hp_max)
            raw_conds = ch.get("conditions") or []
            mapped_conds = []
            for cond in raw_conds:
                if isinstance(cond, dict) and cond.get("name"):
                    mapped_conds.append(
                        {
                            "name": str(cond["name"]),
                            "expiresAtRound": cond.get("expiresAtRound"),
                        }
                    )
                elif isinstance(cond, str) and cond.strip():
                    mapped_conds.append({"name": cond.strip(), "expiresAtRound": None})
            combatants.append(
                {
                    "id": f"player-{cid or uuid.uuid4()}",
                    "char_id": cid,
                    "name": ch.get("char_name") or "Hero",
                    "initiative": 0,
                    "hp": max(0, hp_curr),
                    "max_hp": hp_max,
                    "ac": int(ch.get("armor_class") or 10),
                    "dex": dex_score,
                    "is_player": True,
                    "portrait": ch.get("char_portrait"),
                    "conditions": mapped_conds,
                }
            )
            if cid:
                existing_player_ids.add(cid)

    now = _utc_now_iso()
    spawned_containers: List[Dict[str, Any]] = []

    preset_mobs = list(preset.get("combatants") or [])
    # Disambiguate duplicate monster names (e.g. Goblin 1, Goblin 2) across both
    # the preset itself and any existing non-player combatants in append mode.
    import re

    def _base_mob_name(raw_name: str) -> str:
        return re.sub(r"\s+(?:#)?\d+$", "", raw_name.strip()).strip() or "Monster"

    existing_non_player_names = [
        str(c.get("name") or "").strip() for c in combatants if not c.get("is_player")
    ]
    total_counts: Dict[str, int] = {}
    highest_num: Dict[str, int] = {}
    for existing_name in existing_non_player_names:
        base_key = _base_mob_name(existing_name).lower()
        total_counts[base_key] = total_counts.get(base_key, 0) + 1
        m = re.search(r"\s+(?:#)?(\d+)$", existing_name)
        num = int(m.group(1)) if m else 1
        highest_num[base_key] = max(highest_num.get(base_key, 0), num)
    for mob in preset_mobs:
        base_key = _base_mob_name(str(mob.get("name") or "Monster")).lower()
        total_counts[base_key] = total_counts.get(base_key, 0) + 1

    next_num: Dict[str, int] = {k: highest_num.get(k, 0) for k in total_counts}

    for mob in preset_mobs:
        mob_id = f"mob-{uuid.uuid4()}"
        raw_name = str(mob.get("name") or "Monster").strip() or "Monster"
        base_name = _base_mob_name(raw_name)
        base_key = base_name.lower()
        if total_counts.get(base_key, 0) > 1:
            next_num[base_key] = next_num.get(base_key, 0) + 1
            mob_name = f"{base_name} {next_num[base_key]}"
        else:
            mob_name = raw_name

        hp = max(1, int(mob.get("hp") or mob.get("max_hp") or 10))
        max_hp = max(hp, int(mob.get("max_hp") or hp))
        combatants.append(
            {
                "id": mob_id,
                "name": mob_name,
                "initiative": int(mob.get("initiative") or 0),
                "hp": hp,
                "max_hp": max_hp,
                "ac": int(mob.get("ac") or 12),
                "dex": int(mob.get("dex") or 10),
                "cr": mob.get("cr"),
                "xp": mob.get("xp"),
                "size": mob.get("size"),
                "statblock": mob.get("statblock"),
                "portrait": mob.get("portrait"),
                "stats": mob.get("stats"),
                "traits": list(mob.get("traits") or []),
                "actions": list(mob.get("actions") or []),
                "legendary_actions": list(mob.get("legendary_actions") or []),
                "is_player": False,
                "conditions": [],
                "health_status": "healthy",
            }
        )

        loot_curr = normalize_currency(mob.get("loot_currency"))
        loot_items = normalize_stash_items(mob.get("loot_items"), added_by="DM", regenerate_id=True)
        if has_currency(loot_curr) or loot_items:
            spawned_containers.append(
                {
                    "container_id": str(uuid.uuid4()),
                    "campaign_name": campaign_name,
                    "name": f"{mob_name} Corpse",
                    "kind": "corpse",
                    "combatant_id": mob_id,
                    "combatant_name": mob_name,
                    "is_revealed": False,
                    "is_locked": False,
                    "dm_notes": str(mob.get("loot_dm_notes") or ""),
                    "currency": loot_curr,
                    "items": loot_items,
                    "version": 1,
                    "created_at": now,
                    "updated_at": now,
                }
            )

    return combatants, spawned_containers


# ==============================================================================
# REAL-TIME WEBSOCKET BROADCAST HELPERS
# ==============================================================================


async def broadcast_treasury_update(campaign_name: str, treasury: Dict[str, Any]) -> None:
    try:
        from server.routers.websocket_router import manager

        await _maybe_await(
            manager.broadcast(
                campaign_name,
                {"type": "treasury_update", "payload": treasury},
            )
        )
    except Exception as exc:
        logger.warning("Failed to broadcast treasury_update for %s: %s", campaign_name, exc)


async def broadcast_loot_containers_update(
    campaign_name: str, all_containers: List[Dict[str, Any]]
) -> None:
    """Broadcasts full container list to DM and redacted revealed-only list to players."""
    try:
        from server.routers.websocket_router import manager

        dm_payload = [sanitize_container_doc(c) for c in all_containers]
        player_payload = [
            r for r in (redact_container_for_player(c) for c in all_containers) if r is not None
        ]
        params = inspect.signature(manager.broadcast).parameters
        if "dm_only" in params and "player_only" in params:
            await _maybe_await(
                manager.broadcast(
                    campaign_name,
                    {
                        "type": "loot_containers_update",
                        "campaign_name": campaign_name,
                        "payload": dm_payload,
                    },
                    dm_only=True,
                )
            )
            await _maybe_await(
                manager.broadcast(
                    campaign_name,
                    {
                        "type": "loot_containers_update",
                        "campaign_name": campaign_name,
                        "payload": player_payload,
                    },
                    player_only=True,
                )
            )
        else:
            await _maybe_await(
                manager.broadcast(
                    campaign_name,
                    {
                        "type": "loot_containers_update",
                        "campaign_name": campaign_name,
                        "payload": player_payload,
                    },
                )
            )
    except Exception as exc:
        logger.warning("Failed to broadcast loot_containers_update for %s: %s", campaign_name, exc)


async def broadcast_party_update(
    campaign_name: str,
    char_doc: Dict[str, Any],
    *,
    source: str = "player",
) -> None:
    """Broadcasts a fresh `party_update` payload so DM Party Status & sibling tabs stay synced."""
    try:
        from backend.services.campaign_service import build_party_update_payload
        from server.routers.websocket_router import manager

        payload = build_party_update_payload(char_doc, source=source)
        await _maybe_await(
            manager.broadcast(campaign_name, {"type": "party_update", "payload": payload})
        )
    except Exception as exc:
        logger.warning("Failed to broadcast party_update for %s: %s", campaign_name, exc)


async def broadcast_loot_claimed(
    campaign_name: str,
    payload: Dict[str, Any],
    *,
    dm_only: bool = False,
) -> None:
    try:
        from server.routers.websocket_router import manager

        params = inspect.signature(manager.broadcast).parameters
        if dm_only:
            if "dm_only" in params:
                await _maybe_await(
                    manager.broadcast(
                        campaign_name,
                        {"type": "loot_claimed", "payload": payload},
                        dm_only=True,
                    )
                )
            return

        await _maybe_await(
            manager.broadcast(campaign_name, {"type": "loot_claimed", "payload": payload})
        )
    except Exception as exc:
        logger.warning("Failed to broadcast loot_claimed for %s: %s", campaign_name, exc)
