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


def _get_class_stat_priority(
    char_class: str,
    repo: RulesRepository,
    edition: str,
    *,
    subclass: str | None = None,
    features_traits: list | None = None,
) -> list[str]:
    """Return ordered 6 ability keys tailored to the class, subclass, and combat style."""
    c_low = (char_class or "").strip().lower()
    sub_low = (subclass or "").strip().lower()
    has_archery = any(
        "archery" in str((f.get("name") if isinstance(f, dict) else f) or "").lower()
        for f in (features_traits or [])
    )

    if c_low == "fighter":
        if "arcane archer" in sub_low:
            return ["DEX", "INT", "CON", "WIS", "STR", "CHA"]
        if "eldritch knight" in sub_low or "psi warrior" in sub_low:
            if has_archery:
                return ["DEX", "INT", "CON", "WIS", "STR", "CHA"]
            return ["STR", "CON", "INT", "DEX", "WIS", "CHA"]
        if has_archery:
            return ["DEX", "CON", "WIS", "STR", "INT", "CHA"]
    elif c_low == "rogue":
        if "arcane trickster" in sub_low:
            return ["DEX", "INT", "CON", "WIS", "CHA", "STR"]
        if "swashbuckler" in sub_low:
            return ["DEX", "CHA", "CON", "WIS", "INT", "STR"]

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


def collect_eligible_feats_for_character(
    rules_repo: RulesRepository,
    char_data: dict,
    char_class: str,
    subclass_name: str | None,
    target_class_level: int,
    target_total_level: int,
    edition: str,
    owned_non_repeatable: set[str] | None = None,
) -> tuple[list[str], dict[str, dict[str, Any]], list[dict[str, Any]]]:
    """Filter official edition feats against prerequisites, proficiencies, spellcasting, and owned non-repeatable feats."""
    from backend.services.forge.spell_swaps import resolve_spell_list_class
    from backend.services.validation_service import (
        build_feat_lookup,
        get_character_armor_proficiencies,
        get_character_weapon_proficiencies,
        get_owned_non_repeatable_feats,
        is_feat_repeatable,
    )

    is_2024 = "2024" in str(edition)
    if owned_non_repeatable is None:
        feat_lookup = build_feat_lookup(edition)
        owned_non_repeatable = get_owned_non_repeatable_feats(
            char_data, edition=edition, feat_lookup=feat_lookup
        )

    spell_list_class = resolve_spell_list_class(char_class, subclass_name)
    char_race = str(char_data.get("race") or "").lower()
    char_stats = char_data.get("stats") or {}
    target_class_prog = rules_repo.get_class_progression(char_class, edition)
    char_armor_profs = get_character_armor_proficiencies(char_data, target_class_prog)
    char_weapon_profs = get_character_weapon_proficiencies(char_data, target_class_prog)
    has_spellcasting = bool(
        spell_list_class
        and (spell_list_class not in ("paladin", "ranger") or is_2024 or target_class_level >= 2)
    ) or any(
        k in str(f.get("name") if isinstance(f, dict) else f).lower()
        for f in (char_data.get("features_traits") or [])
        for k in ("spellcasting", "pact magic", "magic initiate", "ritual caster")
    )

    def _meets_stat_reqs(stat_reqs: dict) -> bool:
        for rk, req_val in (stat_reqs or {}).items():
            rk_up = str(rk).strip().upper()
            try:
                needed = int(req_val)
            except (TypeError, ValueError):
                continue
            if "_OR_" in rk_up:
                options_ab = [p.strip()[:3] for p in rk_up.split("_OR_") if p.strip()]
                if not any(int(char_stats.get(ab, 10) or 10) >= needed for ab in options_ab):
                    return False
            elif rk_up[:3] in _STAT_KEYS:
                if int(char_stats.get(rk_up[:3], 10) or 10) < needed:
                    return False
        return True

    def _meets_other_req(req_str: str) -> bool:
        r_low = str(req_str or "").strip().lower()
        if not r_low:
            return True
        if "strength 13+" in r_low and int(char_stats.get("STR", 10) or 10) < 13:
            return False
        if r_low == "spellcasting":
            return has_spellcasting
        if "proficiency with light armor" in r_low or "light armor proficiency" in r_low:
            return "light armor" in char_armor_profs or "all armor" in char_armor_profs
        if "proficiency with medium armor" in r_low or "medium armor proficiency" in r_low:
            return "medium armor" in char_armor_profs or "all armor" in char_armor_profs
        if "proficiency with heavy armor" in r_low or "heavy armor proficiency" in r_low:
            return "heavy armor" in char_armor_profs or "all armor" in char_armor_profs
        if "proficiency with shields" in r_low or "shield proficiency" in r_low:
            return "shields" in char_armor_profs or "all armor" in char_armor_profs
        if "proficiency with martial weapons" in r_low or "martial weapon" in r_low:
            return "martial weapons" in char_weapon_profs
        if r_low == "elf":
            return (
                bool(re.search(r"\b(?:elf|high elf|wood elf|dark elf|drow)\b", char_race))
                and "half-elf" not in char_race
            )
        if r_low == "half-elf":
            return "half-elf" in char_race
        if r_low == "human":
            return bool(re.search(r"\bhuman\b", char_race)) and "half" not in char_race
        return bool(re.search(rf"\b{re.escape(r_low)}\b", char_race)) or (r_low in char_race)

    allowed_feats: list[str] = []
    feat_metadata: dict[str, dict[str, Any]] = {}
    eligible_entries: list[dict[str, Any]] = []
    for f in rules_repo.get_all_feats(edition):
        f_name = str(f.get("name") or "").strip()
        f_low = f_name.lower()
        if not f_name or f_low == "ability score improvement":
            continue
        if not is_feat_repeatable(f, f_low) and f_low in owned_non_repeatable:
            continue
        prereqs = f.get("prerequisites") or {}
        try:
            min_req_level = int(prereqs.get("min_level") or 0)
        except (TypeError, ValueError):
            min_req_level = 0
        if min_req_level > target_total_level:
            continue
        if not _meets_stat_reqs(prereqs.get("stat_requirements") or {}):
            continue
        reqs = prereqs.get("other", [])
        if not reqs or any(_meets_other_req(r) for r in reqs):
            allowed_feats.append(f_name)
            eligible_entries.append(f)
            stat_opts = [
                str(opt).strip().upper()[:3]
                for opt in (f.get("stat_choice_options") or [])
                if str(opt).strip()
            ]
            stat_bonus = {
                str(k).upper()[:3]: int(v) for k, v in (f.get("stat_bonus") or {}).items() if v
            }
            feat_metadata[f_name] = {
                "has_stat_choice": bool(f.get("has_stat_choice")),
                "stat_choice_options": stat_opts,
                "stat_bonus": stat_bonus,
                "hp_bonus_per_level": int(f.get("hp_bonus_per_level") or 0),
                "flat_hp_bonus": int(f.get("flat_hp_bonus") or 0),
                "category": str(f.get("category") or ""),
            }
    return allowed_feats, feat_metadata, eligible_entries


def sanitize_player_goal(raw_goal: str | None) -> str:
    """Normalize and bound player recommendation focus text."""
    return " ".join(str(raw_goal or "").split())[:300]


def format_campaign_context(campaign_context: dict | None) -> str:
    """Render spoiler-free campaign tone, ally roster, and revealed quests for prompts."""
    if not isinstance(campaign_context, dict) or not campaign_context:
        return "Solo / No active campaign context"
    parts: list[str] = []
    if campaign_context.get("vibe_preset"):
        parts.append(f"Tone: {campaign_context['vibe_preset']}")
    if campaign_context.get("party_composition"):
        parts.append(
            "Party Allies: " + ", ".join(str(r) for r in campaign_context["party_composition"][:10])
        )
    if campaign_context.get("revealed_quests"):
        parts.append(
            "Active Quests: " + "; ".join(str(q) for q in campaign_context["revealed_quests"][:6])
        )
    return " | ".join(parts) if parts else "Active campaign (no extra public details)"


def collect_known_spells_for_character(char_data: dict) -> tuple[list[str], set[str]]:
    """Collect deduplicated known, prepared, and always-prepared spell names plus normalized keys."""
    known: list[str] = []
    seen: set[str] = set()

    def _add(raw_name: Any) -> None:
        name = str(raw_name or "").strip()
        key = _norm_spell_key(name)
        if name and key and key not in seen:
            seen.add(key)
            known.append(name)

    sp_dict = char_data.get("spells") or {}
    if isinstance(sp_dict, dict):
        for lvl_list in sp_dict.values():
            if isinstance(lvl_list, list):
                for s in lvl_list:
                    _add(s.get("name") if isinstance(s, dict) else s)
    elif isinstance(sp_dict, list):
        for s in sp_dict:
            _add(s.get("name") if isinstance(s, dict) else s)

    for key in ("prepared_spells", "always_prepared_spells"):
        for s in char_data.get(key) or []:
            _add(s.get("name") if isinstance(s, dict) else s)

    return known, seen


def build_character_optimization_profile(
    char_data: dict,
    target_class: str,
    target_class_level: int,
    target_total_level: int,
    current_subclass: str | None,
    edition: str,
    repo: Any,
    max_spell_level: int,
    spell_list_class: str | None = None,
    player_goal: str | None = None,
    campaign_context: dict | None = None,
) -> dict[str, Any]:
    """Assemble mechanical, inventory, roleplay, and rule-grounded context for a character."""
    from backend.services.validation_service import (
        build_feat_lookup,
        get_owned_non_repeatable_feats,
    )

    classes = char_data.get("classes") or []
    if classes:
        class_summary = " / ".join(
            f"{cls.get('class_name', 'Unknown')} {cls.get('level', 1)}"
            + (f" ({cls['subclass']})" if cls.get("subclass") else "")
            for cls in classes
        )
    else:
        sub = char_data.get("subclass")
        class_summary = (
            f"{char_data.get('char_class', target_class)} {char_data.get('char_level', 1)}"
            + (f" ({sub})" if sub else "")
        )

    stats = char_data.get("stats") or {}
    odd_stats: list[str] = []
    odd_stat_codes: list[str] = []
    weak_saves: list[str] = []
    proficient_saves = set(
        _seed_class_saving_throws(
            char_data.get("saving_throws"),
            char_data.get("char_class") or target_class,
            repo,
            edition,
        )
    )
    for stat_code in _STAT_KEYS:
        val = int(stats.get(stat_code, 10) or 10)
        if val < 20 and val % 2 == 1:
            odd_stats.append(f"{stat_code} {val} (+1 reaches {val + 1})")
            odd_stat_codes.append(stat_code)
        mod = (val - 10) // 2
        if stat_code not in proficient_saves:
            weak_saves.append(f"{stat_code} ({mod:+d})")

    saving_throws_summary = (
        f"Proficient: {', '.join(sorted(proficient_saves)) or 'None'} | "
        f"Non-proficient: {', '.join(weak_saves[:4]) or 'None'}"
    )
    skill_profs = [str(s) for s in (char_data.get("skill_proficiencies") or []) if s]
    skill_exps = [str(s) for s in (char_data.get("skill_expertise") or []) if s]
    skills_summary = (
        f"Proficient: {', '.join(skill_profs[:10]) or 'None'} | "
        f"Expertise: {', '.join(skill_exps[:6]) or 'None'}"
    )
    resistances = [str(x) for x in (char_data.get("damage_resistances") or []) if x]
    immunities = [str(x) for x in (char_data.get("damage_immunities") or []) if x]
    senses = [str(x) for x in (char_data.get("senses") or []) if x]
    defenses_senses = (
        f"Resistances: {', '.join(resistances) or 'None'} | "
        f"Immunities: {', '.join(immunities) or 'None'} | "
        f"Senses: {', '.join(senses) or 'Normal'}"
    )

    weapons_list: list[str] = []
    has_ranged_weapon = False
    has_heavy_or_two_handed = False
    for w in char_data.get("weapons") or []:
        if not isinstance(w, dict):
            continue
        w_name = str(w.get("name") or "Weapon")
        dmg = w.get("damage") or f"{w.get('damage_dice', '')} {w.get('damage_bonus', '')}".strip()
        rng = w.get("range")
        props = str(w.get("properties") or "")
        extra = [
            p
            for p in (
                f"Dmg: {dmg}" if dmg else "",
                f"Range: {rng}" if rng and rng != "Melee" else "",
                props,
            )
            if p
        ]
        low_combo = f"{w_name} {props} {rng or ''}".lower()
        if (rng and rng != "Melee") or any(
            k in low_combo for k in ("bow", "crossbow", "sling", "dart", "ranged", "thrown")
        ):
            has_ranged_weapon = True
        if any(
            k in low_combo
            for k in (
                "heavy",
                "two-handed",
                "greatsword",
                "greataxe",
                "maul",
                "halberd",
                "glaive",
                "pike",
            )
        ):
            has_heavy_or_two_handed = True
        weapons_list.append(f"{w_name} ({', '.join(extra)})" if extra else w_name)

    masteries = [str(m) for m in (char_data.get("weapon_masteries") or []) if m]
    eq_parts: list[str] = []
    for eq in (char_data.get("equipment") or [])[:25]:
        if isinstance(eq, dict) and eq.get("name"):
            tags = [t for t, k in (("Equipped", "equipped"), ("Attuned", "attuned")) if eq.get(k)]
            eq_parts.append(f"{eq['name']} [{'/'.join(tags)}]" if tags else str(eq["name"]))
        elif isinstance(eq, str) and eq.strip():
            eq_parts.append(eq.strip())

    all_features = [
        f["name"]
        for f in (char_data.get("features_traits") or [])
        if isinstance(f, dict) and f.get("name")
    ]
    style_kws = (
        "fighting style",
        "archery",
        "dueling",
        "defense",
        "great weapon",
        "two-weapon",
        "thrown",
    )
    fighting_styles = [f for f in all_features if any(s in f.lower() for s in style_kws)]

    feat_lookup = build_feat_lookup(edition)
    owned_non_repeatable = get_owned_non_repeatable_feats(
        char_data, edition=edition, feat_lookup=feat_lookup
    )
    known_spells, known_spell_keys = collect_known_spells_for_character(char_data)

    legal_spell_labels: list[str] = []
    if max_spell_level > 0 and spell_list_class:
        cands = [
            s
            for s in repo.get_all_spells(edition)
            if spell_list_class.lower() in [str(c).lower() for c in (s.get("classes") or [])]
            and _norm_spell_key(s.get("name")) not in known_spell_keys
            and 0 < int(s.get("level", 0) or 0) <= max_spell_level
        ]
        cands.sort(key=lambda s: (-int(s.get("level", 0) or 0), str(s.get("name") or "")))
        legal_spell_labels = [
            f"{s['name']} (L{s.get('level', 1)}, {s.get('school', 'Magic')})" for s in cands[:36]
        ]

    eligible_feats, _, eligible_feat_entries = collect_eligible_feats_for_character(
        rules_repo=repo,
        char_data=char_data,
        char_class=target_class,
        subclass_name=current_subclass,
        target_class_level=target_class_level,
        target_total_level=target_total_level,
        edition=edition,
        owned_non_repeatable=owned_non_repeatable,
    )
    odd_set = set(odd_stat_codes)
    core_tactical_feats = {
        "alert",
        "crossbow expert",
        "dual wielder",
        "elemental adept",
        "fey touched",
        "great weapon master",
        "heavy armor master",
        "lucky",
        "mage slayer",
        "magic initiate",
        "mobile",
        "observant",
        "polearm master",
        "resilient",
        "sentinel",
        "shadow touched",
        "sharpshooter",
        "skill expert",
        "speedy",
        "telekinetic",
        "tough",
        "war caster",
    }
    prioritized_feats: list[tuple[int, str, str]] = []
    half_feat_matches: list[str] = []
    for f_entry in eligible_feat_entries:
        f_name = str(f_entry.get("name") or "").strip()
        if not f_name:
            continue
        f_low = f_name.lower()
        base_low = f_low.split("(")[0].strip()
        stat_opts = {
            str(o).strip().upper()[:3] for o in (f_entry.get("stat_choice_options") or []) if o
        }
        stat_bonus = {
            str(k).strip().upper()[:3] for k, v in (f_entry.get("stat_bonus") or {}).items() if v
        }
        matching_odds = sorted((stat_opts | stat_bonus) & odd_set)
        if matching_odds:
            half_feat_matches.append(f_name)
            label = f"{f_name} (+1 {'/'.join(matching_odds)})"
            bucket = 0
        elif f_low in core_tactical_feats or base_low in core_tactical_feats:
            label = f_name
            bucket = 1
        elif "dragonmark" in f_low or f_low.startswith("mark of "):
            label = f_name
            bucket = 3
        else:
            label = f_name
            bucket = 2
        prioritized_feats.append((bucket, f_low, label))

    prioritized_feats.sort(key=lambda item: (item[0], item[1]))
    annotated_feats = [label for _, _, label in prioritized_feats]

    companions = [
        f"{c['name']} (Sidekick: {str(c.get('sidekick_class') or 'warrior').title()} Lv {c.get('sidekick_level') or 1})"
        if c.get("kind") == "sidekick"
        else f"{c['name']} ({c.get('kind') or c.get('companion_type') or 'Companion'})"
        for c in (char_data.get("companions") or [])
        if isinstance(c, dict) and c.get("name") and c.get("is_active", True)
    ]
    ws = char_data.get("wild_shape") or {}
    if isinstance(ws, dict) and (ws.get("active") or ws.get("is_active")) and ws.get("beast_name"):
        companions.append(f"Wild Shape active: {ws['beast_name']}")

    return {
        "class_summary": class_summary,
        "odd_stats": ", ".join(odd_stats) or "None",
        "odd_stat_codes": odd_stat_codes,
        "proficient_saves": proficient_saves,
        "saving_throws_summary": saving_throws_summary,
        "skills_summary": skills_summary,
        "defenses_senses": defenses_senses,
        "weapons_list": weapons_list,
        "weapons_str": "; ".join(weapons_list) or "None specified",
        "has_ranged_weapon": has_ranged_weapon,
        "has_heavy_or_two_handed": has_heavy_or_two_handed,
        "weapon_masteries_str": ", ".join(masteries) or "None",
        "equipment_str": ", ".join(eq_parts) or "Standard gear",
        "features_str": ", ".join(all_features) or "None",
        "fighting_styles_str": ", ".join(fighting_styles) or "None",
        "owned_non_repeatable": owned_non_repeatable,
        "owned_feats_str": ", ".join(sorted({f.title() for f in owned_non_repeatable})) or "None",
        "known_spells": known_spells,
        "known_spell_keys": known_spell_keys,
        "known_spells_str": ", ".join(known_spells) or "None",
        "eligible_feats": eligible_feats,
        "eligible_feats_str": ", ".join(annotated_feats[:55]) or "ASI Only",
        "half_feat_matches": half_feat_matches,
        "legal_spell_candidates_str": ", ".join(legal_spell_labels) or "None unlocked",
        "companions_summary": ", ".join(companions) or "None",
        "personality_traits": sanitize_player_goal(char_data.get("personality_traits")) or "None",
        "ideals": sanitize_player_goal(char_data.get("ideals")) or "None",
        "bonds": sanitize_player_goal(char_data.get("bonds")) or "None",
        "flaws": sanitize_player_goal(char_data.get("flaws")) or "None",
        "backstory": " ".join(str(char_data.get("backstory") or "").split())[:500]
        or "None provided",
        "playstyle_guide": " ".join(str(char_data.get("playstyle_guide") or "").split())[:300]
        or "None",
        "player_goal": sanitize_player_goal(player_goal)
        or "Balanced optimization matching current sheet",
        "campaign_context_str": format_campaign_context(campaign_context),
    }


_STAT_WORD_MAP: dict[str, str] = {
    "str": "STR",
    "strength": "STR",
    "dex": "DEX",
    "dexterity": "DEX",
    "con": "CON",
    "constitution": "CON",
    "int": "INT",
    "intelligence": "INT",
    "wis": "WIS",
    "wisdom": "WIS",
    "cha": "CHA",
    "charisma": "CHA",
}


_MANUAL_ASI_RE = re.compile(
    r"(?:\+\s*([12])\s*(strength|dexterity|constitution|intelligence|wisdom|charisma|str|dex|con|int|wis|cha)\b"
    r"|\b(strength|dexterity|constitution|intelligence|wisdom|charisma|str|dex|con|int|wis|cha)\s*\+\s*([12]))",
    flags=re.IGNORECASE,
)


def parse_manual_asi_choice(
    f_clean: str, feats_by_low: dict[str, dict] | None = None
) -> tuple[bool, list, dict | None]:
    """Classify a chosen feat/ASI entry and return (is_asi, asi_matches, feat_meta)."""
    asi_matches = list(_MANUAL_ASI_RE.finditer(f_clean))
    f_base = re.sub(r"\s*\([^)]*\)\s*$", "", f_clean).strip()
    lookup = feats_by_low or {}
    f_data = lookup.get(f_clean.lower()) or lookup.get(f_base.lower())
    is_asi = f_base.lower() in ("ability score improvement", "asi") or (
        bool(asi_matches) and f_data is None
    )
    return is_asi, asi_matches, f_data


def apply_manual_asi_choice(
    f_clean: str,
    asi_matches: list,
    cur_stats: dict,
    priority_order: list[str],
    adv_lvl: int,
) -> dict | None:
    """Apply up to +2 ability score improvement (cap 20) from an explicit or bare ASI string.

    Returns None when all targeted ability scores are already at or above the 20 cap so callers
    do not record phantom zero-delta ASI advancements.
    """
    budget = 2
    applied_parts: list[str] = []
    if asi_matches:
        for m in asi_matches:
            if budget <= 0:
                break
            amt = min(int(m.group(1) or m.group(4)), budget)
            code = _STAT_WORD_MAP[(m.group(2) or m.group(3)).lower()]
            cur_v = int(cur_stats.get(code, 10) or 10)
            new_v = max(cur_v, min(20, cur_v + amt))
            actual_delta = new_v - cur_v
            if actual_delta <= 0:
                continue
            cur_stats[code] = new_v
            budget -= actual_delta
            applied_parts.append(f"+{actual_delta} {code}")
    else:
        for code in list(priority_order) + [s for s in _STAT_KEYS if s not in priority_order]:
            if budget <= 0:
                break
            cur_v = int(cur_stats.get(code, 10) or 10)
            step = min(budget, max(0, 20 - cur_v))
            if step <= 0:
                continue
            cur_stats[code] = cur_v + step
            budget -= step
            applied_parts.append(f"+{step} {code}")
    if not applied_parts:
        return None
    label = ", ".join(applied_parts)
    return {
        "level": adv_lvl,
        "type": "ASI",
        "name": label,
        "description": f"Ability Score Improvement ({label}).",
    }
