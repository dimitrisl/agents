"""Deterministic & AI-assisted personalized level-up build recommendations with TTL cache."""

import copy
import hashlib
import json
import threading
import time
from collections import OrderedDict
from typing import Any

from backend.core.constants import EDITION_2014
from backend.core.prompts import LEVEL_UP_BUILD_RECOMMENDATIONS_PROMPT
from backend.services.forge.core import (
    _get_rules_repo,
    _norm_spell_key,
    build_character_optimization_profile,
    generate_ai_json,
    logger,
    resolve_generate_ai_json,
    sanitize_player_goal,
)
from backend.services.forge.spell_swaps import resolve_spell_list_class
from backend.services.forge.subclasses import (
    _generate_dynamic_future_milestones,
    _has_asi,
    _needs_subclass,
)
from backend.services.stats_service import calculate_max_spell_slots

_PRIMARY_STATS: dict[str, str] = {
    "Barbarian": "STR",
    "Bard": "CHA",
    "Cleric": "WIS",
    "Druid": "WIS",
    "Fighter": "STR",
    "Monk": "DEX",
    "Paladin": "STR",
    "Ranger": "DEX",
    "Rogue": "DEX",
    "Sorcerer": "CHA",
    "Warlock": "CHA",
    "Wizard": "INT",
    "Artificer": "INT",
}

_RECOMMENDATION_CACHE_MAX = 128
_RECOMMENDATION_CACHE_TTL_SEC = 1800.0
_RECOMMENDATION_CACHE: "OrderedDict[str, tuple[float, dict[str, Any]]]" = OrderedDict()
_RECOMMENDATION_CACHE_LOCK = threading.Lock()


_ASI_MILESTONES_BY_CLASS: dict[str, list[int]] = {
    "fighter": [4, 6, 8, 12, 14, 16, 19],
    "rogue": [4, 8, 10, 12, 16, 19],
}
_DEFAULT_ASI_MILESTONES = [4, 8, 12, 16, 19]

_ROLE_FALLBACK_SPELLS: dict[str, dict[str, list[str]]] = {
    "offensive": {
        "Wizard": ["Fireball", "Scorching Ray", "Magic Missile"],
        "Sorcerer": ["Fireball", "Chaos Bolt", "Lightning Bolt"],
        "Warlock": ["Hunger of Hadar", "Hellish Rebuke", "Hex"],
        "Cleric": ["Spiritual Weapon", "Spirit Guardians", "Guiding Bolt"],
        "Druid": ["Moonbeam", "Call Lightning", "Produce Flame"],
        "Bard": ["Dissonant Whispers", "Shatter", "Vicious Mockery"],
        "Paladin": ["Thunderous Smite", "Wrathful Smite", "Destructive Wave"],
        "Ranger": ["Lightning Arrow", "Hunter's Mark", "Zephyr Strike"],
        "Artificer": ["Catapult", "Shocking Grasp", "Heat Metal"],
    },
    "defensive": {
        "Wizard": ["Shield", "Mirror Image", "Misty Step", "Absorb Elements"],
        "Sorcerer": ["Shield", "Misty Step", "Mirror Image", "Absorb Elements"],
        "Warlock": ["Armor of Agathys", "Misty Step", "Darkness"],
        "Cleric": ["Aid", "Shield of Faith", "Sanctuary", "Lesser Restoration"],
        "Druid": ["Barkskin", "Pass without Trace", "Goodberry", "Healing Word"],
        "Bard": ["Healing Word", "Invisibility", "Lesser Restoration"],
        "Paladin": ["Aid", "Cure Wounds", "Lesser Restoration"],
        "Ranger": ["Protection from Energy", "Pass without Trace", "Absorb Elements"],
        "Artificer": ["Shield", "Aid", "Absorb Elements"],
    },
    "utility": {
        "Wizard": ["Counterspell", "Fly", "Detect Magic", "Find Familiar"],
        "Sorcerer": ["Counterspell", "Haste", "Polymorph", "Fly"],
        "Warlock": ["Hypnotic Pattern", "Fly", "Counterspell", "Dimension Door"],
        "Cleric": ["Bless", "Revivify", "Dispel Magic", "Guidance"],
        "Druid": ["Entangle", "Spike Growth", "Plant Growth", "Faerie Fire"],
        "Bard": ["Hypnotic Pattern", "Faerie Fire", "Suggestion", "Hold Person"],
        "Paladin": ["Bless", "Find Steed", "Crusader's Mantle"],
        "Ranger": ["Plant Growth", "Wind Wall", "Silence"],
        "Artificer": ["Web", "Haste", "Revivify", "Mending"],
    },
}


def _next_asi_level(target_class: str, target_class_level: int) -> int:
    milestones = _ASI_MILESTONES_BY_CLASS.get((target_class or "").lower(), _DEFAULT_ASI_MILESTONES)
    return next((m for m in milestones if m > target_class_level), 19)


def clear_recommendation_cache() -> None:
    """Clear all cached AI level-up recommendations (used in tests and explicit resets)."""
    with _RECOMMENDATION_CACHE_LOCK:
        _RECOMMENDATION_CACHE.clear()


def _build_cache_key(
    cache_owner_id: str | None,
    char_data: dict,
    profile: dict[str, Any],
    target_class: str,
    target_class_level: int,
    target_total_level: int,
    edition: str,
    player_goal: str | None,
    campaign_context: dict | None,
) -> str:
    """Create a deterministic cache digest scoped to user, hero build state, target class/level, goal, and campaign."""
    fingerprint = {
        "owner": cache_owner_id or "",
        "char_id": char_data.get("char_id") or char_data.get("char_name") or "",
        "version": char_data.get("version"),
        "edition": edition,
        "race": char_data.get("race") or "",
        "background": char_data.get("background") or "",
        "target_class": target_class,
        "target_class_level": target_class_level,
        "target_total_level": target_total_level,
        "class_summary": profile["class_summary"],
        "stats": char_data.get("stats") or {},
        "saves": sorted(profile["proficient_saves"]),
        "skills": profile["skills_summary"],
        "weapons": profile["weapons_str"],
        "masteries": profile["weapon_masteries_str"],
        "equipment": profile["equipment_str"],
        "features": profile["features_str"],
        "companions": profile["companions_summary"],
        "owned_feats": sorted(profile["owned_non_repeatable"]),
        "known_spells": sorted(profile["known_spell_keys"]),
        "rp": (
            profile["personality_traits"],
            profile["ideals"],
            profile["bonds"],
            profile["flaws"],
            profile["backstory"][:200],
            profile["playstyle_guide"][:200],
        ),
        "player_goal": sanitize_player_goal(player_goal).lower(),
        "campaign_context": campaign_context or {},
    }
    raw = json.dumps(fingerprint, sort_keys=True, default=str)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _get_cached_recommendation(cache_key: str) -> dict[str, Any] | None:
    now = time.monotonic()
    with _RECOMMENDATION_CACHE_LOCK:
        entry = _RECOMMENDATION_CACHE.get(cache_key)
        if entry is None:
            return None
        created_at, payload = entry
        if (now - created_at) > _RECOMMENDATION_CACHE_TTL_SEC:
            _RECOMMENDATION_CACHE.pop(cache_key, None)
            return None
        _RECOMMENDATION_CACHE.move_to_end(cache_key)
        res = copy.deepcopy(payload)
        res["cached"] = True
        return res


def _store_cached_recommendation(cache_key: str, payload: dict[str, Any]) -> None:
    stored = copy.deepcopy(payload)
    stored["cached"] = False
    now = time.monotonic()
    with _RECOMMENDATION_CACHE_LOCK:
        _RECOMMENDATION_CACHE[cache_key] = (now, stored)
        _RECOMMENDATION_CACHE.move_to_end(cache_key)
        while len(_RECOMMENDATION_CACHE) > _RECOMMENDATION_CACHE_MAX:
            _RECOMMENDATION_CACHE.popitem(last=False)


def _pick_tailored_feats(
    profile: dict[str, Any],
    prim_stat: str,
    target_class: str,
    has_asi: bool,
    next_asi_lvl: int,
) -> tuple[str, str, str]:
    """Select distinct, unowned, character-relevant feats for the 3 deterministic paths."""
    eligible_set = {f.lower(): f for f in profile.get("eligible_feats") or []}
    owned = profile.get("owned_non_repeatable") or set()
    half_matches = [f for f in (profile.get("half_feat_matches") or []) if f.lower() not in owned]
    is_caster = target_class in {
        "Wizard",
        "Sorcerer",
        "Warlock",
        "Cleric",
        "Druid",
        "Bard",
        "Artificer",
    }
    proficient_saves = profile.get("proficient_saves") or set()
    used: set[str] = set()

    def _pick_first(candidates: list[str], default_label: str) -> str:
        for cand in candidates:
            low = cand.lower()
            if low in used or low in owned:
                continue
            if not eligible_set or low in eligible_set:
                resolved = eligible_set.get(low, cand)
                used.add(resolved.lower())
                return resolved
        used.add(default_label.lower())
        return default_label

    offense_cands: list[str] = []
    if profile.get("has_ranged_weapon"):
        offense_cands.extend(["Sharpshooter", "Crossbow Expert"])
    if profile.get("has_heavy_or_two_handed"):
        offense_cands.extend(["Great Weapon Master", "Polearm Master", "Charger"])
    if is_caster:
        offense_cands.extend(["War Caster", "Spell Sniper", "Elemental Adept"])
    offense_cands.extend(half_matches)
    feat_1 = _pick_first(offense_cands, f"+2 to {prim_stat}")

    defensive_cands: list[str] = []
    if "WIS" not in proficient_saves:
        defensive_cands.append("Resilient")
    if is_caster:
        defensive_cands.append("War Caster")
    defensive_cands.extend(["Tough", "Sentinel", "Alert", "Mage Slayer"])
    feat_2 = _pick_first(defensive_cands, "Tough (+2 CON alternative)")

    utility_cands = [
        *half_matches,
        "Fey Touched",
        "Skill Expert",
        "Lucky",
        "Alert",
        "Mobile",
        "Speedy",
    ]
    feat_3 = _pick_first(utility_cands, f"Fey Touched (+1 {prim_stat})")

    if not has_asi:
        suffix = f" (at Level {next_asi_lvl} ASI)"
        return f"{feat_1}{suffix}", f"{feat_2}{suffix}", f"{feat_3}{suffix}"
    return feat_1, feat_2, feat_3


def _get_fallback_level_up_recommendations(
    char_data: dict,
    target_class: str,
    target_class_level: int,
    target_total_level: int,
    edition: str,
    needs_subclass: bool,
    available_subclasses: list[str],
    has_asi: bool,
    max_spell_level: int,
    known_spells: list[str] | None = None,
    current_subclass: str | None = None,
    profile: dict[str, Any] | None = None,
) -> list[dict]:
    """Generate 3 character-tailored deterministic paths when AI is unavailable or returns empty."""
    prim_stat = _PRIMARY_STATS.get(target_class, "STR")
    repo = _get_rules_repo()
    spell_list_cls = resolve_spell_list_class(target_class, current_subclass) or target_class
    if profile is None:
        profile = build_character_optimization_profile(
            char_data=char_data,
            target_class=target_class,
            target_class_level=target_class_level,
            target_total_level=target_total_level,
            current_subclass=current_subclass,
            edition=edition,
            repo=repo,
            max_spell_level=max_spell_level,
            spell_list_class=spell_list_cls,
        )

    known_set = profile["known_spell_keys"] or {_norm_spell_key(k) for k in (known_spells or [])}
    all_class_spells = [
        s
        for s in repo.get_all_spells(edition)
        if spell_list_cls.lower() in [str(c).lower() for c in (s.get("classes") or [])]
        and _norm_spell_key(s.get("name")) not in known_set
    ]

    def _get_top_spells(school_keywords: list[str], fallback_list: list[str]) -> list[str]:
        if max_spell_level <= 0:
            return []
        tier_spells = [
            s["name"]
            for s in all_class_spells
            if s.get("level", 0) == max_spell_level
            and (
                not school_keywords
                or any(kw in (s.get("school") or "").lower() for kw in school_keywords)
            )
        ]
        if not tier_spells:
            tier_spells = [
                s["name"] for s in all_class_spells if s.get("level", 0) == max_spell_level
            ]
        if not tier_spells:
            tier_spells = [
                s["name"] for s in all_class_spells if 0 < s.get("level", 0) <= max_spell_level
            ]
        filtered = [s for s in tier_spells if _norm_spell_key(s) not in known_set]
        if filtered:
            return filtered[:2]
        return [s for s in fallback_list if _norm_spell_key(s) not in known_set][:2]

    is_horizon_walker = (
        "horizon" in str(current_subclass or char_data.get("subclass") or "").lower()
    )
    sub_1 = available_subclasses[0] if needs_subclass and available_subclasses else None
    sub_2 = available_subclasses[1] if needs_subclass and len(available_subclasses) > 1 else sub_1
    sub_3 = (
        available_subclasses[2]
        if needs_subclass and len(available_subclasses) > 2
        else (available_subclasses[-1] if needs_subclass and available_subclasses else None)
    )

    next_asi_lvl = _next_asi_level(target_class, target_class_level)
    feat_1, feat_2, feat_3 = _pick_tailored_feats(
        profile, prim_stat, target_class, has_asi, next_asi_lvl
    )

    def _role_spells(role: str, schools: list[str]) -> list[str]:
        fb = _ROLE_FALLBACK_SPELLS[role].get(target_class, [])
        if role == "offensive" and target_class == "Ranger" and is_horizon_walker:
            fb = ["Lightning Arrow", "Conjure Animals", "Zephyr Strike"]
        return _get_top_spells(schools, fb)

    sub_for_ms = current_subclass or char_data.get("subclass")
    char_name = char_data.get("char_name", "Hero")
    lead_weapon = (char_data.get("weapons") or [{}])[0]
    lead_weapon_name = (
        lead_weapon.get("name")
        if isinstance(lead_weapon, dict) and lead_weapon.get("name")
        else f"{target_class} arsenal"
    )
    goal_note = profile["player_goal"]
    odd_note = profile["odd_stats"] if profile["odd_stats"] != "None" else f"primary {prim_stat}"
    weak_save_hint = (
        "WIS"
        if "WIS" not in profile["proficient_saves"]
        else ("CON" if "CON" not in profile["proficient_saves"] else prim_stat)
    )

    specs = (
        (
            "offensive",
            f"{char_name}'s {lead_weapon_name} Striker ({target_class})",
            f"Maximize {prim_stat} pressure around {lead_weapon_name} under {edition}.",
            f"Lean into {char_name}'s current loadout ({lead_weapon_name}) and {profile['class_summary']} action economy to end priority threats quickly.",
            f"Tailored for {char_name}'s {odd_note} and {lead_weapon_name} setup"
            + (
                f" — aligned with goal: {goal_note}."
                if goal_note != "Balanced optimization matching current sheet"
                else "."
            ),
            [f"Loadout: {lead_weapon_name}", f"Stat Focus: {prim_stat}", edition.split(" ")[0]],
            [
                f"Peak scaling tied to {prim_stat}",
                f"Direct synergy with {lead_weapon_name}",
                "Explosive opening-turn pressure",
            ],
            ["Leaves fewer reactions for defensive peeling", "Fewer out-of-combat utility picks"],
            sub_1,
            feat_1,
            _role_spells("offensive", ["evocation", "necromancy"]),
            [
                f"Open with {lead_weapon_name} on high-priority targets before enemies act",
                "Coordinate focus fire with frontline party allies",
            ],
        ),
        (
            "defensive",
            f"{char_name} the Iron Anchor ({weak_save_hint} & Survival)",
            f"Shore up non-proficient {weak_save_hint} saves, concentration, and staying power.",
            f"Harden {char_name}'s defensive profile ({profile['defenses_senses']}) and protect key concentration/saves during attrition encounters.",
            f"Addresses {char_name}'s non-proficient {weak_save_hint} save gap and protects existing gear synergies.",
            [f"Save Gap: {weak_save_hint}", f"Class: {target_class}", "Survival"],
            [
                f"Hardens vulnerable {weak_save_hint} saving throws",
                "Protects allies at contested chokepoints",
                "Resilient across long adventuring days",
            ],
            [
                "Lower single-round spike damage than pure striker path",
                "Requires disciplined positioning",
            ],
            sub_2,
            feat_2,
            _role_spells("defensive", ["abjuration"]),
            [
                "Anchor chokepoints between threats and fragile backline allies",
                "Hold reactions and defensive buffs for critical enemy turns",
            ],
        ),
        (
            "utility",
            f"{char_name}'s Versatile Tactician ({odd_note})",
            "Round out odd stats, control tools, and exploration/social versatility.",
            f"Expand {char_name}'s tactical options across {profile['skills_summary']} while keeping combat flexibility high.",
            f"Capitalizes on {char_name}'s background ({char_data.get('background', 'Adventurer')}) and odd stat rounding ({odd_note}).",
            [f"Odd Stats: {odd_note}", f"Bg: {char_data.get('background', 'Hero')}", "Control"],
            [
                "Strong battlefield control and exploration/social utility",
                "Converts odd ability scores into higher modifiers",
                "Adaptable to varied campaign threats",
            ],
            ["Requires thoughtful resource pacing", "Less specialized single-target DPR"],
            sub_3,
            feat_3,
            _role_spells("utility", ["conjuration", "transmutation", "divination"]),
            [
                "Disrupt enemy clusters with control effects before engaging",
                "Leverage skills and mobility to dictate terrain",
            ],
        ),
    )

    builds: list[dict] = []
    for (
        role,
        name,
        theme,
        summary,
        rationale,
        tags,
        pros,
        cons,
        sub,
        feat,
        spells,
        tactics,
    ) in specs:
        milestones = _generate_dynamic_future_milestones(
            target_class=target_class,
            target_class_level=target_class_level,
            subclass=sub or sub_for_ms,
            edition=edition,
            feat_rec=feat,
            archetype=role,
            known_spells=profile["known_spells"],
        )
        builds.append(
            {
                "build_name": name,
                "theme": theme,
                "playstyle_summary": summary,
                "personal_rationale": rationale,
                "synergy_tags": tags,
                "pros": pros,
                "cons": cons,
                "recommended_subclass": sub,
                "recommended_feat_or_asi": feat,
                "recommended_spells": spells,
                "key_tactics": tactics,
                "future_milestones": milestones,
            }
        )
    return builds


def generate_level_up_build_recommendations(
    char_data: dict,
    target_class: str | None = None,
    target_level: int | None = None,
    player_goal: str | None = None,
    force_refresh: bool = False,
    campaign_context: dict | None = None,
    cache_owner_id: str | None = None,
) -> dict:
    """Analyze character, campaign context, and player goal to return 3 personalized build paths (cached)."""
    from backend.services.validation_service import canonicalize_class_name

    repo = _get_rules_repo()
    edition = char_data.get("dnd_edition") or char_data.get("ruleset_version") or EDITION_2014
    classes = char_data.get("classes", [])
    current_total_level = char_data.get("char_level", 1)
    raw_target = target_class or char_data.get("char_class") or "Fighter"
    target_class = canonicalize_class_name(raw_target) or raw_target

    class_current_level = 0
    current_subclass = None
    if classes:
        for cls in classes:
            if cls.get("class_name", "").lower() == target_class.lower():
                class_current_level = cls.get("level", 0)
                current_subclass = cls.get("subclass")
                break
    elif target_class.lower() == char_data.get("char_class", "Fighter").lower():
        class_current_level = current_total_level
        current_subclass = char_data.get("subclass")

    if target_level is not None and target_level > class_current_level:
        target_class_level = min(20, target_level)
    else:
        target_class_level = min(20, class_current_level + 1)

    level_gain = max(1, target_class_level - class_current_level)
    target_total_level = min(20, current_total_level + level_gain)

    needs_sub = _needs_subclass(target_class, target_class_level, current_subclass, edition)
    available_subclasses = repo.get_subclasses(target_class, edition) if needs_sub else []
    has_asi = _has_asi(target_class, target_class_level)

    next_asi_lvl = _next_asi_level(target_class, target_class_level)
    prim_stat = _PRIMARY_STATS.get(target_class, "STR")

    max_slots = calculate_max_spell_slots(
        target_class, target_class_level, current_subclass, edition=edition
    )
    max_spell_level = max(
        (i for i in range(1, 10) if max_slots.get(f"level_{i}", 0) > 0), default=0
    )

    spell_list_cls = resolve_spell_list_class(target_class, current_subclass) or target_class
    profile = build_character_optimization_profile(
        char_data=char_data,
        target_class=target_class,
        target_class_level=target_class_level,
        target_total_level=target_total_level,
        current_subclass=current_subclass,
        edition=edition,
        repo=repo,
        max_spell_level=max_spell_level,
        spell_list_class=spell_list_cls,
        player_goal=player_goal,
        campaign_context=campaign_context,
    )

    cache_key = _build_cache_key(
        cache_owner_id=cache_owner_id,
        char_data=char_data,
        profile=profile,
        target_class=target_class,
        target_class_level=target_class_level,
        target_total_level=target_total_level,
        edition=edition,
        player_goal=player_goal,
        campaign_context=campaign_context,
    )
    if not force_refresh:
        cached_hit = _get_cached_recommendation(cache_key)
        if cached_hit is not None:
            return cached_hit

    def fallback_result() -> dict[str, Any]:
        fallback_builds = _get_fallback_level_up_recommendations(
            char_data=char_data,
            target_class=target_class,
            target_class_level=target_class_level,
            target_total_level=target_total_level,
            edition=edition,
            needs_subclass=needs_sub,
            available_subclasses=available_subclasses,
            has_asi=has_asi,
            max_spell_level=max_spell_level,
            known_spells=profile["known_spells"],
            current_subclass=current_subclass,
            profile=profile,
        )
        return {
            "character_name": char_data.get("char_name", "Unknown"),
            "target_class": target_class,
            "target_level": target_total_level,
            "builds": fallback_builds,
            "cached": False,
        }

    try:
        prompt = LEVEL_UP_BUILD_RECOMMENDATIONS_PROMPT.format(
            edition=edition,
            current_level=current_total_level,
            target_level=target_total_level,
            target_class=target_class,
            target_class_level=target_class_level,
            class_summary=profile["class_summary"],
            max_projected_level=min(20, target_class_level + 5),
            next_asi_level=next_asi_lvl,
            primary_stat=prim_stat,
            name=char_data.get("char_name", "Unknown"),
            char_class=char_data.get("char_class", "Unknown"),
            subclass=current_subclass or char_data.get("subclass", "None"),
            race=char_data.get("race", "Unknown"),
            background=char_data.get("background", "Unknown"),
            alignment=char_data.get("alignment", "Neutral"),
            stats=char_data.get("stats", {}),
            odd_stats=profile["odd_stats"],
            saving_throws_summary=profile["saving_throws_summary"],
            skills_summary=profile["skills_summary"],
            defenses_senses=profile["defenses_senses"],
            weapons=profile["weapons_str"],
            weapon_masteries=profile["weapon_masteries_str"],
            equipment=profile["equipment_str"],
            fighting_styles=profile["fighting_styles_str"],
            owned_feats=profile["owned_feats_str"],
            known_spells=profile["known_spells_str"],
            features=profile["features_str"],
            companions_summary=profile["companions_summary"],
            personality_traits=profile["personality_traits"],
            ideals=profile["ideals"],
            bonds=profile["bonds"],
            flaws=profile["flaws"],
            backstory=profile["backstory"],
            playstyle_guide=profile["playstyle_guide"],
            player_goal=profile["player_goal"],
            campaign_context=profile["campaign_context_str"],
            needs_subclass="YES" if needs_sub else "NO",
            available_subclasses=", ".join(available_subclasses)
            if available_subclasses
            else "None",
            has_asi="YES" if has_asi else "NO",
            eligible_feats=profile["eligible_feats_str"],
            max_spell_level=max_spell_level,
            legal_spell_candidates=profile["legal_spell_candidates_str"],
        )

        ai_response = resolve_generate_ai_json(generate_ai_json)(prompt)
        if not ai_response or not isinstance(ai_response, dict):
            logger.warning("AI build recommendations returned non-dict response. Using fallback.")
            return fallback_result()

        raw_builds = ai_response.get("builds")
        if not isinstance(raw_builds, list) or len(raw_builds) == 0:
            logger.warning("AI build recommendations returned empty builds list. Using fallback.")
            return fallback_result()

        def _as_str_list(val: Any) -> list[str]:
            if not isinstance(val, list):
                return []
            return [str(x).strip() for x in val if x]

        known_keys = profile["known_spell_keys"]
        cleaned_builds: list[dict[str, Any]] = []
        for idx, b in enumerate(raw_builds[:3]):
            if not isinstance(b, dict):
                continue
            ms = _as_str_list(b.get("future_milestones"))
            if not ms:
                archetype_type = (
                    "offensive" if idx == 0 else ("defensive" if idx == 1 else "utility")
                )
                ms = _generate_dynamic_future_milestones(
                    target_class=target_class,
                    target_class_level=target_class_level,
                    subclass=str(b.get("recommended_subclass"))
                    if b.get("recommended_subclass")
                    else current_subclass,
                    edition=edition,
                    feat_rec=str(b.get("recommended_feat_or_asi") or ""),
                    archetype=archetype_type,
                    known_spells=profile["known_spells"],
                )
            filtered_spells = [
                s
                for s in _as_str_list(b.get("recommended_spells"))
                if _norm_spell_key(s) not in known_keys
            ]
            cleaned_builds.append(
                {
                    "build_name": str(b.get("build_name") or "Custom Archetype"),
                    "theme": str(b.get("theme") or ""),
                    "playstyle_summary": str(b.get("playstyle_summary") or ""),
                    "personal_rationale": str(b.get("personal_rationale")).strip()
                    if b.get("personal_rationale")
                    else None,
                    "synergy_tags": _as_str_list(b.get("synergy_tags"))[:5],
                    "pros": _as_str_list(b.get("pros")),
                    "cons": _as_str_list(b.get("cons")),
                    "recommended_subclass": str(b.get("recommended_subclass"))
                    if b.get("recommended_subclass")
                    else None,
                    "recommended_feat_or_asi": str(b.get("recommended_feat_or_asi"))
                    if b.get("recommended_feat_or_asi")
                    else None,
                    "recommended_spells": filtered_spells,
                    "key_tactics": _as_str_list(b.get("key_tactics")),
                    "future_milestones": ms,
                }
            )

        if not cleaned_builds:
            return fallback_result()

        result: dict[str, Any] = {
            "character_name": char_data.get("char_name", "Unknown"),
            "target_class": target_class,
            "target_level": target_total_level,
            "builds": cleaned_builds,
            "cached": False,
        }
        _store_cached_recommendation(cache_key, result)
        return result
    except Exception as e:
        logger.error(
            f"Failed to generate AI build recommendations: {e}. Falling back to rule-based archetypes."
        )
        return fallback_result()
