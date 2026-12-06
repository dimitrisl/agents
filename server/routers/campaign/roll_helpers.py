"""Pure roll modifier math, secret rolls, and roll-request target authorization helpers."""

import inspect
import re
import sys
from typing import Any, Dict, List, Optional

from fastapi import HTTPException, status
from motor.motor_asyncio import AsyncIOMotorDatabase

from backend.services.dice_service import roll_dice
from backend.services.stats_service import (
    _parse_dm_controls,
    calculate_skills,
    get_modifier,
    has_jack_of_all_trades,
    has_remarkable_athlete,
)
from server.routers.campaign.shared import _member_character_ids

_DEFAULT_ROLL_DICE = roll_dice


def _get_roll_dice():
    """Resolve `roll_dice`, prioritizing direct `roll_helpers` patches over `rolls` and facade patches."""
    if roll_dice is not _DEFAULT_ROLL_DICE:
        return roll_dice
    for mod_name in ("server.routers.campaign.rolls", "server.routers.campaign_router"):
        mod = sys.modules.get(mod_name)
        if mod is not None:
            patched = getattr(mod, "roll_dice", _DEFAULT_ROLL_DICE)
            if patched is not _DEFAULT_ROLL_DICE:
                return patched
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
