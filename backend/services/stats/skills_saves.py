"""Skill modifiers, Passive Perception, Saving Throws, Jack of All Trades & Remarkable Athlete."""

import math
from typing import Any, Dict, List, Optional

from backend.services.stats.core import get_modifier


def calculate_passive_perception(
    wis_score: int,
    proficiency_bonus: int,
    skills: List[str],
    expertise: List[str] = None,
    half_prof: bool = False,
    bonus_modifier: int = 0,
    exhaustion_penalty: int = 0,
    disadvantage_penalty: int = 0,
    dm_bonus: int = 0,
) -> int:
    """Calculates Passive Perception, accounting for proficiency, expertise, exhaustion, and flat bonuses."""
    wis_mod = get_modifier(wis_score)
    bonus = 0
    if "Perception" in (expertise or []):
        bonus = proficiency_bonus * 2
    elif "Perception" in skills:
        bonus = proficiency_bonus
    elif half_prof:
        bonus = proficiency_bonus // 2
    return (
        10 + wis_mod + bonus + bonus_modifier - exhaustion_penalty - disadvantage_penalty + dm_bonus
    )


def has_jack_of_all_trades(char_data: Dict[str, Any]) -> bool:
    """Checks if character has Bard Jack of All Trades (Level 2+ Bard or explicit feature)."""
    if not char_data or not isinstance(char_data, dict):
        return False
    for f in char_data.get("features_traits", []) or []:
        fname = ((f.get("name") or "") if isinstance(f, dict) else str(f or "")).lower()
        if "jack of all trades" in fname:
            return True
    classes = char_data.get("classes", []) or []
    if classes:
        for c in classes:
            c_dict = (
                c if isinstance(c, dict) else (c.model_dump() if hasattr(c, "model_dump") else {})
            )
            if (c_dict.get("class_name") or "").lower() == "bard":
                try:
                    if int(c_dict.get("level", 0) or 0) >= 2:
                        return True
                except (ValueError, TypeError):
                    pass
        return False
    if (char_data.get("char_class") or "").lower() == "bard":
        try:
            if int(char_data.get("char_level", 1) or 1) >= 2:
                return True
        except (ValueError, TypeError):
            pass
    return False


def has_remarkable_athlete(char_data: Dict[str, Any], edition: Optional[str] = None) -> bool:
    """Checks if character has Champion Remarkable Athlete.

    - 2014 Edition: Level 7+ Champion Fighter.
    - 2024 Revision: Level 3+ Champion Fighter.
    Also accepts explicit feature trait name containing 'remarkable athlete'.
    """
    if not char_data or not isinstance(char_data, dict):
        return False
    for f in char_data.get("features_traits", []) or []:
        fname = ((f.get("name") or "") if isinstance(f, dict) else str(f or "")).lower()
        if "remarkable athlete" in fname:
            return True
    is_2024 = "2024" in str(edition or char_data.get("dnd_edition", ""))
    min_level = 3 if is_2024 else 7
    classes = char_data.get("classes", []) or []
    if classes:
        primary_class_low = (char_data.get("char_class") or "").strip().lower()
        for idx, c in enumerate(classes):
            c_dict = (
                c if isinstance(c, dict) else (c.model_dump() if hasattr(c, "model_dump") else {})
            )
            c_name_low = (c_dict.get("class_name") or "").lower()
            is_primary = len(classes) == 1 or (
                c_name_low == primary_class_low if primary_class_low else idx == 0
            )
            sub_val = c_dict.get("subclass") or (char_data.get("subclass") if is_primary else "")
            if c_name_low == "fighter" and "champion" in (sub_val or "").lower():
                try:
                    if int(c_dict.get("level", 0) or 0) >= min_level:
                        return True
                except (ValueError, TypeError):
                    pass
        return False
    if (char_data.get("char_class") or "").lower() == "fighter" and "champion" in (
        char_data.get("subclass") or ""
    ).lower():
        try:
            if int(char_data.get("char_level", 1) or 1) >= min_level:
                return True
        except (ValueError, TypeError):
            pass
    return False


def calculate_skills(
    stats: Dict[str, int],
    proficiency_bonus: int,
    proficiencies: List[str],
    expertise: List[str] = None,
    half_prof_all: bool = False,
    half_prof_phys: bool = False,
) -> Dict[str, int]:
    """Calculates all skill modifiers based on ability scores and proficiencies."""
    from backend.core.constants import SKILLS_BY_ABILITY

    skills = {}
    expertise_list = expertise or []
    half_prof_down = proficiency_bonus // 2
    half_prof_up = math.ceil(proficiency_bonus / 2)

    for ability, skill_list in SKILLS_BY_ABILITY.items():
        mod = get_modifier(stats.get(ability, 10))
        for skill in skill_list:
            if skill in expertise_list:
                bonus = mod + proficiency_bonus * 2
            elif skill in proficiencies:
                bonus = mod + proficiency_bonus
            elif half_prof_phys and ability in ("STR", "DEX", "CON"):
                bonus = mod + half_prof_up
            elif half_prof_all:
                bonus = mod + half_prof_down
            else:
                bonus = mod
            skills[skill] = bonus
    return skills


def calculate_saving_throws(
    stats: Dict[str, int], proficiency_bonus: int, proficient_saves: List[str]
) -> Dict[str, int]:
    """Calculates all saving throw modifiers."""
    saves = {}
    stat_map = {
        "strength": "STR",
        "dexterity": "DEX",
        "constitution": "CON",
        "intelligence": "INT",
        "wisdom": "WIS",
        "charisma": "CHA",
    }
    normalized_prof_saves = []
    for s in proficient_saves or []:
        s_clean = str(s).strip().lower()
        if s_clean in stat_map:
            normalized_prof_saves.append(stat_map[s_clean])
        else:
            normalized_prof_saves.append(str(s).upper())

    for stat in ["STR", "DEX", "CON", "INT", "WIS", "CHA"]:
        base_mod = get_modifier(stats.get(stat, 10))
        bonus = proficiency_bonus if stat in normalized_prof_saves else 0
        saves[stat] = base_mod + bonus
    return saves
