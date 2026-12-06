"""Core character forge constants, stat/priority helpers, saving-throw seeding, and AI patch resolvers."""

import functools
import logging
import re
import sys
from typing import Any

from backend.core.ai_client import generate_ai_json, generate_ai_response
from backend.repositories.rules_repository import RulesRepository

_DEFAULT_GENERATE_AI_JSON = generate_ai_json
_DEFAULT_GENERATE_AI_RESPONSE = generate_ai_response


def resolve_generate_ai_json(local_fn):
    """Resolve `generate_ai_json`, prioritizing direct submodule patches, then facade, then `core`."""
    if local_fn is not _DEFAULT_GENERATE_AI_JSON:
        return local_fn
    facade = sys.modules.get("backend.services.forge_service")
    if facade is not None:
        facade_obj = getattr(facade, "generate_ai_json", _DEFAULT_GENERATE_AI_JSON)
        if facade_obj is not _DEFAULT_GENERATE_AI_JSON:
            return facade_obj
    if generate_ai_json is not _DEFAULT_GENERATE_AI_JSON:
        return generate_ai_json
    return local_fn


def resolve_generate_ai_response(local_fn):
    """Resolve `generate_ai_response`, prioritizing direct submodule patches, then facade, then `core`."""
    if local_fn is not _DEFAULT_GENERATE_AI_RESPONSE:
        return local_fn
    facade = sys.modules.get("backend.services.forge_service")
    if facade is not None:
        facade_obj = getattr(facade, "generate_ai_response", _DEFAULT_GENERATE_AI_RESPONSE)
        if facade_obj is not _DEFAULT_GENERATE_AI_RESPONSE:
            return facade_obj
    if generate_ai_response is not _DEFAULT_GENERATE_AI_RESPONSE:
        return generate_ai_response
    return local_fn


logger = logging.getLogger("DnDAssistant.ForgeService")


_STANDARD_ARRAY = [15, 14, 13, 12, 10, 8]


_STAT_KEYS = ("STR", "DEX", "CON", "INT", "WIS", "CHA")


_POINT_BUY_COSTS = {8: 0, 9: 1, 10: 2, 11: 3, 12: 4, 13: 5, 14: 7, 15: 9}


_CLASS_STAT_PRIORITY: dict[str, tuple[str, ...]] = {
    "barbarian": ("STR", "CON", "DEX", "WIS", "CHA", "INT"),
    "bard": ("CHA", "DEX", "CON", "WIS", "INT", "STR"),
    "cleric": ("WIS", "CON", "STR", "DEX", "CHA", "INT"),
    "druid": ("WIS", "CON", "DEX", "INT", "CHA", "STR"),
    "fighter": ("STR", "CON", "DEX", "WIS", "CHA", "INT"),
    "monk": ("DEX", "WIS", "CON", "STR", "INT", "CHA"),
    "paladin": ("STR", "CHA", "CON", "WIS", "DEX", "INT"),
    "ranger": ("DEX", "WIS", "CON", "INT", "STR", "CHA"),
    "rogue": ("DEX", "CON", "INT", "WIS", "CHA", "STR"),
    "sorcerer": ("CHA", "CON", "DEX", "WIS", "INT", "STR"),
    "warlock": ("CHA", "CON", "DEX", "WIS", "INT", "STR"),
    "wizard": ("INT", "CON", "DEX", "WIS", "CHA", "STR"),
    "artificer": ("INT", "CON", "DEX", "WIS", "CHA", "STR"),
}


@functools.lru_cache(maxsize=1)
def _get_rules_repo():
    return RulesRepository()


def _get_class_stat_priority(char_class: str, repo: RulesRepository, edition: str) -> list[str]:
    """Return ordered 6 ability keys tailored to the class's primary abilities."""
    c_low = (char_class or "").strip().lower()
    if c_low in _CLASS_STAT_PRIORITY:
        return list(_CLASS_STAT_PRIORITY[c_low])

    prog = repo.get_class_progression(char_class, edition)
    order: list[str] = []
    if prog:
        for ab in prog.get("primary_ability") or []:
            key = str(ab).strip().upper()[:3]
            if key in _STAT_KEYS and key not in order:
                order.append(key)
    for fallback_key in ("CON", "DEX", "WIS", "STR", "INT", "CHA"):
        if fallback_key not in order:
            order.append(fallback_key)
    return order


def _coerce_stats_dict(raw_stats: Any) -> dict[str, int] | None:
    """Coerce an arbitrary LLM stats dict into 6 integer ability scores, or None if unusable."""
    if not isinstance(raw_stats, dict):
        return None
    alias_map = {
        "STRENGTH": "STR",
        "DEXTERITY": "DEX",
        "CONSTITUTION": "CON",
        "INTELLIGENCE": "INT",
        "WISDOM": "WIS",
        "CHARISMA": "CHA",
    }
    parsed: dict[str, int] = {}
    for k, v in raw_stats.items():
        key = alias_map.get(str(k).strip().upper(), str(k).strip().upper())
        if key not in _STAT_KEYS:
            continue
        try:
            parsed[key] = int(v)
        except (TypeError, ValueError):
            continue
    return parsed if parsed else None


def _is_valid_point_buy(stats: dict[str, int]) -> bool:
    if len(stats) != 6 or any(k not in stats for k in _STAT_KEYS):
        return False
    total = 0
    for k in _STAT_KEYS:
        val = stats[k]
        if val not in _POINT_BUY_COSTS:
            return False
        total += _POINT_BUY_COSTS[val]
    return total == 27


def _assign_array_by_priority(
    scores: list[int],
    raw_stats: dict[str, int] | None,
    priority_order: list[str],
) -> dict[str, int]:
    """Distribute sorted scores using LLM preference rank where valid, else class priority."""
    sorted_scores = sorted((int(x) for x in scores), reverse=True)
    rank_index = {stat: idx for idx, stat in enumerate(priority_order)}
    if raw_stats and len(raw_stats) == 6:
        ordered_stats = sorted(
            _STAT_KEYS,
            key=lambda s: (-raw_stats.get(s, 0), rank_index.get(s, 99)),
        )
    else:
        ordered_stats = priority_order
    return {stat: sorted_scores[idx] for idx, stat in enumerate(ordered_stats)}


_SAVE_ALIAS_MAP: dict[str, str] = {
    "STRENGTH": "STR",
    "DEXTERITY": "DEX",
    "CONSTITUTION": "CON",
    "INTELLIGENCE": "INT",
    "WISDOM": "WIS",
    "CHARISMA": "CHA",
}


_FULL_HALF_PACT_CASTERS = frozenset(
    {
        "bard",
        "cleric",
        "druid",
        "paladin",
        "ranger",
        "sorcerer",
        "warlock",
        "wizard",
        "artificer",
    }
)


_SPELL_SWAP_CASTERS = frozenset({"bard", "ranger", "sorcerer", "warlock"})


def _norm_spell_key(name: Any) -> str:
    return str(name or "").strip().lower().replace("\u2019", "'").replace("\u2018", "'")


def _extract_resilient_stat(feat_label: str) -> str | None:
    """Parse explicit stat from e.g. 'Resilient (WIS)' or 'Resilient (Wisdom)'."""
    m = re.search(
        r"\(\s*(STR(?:ENGTH)?|DEX(?:TERITY)?|CON(?:STITUTION)?|INT(?:ELLIGENCE)?|WIS(?:DOM)?|CHA(?:RISMA)?)\s*\)",
        str(feat_label or ""),
        re.I,
    )
    if not m:
        return None
    tok = m.group(1).strip().upper()
    return _SAVE_ALIAS_MAP.get(tok, tok[:3])


def _seed_class_saving_throws(
    raw_saves: list | None,
    char_class: str,
    repo: RulesRepository,
    edition: str,
) -> list[str]:
    """Normalize existing saving throws, seeding base class saves from RulesRepository when empty."""
    source = raw_saves
    if not source and char_class:
        c_prog = repo.get_class_progression(char_class, edition) or {}
        source = (c_prog.get("starting_proficiencies") or {}).get("saving_throws") or []
    out: list[str] = []
    for s in source or []:
        up = str(s or "").strip().upper()
        if not up:
            continue
        code = _SAVE_ALIAS_MAP.get(up, up[:3])
        if code in _STAT_KEYS and code not in out:
            out.append(code)
    return out
