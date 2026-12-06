"""Roll requests, secret rolls, sheet modifier calculations, and dice roll logs."""

import datetime
import inspect
import re
import sys
import uuid
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, status
from motor.motor_asyncio import AsyncIOMotorDatabase

from backend.core.schemas import (
    CampaignRollResponse,
    SheetRollCreateRequest,
    SuccessResponseSchema,
)
from backend.services.dice_service import roll_dice
from backend.services.stats_service import (
    _parse_dm_controls,
    calculate_skills,
    get_modifier,
    has_jack_of_all_trades,
    has_remarkable_athlete,
)
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.dependencies.campaign import require_campaign_member, require_campaign_role
from server.rate_limiter import limiter
from server.routers.campaign.schemas import (
    RollRequestResponse,
    RollRequestResultSchema,
    RollRequestSchema,
)
from server.routers.campaign.shared import _member_character_ids

router = APIRouter()
_DEFAULT_ROLL_DICE = roll_dice


def _get_roll_dice():
    """Resolve `roll_dice` via facade when patched, while honoring direct submodule patches."""
    facade = sys.modules.get("server.routers.campaign_router")
    if facade is not None:
        facade_roll_dice = getattr(facade, "roll_dice", _DEFAULT_ROLL_DICE)
        if facade_roll_dice is not _DEFAULT_ROLL_DICE:
            return facade_roll_dice
    return roll_dice


_SAVE_TYPES = {"save", "saving_throw", "savingthrow"}


_SKILL_TYPES = {"skill", "skill_check"}


async def _broadcast_roll_event(
    manager: Any,
    campaign_name: str,
    message: Dict[str, Any],
    *,
    characters: Optional[List[str]] = None,
    user_ids: Optional[List[str]] = None,
    dm_only: bool = False,
) -> None:
    """Broadcast roll requests/results with user_ids when the manager supports it."""
    kwargs: Dict[str, Any] = {}
    if dm_only:
        kwargs["dm_only"] = True
    if characters is not None:
        kwargs["characters"] = characters
    if user_ids:
        try:
            params = inspect.signature(manager.broadcast).parameters
            if "user_ids" in params or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
            ):
                kwargs["user_ids"] = user_ids
        except (TypeError, ValueError):
            pass
    await manager.broadcast(campaign_name, message, **kwargs)


async def _find_campaign_character(
    db: AsyncIOMotorDatabase,
    name: str,
    char_filename: str,
    char_name: str,
    target_char_id: Optional[str] = None,
) -> Optional[dict]:
    """
    The sheet behind a roll request. Explicit `target_char_id` or the id embedded
    in `char_filename` (`lyra_abc123.json`) are the reliable handles; `char_name` is
    the legacy fallback for a hero typed in by hand rather than joined from the vault.
    """
    if target_char_id:
        char = await db["characters"].find_one({"char_id": target_char_id, "active_campaign": name})
        if char:
            return char

    raw = (char_filename or "").removesuffix(".json")
    if raw:
        char = await db["characters"].find_one({"char_id": raw, "active_campaign": name})
        if char:
            return char
        parts = raw.split("_")
        for i in range(1, len(parts)):
            cand = "_".join(parts[i:])
            char = await db["characters"].find_one({"char_id": cand, "active_campaign": name})
            if char:
                return char

    return await db["characters"].find_one({"char_name": char_name, "active_campaign": name})


_ATTACK_TYPES = {"attack", "attack_roll", "weapon_attack", "spell_attack"}


def _sheet_modifier(char: dict, roll_type: str, stat: str) -> int:
    """
    What the hero would add to this roll. Mirrors `resolveRollTarget()` in the
    player's client so a secret roll and an open one of the same check are worked
    out the same way — a hidden roll that quietly uses different arithmetic would
    be worse than no hidden roll at all.
    """
    stats = char.get("stats") or {}
    prof_bonus = char.get("proficiency_bonus") or 2
    normalized = re.sub(r"[\s-]+", "_", (roll_type or "").lower())
    stat_clean = (stat or "").strip()
    stat_upper = stat_clean.upper()
    edition = char.get("ruleset_version") or char.get("dnd_edition")
    is_2024 = "2024" in str(edition or "")
    exh_bypass, _, dm_mods = _parse_dm_controls(char)
    exh_level = 0 if exh_bypass else max(0, min(6, int(char.get("exhaustion_level", 0) or 0)))
    exh_penalty = (2 * exh_level) if is_2024 else 0
    dm_check_bonus = int(dm_mods.get("ability_checks_bonus", 0) or 0)
    dm_save_bonus = int(dm_mods.get("saving_throws_bonus", 0) or 0)
    dm_init_bonus = int(dm_mods.get("initiative_bonus", 0) or 0)
    dm_atk_bonus = int(dm_mods.get("attack_bonus", 0) or 0)

    if normalized in {"death", "death_save"} or stat_clean.lower() == "death":
        return -exh_penalty + dm_save_bonus

    if normalized == "concentration" or stat_clean.lower() == "concentration":
        save_values = char.get("saving_throw_values") or {}
        if "CON" in save_values:
            return int(save_values["CON"])
        saving_throws = [s.upper() for s in (char.get("saving_throws") or [])]
        return (
            get_modifier(stats.get("CON", 10))
            + (prof_bonus if "CON" in saving_throws else 0)
            - exh_penalty
            + dm_save_bonus
        )

    if normalized in _SAVE_TYPES:
        save_values = char.get("saving_throw_values") or {}
        for sv_k, sv_val in save_values.items():
            if sv_k.upper() == stat_upper:
                return int(sv_val)
        saving_throws = [s.upper() for s in (char.get("saving_throws") or [])]
        proficient = stat_upper in saving_throws
        stat_val = stats.get(stat_upper)
        if stat_val is None:
            stat_val = next((v for k, v in stats.items() if k.upper() == stat_upper), 10)
        return (
            get_modifier(stat_val) + (prof_bonus if proficient else 0) - exh_penalty + dm_save_bonus
        )

    if normalized in _SKILL_TYPES:
        char_skills = char.get("skills") or {}
        for sk_name, sk_val in char_skills.items():
            if sk_name.lower() == stat_clean.lower():
                return int(sk_val)

        jack = has_jack_of_all_trades(char)
        remarkable = has_remarkable_athlete(char, edition=edition)

        skills = calculate_skills(
            stats,
            prof_bonus,
            char.get("skill_proficiencies") or [],
            char.get("skill_expertise") or [],
            half_prof_all=jack,
            half_prof_phys=(remarkable and not is_2024),
        )
        for sk_name, sk_val in skills.items():
            if sk_name.lower() == stat_clean.lower():
                return int(sk_val) - exh_penalty + dm_check_bonus

    if normalized == "initiative" or stat_clean.lower() == "initiative":
        if "initiative_modifier" in char and char["initiative_modifier"] is not None:
            return int(char["initiative_modifier"])
        return get_modifier(stats.get("DEX", 10)) - exh_penalty + dm_check_bonus + dm_init_bonus

    if normalized in _ATTACK_TYPES:
        if normalized == "spell_attack" and char.get("spell_attack_bonus") is not None:
            try:
                return int(str(char["spell_attack_bonus"]).replace("+", "").strip())
            except ValueError:
                pass
        stat_mod = 0
        for k, v in stats.items():
            if k.upper() == stat_upper:
                stat_mod = get_modifier(v)
                break
        return stat_mod + dm_atk_bonus - exh_penalty

    if stat_upper in stats:
        return get_modifier(stats[stat_upper]) - exh_penalty + dm_check_bonus

    for k, v in stats.items():
        if k.upper() == stat_upper:
            return get_modifier(v) - exh_penalty + dm_check_bonus

    return get_modifier(stats.get(stat, 10)) - exh_penalty + dm_check_bonus


def _roll_in_secret(char: Optional[dict], roll_type: str, stat: str) -> Dict[str, Any]:
    """
    The DM rolls on the hero's behalf and the hero is never told. Applies sheet
    modifier plus automatic 2014 Exhaustion Disadvantage (L1+ checks, L3+ saves/attacks)
    and Adv/Dis cancellation, while respecting `exhaustion_bypass`.
    """
    modifier = _sheet_modifier(char, roll_type, stat) if char else 0
    has_adv = False
    has_dis = False

    if char:
        edition = char.get("ruleset_version") or char.get("dnd_edition")
        is_2024 = "2024" in str(edition or "")
        exh_bypass = bool(char.get("exhaustion_bypass", False))
        eff_exh = 0 if exh_bypass else max(0, min(6, int(char.get("exhaustion_level", 0) or 0)))
        normalized = re.sub(r"[\s-]+", "_", (roll_type or "").lower())
        stat_clean = (stat or "").strip().lower()

        is_save_or_attack = (
            normalized in _SAVE_TYPES
            or normalized in ({"death", "death_save", "concentration"} | _ATTACK_TYPES)
            or stat_clean in {"death", "concentration"}
        )
        if not is_2024 and eff_exh >= 1:
            has_dis = (eff_exh >= 3) if is_save_or_attack else True

        is_init = normalized == "initiative" or stat_clean == "initiative"
        is_athletics = normalized in _SKILL_TYPES and stat_clean == "athletics"
        if is_init:
            has_adv = bool(char.get("initiative_advantage", False)) or (
                is_2024 and has_remarkable_athlete(char, edition=edition)
            )
        elif is_athletics:
            has_adv = bool(char.get("athletics_advantage", False)) or (
                is_2024 and has_remarkable_athlete(char, edition=edition)
            )

        from backend.services.condition_rules import evaluate_condition_roll_mode

        cond_adv, cond_dis, auto_fail = evaluate_condition_roll_mode(
            char, roll_type, stat, edition=edition
        )
        if auto_fail:
            return {
                "total": 0,
                "expression": "AUTO-FAIL (Condition)",
                "raw": 1,
                "rolls": [],
                "modifier": modifier,
                "mode": "normal",
                "situational_bonus": 0,
                "auto_fail": True,
            }
        has_adv = has_adv or cond_adv
        has_dis = has_dis or cond_dis

    outcome = _get_roll_dice()(f"1d20{modifier:+d}", advantage=has_adv, disadvantage=has_dis)
    raw = outcome["raw_result"]
    effective_mode = (
        "normal" if (has_adv == has_dis) else ("advantage" if has_adv else "disadvantage")
    )

    return {
        "total": outcome["total"],
        # Same shape the player's client sends, so both read alike on the board.
        "expression": f"1d20 ({raw}) {modifier:+d}",
        "raw": raw,
        "rolls": outcome["rolls"],
        "modifier": modifier,
        "mode": effective_mode,
        "situational_bonus": 0,
    }


@router.post("/{name}/roll-request", response_model=RollRequestResponse)
async def add_roll_request(
    name: str,
    req_in: RollRequestSchema,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_role("dm")),
):
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    from server.routers.websocket_router import manager

    is_group_roll = (req_in.char_name or "").strip().upper() in (
        "ALL",
        "ALL PARTY",
        "ALL_PARTY",
        "*",
    ) or (req_in.char_filename or "").strip().upper() in ("ALL", "ALL.JSON")

    if is_group_roll:
        if req_in.manual_roll is not None:
            raise HTTPException(
                status_code=422,
                detail="A manual roll applies to a single hero and cannot be used for a group roll request.",
            )
        party_files = camp.get("party") or []
        created_reqs: List[Dict[str, Any]] = []
        for pf in party_files:
            char_doc = await _find_campaign_character(db, name, pf, "")
            target_name = (
                char_doc.get("char_name")
                if char_doc
                else pf.removesuffix(".json").split("_")[0].title()
            )
            target_char_id = char_doc.get("char_id") if char_doc else None
            target_owner_id = char_doc.get("owner_id") if char_doc else None
            req_id = str(uuid.uuid4())
            item_req: Dict[str, Any] = {
                "id": req_id,
                "campaign_name": name,
                "char_filename": pf,
                "char_name": target_name,
                "target_char_id": target_char_id,
                "target_owner_id": target_owner_id,
                "roll_type": req_in.roll_type,
                "stat": req_in.stat,
                "reason": req_in.reason,
                "status": "pending",
                "result": None,
                "is_secret": req_in.is_secret,
                "created_at": now,
            }
            if req_in.is_secret:
                item_req["result"] = _roll_in_secret(char_doc, req_in.roll_type, req_in.stat)
                item_req["status"] = "resolved"
                item_req["rolled_by"] = "dm"
                item_req["resolved_at"] = now
                await db["campaign_roll_requests"].insert_one(item_req.copy())
                await manager.broadcast(
                    name, {"type": "roll_result", "payload": item_req}, dm_only=True
                )
            else:
                cancel_group_filter: Dict[str, Any] = {
                    "campaign_name": name,
                    "char_filename": pf,
                    "status": "pending",
                }
                if target_char_id:
                    cancel_group_filter = {
                        "campaign_name": name,
                        "status": "pending",
                        "$or": [
                            {"target_char_id": target_char_id},
                            {"char_filename": pf},
                        ],
                    }
                await db["campaign_roll_requests"].update_many(
                    cancel_group_filter,
                    {"$set": {"status": "cancelled"}},
                )
                await db["campaign_roll_requests"].insert_one(item_req.copy())
                await _broadcast_roll_event(
                    manager,
                    name,
                    {"type": "roll_request", "payload": item_req},
                    characters=[target_name],
                    user_ids=[target_owner_id] if target_owner_id else None,
                )
            created_reqs.append(item_req)

        if not created_reqs:
            raise HTTPException(
                status_code=400, detail="No active party members found for group roll request."
            )
        return {
            "success": True,
            "message": f"Roll request sent for {len(created_reqs)} party member(s)",
            "request": created_reqs[0],
            "requests": created_reqs,
        }

    char_doc = await _find_campaign_character(
        db, name, req_in.char_filename, req_in.char_name, target_char_id=req_in.target_char_id
    )
    resolved_target_char_id = (
        char_doc.get("char_id") if char_doc else None
    ) or req_in.target_char_id
    resolved_target_owner_id = char_doc.get("owner_id") if char_doc else None
    canonical_target_name = (char_doc.get("char_name") if char_doc else None) or req_in.char_name

    req_id = str(uuid.uuid4())
    new_req = {
        "id": req_id,
        "campaign_name": name,
        "char_filename": req_in.char_filename,
        "char_name": canonical_target_name,
        "target_char_id": resolved_target_char_id,
        "target_owner_id": resolved_target_owner_id,
        "roll_type": req_in.roll_type,
        "stat": req_in.stat,
        "reason": req_in.reason,
        "status": "pending",
        "result": None,
        "is_secret": req_in.is_secret,
        "created_at": now,
    }

    if req_in.manual_roll is not None:
        if req_in.manual_roll < 1 or req_in.manual_roll > 20:
            raise HTTPException(status_code=422, detail="Manual roll must be between 1 and 20")
        modifier = _sheet_modifier(char_doc, req_in.roll_type, req_in.stat) if char_doc else 0
        raw = req_in.manual_roll
        total = raw + modifier
        new_req["result"] = {
            "total": total,
            "expression": f"1d20 ({raw}) {modifier:+d}",
            "raw": raw,
            "rolls": [raw],
            "modifier": modifier,
            "mode": "normal",
            "situational_bonus": 0,
        }
        new_req["status"] = "resolved"
        new_req["rolled_by"] = "dm"
        new_req["resolved_at"] = now

        db_req = new_req.copy()
        await db["campaign_roll_requests"].insert_one(db_req)
        await _broadcast_roll_event(
            manager,
            name,
            {"type": "roll_result", "payload": new_req},
            dm_only=req_in.is_secret,
            characters=None if req_in.is_secret else [canonical_target_name],
            user_ids=(
                None
                if req_in.is_secret or not resolved_target_owner_id
                else [resolved_target_owner_id]
            ),
        )

        return {
            "success": True,
            "message": f"Manual roll recorded for {canonical_target_name}",
            "request": new_req,
        }

    if req_in.is_secret:
        # A secret roll is never asked of the player: it is thrown here, against
        # their sheet, and only the DM is told. Nothing about it reaches the hero's
        # socket, and `/messages` withholds it from them on reconnect too.
        new_req["result"] = _roll_in_secret(char_doc, req_in.roll_type, req_in.stat)
        new_req["status"] = "resolved"
        new_req["rolled_by"] = "dm"
        new_req["resolved_at"] = now

        db_req = new_req.copy()
        await db["campaign_roll_requests"].insert_one(db_req)
        await manager.broadcast(name, {"type": "roll_result", "payload": new_req}, dm_only=True)

        return {
            "success": True,
            "message": f"Secret roll made for {canonical_target_name}",
            "request": new_req,
        }

    cancel_single_filter: Dict[str, Any] = {
        "campaign_name": name,
        "char_filename": req_in.char_filename,
        "status": "pending",
    }
    if resolved_target_char_id:
        cancel_single_filter = {
            "campaign_name": name,
            "status": "pending",
            "$or": [
                {"target_char_id": resolved_target_char_id},
                {"char_filename": req_in.char_filename},
            ],
        }
    await db["campaign_roll_requests"].update_many(
        cancel_single_filter,
        {"$set": {"status": "cancelled"}},
    )

    db_req = new_req.copy()
    await db["campaign_roll_requests"].insert_one(db_req)

    await _broadcast_roll_event(
        manager,
        name,
        {"type": "roll_request", "payload": new_req},
        characters=[canonical_target_name],
        user_ids=[resolved_target_owner_id] if resolved_target_owner_id else None,
    )

    return {
        "success": True,
        "message": f"Roll request sent for {canonical_target_name}",
        "request": new_req,
    }


async def _authorize_roll_request_target(
    db: AsyncIOMotorDatabase,
    campaign_name: str,
    target: dict,
    current_user: dict,
    member: dict,
) -> None:
    if member.get("role") == "dm":
        return

    target_char = await _find_campaign_character(
        db,
        campaign_name,
        target.get("char_filename", ""),
        target.get("char_name", ""),
        target_char_id=target.get("target_char_id"),
    )
    if target_char:
        owner_id = target_char.get("owner_id")
        if owner_id and owner_id == current_user["id"]:
            return
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Not authorized to act on this roll request",
        )

    for cid in _member_character_ids(member):
        if target.get("target_char_id") and target.get("target_char_id") != cid:
            continue
        member_char = await db["characters"].find_one({"char_id": cid})
        if member_char and member_char.get("char_name") == target.get("char_name"):
            owner_id = member_char.get("owner_id")
            if owner_id and owner_id == current_user["id"]:
                return

    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail="Not authorized to act on this roll request",
    )


@router.post("/{name}/roll-request/{request_id}/result", response_model=SuccessResponseSchema)
async def resolve_roll_request(
    name: str,
    request_id: str,
    result_in: RollRequestResultSchema,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    target = await db["campaign_roll_requests"].find_one({"campaign_name": name, "id": request_id})
    if not target:
        raise HTTPException(status_code=404, detail="Roll request not found")

    await _authorize_roll_request_target(db, name, target, current_user, member)

    result = result_in.model_dump()
    resolved_at = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S")

    outcome = await db["campaign_roll_requests"].update_one(
        {"_id": target["_id"], "status": "pending"},
        {
            "$set": {
                "status": "resolved",
                "result": result,
                "resolved_at": resolved_at,
            }
        },
    )
    if outcome.modified_count == 0 and target.get("status") != "pending":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Roll request was already resolved or missed.",
        )

    target["status"] = "resolved"
    target["result"] = result
    target["resolved_at"] = resolved_at
    target.pop("_id", None)

    from server.routers.websocket_router import manager

    target_uid = target.get("target_owner_id")
    await _broadcast_roll_event(
        manager,
        name,
        {"type": "roll_result", "payload": target},
        characters=[target.get("char_name")],
        user_ids=[target_uid] if target_uid else None,
    )

    return {"success": True, "message": "Roll request resolved"}


@router.post("/{name}/roll-request/{request_id}/miss", response_model=SuccessResponseSchema)
async def miss_roll_request(
    name: str,
    request_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    """
    The player was asked to roll and never answered. Without this the request sits
    on the DM's board as "waiting" forever, which is indistinguishable from a player
    who is still thinking about it.

    The update is filtered on `status: "pending"`, so a result that lands in the same
    instant wins and the miss becomes a no-op — a real roll is never overwritten.
    """
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    target = await db["campaign_roll_requests"].find_one({"campaign_name": name, "id": request_id})
    if not target:
        raise HTTPException(status_code=404, detail="Roll request not found")

    await _authorize_roll_request_target(db, name, target, current_user, member)

    missed_at = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S")

    outcome = await db["campaign_roll_requests"].update_one(
        {"_id": target["_id"], "status": "pending"},
        {"$set": {"status": "missed", "missed_at": missed_at}},
    )

    if outcome.modified_count == 0:
        return {"success": True, "message": "Roll request was already answered"}

    target["status"] = "missed"
    target["missed_at"] = missed_at
    target.pop("_id", None)

    from server.routers.websocket_router import manager

    target_uid = target.get("target_owner_id")
    await _broadcast_roll_event(
        manager,
        name,
        {"type": "roll_result", "payload": target},
        characters=[target.get("char_name")],
        user_ids=[target_uid] if target_uid else None,
    )

    return {"success": True, "message": "Roll request marked as missed"}


@router.post("/{name}/rolls", response_model=CampaignRollResponse)
@limiter.limit("60/minute")
async def publish_sheet_roll(
    request: Request,
    name: str,
    payload: SheetRollCreateRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    """Persist and broadcast a player character-sheet roll to the campaign roll log (#197)."""
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    char_doc = None
    member_char_ids = _member_character_ids(member)
    if member.get("role") != "dm":
        if payload.char_id:
            char_doc = await db["characters"].find_one(
                {
                    "char_id": payload.char_id,
                    "owner_id": current_user["id"],
                    "active_campaign": name,
                }
            )
            if not char_doc and payload.char_id in member_char_ids:
                member_char = await db["characters"].find_one({"char_id": payload.char_id})
                if member_char and member_char.get("owner_id") in (None, current_user["id"]):
                    char_doc = member_char
        else:
            char_doc = await db["characters"].find_one(
                {
                    "char_name": {"$regex": f"^{re.escape(payload.char_name)}$", "$options": "i"},
                    "owner_id": current_user["id"],
                    "active_campaign": name,
                }
            )
            if not char_doc:
                for cid in member_char_ids:
                    member_char = await db["characters"].find_one({"char_id": cid})
                    if (
                        member_char
                        and member_char.get("owner_id") in (None, current_user["id"])
                        and (member_char.get("char_name") or "").strip().lower()
                        == payload.char_name.lower()
                    ):
                        char_doc = member_char
                        break

        if not char_doc:
            raise HTTPException(
                status_code=403,
                detail="You can only broadcast rolls for your own character in this campaign.",
            )
    elif payload.char_id:
        char_doc = await db["characters"].find_one(
            {"char_id": payload.char_id, "active_campaign": name}
        )

    now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
    canonical_char_id = (char_doc.get("char_id") if char_doc else None) or payload.char_id
    canonical_char_name = (char_doc.get("char_name") if char_doc else None) or payload.char_name
    edition = (
        payload.dnd_edition
        or (char_doc.get("dnd_edition") if char_doc else None)
        or camp.get("dnd_edition")
    )
    roll_doc: Dict[str, Any] = {
        "id": str(uuid.uuid4()),
        "campaign_name": name,
        "sender_user_id": current_user["id"],
        "sender_username": current_user.get("username"),
        "char_id": canonical_char_id,
        "char_name": canonical_char_name,
        "roll_label": payload.roll_label,
        "roll_type": payload.roll_type,
        "formula": payload.formula,
        "natural_roll": payload.natural_roll,
        "rolls": list(payload.rolls),
        "modifier": payload.modifier,
        "total": payload.total,
        "mode": payload.mode,
        "is_crit": payload.is_crit,
        "is_fumble": payload.is_fumble,
        "visibility": payload.visibility,
        "dnd_edition": edition,
        "created_at": now_iso,
    }

    await db["campaign_roll_logs"].insert_one(roll_doc.copy())

    from server.routers.websocket_router import manager

    await manager.broadcast(
        name,
        {"type": "campaign_roll", "payload": roll_doc},
        dm_only=(payload.visibility == "dm"),
    )

    return {
        "success": True,
        "message": f"Roll recorded for {canonical_char_name}",
        "roll": roll_doc,
    }
