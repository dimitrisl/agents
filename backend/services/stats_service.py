import copy
import functools
import logging
import math
import re
from typing import Any, Dict, List, Optional, Tuple, Union

from backend.services.dice_service import rebuild_damage_formula
from backend.services.validation_service import (
    build_feat_lookup,
    calculate_feature_flat_hp_bonus,
    calculate_feature_hp_bonus_per_level,
    calculate_feature_speed_bonus,
    get_character_armor_proficiencies,
    get_character_weapon_proficiencies,
    get_heavy_armor_strength_penalty,
    get_max_attunement_slots,
    is_feat_repeatable,
    is_weapon_proficient,
    resolve_known_feat,
)

logger = logging.getLogger("DnDAssistant.StatsService")

_ITEM_TYPES = ("item", "armor", "shield", "weapon")


def _parse_dm_controls(char_data: Dict[str, Any]) -> Tuple[bool, bool, Dict[str, Any]]:
    """Extracts exhaustion_bypass, magic_items_suppressed, and validated DM modifiers."""
    from pydantic import ValidationError

    from backend.core.schemas import DmModifiersSchema

    bypass = bool(char_data.get("exhaustion_bypass", False))
    suppress_magic = bool(char_data.get("magic_items_suppressed", False))
    raw_mods = char_data.get("dm_modifiers")
    try:
        mods = DmModifiersSchema.model_validate(raw_mods or {}).model_dump()
    except (ValidationError, TypeError, ValueError):
        mods = DmModifiersSchema().model_dump()
    return bypass, suppress_magic, mods


def _merge_homebrew_items(
    base_items: List[Dict[str, Any]], homebrew_content: List[Dict[str, Any]] | None
) -> List[Dict[str, Any]]:
    """Merge homebrew items/armor/shields/weapons into the static item list."""
    if not homebrew_content:
        return base_items
    return base_items + [i for i in homebrew_content if i.get("homebrew_type") in _ITEM_TYPES]


def _merge_homebrew_weapons(
    base_weapons: List[Dict[str, Any]], homebrew_content: List[Dict[str, Any]] | None
) -> List[Dict[str, Any]]:
    """Merge homebrew weapons into the static weapon list."""
    if not homebrew_content:
        return base_weapons
    return base_weapons + [w for w in homebrew_content if w.get("homebrew_type") == "weapon"]


@functools.lru_cache(maxsize=128)
def get_modifier(score: int) -> int:
    """Calculates the D&D ability modifier from a score."""
    return math.floor((score - 10) / 2)


@functools.lru_cache(maxsize=2)
def _get_known_cantrips_for_edition(edition: str) -> set:
    from backend.repositories.rules_repository import RulesRepository

    repo = RulesRepository()
    spells = repo.get_all_spells(edition)
    return frozenset(
        s.get("name", "").strip().lower()
        for s in spells
        if str(s.get("level", "")).lower() in ["0", "cantrip"]
    )


def calculate_proficiency_bonus(level: int, class_data: Dict[str, Any] = None) -> int:
    """Calculates proficiency bonus."""
    if class_data:
        progression = class_data.get("progression", {})
        level_data = progression.get(str(level), {})
        if "proficiency_bonus" in level_data:
            return level_data["proficiency_bonus"]
    return math.ceil(level / 4) + 1


def calculate_hp(
    class_hit_die: str,
    level: int,
    con_score: int,
    existing_hp: int = None,
    hit_dice_list: list = None,
) -> int:
    """Calculates HP Max, preserving existing manual rolls if provided. Supports multiclassing via hit_dice_list."""
    con_mod = get_modifier(con_score)

    if existing_hp is not None and existing_hp > 0:
        return existing_hp

    if not hit_dice_list:
        hit_dice_list = [f"{level}d{str(class_hit_die).lower().split('d')[-1]}"]

    total_hp = 0
    first_level_added = False

    for hd_str in hit_dice_list:
        try:
            parts = hd_str.lower().split("d")
            count = int(parts[0])
            die_size = int(parts[1])
        except (ValueError, IndexError):
            continue

        for i in range(count):
            if not first_level_added:
                total_hp += max(1, die_size + con_mod)
                first_level_added = True
            else:
                total_hp += max(1, (die_size // 2 + 1) + con_mod)

    if not first_level_added:
        # Fallback if list was empty or invalid
        total_hp = max(1, 8 + con_mod)

    return total_hp


_DERIVED_CHARACTER_KEYS = (
    "armor_class",
    "ac_breakdown",
    "proficiency_bonus",
    "skills",
    "saving_throw_values",
    "spell_save_dc",
    "spell_attack_bonus",
    "spell_slots",
    "always_prepared_spells",
    "max_prepared_spells",
    "hit_dice",
    "initiative_modifier",
    "initiative_bonus",
    "initiative_advantage",
    "athletics_advantage",
    "speed",
    "base_speed",
    "heavy_armor_speed_penalty",
    "passive_perception",
    "global_attack_bonus",
    "global_damage_bonus",
    "equip_stat_bonuses",
    "equip_hp_bonus",
    "feat_hp_bonus",
    "con_mod_applied",
    "base_hp_max",
    "pre_dm_hp_max",
    "class_resources",
    "base_stats",
    "total_weight_lb",
    "carrying_capacity_lb",
    "encumbrance_status",
    "weight_breakdown",
)


def strip_derived_character_fields(
    char_data: Dict[str, Any],
    *,
    strip_hp: bool = True,
    strip_weapon_bonuses: bool = True,
) -> Dict[str, Any]:
    """Remove derived/computed fields so deterministic rules math always owns them."""
    if not isinstance(char_data, dict):
        return char_data

    for key in _DERIVED_CHARACTER_KEYS:
        char_data.pop(key, None)

    if isinstance(char_data.get("equipment"), list):
        for eq in char_data["equipment"]:
            if isinstance(eq, dict):
                eq.pop("resolved_weight_lb", None)

    if strip_hp:
        char_data.pop("hp_max", None)
        char_data.pop("hp_current", None)

    if strip_weapon_bonuses and isinstance(char_data.get("weapons"), list):
        cleaned_weapons = []
        for w in char_data["weapons"]:
            if isinstance(w, dict):
                w_copy = dict(w)
                for w_key in (
                    "attack_bonus",
                    "damage_bonus",
                    "damage",
                    "is_custom",
                    "resolved_weight_lb",
                ):
                    w_copy.pop(w_key, None)
                cleaned_weapons.append(w_copy)
            else:
                cleaned_weapons.append(w)
        char_data["weapons"] = cleaned_weapons

    return char_data


def _parse_item_name(raw_name: str) -> Tuple[str, int]:
    """Normalises an equipment name for catalog lookup and reads its magic bonus.

    "Studded Leather Armor +1 (13 + Dex)" -> ("studded leather", 1)
    "Wand of the War Mage (+2)" -> ("wand of the war mage", 2)
    "Shield +2" -> ("shield", 2); "Leather Armor" -> ("leather", 0)
    Notes containing letters in parentheses are ignored, so "(+2 DEX)" is never read as a bonus.
    """
    text = (raw_name or "").lower()
    # Promote bare bonus parentheticals like "(+2)" while keeping "(+2 DEX)" ignored
    text = re.sub(r"\(\s*\+\s*([1-3])\s*\)", r" +\1 ", text)
    name = re.sub(r"\([^)]*\)", " ", text)
    magic = re.search(r"\+\s*([1-3])\b", name)
    name = re.sub(r"\+\s*\d+", " ", name)
    name = re.sub(r"[(),]", " ", name)
    name = re.sub(r"\barmou?r\b", " ", name)
    return re.sub(r"\s+", " ", name).strip(), int(magic.group(1)) if magic else 0


def _find_catalog_item(raw_name: str, all_items: List[Dict[str, Any]]) -> Dict[str, Any] | None:
    """Exact name first, then (normalised, magic_num), then normalised base name."""
    lowered = (raw_name or "").strip().lower()
    if not lowered:
        return None
    exact = next(
        (i for i in all_items if str(i.get("name") or "").strip().lower() == lowered), None
    )
    if exact:
        return exact
    normalised, magic_num = _parse_item_name(raw_name)
    if magic_num > 0:
        tier_match = next(
            (
                i
                for i in all_items
                if _parse_item_name(i.get("name", "")) == (normalised, magic_num)
            ),
            None,
        )
        if tier_match:
            return tier_match
    if not normalised:
        return None
    return next(
        (i for i in all_items if _parse_item_name(i.get("name", ""))[0] == normalised), None
    )


def _is_shield_item(raw_name: str, item_data: Optional[Dict[str, Any]] = None) -> bool:
    """Accurately identifies if an equipment item is an actual shield.
    Prevents false-positives on wondrous items like 'Brooch of Shielding'.
    """
    if item_data:
        itype = (item_data.get("type") or "").strip().lower()
        if itype == "shield":
            return True
        if itype and itype != "shield":
            return False

    name = (raw_name or "").strip().lower()
    if not name:
        return False

    # Exclude non-shield accessories, rings, wondrous items, spells, and scrolls
    if any(
        term in name
        for term in (
            "brooch",
            "amulet",
            "ring",
            "scroll",
            "potion",
            "cloak",
            "wand",
            "staff",
            "bracers",
            "robe",
        )
    ):
        return False

    if name in ("shield", "wooden shield", "steel shield", "buckler", "tower shield"):
        return True
    if re.match(r"^shield(\s*,\s*|\s+)\+[1-3]$", name):
        return True
    return False


def calculate_ac(
    dex_score: int,
    equipment: List[Dict[str, Any]],
    features: List[Dict[str, Any]] = None,
    wis_score: int = None,
    con_score: int = None,
    homebrew_content: List[Dict[str, Any]] = None,
    return_breakdown: bool = False,
    cha_score: int = None,
    subclass: str = None,
    edition: str = None,
    max_attunement: int = None,
    char_class: str = None,
    dm_ac_bonus: int = 0,
    suppress_magic_items: bool = False,
    classes: List[Dict[str, Any]] = None,
    char_level: int = None,
) -> Union[int, Tuple[int, Dict[str, Any]]]:
    """Calculates AC based on DEX and equipped items from KB, optionally returning breakdown."""
    from backend.repositories.rules_repository import RulesRepository

    if max_attunement is None:
        max_attunement = 3
        if features:
            for f in features:
                fname = (f.get("name") if isinstance(f, dict) else str(f)).lower()
                if "magic item master" in fname:
                    max_attunement = max(max_attunement, 6)
                elif "magic item savant" in fname:
                    max_attunement = max(max_attunement, 5)
                elif "magic item adept" in fname:
                    max_attunement = max(max_attunement, 4)

    _rules_repo = RulesRepository()
    all_items = _merge_homebrew_items(_rules_repo.get_all_items(), homebrew_content)

    dex_mod = get_modifier(dex_score)
    base_ac = 10
    bonus_ac = 0
    max_dex = 10

    has_armor = False
    has_shield = False
    armor_name = None
    armor_type = "unarmored"

    for equip in equipment:
        if isinstance(equip, str):
            equip = {"name": equip, "equipped": True}
        if not equip or not equip.get("equipped", False):
            continue

        raw_item_name = equip.get("name") or ""
        item_data = _find_catalog_item(raw_item_name, all_items)
        if _is_shield_item(raw_item_name, item_data):
            has_shield = True
        try:
            val = int(equip.get("ac_bonus", 0) or 0)
        except (ValueError, TypeError):
            val = 0

        if item_data:
            if not item_data.get("unarmored_only") and (
                (item_data.get("type") or "").endswith("Armor") or "ac_base" in item_data
            ):
                has_armor = True
        else:
            if val >= 10:
                has_armor = True

    has_monk_unarmored = (char_class or "").strip().lower() == "monk"
    has_barbarian_unarmored = (char_class or "").strip().lower() == "barbarian"
    has_draconic_resilience = "draconic" in str(subclass or "").lower()
    is_2024_ac = "2024" in str(edition or "")
    has_dance_unarmored = False
    if is_2024_ac:
        if classes:
            for c_entry in classes:
                if not isinstance(c_entry, dict):
                    continue
                cn = str(c_entry.get("class_name") or "").strip().lower()
                csub = str(
                    c_entry.get("subclass")
                    or (subclass if cn == (char_class or "").strip().lower() else "")
                ).lower()
                clvl = int(c_entry.get("level") or 0)
                if cn == "bard" and "college of dance" in csub and clvl >= 3:
                    has_dance_unarmored = True
                    break
        elif (
            (char_class or "").strip().lower() == "bard"
            and "college of dance" in str(subclass or "").lower()
            and (char_level is None or int(char_level) >= 3)
        ):
            has_dance_unarmored = True
    has_mage_armor = False

    if features:
        for f in features:
            if not f or not isinstance(f, dict):
                continue
            f_name = (f.get("name") or "").lower()
            if "unarmored defense" in f_name:
                source = (f.get("source") or "").lower()
                desc = (f.get("description") or "").lower()
                if "monk" in source or "wisdom" in desc:
                    has_monk_unarmored = True
                elif "barbarian" in source or "constitution" in desc:
                    has_barbarian_unarmored = True
            elif "draconic resilience" in f_name or "draconic sorcery" in f_name:
                has_draconic_resilience = True
            elif is_2024_ac and "dazzling footwork" in f_name:
                has_dance_unarmored = True
            elif "mage armor" in f_name:
                has_mage_armor = True

    base_source = "Base (10)"
    if not has_armor:
        if has_monk_unarmored and not has_shield and wis_score is not None:
            monk_val = 10 + get_modifier(wis_score)
            if monk_val > base_ac:
                base_ac = monk_val
                base_source = f"Unarmored Defense (Monk: 10 + WIS {get_modifier(wis_score):+d})"
        if has_barbarian_unarmored and con_score is not None:
            barb_val = 10 + get_modifier(con_score)
            if barb_val > base_ac:
                base_ac = barb_val
                base_source = (
                    f"Unarmored Defense (Barbarian: 10 + CON {get_modifier(con_score):+d})"
                )
        if has_dance_unarmored and not has_shield and cha_score is not None:
            cha_mod = get_modifier(cha_score)
            dance_val = 10 + cha_mod
            if dance_val > base_ac:
                base_ac = dance_val
                base_source = f"Dazzling Footwork (College of Dance: 10 + CHA {cha_mod:+d})"
        if has_draconic_resilience:
            if is_2024_ac and cha_score is not None:
                cha_mod = get_modifier(cha_score)
                drac_val = 10 + cha_mod
                drac_label = f"Draconic Resilience (10 + CHA {cha_mod:+d})"
            else:
                drac_val = 13
                drac_label = "Draconic Resilience (13)"
            if drac_val > base_ac:
                base_ac = drac_val
                base_source = drac_label
        if has_mage_armor:
            if 13 > base_ac:
                base_ac = 13
                base_source = "Mage Armor (13)"

    shield_bonus_applied = False
    shield_name = None
    shield_bonus = 0
    other_bonuses = []
    attuned_count = 0

    for equip in equipment:
        if isinstance(equip, str):
            equip = {"name": equip, "equipped": True}
        if not equip or not equip.get("equipped", False):
            continue
        if equip.get("attuned", False):
            attuned_count += 1
            if attuned_count > max_attunement:
                continue

        raw_item_name = equip.get("name") or ""
        item_name = raw_item_name.lower()
        item_data = _find_catalog_item(raw_item_name, all_items)
        # "+1" in the name of armor/shield; an explicit ac_bonus on the item wins.
        _, name_magic = _parse_item_name(raw_item_name)

        try:
            val = int(equip.get("ac_bonus", 0) or 0)
        except (ValueError, TypeError):
            val = 0

        is_shield = _is_shield_item(raw_item_name, item_data)
        if is_shield:
            if shield_bonus_applied:
                continue
            shield_bonus_applied = True
            shield_name = raw_item_name or "Shield"
            base_shield = item_data.get("ac_bonus", 2) if item_data else 2
            if suppress_magic_items:
                # Non-magical physical shields still grant their base +2 AC on Athas / Antimagic.
                s_val = min(val, base_shield) if val > 0 else base_shield
            else:
                s_val = val if val != 0 else base_shield + name_magic
            shield_bonus = s_val
            bonus_ac += s_val
            continue

        if item_data:
            if item_data.get("unarmored_only"):
                if suppress_magic_items:
                    continue
                if "ac_base" in item_data:
                    if not has_armor:
                        item_base = val if val >= 10 else int(item_data.get("ac_base", 10) or 10)
                        if item_base > base_ac:
                            base_ac = item_base
                            base_source = f"{item_data.get('name', raw_item_name)} ({base_ac})"
                            if "dex_limit" in item_data:
                                max_dex = min(max_dex, item_data["dex_limit"])
                else:
                    if not has_armor and not has_shield:
                        item_bonus = val if val != 0 else int(item_data.get("ac_bonus", 0) or 0)
                        if item_bonus != 0:
                            bonus_ac += item_bonus
                            other_bonuses.append((raw_item_name, item_bonus))
            elif (item_data.get("type") or "").endswith("Armor") or "ac_base" in item_data:
                if "ac_base" in item_data:
                    if suppress_magic_items:
                        item_base = item_data.get("ac_base", 10)
                    else:
                        item_base = val if val >= 10 else item_data.get("ac_base", 10)
                    if item_base >= base_ac:
                        base_ac = item_base
                        armor_name = item_data.get("name", raw_item_name)
                        armor_type = item_data.get("type", "Armor")
                        base_source = f"{armor_name} ({base_ac})"
                elif val >= 10:
                    item_base = val
                    if item_base >= base_ac:
                        base_ac = item_base
                        armor_name = item_data.get("name", raw_item_name)
                        armor_type = item_data.get("type", "Armor")
                        base_source = f"{raw_item_name} ({base_ac})"

                if "dex_limit" in item_data:
                    max_dex = min(max_dex, item_data["dex_limit"])

                armor_magic = name_magic or int(item_data.get("magic_bonus", 0) or 0)
                if not suppress_magic_items:
                    if val != 0 and val < 10:
                        bonus_ac += val
                        other_bonuses.append((f"{raw_item_name} bonus", val))
                    elif (val == 0 or ("ac_base" not in item_data and val >= 10)) and armor_magic:
                        bonus_ac += armor_magic
                        other_bonuses.append((f"Magic armor +{armor_magic}", armor_magic))
            else:
                item_bonus = (
                    0
                    if suppress_magic_items
                    else (val if val != 0 else item_data.get("ac_bonus", 0))
                )
                if item_bonus != 0:
                    bonus_ac += item_bonus
                    other_bonuses.append((raw_item_name, item_bonus))
        else:
            if val >= 10:
                effective_base = (
                    max(10, val - name_magic) if (suppress_magic_items and name_magic) else val
                )
                if effective_base >= base_ac:
                    base_ac = effective_base
                    armor_name = raw_item_name
                    base_source = f"{armor_name} ({base_ac})"
                if (
                    "breastplate" in item_name
                    or "half plate" in item_name
                    or "medium" in item_name
                    or "scale" in item_name
                ):
                    max_dex = min(max_dex, 2)
                    armor_type = "Medium Armor"
                elif "heavy" in item_name or "plate" in item_name or "chain mail" in item_name:
                    max_dex = min(max_dex, 0)
                    armor_type = "Heavy Armor"
                else:
                    armor_type = "Light Armor"
            elif val != 0 and not suppress_magic_items:
                bonus_ac += val
                other_bonuses.append((raw_item_name, val))

    if features:
        for f in features:
            if not f or not isinstance(f, dict):
                continue
            if "integrated protection" in (f.get("name") or "").lower():
                bonus_ac += 1
                other_bonuses.append(("Warforged Integrated Protection", 1))

    defense_bonus = 0
    if features and has_armor:
        for f in features:
            if not f or not isinstance(f, dict):
                continue
            name_lower = (f.get("name") or "").lower()
            if "defense" in name_lower and (
                "fighting style" in name_lower or name_lower.strip() == "defense"
            ):
                defense_bonus = 1
                bonus_ac += 1
                break

    if dm_ac_bonus:
        bonus_ac += dm_ac_bonus
        other_bonuses.append(("DM Modifier", dm_ac_bonus))

    applied_dex = 0 if max_dex == 0 else min(dex_mod, max_dex)
    total_ac = max(1, base_ac + applied_dex + bonus_ac)

    if not return_breakdown:
        return total_ac

    formula_parts = [base_source]
    if max_dex == 0:
        if dex_mod != 0:
            formula_parts.append("DEX (+0, heavy armor)")
    else:
        dex_label = f"DEX ({applied_dex:+d})"
        if max_dex < 10 and dex_mod > max_dex:
            dex_label = f"DEX ({applied_dex:+d} max)"
        formula_parts.append(dex_label)

    if shield_bonus > 0:
        formula_parts.append(f"{shield_name or 'Shield'} (+{shield_bonus})")

    if defense_bonus > 0:
        formula_parts.append(f"Defense Style (+{defense_bonus})")

    for ob_name, ob_val in other_bonuses:
        formula_parts.append(f"{ob_name} ({ob_val:+d})")

    formula_text = " + ".join(formula_parts) + f" = {total_ac}"

    breakdown = {
        "base": base_ac,
        "base_source": base_source,
        "armor_type": armor_type,
        "dex_mod": dex_mod,
        "dex_applied": applied_dex,
        "dex_cap": max_dex if max_dex < 10 else None,
        "shield_bonus": shield_bonus,
        "shield_name": shield_name,
        "defense_bonus": defense_bonus,
        "other_bonuses": [{"name": ob[0], "bonus": ob[1]} for ob in other_bonuses],
        "total": total_ac,
        "formula_text": formula_text,
    }

    return total_ac, breakdown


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
        fname = (f.get("name") if isinstance(f, dict) else str(f)).lower()
        if "jack of all trades" in fname:
            return True
    for c in char_data.get("classes", []) or []:
        c_dict = c if isinstance(c, dict) else (c.model_dump() if hasattr(c, "model_dump") else {})
        if (c_dict.get("class_name") or "").lower() == "bard":
            try:
                if int(c_dict.get("level", 0) or 0) >= 2:
                    return True
            except (ValueError, TypeError):
                pass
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
        fname = (f.get("name") if isinstance(f, dict) else str(f)).lower()
        if "remarkable athlete" in fname:
            return True
    is_2024 = "2024" in str(edition or char_data.get("dnd_edition", ""))
    min_level = 3 if is_2024 else 7
    for c in char_data.get("classes", []) or []:
        c_dict = c if isinstance(c, dict) else (c.model_dump() if hasattr(c, "model_dump") else {})
        if (c_dict.get("class_name") or "").lower() == "fighter" and "champion" in (
            c_dict.get("subclass") or ""
        ).lower():
            try:
                if int(c_dict.get("level", 0) or 0) >= min_level:
                    return True
            except (ValueError, TypeError):
                pass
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


def calculate_spell_stats(
    ability: str, stats: Dict[str, int], proficiency_bonus: int
) -> Dict[str, Any]:
    """Calculates Spell Save DC and Spell Attack Bonus."""
    ability_mod = get_modifier(stats.get(ability, 10))
    dc = 8 + proficiency_bonus + ability_mod
    atk = proficiency_bonus + ability_mod
    return {
        "spell_save_dc": dc,
        "spell_attack_bonus": f"+{atk}" if atk >= 0 else str(atk),
    }


_WARLOCK_PACT_SLOTS: Dict[int, Tuple[int, int]] = {
    1: (1, 1),
    2: (2, 1),
    3: (2, 2),
    4: (2, 2),
    5: (2, 3),
    6: (2, 3),
    7: (2, 4),
    8: (2, 4),
    9: (2, 5),
    10: (2, 5),
    11: (3, 5),
    12: (3, 5),
    13: (3, 5),
    14: (3, 5),
    15: (3, 5),
    16: (3, 5),
    17: (4, 5),
    18: (4, 5),
    19: (4, 5),
    20: (4, 5),
}


def calculate_max_spell_slots(
    char_class: str,
    level: int,
    subclass: str = None,
    caster_type: str = None,
    classes: list = None,
    edition: str = "2014 Edition",
) -> Dict[str, int]:
    """Calculates maximum spell slots per level based on class, level, subclass, and caster type.
    If 'classes' is provided, it calculates total multiclass slots."""
    import math

    full_caster_slots = {
        1: [2, 0, 0, 0, 0, 0, 0, 0, 0],
        2: [3, 0, 0, 0, 0, 0, 0, 0, 0],
        3: [4, 2, 0, 0, 0, 0, 0, 0, 0],
        4: [4, 3, 0, 0, 0, 0, 0, 0, 0],
        5: [4, 3, 2, 0, 0, 0, 0, 0, 0],
        6: [4, 3, 3, 0, 0, 0, 0, 0, 0],
        7: [4, 3, 3, 1, 0, 0, 0, 0, 0],
        8: [4, 3, 3, 2, 0, 0, 0, 0, 0],
        9: [4, 3, 3, 3, 1, 0, 0, 0, 0],
        10: [4, 3, 3, 3, 2, 0, 0, 0, 0],
        11: [4, 3, 3, 3, 2, 1, 0, 0, 0],
        12: [4, 3, 3, 3, 2, 1, 0, 0, 0],
        13: [4, 3, 3, 3, 2, 1, 1, 0, 0],
        14: [4, 3, 3, 3, 2, 1, 1, 0, 0],
        15: [4, 3, 3, 3, 2, 1, 1, 1, 0],
        16: [4, 3, 3, 3, 2, 1, 1, 1, 0],
        17: [4, 3, 3, 3, 2, 1, 1, 1, 1],
        18: [4, 3, 3, 3, 3, 1, 1, 1, 1],
        19: [4, 3, 3, 3, 3, 2, 1, 1, 1],
        20: [4, 3, 3, 3, 3, 2, 2, 1, 1],
    }

    warlock_slots = _WARLOCK_PACT_SLOTS

    if not classes:
        classes = [
            {
                "class_name": char_class,
                "level": level,
                "subclass": subclass,
                "caster_type": caster_type,
            }
        ]

    full_casters = {"bard", "cleric", "druid", "sorcerer", "wizard"}
    half_casters = {"paladin", "ranger", "artificer"}

    def _infer_ctype(cname: str, sub: str, raw_ctype: Any) -> str | None:
        if raw_ctype:
            return str(raw_ctype).lower()
        if cname == "warlock":
            return "pact"
        if cname in full_casters:
            return "full"
        if cname in half_casters:
            return "half"
        if "eldritch knight" in sub or "arcane trickster" in sub:
            return "third"
        return None

    total_caster_level = 0
    warlock_level = 0
    spellcasting_classes = 0
    single_caster_cls = None

    for cls in classes:
        cname = (cls.get("class_name") or "").lower()
        sub = (
            cls.get("subclass") or (subclass if cname == (char_class or "").lower() else "") or ""
        ).lower()
        lvl = cls.get("level", 1)
        ctype = _infer_ctype(cname, sub, cls.get("caster_type"))

        if ctype == "pact" or cname == "warlock":
            warlock_level += lvl
            continue

        cls_caster_level = 0
        if ctype == "full":
            cls_caster_level = lvl
        elif ctype == "half":
            is_2024 = "2024" in str(edition)
            if cname == "artificer" or (is_2024 and cname in ["paladin", "ranger"]):
                cls_caster_level = math.ceil(lvl / 2)
            else:
                cls_caster_level = math.floor(lvl / 2)
        elif ctype == "third" or "eldritch knight" in sub or "arcane trickster" in sub:
            cls_caster_level = math.floor(lvl / 3)

        if cls_caster_level > 0:
            spellcasting_classes += 1
            single_caster_cls = cls

        total_caster_level += cls_caster_level

    slots = {}

    if spellcasting_classes <= 1:
        target_cls = single_caster_cls
        if not target_cls and len(classes) > 0:
            target_cls = classes[0]

        if target_cls:
            cname = (target_cls.get("class_name") or "").lower()
            sub = (target_cls.get("subclass") or "").lower()
            lvl = target_cls.get("level", 1)
            ctype = _infer_ctype(cname, sub, target_cls.get("caster_type"))

            if ctype == "pact" or cname == "warlock":
                if warlock_level in warlock_slots:
                    count, slot_lvl = warlock_slots[warlock_level]
                    slots[f"level_{slot_lvl}"] = count
                return slots

            if ctype == "full":
                caster_level = lvl
            elif ctype == "half":
                is_2024 = "2024" in str(edition)
                if cname == "artificer" or (is_2024 and cname in ["paladin", "ranger"]):
                    caster_level = (lvl + 1) // 2
                else:
                    caster_level = (lvl + 1) // 2 if lvl >= 2 else 0
            elif ctype == "third" or "eldritch knight" in sub or "arcane trickster" in sub:
                if lvl >= 3:
                    caster_level = max(1, (lvl + 2) // 3)
                else:
                    caster_level = 0
            else:
                caster_level = 0

            if caster_level > 0:
                prog = full_caster_slots[min(20, caster_level)]
                for idx, count in enumerate(prog):
                    if count > 0:
                        slots[f"level_{idx + 1}"] = count

    elif total_caster_level > 0 and total_caster_level <= 20:
        prog = full_caster_slots[total_caster_level]
        for idx, count in enumerate(prog):
            if count > 0:
                slots[f"level_{idx + 1}"] = count
    elif total_caster_level > 20:
        prog = full_caster_slots[20]
        for idx, count in enumerate(prog):
            if count > 0:
                slots[f"level_{idx + 1}"] = count

    if warlock_level > 0 and warlock_level <= 20:
        count, slot_lvl = warlock_slots[warlock_level]
        key = f"level_{slot_lvl}"
        slots[key] = slots.get(key, 0) + count

    return slots


def get_base_weapon(name: str, all_weapons: list) -> dict:
    import re

    name = (name or "").lower()
    weapon_data = next((w for w in all_weapons if w.get("name", "").lower() == name), None)
    if not weapon_data:
        sorted_weapons = sorted(all_weapons, key=lambda x: len(x.get("name", "")), reverse=True)
        for w in sorted_weapons:
            w_name = w.get("name", "").lower()
            if w_name and re.search(rf"\b{re.escape(w_name)}\b", name):
                return w
    return weapon_data


_2024_PREPARED_TABLES: Dict[str, tuple[int, ...]] = {
    "wizard": (4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 18, 19, 21, 22, 23, 24, 25),
    "cleric": (4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 17, 18, 18, 19, 20, 21, 22),
    "druid": (4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 17, 18, 18, 19, 20, 21, 22),
    "bard": (4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 17, 18, 18, 19, 20, 21, 22),
    "sorcerer": (4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 17, 18, 18, 19, 20, 21, 22),
    "warlock": (2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14, 15, 15),
    "paladin": (2, 3, 4, 5, 6, 6, 7, 7, 9, 9, 10, 10, 11, 11, 12, 12, 14, 14, 15, 15),
    "ranger": (2, 3, 4, 5, 6, 6, 7, 7, 9, 9, 10, 10, 11, 11, 12, 12, 14, 14, 15, 15),
    "artificer": (2, 3, 4, 5, 6, 6, 7, 7, 9, 9, 10, 10, 11, 11, 12, 12, 14, 14, 15, 15),
    "eldritch_knight": (0, 0, 3, 4, 4, 4, 5, 6, 6, 7, 8, 8, 9, 10, 10, 11, 11, 11, 12, 13),
    "arcane_trickster": (0, 0, 3, 4, 4, 4, 5, 6, 6, 7, 8, 8, 9, 10, 10, 11, 11, 11, 12, 13),
}


def _extract_spell_name(item: Any) -> str:
    if isinstance(item, dict):
        raw = item.get("name") or item.get("spell_name") or ""
    elif item is None:
        raw = ""
    else:
        raw = str(item)
    return str(raw).strip()


def _norm_spell_key(name: str) -> str:
    return str(name or "").strip().lower().replace("\u2019", "'").replace("\u2018", "'")


def calculate_max_prepared_spells(
    classes: List[Dict[str, Any]],
    char_class: Optional[str],
    subclass: Optional[str],
    level: int,
    stats: Dict[str, Any],
    edition: str,
) -> Optional[int]:
    """Compute edition-aware total daily prepared spell limit across classes (None for non-prepared builds)."""
    is_2024 = "2024" in str(edition or "")
    entries = [
        (
            str(c.get("class_name") or "").strip().lower(),
            str(
                c.get("subclass")
                or (
                    subclass
                    if str(c.get("class_name") or "").strip().lower()
                    == str(char_class or "").strip().lower()
                    else ""
                )
            )
            .strip()
            .lower(),
            max(1, min(20, int(c.get("level") or 1))),
        )
        for c in (classes or [])
        if isinstance(c, dict) and c.get("class_name")
    ]
    if not entries and char_class:
        entries = [
            (
                str(char_class).strip().lower(),
                str(subclass or "").strip().lower(),
                max(1, min(20, int(level or 1))),
            )
        ]

    int_mod = get_modifier((stats or {}).get("INT", 10))
    wis_mod = get_modifier((stats or {}).get("WIS", 10))
    cha_mod = get_modifier((stats or {}).get("CHA", 10))

    total = 0
    has_prepared_caster = False
    for cname, sub_low, clvl in entries:
        if is_2024:
            if cname in _2024_PREPARED_TABLES:
                total += _2024_PREPARED_TABLES[cname][clvl - 1]
                has_prepared_caster = True
            elif cname == "fighter" and "eldritch knight" in sub_low and clvl >= 3:
                total += _2024_PREPARED_TABLES["eldritch_knight"][clvl - 1]
                has_prepared_caster = True
            elif cname == "rogue" and "arcane trickster" in sub_low and clvl >= 3:
                total += _2024_PREPARED_TABLES["arcane_trickster"][clvl - 1]
                has_prepared_caster = True
        else:
            if cname in ("cleric", "druid"):
                total += max(1, clvl + wis_mod)
                has_prepared_caster = True
            elif cname == "wizard":
                total += max(1, clvl + int_mod)
                has_prepared_caster = True
            elif cname == "paladin" and clvl >= 2:
                total += max(1, (clvl // 2) + cha_mod)
                has_prepared_caster = True
            elif cname == "artificer":
                total += max(1, (clvl // 2) + int_mod)
                has_prepared_caster = True

    return total if has_prepared_caster else None


def collect_always_prepared_spells(
    char_data: Dict[str, Any],
    classes: List[Dict[str, Any]],
    char_class: Optional[str],
    subclass: Optional[str],
    level: int,
    edition: str,
    repo: Any,
) -> List[str]:
    """Collect unlocked leveled subclass bonus spells and racial innate/lineage spells."""
    sub_entries = [
        (
            str(c.get("class_name") or "").strip(),
            str(
                c.get("subclass")
                or (
                    subclass
                    if str(c.get("class_name") or "").strip().lower()
                    == str(char_class or "").strip().lower()
                    else ""
                )
            ).strip(),
            int(c.get("level") or 1),
        )
        for c in (classes or [])
        if isinstance(c, dict) and c.get("class_name")
    ]
    if not sub_entries and char_class:
        sub_entries = [(str(char_class).strip(), str(subclass or "").strip(), int(level or 1))]

    all_ed_spells = repo.get_all_spells(edition) or []
    spell_lookup = {
        _norm_spell_key(sp.get("name")): (
            str(sp.get("name") or "").strip(),
            int(sp["level"]) if sp.get("level") is not None else 1,
        )
        for sp in all_ed_spells
        if isinstance(sp, dict) and sp.get("name")
    }

    collected: List[str] = []
    seen: set[str] = set()

    def _add_if_leveled(raw_sp: Any) -> None:
        raw_name = _extract_spell_name(raw_sp)
        if not raw_name:
            return
        norm = _norm_spell_key(raw_name)
        canon, sp_lvl = spell_lookup.get(norm, (raw_name, 1))
        if sp_lvl <= 0:
            return
        canon_key = _norm_spell_key(canon)
        if canon_key not in seen:
            seen.add(canon_key)
            collected.append(canon)

    is_2024 = "2024" in str(edition or "")
    for sc_cls, sc_sub, sc_lvl in sub_entries:
        cls_low = sc_cls.lower()
        if is_2024:
            if cls_low == "ranger" and sc_lvl >= 1:
                _add_if_leveled("Hunter's Mark")
            elif cls_low == "paladin" and sc_lvl >= 2:
                _add_if_leveled("Divine Smite")
            if cls_low == "paladin" and sc_lvl >= 5:
                _add_if_leveled("Find Steed")
            if cls_low == "bard" and sc_lvl >= 20:
                _add_if_leveled("Power Word Heal")
                _add_if_leveled("Power Word Kill")
        if not sc_cls or not sc_sub:
            continue
        sc_entry = repo.get_subclass_entry(sc_cls, sc_sub, edition) or {}
        for req_str, sp_list in (sc_entry.get("bonus_spells") or {}).items():
            try:
                req_lvl = int(req_str)
            except (TypeError, ValueError):
                continue
            if sc_lvl >= req_lvl:
                for sp in sp_list or []:
                    _add_if_leveled(sp)

    char_total_level = max(1, int(level or char_data.get("char_level") or 1))
    race_name = str(char_data.get("race") or "").strip()
    race_data = repo.get_race_data(race_name, edition) if race_name else None
    if race_name and not (
        isinstance((race_data or {}).get("innate_spells"), dict)
        or isinstance((race_data or {}).get("lineage_spells"), dict)
    ):
        race_data = repo.get_race_data(race_name, "2014")

    def _collect_innate_block(block: Any) -> None:
        if not isinstance(block, dict):
            return
        by_lvl = block.get("by_level")
        if isinstance(by_lvl, dict):
            for lvl_k, sp_names in by_lvl.items():
                try:
                    req_l = int(lvl_k)
                except (TypeError, ValueError):
                    continue
                if char_total_level >= req_l and isinstance(sp_names, list):
                    for raw_sp in sp_names:
                        _add_if_leveled(raw_sp)
        for k, val in block.items():
            if (k == "always" or str(k).startswith("level_") or str(k).isdigit()) and isinstance(
                val, list
            ):
                for raw_sp in val:
                    _add_if_leveled(raw_sp)

    if isinstance((race_data or {}).get("innate_spells"), dict):
        _collect_innate_block(race_data["innate_spells"])

    lineage_map = (race_data or {}).get("lineage_spells")
    if isinstance(lineage_map, dict) and lineage_map:
        sorted_lineages = [
            (lin_key, blk)
            for lin_key, blk in sorted(lineage_map.items(), key=lambda kv: len(kv[0]), reverse=True)
            if lin_key != "_default" and isinstance(blk, dict)
        ]

        def _match_lineage_text(text: str) -> dict | None:
            lowered = text.lower()
            return next(
                (blk for lin_key, blk in sorted_lineages if lin_key.lower() in lowered),
                None,
            )

        matched_lineage = _match_lineage_text(race_name)
        if matched_lineage is None:
            trait_names = " ".join(
                f.get("name", "") if isinstance(f, dict) else str(f or "").split(":", 1)[0]
                for f in (char_data.get("features_traits") or [])
            )
            matched_lineage = _match_lineage_text(trait_names)
        if matched_lineage is None:
            for feat in char_data.get("features_traits") or []:
                desc = (
                    (feat.get("description") or "") if isinstance(feat, dict) else str(feat or "")
                ).lower()
                if not desc or "choose " in desc:
                    continue
                hits = [blk for lin_key, blk in sorted_lineages if lin_key.lower() in desc]
                if len({tuple(sorted((str(k), str(v)) for k, v in b.items())) for b in hits}) == 1:
                    matched_lineage = hits[0]
                    break
        if matched_lineage is None:
            matched_lineage = lineage_map.get("_default")
        if isinstance(matched_lineage, dict):
            _collect_innate_block(matched_lineage)

    return collected


def cap_prepared_leveled_spells(
    char_data: Dict[str, Any], edition: str, repo: Any = None
) -> List[str]:
    """Keep cantrips and always-prepared spells intact while capping daily prepared leveled spells."""
    if repo is None:
        from backend.repositories.rules_repository import RulesRepository

        repo = RulesRepository()
    classes = char_data.get("classes") or []
    char_class = char_data.get("char_class")
    subclass = char_data.get("subclass")
    level = int(char_data.get("char_level") or 1)
    stats = char_data.get("stats") or {}

    prep_cap = calculate_max_prepared_spells(
        classes=classes,
        char_class=char_class,
        subclass=subclass,
        level=level,
        stats=stats,
        edition=edition,
    )
    existing_prep = list(char_data.get("prepared_spells") or [])
    if prep_cap is None:
        return existing_prep

    always_keys = {
        _norm_spell_key(s)
        for s in collect_always_prepared_spells(
            char_data=char_data,
            classes=classes,
            char_class=char_class,
            subclass=subclass,
            level=level,
            edition=edition,
            repo=repo,
        )
    }
    spells_dict = char_data.get("spells") or {}
    cantrip_keys = {
        _norm_spell_key(_extract_spell_name(c))
        for c in (spells_dict.get("cantrips") if isinstance(spells_dict, dict) else []) or []
    }
    for sp in repo.get_all_spells(edition) or []:
        if isinstance(sp, dict) and sp.get("name") and int(sp.get("level") or 0) == 0:
            cantrip_keys.add(_norm_spell_key(sp["name"]))
    cantrip_keys.discard("")

    capped: List[str] = []
    seen_all: set[str] = set()
    leveled_kept = 0
    for raw in existing_prep:
        name = _extract_spell_name(raw)
        key = _norm_spell_key(name)
        if not key or key in seen_all:
            continue
        if key in cantrip_keys or key in always_keys:
            capped.append(name)
            seen_all.add(key)
            continue
        if leveled_kept >= prep_cap:
            continue
        capped.append(name)
        seen_all.add(key)
        leveled_kept += 1

    char_data["prepared_spells"] = capped
    return capped


def hydrate_character_spellcasting_and_resources(
    char_data: Dict[str, Any],
    repo: Any = None,
    homebrew_content: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Hydrate missing #261 spellcasting/resource fields on legacy DB docs without mutating existing resource counts."""
    if not isinstance(char_data, dict):
        return char_data
    if repo is None:
        from backend.repositories.rules_repository import RulesRepository

        repo = RulesRepository()
    from backend.services.class_resources_service import sync_class_resources

    edition = str(
        char_data.get("dnd_edition") or char_data.get("ruleset_version") or "2014 Edition"
    )
    classes = char_data.get("classes") or []
    char_class = char_data.get("char_class") or char_data.get("class_name")
    subclass = char_data.get("subclass")
    level = int(char_data.get("char_level") or 1)
    stats = char_data.get("stats") or {}
    if not classes and char_class:
        classes = [{"class_name": char_class, "level": level, "subclass": subclass}]

    if char_data.get("max_prepared_spells") is None:
        char_data["max_prepared_spells"] = calculate_max_prepared_spells(
            classes=classes,
            char_class=char_class,
            subclass=subclass,
            level=level,
            stats=stats,
            edition=edition,
        )
    if not char_data.get("always_prepared_spells"):
        char_data["always_prepared_spells"] = collect_always_prepared_spells(
            char_data=char_data,
            classes=classes,
            char_class=char_class,
            subclass=subclass,
            level=level,
            edition=edition,
            repo=repo,
        )
    current_resources = [
        r.model_dump() if hasattr(r, "model_dump") else r
        for r in (char_data.get("class_resources") or [])
    ]
    char_data["class_resources"] = sync_class_resources(
        current_resources,
        classes,
        stats,
        edition,
        race=char_data.get("race"),
        total_level=level,
        subclass=subclass,
        features_traits=char_data.get("features_traits"),
        char_class=char_class,
    )
    from backend.services.inventory_service import sync_character_inventory

    sync_character_inventory(
        char_data,
        repo=repo,
        homebrew_content=homebrew_content,
        preserve_existing_on_miss=(homebrew_content is None),
    )

    from backend.services.condition_rules import (
        compute_damage_defense_state,
        has_speed_zero_condition,
    )

    race_meta = (
        repo.get_race_data(str(char_data.get("race")), edition)
        if char_data.get("race") and hasattr(repo, "get_race_data")
        else None
    )
    derived_res, derived_imm, derived_vuln, src_res, src_imm = compute_damage_defense_state(
        char_data, race_meta=race_meta, edition=edition
    )
    char_data["damage_resistances"] = derived_res
    char_data["damage_immunities"] = derived_imm
    char_data["damage_vulnerabilities"] = derived_vuln
    char_data["derived_damage_resistances"] = src_res
    char_data["derived_damage_immunities"] = src_imm

    is_2024_hyd = "2024" in str(edition or char_data.get("ruleset_version") or "")
    exh_bypass_hyd = bool(char_data.get("exhaustion_bypass", False))
    eff_exh_hyd = (
        0 if exh_bypass_hyd else max(0, min(6, int(char_data.get("exhaustion_level", 0) or 0)))
    )
    if has_speed_zero_condition(char_data.get("conditions"), is_2024_hyd) or (
        eff_exh_hyd >= 6 or (not is_2024_hyd and eff_exh_hyd >= 5)
    ):
        if char_data.get("base_speed") is None:
            raw_spd = char_data.get("speed")
            if raw_spd in (None, 0):
                inferred = race_meta.get("speed") if isinstance(race_meta, dict) else None
                raw_spd = inferred if isinstance(inferred, int) and inferred > 0 else 30
            char_data["base_speed"] = raw_spd
        char_data["speed"] = 0

    return char_data


def restore_base_hp_max(
    existing_hp: Optional[int],
    stored_base_hp_max: Optional[int],
    stored_pre_dm_hp_max: Optional[int] = None,
) -> Tuple[Optional[int], bool]:
    """
    Restore pre-DM / pre-halving `hp_max` from dedicated `pre_dm_hp_max` or `base_hp_max`.
    Returns `(effective_hp, restored_from_pre_dm_clamp)` where the boolean indicates
    that `effective_hp` already excludes negative DM modifiers (`dm_hp_bonus_applied`).
    """
    if stored_pre_dm_hp_max and int(stored_pre_dm_hp_max) > 0:
        if existing_hp == 1:
            return int(stored_pre_dm_hp_max), True
    if not stored_base_hp_max:
        return existing_hp, False
    stored_int = int(stored_base_hp_max)
    if stored_int > 0 and existing_hp == max(1, stored_int // 2):
        return stored_int, False
    return existing_hp, False


def apply_character_weapon_modifiers(
    weapon: Dict[str, Any],
    char_data: Dict[str, Any],
) -> Dict[str, Any]:
    """
    Apply character DM attack/damage modifiers and 2024 Exhaustion penalty onto a weapon
    idempotently, tracking differential deltas on `is_custom` weapons.
    """
    exhaustion_bypass, _, dm_mods = _parse_dm_controls(char_data)
    edition = char_data.get("dnd_edition") or char_data.get("ruleset_version") or ""
    is_2024_sheet = "2024" in str(edition or "")
    exhaustion_level = max(0, min(6, int(char_data.get("exhaustion_level", 0) or 0)))
    effective_exh = 0 if exhaustion_bypass else exhaustion_level
    exhaustion_penalty = (2 * effective_exh) if is_2024_sheet else 0
    dm_atk_bonus = int(dm_mods.get("attack_bonus", 0) or 0)
    dm_dmg_bonus = int(dm_mods.get("damage_bonus", 0) or 0)

    prev_exh = int(weapon.get("exhaustion_attack_penalty_applied") or 0)
    prev_dm_atk = int(weapon.get("dm_attack_bonus_applied") or 0)
    prev_dm_dmg = int(weapon.get("dm_damage_bonus_applied") or 0)
    is_custom_weapon = bool(weapon.get("is_custom", False))
    effective_penalty = (exhaustion_penalty - prev_exh) if is_custom_weapon else exhaustion_penalty
    effective_dm_atk = (dm_atk_bonus - prev_dm_atk) if is_custom_weapon else dm_atk_bonus
    effective_dm_dmg = (dm_dmg_bonus - prev_dm_dmg) if is_custom_weapon else dm_dmg_bonus

    net_atk_delta = effective_dm_atk - effective_penalty
    if net_atk_delta != 0:
        try:
            atk_val = int(str(weapon.get("attack_bonus", "+0")).replace("+", "").strip())
            atk_val += net_atk_delta
            weapon["attack_bonus"] = f"+{atk_val}" if atk_val >= 0 else str(atk_val)
        except (ValueError, TypeError):
            pass
    if effective_dm_dmg != 0:
        try:
            dmg_b = int(str(weapon.get("damage_bonus", "+0")).replace("+", "").strip())
            dmg_b += effective_dm_dmg
            weapon["damage_bonus"] = f"+{dmg_b}" if dmg_b >= 0 else str(dmg_b)
            weapon["damage"] = rebuild_damage_formula(
                weapon.get("damage_dice"), weapon.get("damage_bonus")
            )
        except (ValueError, TypeError):
            pass
    weapon["exhaustion_attack_penalty_applied"] = exhaustion_penalty
    weapon["dm_attack_bonus_applied"] = dm_atk_bonus
    weapon["dm_damage_bonus_applied"] = dm_dmg_bonus
    return weapon


def calculate_weapon_stats(
    weapon: Dict[str, Any],
    stats: Dict[str, int],
    proficiency_bonus: int,
    homebrew_content: List[Dict[str, Any]] = None,
    features_traits: List[Any] = None,
    suppress_magic_items: bool = False,
    martial_arts_die: Optional[str] = None,
    use_martial_arts: bool = False,
    weapon_proficiencies: Optional[set[str] | list[str]] = None,
    bow_damage_bonus: int = 0,
) -> Dict[str, Any]:
    """Calculates attack bonus and damage modifier for a weapon."""
    weapon = copy.copy(weapon)
    import re

    magic_bonus_raw = weapon.get("magic_bonus")
    parsed_explicit_magic: Optional[int] = None
    if magic_bonus_raw is not None and str(magic_bonus_raw).strip() != "":
        try:
            parsed_explicit_magic = int(magic_bonus_raw)
        except (ValueError, TypeError):
            parsed_explicit_magic = 0
    if parsed_explicit_magic is not None and parsed_explicit_magic != 0:
        raw_magic_bonus = parsed_explicit_magic
    else:
        name_match = re.search(r"\+([1-9])\b", str(weapon.get("name") or ""))
        raw_magic_bonus = int(name_match.group(1)) if name_match else 0
        # Persist name-inferred +X magic bonus when schema default 0/None was saved,
        # matching client extractMagicBonus() while keeping suppressed combat math at 0 under Athas.
        if raw_magic_bonus > 0:
            weapon["magic_bonus"] = raw_magic_bonus

    is_custom_flag = weapon.get("is_custom", False)
    if is_custom_flag is True or str(is_custom_flag).lower() == "true":
        if not weapon.get("damage_dice"):
            damage_raw = weapon.get("damage") or "1d4"
            dice_match = re.match(r"^\s*(\d*d\d+)", str(damage_raw), re.I)
            if dice_match:
                dice_part = dice_match.group(1)
                type_match = re.search(r"([a-zA-Z][a-zA-Z\s]*)$", str(damage_raw))
                dmg_type = type_match.group(1).strip() if type_match else ""
                weapon["damage_dice"] = f"{dice_part} {dmg_type}".strip()

                if weapon.get("damage_bonus", "+0") in ["+0", "", 0, "+ 0", "-0"]:
                    bonus_match = re.search(r"([+-]\s*\d+)", str(damage_raw))
                    if bonus_match:
                        weapon["damage_bonus"] = bonus_match.group(1).replace(" ", "")
                    else:
                        weapon["damage_bonus"] = "+0"

        target_sup_magic = raw_magic_bonus if suppress_magic_items else 0
        prev_sup_magic = int(weapon.get("magic_bonus_suppressed_applied", 0) or 0)
        delta_sup_magic = target_sup_magic - prev_sup_magic
        if delta_sup_magic != 0:
            try:
                cur_atk = int(
                    str(weapon.get("attack_bonus", "+0")).replace("+", "").replace(" ", "") or 0
                )
            except ValueError:
                cur_atk = 0
            cur_atk -= delta_sup_magic
            weapon["attack_bonus"] = f"+{cur_atk}" if cur_atk >= 0 else str(cur_atk)

            try:
                cur_dmg = int(
                    str(weapon.get("damage_bonus", "+0")).replace("+", "").replace(" ", "") or 0
                )
            except ValueError:
                cur_dmg = 0
            cur_dmg -= delta_sup_magic
            weapon["damage_bonus"] = f"+{cur_dmg}" if cur_dmg >= 0 else str(cur_dmg)
            weapon["magic_bonus_suppressed_applied"] = target_sup_magic

        weapon["damage"] = rebuild_damage_formula(
            weapon.get("damage_dice"), weapon.get("damage_bonus")
        )
        return weapon

    from backend.repositories.rules_repository import RulesRepository

    str_mod = get_modifier(stats.get("STR", 10))
    dex_mod = get_modifier(stats.get("DEX", 10))

    repo = RulesRepository()
    all_weapons = _merge_homebrew_weapons(repo.get_all_weapons(), homebrew_content)
    name = weapon.get("name", "").lower()
    weapon_data = get_base_weapon(name, all_weapons)

    if weapon_data:
        category = (weapon_data.get("category") or "").lower()
        props = [p.lower() for p in weapon_data.get("properties", [])]
        is_ranged = "ranged" in category or any("ammunition" in p for p in props)
        is_finesse = any("finesse" in p for p in props)
        is_two_handed = any("two-handed" in p for p in props)
        is_heavy = any("heavy" in p for p in props)
        is_monk_weapon = (
            ("unarmed" in name)
            or ("shortsword" in name)
            or ("simple" in category and "melee" in category and not is_heavy and not is_two_handed)
        )
    else:
        raw_props = str(weapon.get("properties") or "").lower()
        is_ranged = any(word in name for word in ["bow", "crossbow", "sling", "dart", "blowgun"])
        is_finesse = any(
            word in name for word in ["rapier", "dagger", "scimitar", "shortsword", "whip"]
        )
        is_two_handed = "two-handed" in raw_props
        is_heavy = "heavy" in raw_props
        is_monk_weapon = (
            (
                "unarmed" in name
                or any(
                    mw in name
                    for mw in (
                        "quarterstaff",
                        "shortsword",
                        "spear",
                        "dagger",
                        "club",
                        "mace",
                        "sickle",
                    )
                )
            )
            and not is_heavy
            and not is_two_handed
        )

    ability_override = weapon.get("ability_modifier")
    if ability_override:
        ability_override = str(ability_override).upper().strip()
        if ability_override == "NONE":
            mod = 0
        elif ability_override in stats:
            mod = get_modifier(stats[ability_override])
        else:
            mod = str_mod
    else:
        if is_ranged:
            mod = dex_mod
        elif is_finesse or (use_martial_arts and is_monk_weapon):
            mod = max(str_mod, dex_mod)
        else:
            mod = str_mod

    # Magic bonus from weapon or weapon name (suppressed non-destructively when Athas/Antimagic active)
    magic_bonus = 0 if suppress_magic_items else raw_magic_bonus

    # Fighting styles, Invocations & proficiency
    has_archery = False
    has_dueling = False
    has_agonizing_blast = False
    if features_traits:
        for f in features_traits:
            f_name = (f if isinstance(f, str) else f.get("name", "")).lower()
            f_desc = ("" if isinstance(f, str) else f.get("description", "")).lower()
            if (
                "archery" in f_name
                or "+2 bonus to attack rolls you make with ranged weapons" in f_desc
            ):
                has_archery = True
            if "dueling" in f_name or "+2 bonus to damage rolls with that weapon" in f_desc:
                has_dueling = True
            if "agonizing blast" in f_name:
                has_agonizing_blast = True

    archery_bonus = 2 if (has_archery and is_ranged) else 0
    dueling_bonus = 2 if (has_dueling and not is_ranged and not is_two_handed) else 0

    if weapon_proficiencies is not None:
        is_proficient = is_weapon_proficient(
            weapon,
            weapon_proficiencies,
            weapon_data=weapon_data if "weapon_data" in locals() else None,
            is_monk=use_martial_arts and is_monk_weapon,
        )
        weapon["proficient"] = is_proficient
    else:
        is_proficient = weapon.get("proficient", True)
    prof_val = proficiency_bonus if is_proficient else 0

    agonizing_bonus = (
        get_modifier(stats.get("CHA", 10))
        if (has_agonizing_blast and "eldritch blast" in name and (ability_override or "") != "CHA")
        else 0
    )

    misc_atk = int(weapon.get("misc_attack_bonus", 0) or 0)
    misc_dmg = int(weapon.get("misc_damage_bonus", 0) or 0)

    attack_bonus = mod + prof_val + magic_bonus + archery_bonus + misc_atk
    weapon["attack_bonus"] = f"+{attack_bonus}" if attack_bonus >= 0 else str(attack_bonus)

    # damage_dice is what the sheet edits; "damage" is the derived formula (rebuilt
    # below) and can be stale, so it only seeds legacy weapons without damage_dice.
    damage_raw = None
    if weapon.get("damage_dice"):
        damage_raw = rebuild_damage_formula(weapon.get("damage_dice"), weapon.get("damage_bonus"))
    if not damage_raw:
        damage_raw = weapon.get("damage")
    if not damage_raw:
        if "weapon_data" not in locals() or not weapon_data:
            from backend.repositories.rules_repository import RulesRepository

            repo = RulesRepository()
            all_weapons = _merge_homebrew_weapons(repo.get_all_weapons(), homebrew_content)
            name = weapon.get("name", "").lower()
            weapon_data = get_base_weapon(name, all_weapons)
        if weapon_data and weapon_data.get("damage"):
            damage_raw = weapon_data.get("damage")
    if not damage_raw:
        damage_raw = "1d4"
    dice_match = re.match(r"^\s*(\d+d\d+)", damage_raw or "", re.I)
    if dice_match:
        dice_part = dice_match.group(1)
        if use_martial_arts and is_monk_weapon and martial_arts_die:
            ma_match = re.match(r"^\s*1d(\d+)", martial_arts_die, re.I)
            cur_match = re.match(r"^\s*1d(\d+)", dice_part, re.I)
            if ma_match and cur_match and int(ma_match.group(1)) > int(cur_match.group(1)):
                dice_part = f"1d{ma_match.group(1)}"
        type_match = re.search(r"([a-zA-Z][a-zA-Z\s]*)$", damage_raw)
        dmg_type = type_match.group(1).strip() if type_match else ""

        bow_bonus = (
            int(bow_damage_bonus or 0)
            if (
                not suppress_magic_items
                and bow_damage_bonus
                and ("longbow" in name or "shortbow" in name)
            )
            else 0
        )
        total_dmg_mod = mod + magic_bonus + dueling_bonus + agonizing_bonus + bow_bonus + misc_dmg

        weapon["damage_dice"] = f"{dice_part} {dmg_type}".strip()
        weapon["damage_bonus"] = f"+{total_dmg_mod}" if total_dmg_mod >= 0 else str(total_dmg_mod)
        weapon["damage"] = rebuild_damage_formula(weapon["damage_dice"], weapon["damage_bonus"])

    return weapon


def sync_character_stats(
    char_data: Dict[str, Any],
    class_data: Dict[str, Any] = None,
    weapon_deltas: Dict[str, Any] = None,
    homebrew_content: List[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Synchronizes all derived character stats."""
    from backend.repositories.rules_repository import RulesRepository

    char_data = copy.deepcopy(char_data)
    repo = RulesRepository()
    exhaustion_bypass, magic_items_suppressed, dm_mods = _parse_dm_controls(char_data)

    is_initial_sync = char_data.get("base_stats") is None
    has_explicit_stats = "stats" in char_data and char_data["stats"] is not None
    stats_raw = char_data.get("stats", {})
    if hasattr(stats_raw, "model_dump"):
        input_stats = stats_raw.model_dump()
    elif isinstance(stats_raw, dict):
        input_stats = dict(stats_raw)
    else:
        input_stats = {
            "STR": getattr(stats_raw, "STR", 10),
            "DEX": getattr(stats_raw, "DEX", 10),
            "CON": getattr(stats_raw, "CON", 10),
            "INT": getattr(stats_raw, "INT", 10),
            "WIS": getattr(stats_raw, "WIS", 10),
            "CHA": getattr(stats_raw, "CHA", 10),
        }

    base_stats_raw = char_data.get("base_stats")
    if base_stats_raw is None:
        base_stats = dict(input_stats)
    else:
        if hasattr(base_stats_raw, "model_dump"):
            base_stats = base_stats_raw.model_dump()
        elif isinstance(base_stats_raw, dict):
            base_stats = dict(base_stats_raw)
        else:
            base_stats = {
                "STR": getattr(base_stats_raw, "STR", 10),
                "DEX": getattr(base_stats_raw, "DEX", 10),
                "CON": getattr(base_stats_raw, "CON", 10),
                "INT": getattr(base_stats_raw, "INT", 10),
                "WIS": getattr(base_stats_raw, "WIS", 10),
                "CHA": getattr(base_stats_raw, "CHA", 10),
            }
        prev_equip_bonuses = char_data.get("equip_stat_bonuses") or {}
        if has_explicit_stats:
            for k in ["STR", "DEX", "CON", "INT", "WIS", "CHA"]:
                prev_bonus = int(prev_equip_bonuses.get(k, 0))
                expected_stat = base_stats.get(k, 10) + prev_bonus
                if k in input_stats and input_stats[k] != expected_stat:
                    base_stats[k] = input_stats[k] - prev_bonus

    char_data["base_stats"] = dict(base_stats)
    stats = dict(base_stats)
    char_data["stats"] = stats

    if "saving_throw_values" not in char_data or char_data["saving_throw_values"] is None:
        char_data["saving_throw_values"] = {}

    raw_classes = char_data.get("classes", [])
    classes = (
        [
            c.model_dump() if hasattr(c, "model_dump") else dict(c)
            for c in raw_classes
            if isinstance(c, dict) or hasattr(c, "model_dump")
        ]
        if isinstance(raw_classes, list)
        else []
    )
    if not classes:
        # Pydantic models dump lists of ClassEntry to dicts, but just in case
        resolved_class = char_data.get("char_class") or char_data.get("class_name") or "Fighter"
        classes = [
            {
                "class_name": resolved_class,
                "level": char_data.get("char_level", 1),
                "subclass": char_data.get("subclass"),
            }
        ]
    char_data["classes"] = classes

    level = sum(c.get("level", 1) for c in classes)
    char_data["char_level"] = level

    edition = char_data.get("dnd_edition") or char_data.get("ruleset_version") or "2014 Edition"
    char_class = classes[0].get("class_name", "Fighter")
    subclass = classes[0].get("subclass") or char_data.get("subclass")

    if not class_data:
        class_data = repo.get_class_progression(char_class, edition)

    prof_bonus = calculate_proficiency_bonus(level, class_data)
    char_data["proficiency_bonus"] = prof_bonus
    max_attuned = get_max_attunement_slots(char_data)

    normalized_eq = []
    for item in char_data.get("equipment", []):
        if isinstance(item, str):
            normalized_eq.append({"name": item, "equipped": True})
        elif hasattr(item, "model_dump"):
            normalized_eq.append(item.model_dump())
        elif isinstance(item, dict):
            normalized_eq.append(item)
    char_data["equipment"] = normalized_eq

    # D&D Rules Invariant (Issue #210 & DEF-CR-02):
    # Default starting armor & shield to equipped ONLY when equipment items lack an explicit 'equipped' field
    # (i.e. fresh starting gear initialization). Never override explicit user choice (equipped: False).
    # Furthermore, classes with Unarmored Defense (Monk, Barbarian) must never auto-equip armor.
    has_unassigned_equipment = any(
        isinstance(item, dict) and "equipped" not in item for item in char_data.get("equipment", [])
    )
    has_any_equipped = any(
        isinstance(item, dict) and item.get("equipped", False)
        for item in char_data.get("equipment", [])
    )

    char_class_lower = (char_data.get("char_class") or "").lower()
    classes_list = char_data.get("classes", []) or []
    all_class_names = {char_class_lower}
    for c in classes_list:
        c_name = (c.get("class_name") if isinstance(c, dict) else str(c)).lower()
        if c_name:
            all_class_names.add(c_name)

    features_list = char_data.get("features_traits", []) or []
    has_monk_unarmored = "monk" in all_class_names or any(
        "unarmored defense" in (f.get("name") if isinstance(f, dict) else str(f)).lower()
        and ("monk" in str(f).lower() or "wisdom" in str(f).lower())
        for f in features_list
    )

    should_auto_equip = (
        not has_any_equipped
        and bool(char_data.get("equipment"))
        and (is_initial_sync or has_unassigned_equipment)
    )
    if should_auto_equip:
        armor_profs = get_character_armor_proficiencies(char_data, class_data)
        all_catalog_items = _merge_homebrew_items(repo.get_all_items(), homebrew_content)

        best_armor_idx = None
        best_armor_ac = -1
        best_shield_idx = None

        for idx, equip in enumerate(char_data["equipment"]):
            if not isinstance(equip, dict):
                continue
            item_name = (equip.get("name") or "").strip()
            item_data = _find_catalog_item(item_name, all_catalog_items)
            item_type = (item_data.get("type") if item_data else "").lower()
            lower_name = item_name.lower()

            # Shield detection
            if _is_shield_item(item_name, item_data):
                if (
                    "shields" in armor_profs or "all armor" in armor_profs
                ) and best_shield_idx is None:
                    best_shield_idx = idx
                continue

            # Armor detection
            req_prof = None
            if "light armor" in item_type or "light" in item_type:
                req_prof = "light armor"
            elif "medium armor" in item_type or "medium" in item_type:
                req_prof = "medium armor"
            elif "heavy armor" in item_type or "heavy" in item_type:
                req_prof = "heavy armor"
            elif item_data and "ac_base" in item_data:
                req_prof = item_type if "armor" in item_type else None
            else:
                if any(k in lower_name for k in ("plate", "chain mail", "splint", "ring mail")):
                    req_prof = "heavy armor"
                elif any(
                    k in lower_name
                    for k in ("scale", "breastplate", "chain shirt", "hide", "half plate")
                ):
                    req_prof = "medium armor"
                elif any(k in lower_name for k in ("leather", "padded")):
                    req_prof = "light armor"

            if req_prof and (
                req_prof in armor_profs
                or "all armor" in armor_profs
                or (item_data and item_data.get("ignore_proficiency"))
            ):
                base_ac = item_data.get("ac_base", 10) if item_data else 10
                if base_ac == 10:
                    try:
                        val = int(equip.get("ac_bonus", 0) or 0)
                        if val >= 10:
                            base_ac = val
                    except (ValueError, TypeError):
                        pass
                if base_ac > best_armor_ac:
                    best_armor_ac = base_ac
                    best_armor_idx = idx

        if best_armor_idx is not None and not has_monk_unarmored:
            char_data["equipment"][best_armor_idx]["equipped"] = True
        if best_shield_idx is not None and not has_monk_unarmored:
            char_data["equipment"][best_shield_idx]["equipped"] = True

    normalized_ft = []
    for ft in char_data.get("features_traits", []):
        entry = None
        if isinstance(ft, str):
            entry = {"name": ft, "description": "Imported feature"}
        elif hasattr(ft, "model_dump"):
            entry = ft.model_dump()
        elif isinstance(ft, dict):
            entry = dict(ft)

        if not entry:
            continue

        name_lower = str(entry.get("name") or "").strip().lower()
        desc_lower = str(entry.get("description") or "").strip().lower()

        # Discard invalid level-up metadata choices captured as traits
        if (
            name_lower in ("roll", "average", "manual")
            or "selected for level_up_class" in desc_lower
            or "selected for hp_method" in desc_lower
            or "selected for hp_bonus_included" in desc_lower
        ):
            continue

        normalized_ft.append(entry)
    char_data["features_traits"] = normalized_ft

    # Normalize spells: ensure lists of string spell names across cantrips and leveled slots
    raw_spells = char_data.get("spells")
    if hasattr(raw_spells, "model_dump"):
        raw_spells = raw_spells.model_dump()

    if isinstance(raw_spells, dict):
        normalized_spells: dict[str, list[str]] = {f"level_{i}": [] for i in range(1, 10)}
        normalized_spells["cantrips"] = []
        for lvl_k in ["cantrips"] + [f"level_{i}" for i in range(1, 10)]:
            val = raw_spells.get(lvl_k) or []
            if isinstance(val, list):
                for item in val:
                    if isinstance(item, dict):
                        s_name = item.get("name") or item.get("spell_name")
                        if s_name:
                            normalized_spells[lvl_k].append(str(s_name).strip())
                    elif item is not None and str(item).strip():
                        normalized_spells[lvl_k].append(str(item).strip())
            elif isinstance(val, (str, dict)):
                item = val
                if isinstance(item, dict):
                    s_name = item.get("name") or item.get("spell_name")
                    if s_name:
                        normalized_spells[lvl_k].append(str(s_name).strip())
                elif str(item).strip():
                    normalized_spells[lvl_k].append(str(item).strip())
        for k, val in raw_spells.items():
            if k not in normalized_spells:
                if isinstance(val, list):
                    normalized_spells[k] = [
                        s_name
                        for item in val
                        if (
                            s_name := str(
                                (item.get("name") or item.get("spell_name") or "")
                                if isinstance(item, dict)
                                else ("" if item is None else item)
                            ).strip()
                        )
                    ]
        char_data["spells"] = normalized_spells
    elif isinstance(raw_spells, list):
        normalized_spells = {f"level_{i}": [] for i in range(1, 10)}
        normalized_spells["cantrips"] = []
        try:
            all_spells_list = repo.get_all_spells(edition)
            spell_lvl_map = {
                s["name"].lower(): s.get("level", 1)
                for s in all_spells_list
                if isinstance(s, dict) and "name" in s
            }
        except Exception:
            spell_lvl_map = {}

        for item in raw_spells:
            if isinstance(item, dict):
                s_name = (item.get("name") or item.get("spell_name") or "").strip()
                lvl = item.get("level")
            elif item is not None:
                s_name = str(item).strip()
                lvl = None
            else:
                continue

            if not s_name:
                continue

            if lvl is None:
                lvl = spell_lvl_map.get(s_name.lower(), 1)

            if lvl == 0 or str(lvl).lower() == "cantrip":
                lvl_key = "cantrips"
            elif isinstance(lvl, int) and 1 <= lvl <= 9:
                lvl_key = f"level_{lvl}"
            else:
                lvl_key = "level_1"

            normalized_spells[lvl_key].append(s_name)

        char_data["spells"] = normalized_spells

    if "prepared_spells" in char_data and isinstance(char_data["prepared_spells"], list):
        char_data["prepared_spells"] = [
            ps_name
            for ps in char_data["prepared_spells"]
            if (
                ps_name := str(
                    (ps.get("name") or ps.get("spell_name") or "")
                    if isinstance(ps, dict)
                    else ("" if ps is None else ps)
                ).strip()
            )
        ]

    is_2024 = (
        "2024" in str(edition)
        or "2024" in str(char_data.get("dnd_edition") or "")
        or "2024" in str(char_data.get("ruleset_version") or "")
    )
    if is_2024:
        # Filter out legacy 2014 background combat/roleplay traits early
        legacy_bg_features = {
            "stand your ground",
            "military rank",
            "shelter of the faithful",
            "rustic hospitality",
            "criminal contact",
            "guild membership",
            "position of privilege",
            "researcher",
            "watcher's eye",
            "by popular demand",
            "false identity",
        }
        if char_data.get("features_traits"):
            char_data["features_traits"] = [
                f
                for f in char_data["features_traits"]
                if not (isinstance(f, dict) and (f.get("name") or "").lower() in legacy_bg_features)
            ]

        # Inject 2024 Background Origin Feat early so Tough (+2 HP/lvl) and Alert (+PB Init) apply during HP/Init calculation
        bg = (char_data.get("background") or "").strip().lower()
        origin_feat_map = {
            "guard": {
                "name": "Origin Feat: Alert",
                "description": "2024 Origin Feat: Add Proficiency Bonus (+3) to Initiative rolls and swap initiative with a willing ally.",
            },
            "soldier": {
                "name": "Origin Feat: Savage Attacker",
                "description": "2024 Origin Feat: Reroll weapon damage dice once per turn.",
            },
            "farmer": {
                "name": "Origin Feat: Tough",
                "description": "2024 Origin Feat: Gain +2 HP per level.",
            },
            "acolyte": {
                "name": "Origin Feat: Magic Initiate (Cleric)",
                "description": "2024 Origin Feat: Learn 2 Cleric cantrips and one 1st-level Cleric spell.",
            },
            "artisan": {
                "name": "Origin Feat: Crafter",
                "description": "2024 Origin Feat: Gain proficiency with 3 Artisan's Tools, 20% nonmagical item discount, and Fast Crafting.",
            },
            "charlatan": {
                "name": "Origin Feat: Skilled",
                "description": "2024 Origin Feat: Gain proficiency in 3 skills or tools of your choice.",
            },
            "criminal": {
                "name": "Origin Feat: Alert",
                "description": "2024 Origin Feat: Add Proficiency Bonus to Initiative rolls.",
            },
            "entertainer": {
                "name": "Origin Feat: Musician",
                "description": "2024 Origin Feat: Gain proficiency with 3 Musical Instruments and grant Heroic Inspiration after a rest.",
            },
            "guide": {
                "name": "Origin Feat: Magic Initiate (Druid)",
                "description": "2024 Origin Feat: Learn 2 Druid cantrips and one 1st-level Druid spell.",
            },
            "hermit": {
                "name": "Origin Feat: Healer",
                "description": "2024 Origin Feat: Use a Healer's Kit as a Utilize action to expend a Hit Die + PB and reroll 1s on healing dice.",
            },
            "sage": {
                "name": "Origin Feat: Magic Initiate (Wizard)",
                "description": "2024 Origin Feat: Learn 2 Wizard cantrips and one 1st-level Wizard spell.",
            },
            "noble": {
                "name": "Origin Feat: Skilled",
                "description": "2024 Origin Feat: Gain proficiency in 3 skills of your choice.",
            },
            "sailor": {
                "name": "Origin Feat: Tavern Brawler",
                "description": "2024 Origin Feat: Re-roll 1s on unarmed strikes and shove as bonus action.",
            },
            "scribe": {
                "name": "Origin Feat: Skilled",
                "description": "2024 Origin Feat: Gain proficiency in 3 skills or tools of your choice.",
            },
            "wayfarer": {
                "name": "Origin Feat: Lucky",
                "description": "2024 Origin Feat: Gain Luck Points equal to Proficiency Bonus to grant Advantage on d20 Tests or impose Disadvantage on enemy attacks.",
            },
            "custom": {
                "name": "Origin Feat: Skilled",
                "description": "2024 Origin Feat: Gain proficiency in 3 skills of your choice.",
            },
        }

        origin_feat_keywords = (
            "origin feat",
            "alert",
            "savage attacker",
            "skilled",
            "tough",
            "magic initiate",
            "tavern brawler",
            "musician",
            "crafter",
            "healer",
            "lucky",
        )
        has_origin_feat = any(
            any(kw in (f.get("name") or "").lower() for kw in origin_feat_keywords)
            for f in char_data.get("features_traits", [])
            if isinstance(f, dict)
        )
        if not has_origin_feat:
            bg_data = repo.get_background_data(bg, "2024") if bg else None
            origin_info = origin_feat_map.get(bg)
            if not origin_info and bg_data and bg_data.get("feat"):
                feat_lbl = str(bg_data["feat"]).strip()
                if "any origin feat" not in feat_lbl.lower():
                    origin_info = {
                        "name": f"Origin Feat: {feat_lbl}",
                        "description": f"2024 Origin Feat granted by {bg_data.get('name', bg)} background.",
                    }
            if not origin_info:
                origin_info = origin_feat_map["custom"]
            char_data.setdefault("features_traits", []).append(origin_info)

    # Pre-compute merged items list ONCE (not per equipment item)
    all_items = _merge_homebrew_items(repo.get_all_items(), homebrew_content)

    equip_hp_bonus = 0
    equip_speed_bonus = 0
    equip_init_bonus = 0
    equip_atk_bonus = 0
    equip_dmg_bonus = 0
    equip_save_bonus = 0
    equip_save_bonuses = {}
    equip_check_bonus = 0
    equip_spell_atk_bonus = 0
    equip_spell_dc_bonus = 0
    equip_bow_dmg_bonus = 0
    attuned_equip_count = 0
    seen_bow_bonus_names: set[str] = set()
    pending_stat_bonuses: list[tuple[str, int, Optional[int]]] = []
    pending_stat_sets: list[tuple[str, int]] = []

    for equip in [] if magic_items_suppressed else char_data["equipment"]:
        if not isinstance(equip, dict) or not equip.get("equipped", False):
            continue
        if equip.get("attuned", False):
            attuned_equip_count += 1
            if attuned_equip_count > max_attuned:
                continue

        item_has_explicit_save = False
        item_has_explicit_check = False
        item_has_explicit_spell_atk = False
        item_has_explicit_spell_dc = False
        for i in [1, 2]:
            raw_mod = equip.get(f"mod{i}")
            if not raw_mod:
                continue

            attr_key = str(raw_mod).upper().strip()
            try:
                bonus_val = int(equip.get(f"val{i}") or 0)
            except (ValueError, TypeError):
                bonus_val = 0

            if not attr_key or attr_key == "NONE" or bonus_val == 0:
                continue

            if attr_key in stats:
                pending_stat_bonuses.append((attr_key, bonus_val, None))
            elif attr_key == "HP":
                equip_hp_bonus += bonus_val
            elif attr_key in ["SPD", "SPEED"]:
                equip_speed_bonus += bonus_val
            elif attr_key in ["INIT", "INITIATIVE"]:
                equip_init_bonus += bonus_val
            elif attr_key in ["ATK", "HIT", "ATTACK"]:
                equip_atk_bonus += bonus_val
            elif attr_key in ["DMG", "DAMAGE"]:
                equip_dmg_bonus += bonus_val
            elif attr_key in ["SAVES", "SAVE"]:
                equip_save_bonus += bonus_val
                item_has_explicit_save = True
            elif attr_key in ["CHECKS", "CHECK", "ABILITY_CHECKS", "SKILLS"]:
                equip_check_bonus += bonus_val
                item_has_explicit_check = True
            elif attr_key in ["SPELL_ATK", "SPELL_ATTACK"]:
                equip_spell_atk_bonus += bonus_val
                item_has_explicit_spell_atk = True
            elif attr_key in ["SPELL_DC", "SPELL_SAVE_DC"]:
                equip_spell_dc_bonus += bonus_val
                item_has_explicit_spell_dc = True
            elif attr_key.endswith("_SAVE"):
                stat_save = attr_key.split("_")[0]
                if stat_save in ["STR", "DEX", "CON", "INT", "WIS", "CHA"]:
                    equip_save_bonuses[stat_save] = equip_save_bonuses.get(stat_save, 0) + bonus_val

        item_data = _find_catalog_item(equip.get("name", ""), all_items)

        if item_data and "stat_set" in item_data:
            for stat, val in item_data["stat_set"].items():
                pending_stat_sets.append((stat, int(val)))
        if item_data and "stat_bonus" in item_data:
            raw_stat_max = item_data.get("stat_max")
            stat_max_cap = int(raw_stat_max) if raw_stat_max is not None else None
            for stat, val in item_data["stat_bonus"].items():
                pending_stat_bonuses.append((stat, int(val), stat_max_cap))
        if not item_has_explicit_save:
            raw_save = (
                item_data.get("save_bonus")
                if item_data and item_data.get("save_bonus")
                else equip.get("save_bonus")
            )
            if raw_save:
                try:
                    equip_save_bonus += int(raw_save or 0)
                except (ValueError, TypeError):
                    pass
        if not item_has_explicit_check:
            raw_check = (
                item_data.get("ability_check_bonus")
                if item_data and item_data.get("ability_check_bonus")
                else equip.get("ability_check_bonus")
            )
            if raw_check:
                try:
                    equip_check_bonus += int(raw_check or 0)
                except (ValueError, TypeError):
                    pass
        if not item_has_explicit_spell_atk:
            raw_s_atk = (
                item_data.get("spell_attack_bonus")
                if item_data and item_data.get("spell_attack_bonus")
                else equip.get("spell_attack_bonus")
            )
            if raw_s_atk:
                try:
                    equip_spell_atk_bonus += int(raw_s_atk or 0)
                except (ValueError, TypeError):
                    pass
        if not item_has_explicit_spell_dc:
            raw_s_dc = (
                item_data.get("spell_save_dc_bonus")
                if item_data and item_data.get("spell_save_dc_bonus")
                else equip.get("spell_save_dc_bonus")
            )
            if raw_s_dc:
                try:
                    equip_spell_dc_bonus += int(raw_s_dc or 0)
                except (ValueError, TypeError):
                    pass
        raw_bow_dmg = (
            item_data.get("bow_damage_bonus")
            if item_data and item_data.get("bow_damage_bonus")
            else equip.get("bow_damage_bonus")
        )
        if raw_bow_dmg:
            norm_bow_key = (
                str((item_data or {}).get("name") or equip.get("name") or "").strip().lower()
            )
            if norm_bow_key not in seen_bow_bonus_names:
                try:
                    equip_bow_dmg_bonus += int(raw_bow_dmg or 0)
                    if norm_bow_key:
                        seen_bow_bonus_names.add(norm_bow_key)
                except (ValueError, TypeError):
                    pass

    # Apply stat_max-capped bonuses (e.g. Belt of Dwarvenkind / Ioun Stones) before uncapped ones (Manuals/Tomes),
    # and apply all additive stat_bonus items BEFORE stat_set overrides for order-independence.
    for stat, val, stat_max_cap in sorted(pending_stat_bonuses, key=lambda item: item[2] is None):
        cur_val = stats.get(stat, 10)
        if stat_max_cap is not None:
            if cur_val < stat_max_cap:
                stats[stat] = min(stat_max_cap, cur_val + val)
        else:
            stats[stat] = cur_val + val
    for stat, val in pending_stat_sets:
        stats[stat] = max(stats.get(stat, 10), val)

    char_data["equip_stat_bonuses"] = {
        k: stats.get(k, 10) - base_stats.get(k, 10)
        for k in ["STR", "DEX", "CON", "INT", "WIS", "CHA"]
    }

    from backend.services.condition_rules import (
        compute_damage_defense_state,
        has_speed_zero_condition,
    )

    is_2024_eff = bool(is_2024 or "2024" in str(char_data.get("ruleset_version") or ""))
    exh_bypass_pre = bool(char_data.get("exhaustion_bypass", False))
    eff_exh_pre = (
        0 if exh_bypass_pre else max(0, min(6, int(char_data.get("exhaustion_level", 0) or 0)))
    )
    base_speed = char_data.get("base_speed")
    if base_speed is None:
        raw_speed = char_data.get("speed")
        speed_is_zero_locked = raw_speed == 0 and (
            has_speed_zero_condition(char_data.get("conditions"), is_2024_eff)
            or eff_exh_pre >= 6
            or (not is_2024_eff and eff_exh_pre >= 5)
        )
        if raw_speed in (None, 30) or speed_is_zero_locked:
            race_info = (
                repo.get_race_data(str(char_data.get("race")), edition)
                if char_data.get("race")
                else None
            )
            if isinstance(race_info, dict) and isinstance(race_info.get("speed"), int):
                raw_speed = race_info["speed"]
            elif speed_is_zero_locked:
                raw_speed = 30
        base_speed = raw_speed if isinstance(raw_speed, int) else 30
        char_data["base_speed"] = base_speed

    is_2024_sheet = bool(is_2024 or "2024" in str(char_data.get("ruleset_version") or ""))
    exhaustion_level = max(0, min(6, int(char_data.get("exhaustion_level", 0) or 0)))
    effective_exh = 0 if exhaustion_bypass else exhaustion_level
    exhaustion_penalty = (2 * effective_exh) if is_2024_sheet else 0
    char_data["exhaustion_level"] = exhaustion_level
    char_data["exhaustion_bypass"] = exhaustion_bypass
    char_data["magic_items_suppressed"] = magic_items_suppressed
    char_data["dm_modifiers"] = dm_mods

    dm_atk_bonus = int(dm_mods.get("attack_bonus", 0) or 0)
    dm_ac_bonus = int(dm_mods.get("ac_bonus", 0) or 0)
    dm_speed_bonus = int(dm_mods.get("speed_bonus", 0) or 0)
    dm_init_bonus = int(dm_mods.get("initiative_bonus", 0) or 0)
    dm_save_bonus = int(dm_mods.get("saving_throws_bonus", 0) or 0)
    dm_check_bonus = int(dm_mods.get("ability_checks_bonus", 0) or 0)
    dm_spell_dc_bonus = int(dm_mods.get("spell_save_dc_bonus", 0) or 0)
    dm_passive_bonus = int(dm_mods.get("passive_perception_bonus", 0) or 0)

    items_lookup = {
        str(i.get("name") or "").strip().lower(): i
        for i in all_items
        if isinstance(i, dict) and i.get("name")
    }
    feat_speed_bonus = calculate_feature_speed_bonus(
        char_data.get("features_traits", []), edition=edition, homebrew_content=homebrew_content
    )
    armor_speed_penalty, _ = get_heavy_armor_strength_penalty(char_data, items_lookup=items_lookup)
    char_data["heavy_armor_speed_penalty"] = armor_speed_penalty

    has_equipped_armor = False
    has_equipped_shield = False
    has_equipped_heavy_armor = False
    for eq in char_data.get("equipment", []) or []:
        if not isinstance(eq, dict) or not eq.get("equipped", False):
            continue
        eq_name = str(eq.get("name") or "").strip().lower()
        item_db = _find_catalog_item(eq_name, all_items)
        if _is_shield_item(eq_name, item_db):
            has_equipped_shield = True
            continue
        item_type = str((item_db or {}).get("type") or eq.get("type") or "").lower()
        if not (item_db and item_db.get("unarmored_only")) and (
            item_type.endswith("armor") or (item_db and "ac_base" in item_db)
        ):
            has_equipped_armor = True
            if "heavy armor" in item_type:
                has_equipped_heavy_armor = True

    monk_level = next(
        (
            int(c.get("level") or 0)
            for c in classes
            if str(c.get("class_name") or "").lower() == "monk"
        ),
        0,
    )
    barb_level = next(
        (
            int(c.get("level") or 0)
            for c in classes
            if str(c.get("class_name") or "").lower() == "barbarian"
        ),
        0,
    )
    class_speed_bonus = 0
    if monk_level >= 2 and not has_equipped_armor and not has_equipped_shield:
        class_speed_bonus += (
            30
            if monk_level >= 18
            else (
                25
                if monk_level >= 14
                else (20 if monk_level >= 10 else (15 if monk_level >= 6 else 10))
            )
        )
    if barb_level >= 5 and not has_equipped_heavy_armor:
        class_speed_bonus += 10

    raw_speed = max(
        0,
        base_speed
        + equip_speed_bonus
        + feat_speed_bonus
        + class_speed_bonus
        - armor_speed_penalty
        + dm_speed_bonus,
    )
    if effective_exh >= 6:
        char_data["speed"] = 0
    elif is_2024_sheet:
        char_data["speed"] = max(0, raw_speed - (5 * effective_exh))
    elif effective_exh >= 5:
        char_data["speed"] = 0
    elif effective_exh >= 2:
        char_data["speed"] = raw_speed // 2
    else:
        char_data["speed"] = raw_speed

    # Non-destructive movement lock: Grappled/Restrained/Paralyzed/Unconscious/Petrified (+ Stunned in 2014)
    # set derived `speed` to 0 while keeping `base_speed` untouched for clean restoration.
    if has_speed_zero_condition(char_data.get("conditions"), is_2024_eff):
        char_data["speed"] = 0
    char_data["global_attack_bonus"] = equip_atk_bonus
    char_data["global_damage_bonus"] = equip_dmg_bonus
    char_data["initiative_bonus"] = equip_init_bonus + dm_init_bonus

    con_score = stats.get("CON", 10)
    dex_score = stats.get("DEX", 10)
    wis_score = stats.get("WIS", 10)

    prof_bonus = calculate_proficiency_bonus(level, class_data)
    char_data["proficiency_bonus"] = prof_bonus

    if not char_data.get("saving_throws"):
        saving_throws = []
        if class_data:
            sp = class_data.get("starting_proficiencies", {})
            raw_saves = sp.get("saving_throws", [])
            abbr_map = {
                "strength": "STR",
                "dexterity": "DEX",
                "constitution": "CON",
                "intelligence": "INT",
                "wisdom": "WIS",
                "charisma": "CHA",
                "str": "STR",
                "dex": "DEX",
                "con": "CON",
                "int": "INT",
                "wis": "WIS",
                "cha": "CHA",
            }
            for s in raw_saves:
                s_clean = str(s).strip().lower()
                if s_clean in abbr_map:
                    saving_throws.append(abbr_map[s_clean])

        if saving_throws:
            char_data["saving_throws"] = saving_throws
        elif class_data:
            raw_saves = class_data.get("primary_ability", [])
            clean_saves = []
            abbr_map = {
                "strength": "STR",
                "dexterity": "DEX",
                "constitution": "CON",
                "intelligence": "INT",
                "wisdom": "WIS",
                "charisma": "CHA",
                "str": "STR",
                "dex": "DEX",
                "con": "CON",
                "int": "INT",
                "wis": "WIS",
                "cha": "CHA",
            }
            for s in raw_saves:
                s_clean = str(s).strip().lower()
                if s_clean in abbr_map:
                    clean_saves.append(abbr_map[s_clean])
            char_data["saving_throws"] = clean_saves
    else:
        abbr_map = {
            "strength": "STR",
            "dexterity": "DEX",
            "constitution": "CON",
            "intelligence": "INT",
            "wisdom": "WIS",
            "charisma": "CHA",
            "str": "STR",
            "dex": "DEX",
            "con": "CON",
            "int": "INT",
            "wis": "WIS",
            "cha": "CHA",
        }
        clean_saves = []
        for s in char_data.get("saving_throws", []):
            s_clean = str(s).strip().lower()
            if s_clean in abbr_map:
                clean_saves.append(abbr_map[s_clean])
            elif s in ["STR", "DEX", "CON", "INT", "WIS", "CHA"]:
                clean_saves.append(s)
        char_data["saving_throws"] = clean_saves

    from backend.services.progression_service import get_hit_die_for_class

    hit_dice_list = []
    for cls in classes:
        cname = cls.get("class_name", "Fighter")
        c_level = cls.get("level", 1)
        hd_size = get_hit_die_for_class(cname, edition)
        if cname == char_class and class_data and "hit_die" in class_data:
            raw_die = class_data["hit_die"]
            hd_size = raw_die[1:] if raw_die.startswith("1d") else raw_die
        if hd_size.startswith("d"):
            hd_size = hd_size[1:]
        hit_dice_list.append(f"{c_level}d{hd_size}")

    hd_counts = {}
    for hd in hit_dice_list:
        parts = hd.split("d")
        if len(parts) == 2:
            hd_counts[parts[1]] = hd_counts.get(parts[1], 0) + int(parts[0])

    char_data["hit_dice"] = ", ".join(
        f"{count}d{size}"
        for size, count in sorted(hd_counts.items(), key=lambda x: int(x[0]), reverse=True)
    )

    features = char_data.get("features_traits", [])
    hp_bonus_per_level, _ = calculate_feature_hp_bonus_per_level(
        features,
        edition=edition,
        homebrew_content=homebrew_content,
        count_draconic=False,
    )
    flat_feat_hp = calculate_feature_flat_hp_bonus(
        features,
        edition=edition,
        homebrew_content=homebrew_content,
    )

    existing_hp = char_data.get("hp_max")
    stored_base_hp_max = char_data.get("base_hp_max")
    stored_pre_dm_hp_max = char_data.get("pre_dm_hp_max")
    prev_dm_hp = int(char_data.get("dm_hp_bonus_applied", 0) or 0)
    existing_hp, restored_from_unclamped_clamp = restore_base_hp_max(
        existing_hp, stored_base_hp_max, stored_pre_dm_hp_max
    )
    current_con_mod = get_modifier(con_score)
    con_mod_applied = char_data.get("con_mod_applied")
    if con_mod_applied is None:
        base_con = base_stats.get("CON", con_score)
        con_mod_applied = get_modifier(base_con)

    # Subclass Draconic Sorcery / Draconic Bloodline grants +1 HP per Sorcerer level
    has_draconic_feat = any(
        isinstance(f, dict) and "draconic resilience" in f.get("name", "").lower() for f in features
    )
    draconic_sorcerer_levels = 0
    has_sorcerer_class = any((cls.get("class_name") or "").lower() == "sorcerer" for cls in classes)
    for cls in classes:
        c_name = (cls.get("class_name") or "").lower()
        c_sub = (cls.get("subclass") or subclass or "").lower()
        c_lvl = int(cls.get("level", 1) or 1)
        if c_name == "sorcerer" and ("draconic" in c_sub or has_draconic_feat):
            if not is_2024_sheet or c_lvl >= 3 or has_draconic_feat:
                draconic_sorcerer_levels += c_lvl
    if draconic_sorcerer_levels == 0 and has_draconic_feat and not has_sorcerer_class:
        draconic_sorcerer_levels = level

    feat_hp_bonus = hp_bonus_per_level * level + draconic_sorcerer_levels + flat_feat_hp
    prev_feat_hp = char_data.get("feat_hp_bonus", 0)
    prev_equip_hp = char_data.get("equip_hp_bonus", 0)
    dm_hp_bonus = int(dm_mods.get("hp_max_bonus", 0) or 0)

    dm_offset_to_strip = 0 if restored_from_unclamped_clamp else prev_dm_hp
    con_delta = 0
    if existing_hp is not None and existing_hp > 0:
        base_existing_hp = max(1, existing_hp - prev_feat_hp - prev_equip_hp - dm_offset_to_strip)
        if con_mod_applied is not None and con_mod_applied != current_con_mod:
            con_delta = current_con_mod - con_mod_applied
            base_existing_hp += con_delta * level
    else:
        base_existing_hp = None

    hit_die_size = hit_dice_list[0].split("d")[1] if hit_dice_list else "10"
    if not hit_die_size.startswith("d"):
        hit_die_size = "d" + hit_die_size

    base_hp = calculate_hp(
        hit_die_size, level, con_score, existing_hp=base_existing_hp, hit_dice_list=hit_dice_list
    )
    unclamped_hp_max = base_hp + feat_hp_bonus + equip_hp_bonus + dm_hp_bonus
    char_data["hp_max"] = max(1, unclamped_hp_max)
    char_data["feat_hp_bonus"] = feat_hp_bonus
    char_data["equip_hp_bonus"] = equip_hp_bonus
    char_data["dm_hp_bonus_applied"] = dm_hp_bonus
    char_data["con_mod_applied"] = current_con_mod

    feat_hp_delta = feat_hp_bonus - prev_feat_hp if existing_hp is not None else 0
    total_hp_delta = con_delta * level + feat_hp_delta
    if total_hp_delta != 0 and char_data.get("hp_current") is not None:
        char_data["hp_current"] = max(
            0, min(char_data["hp_max"], char_data["hp_current"] + total_hp_delta)
        )
    elif char_data.get("hp_current") is not None:
        char_data["hp_current"] = max(0, min(char_data["hp_max"], char_data["hp_current"]))

    effective_exh = 0 if exhaustion_bypass else exhaustion_level
    is_halved_by_exh = not is_2024_sheet and effective_exh >= 4
    pre_dm_hp_max = max(1, base_hp + feat_hp_bonus + equip_hp_bonus)

    if unclamped_hp_max < 1:
        char_data["pre_dm_hp_max"] = pre_dm_hp_max
        char_data["base_hp_max"] = None
        if is_halved_by_exh and char_data.get("hp_current") is not None:
            char_data["hp_current"] = max(0, min(1, char_data["hp_current"]))
    elif is_halved_by_exh:
        full_hp_max = char_data["hp_max"]
        char_data["pre_dm_hp_max"] = None
        char_data["base_hp_max"] = full_hp_max
        halved_hp = max(1, full_hp_max // 2)
        char_data["hp_max"] = halved_hp
        if char_data.get("hp_current") is not None:
            char_data["hp_current"] = max(0, min(halved_hp, char_data["hp_current"]))
    else:
        char_data["pre_dm_hp_max"] = None
        char_data["base_hp_max"] = None

    char_data["armor_class"], char_data["ac_breakdown"] = calculate_ac(
        dex_score,
        char_data.get("equipment", []),
        char_data.get("features_traits", []),
        wis_score=wis_score,
        con_score=con_score,
        homebrew_content=homebrew_content,
        return_breakdown=True,
        cha_score=stats.get("CHA", 10),
        subclass=subclass,
        edition=edition,
        max_attunement=max_attuned,
        char_class=char_class,
        dm_ac_bonus=dm_ac_bonus,
        suppress_magic_items=magic_items_suppressed,
        classes=classes,
        char_level=level,
    )

    # Skill Proficiencies Synchronization: Ensure skill_proficiencies contains Perception if Passive Perception or Perception skill has proficiency bonus on initial import/forge
    skill_profs = list(char_data.get("skill_proficiencies", []))
    wis_mod = get_modifier(wis_score)
    pass_perc = char_data.get("passive_perception")

    if (
        is_initial_sync
        and pass_perc is not None
        and pass_perc >= 10 + wis_mod + prof_bonus
        and "Perception" not in skill_profs
    ):
        skill_profs.append("Perception")

    temp_skills = calculate_skills(
        stats, prof_bonus, skill_profs, char_data.get("skill_expertise", [])
    )
    for skill_name, skill_val in temp_skills.items():
        from backend.core.constants import SKILLS_BY_ABILITY

        ability_for_skill = next(
            (ab for ab, s_list in SKILLS_BY_ABILITY.items() if skill_name in s_list), None
        )
        if ability_for_skill:
            ab_mod = get_modifier(stats.get(ability_for_skill, 10))
            if skill_val >= ab_mod + prof_bonus and skill_name not in skill_profs:
                skill_profs.append(skill_name)

    char_data["skill_proficiencies"] = list(dict.fromkeys(skill_profs))

    jack = has_jack_of_all_trades(char_data)
    remarkable = has_remarkable_athlete(char_data, edition=edition)

    # Observant feat (+5 bonus to passive Wisdom (Perception) under 2014 rules) & item bonuses
    passive_bonus = 0
    if not is_2024_sheet:
        for f in char_data.get("features_traits", []) or []:
            fname = (f.get("name") if isinstance(f, dict) else str(f)).lower()
            if "observant" in fname:
                passive_bonus += 5
                break
    passive_bonus += int(char_data.get("passive_perception_bonus") or 0)

    disadv_passive_penalty = 5 if (not is_2024_sheet and effective_exh >= 1) else 0
    char_data["passive_perception"] = calculate_passive_perception(
        wis_score,
        prof_bonus,
        char_data["skill_proficiencies"],
        char_data.get("skill_expertise", []),
        half_prof=jack,
        bonus_modifier=passive_bonus + equip_check_bonus,
        exhaustion_penalty=exhaustion_penalty,
        disadvantage_penalty=disadv_passive_penalty,
        dm_bonus=dm_check_bonus + dm_passive_bonus,
    )

    # 2014 RAW: Remarkable Athlete grants +ceil(PB/2) to physical checks.
    # 2024 RAW: Remarkable Athlete grants Advantage on Athletics checks (no flat numerical bonus).
    char_data["skills"] = calculate_skills(
        stats,
        prof_bonus,
        char_data["skill_proficiencies"],
        char_data.get("skill_expertise", []),
        half_prof_all=jack,
        half_prof_phys=(remarkable and not is_2024),
    )

    # 2024 RAW: Cleric Divine Order (Thaumaturge) adds +max(1, WIS mod) to Arcana & Religion;
    # Druid Primal Order (Magician) adds +max(1, WIS mod) to Arcana & Nature.
    ft_names_low = [
        (f.get("name") if isinstance(f, dict) else str(f)).strip().lower()
        for f in (char_data.get("features_traits") or [])
    ]
    if is_2024_sheet:
        order_wis_bonus = max(1, get_modifier(wis_score))
        has_thaumaturge = any("thaumaturge" in fn and "protector" not in fn for fn in ft_names_low)
        has_magician = any(
            "warden" not in fn
            and (
                "primal order: magician" in fn
                or fn == "magician"
                or ("magician" in fn and ("primal" in fn or "druid" in fn))
            )
            for fn in ft_names_low
        )
        if has_thaumaturge:
            for sk in ("Arcana", "Religion"):
                if sk in char_data["skills"]:
                    char_data["skills"][sk] += order_wis_bonus
        if has_magician:
            for sk in ("Arcana", "Nature"):
                if sk in char_data["skills"]:
                    char_data["skills"][sk] += order_wis_bonus

    # Saving Throw Proficiencies & Passive Bonuses (Diamond Soul, Slippery Mind, Aura of Protection, Soul of Artifice)
    _save_alias_map = {
        "STRENGTH": "STR",
        "DEXTERITY": "DEX",
        "CONSTITUTION": "CON",
        "INTELLIGENCE": "INT",
        "WISDOM": "WIS",
        "CHARISMA": "CHA",
    }

    def _class_lvl(target_name: str) -> int:
        tot = sum(
            int(c.get("level") or 0)
            for c in classes
            if str(c.get("class_name") or "").strip().lower() == target_name
        )
        if tot == 0 and (char_class or "").strip().lower() == target_name:
            tot = int(level or 1)
        return tot

    paladin_lvl = _class_lvl("paladin")
    rogue_lvl_for_saves = _class_lvl("rogue")
    artificer_lvl = _class_lvl("artificer")

    norm_saves: list[str] = []
    for s in char_data.get("saving_throws", []) or []:
        s_up = str(s or "").strip().upper()
        s_code = _save_alias_map.get(s_up, s_up[:3] if len(s_up) > 3 else s_up)
        if s_code in ("STR", "DEX", "CON", "INT", "WIS", "CHA") and s_code not in norm_saves:
            norm_saves.append(s_code)

    if monk_level >= 14 or any("diamond soul" in fn for fn in ft_names_low):
        for s_code in ("STR", "DEX", "CON", "INT", "WIS", "CHA"):
            if s_code not in norm_saves:
                norm_saves.append(s_code)
    if rogue_lvl_for_saves >= 15 or any("slippery mind" in fn for fn in ft_names_low):
        if "WIS" not in norm_saves:
            norm_saves.append("WIS")
        if is_2024 and "CHA" not in norm_saves:
            norm_saves.append("CHA")

    char_data["saving_throws"] = norm_saves

    aura_of_protection_bonus = (
        max(1, get_modifier(stats.get("CHA", 10)))
        if (paladin_lvl >= 6 or any("aura of protection" in fn for fn in ft_names_low))
        else 0
    )
    soul_of_artifice_bonus = 0
    if not magic_items_suppressed and (
        artificer_lvl >= 20 or any("soul of artifice" in fn for fn in ft_names_low)
    ):
        attuned_count = sum(
            1
            for eq in (char_data.get("equipment") or [])
            if isinstance(eq, dict) and eq.get("attuned", False)
        )
        soul_of_artifice_bonus = min(max_attuned, attuned_count)

    char_data["saving_throw_values"] = calculate_saving_throws(stats, prof_bonus, norm_saves)
    feature_save_bonus = aura_of_protection_bonus + soul_of_artifice_bonus
    if feature_save_bonus > 0 or equip_save_bonus > 0 or equip_save_bonuses:
        for s in ["STR", "DEX", "CON", "INT", "WIS", "CHA"]:
            bonus_to_add = feature_save_bonus + equip_save_bonus + equip_save_bonuses.get(s, 0)
            if bonus_to_add:
                char_data["saving_throw_values"][s] = (
                    char_data["saving_throw_values"].get(s, 0) + bonus_to_add
                )
    if exhaustion_penalty > 0 or dm_check_bonus != 0 or equip_check_bonus != 0:
        for sk in char_data["skills"]:
            char_data["skills"][sk] += equip_check_bonus + dm_check_bonus - exhaustion_penalty
    if exhaustion_penalty > 0 or dm_save_bonus != 0:
        for st in char_data["saving_throw_values"]:
            char_data["saving_throw_values"][st] += dm_save_bonus - exhaustion_penalty

    init_bonus = 0
    has_init_prof = bool(char_data.get("initiative_proficiency", False))
    feat_lookup = build_feat_lookup(edition, homebrew_content=homebrew_content)
    seen_init_feats: set[str] = set()
    for f in features:
        if not isinstance(f, dict):
            continue
        resolved = resolve_known_feat(f.get("name"), feat_lookup, source=f.get("source"))
        feat_data = resolved[1] if resolved else None
        canon_low = resolved[0].lower() if resolved else ""
        if resolved and not is_feat_repeatable(feat_data, canon_low):
            if canon_low in seen_init_feats:
                continue
            seen_init_feats.add(canon_low)
        if feat_data:
            init_bonus += feat_data.get("initiative_bonus", 0)
            if feat_data.get("initiative_proficiency", False) and not has_init_prof:
                init_bonus += prof_bonus
                has_init_prof = True
        if (
            f.get("initiative_proficiency", False)
            and not (feat_data and feat_data.get("initiative_proficiency", False))
            and not has_init_prof
        ):
            init_bonus += prof_bonus
            has_init_prof = True

    if not has_init_prof:
        if not is_2024:
            if remarkable:
                init_bonus += math.ceil(prof_bonus / 2)
            elif jack:
                init_bonus += prof_bonus // 2
        # In 2024 Revision:
        # - Remarkable Athlete grants Advantage on Initiative rolls (no flat bonus).
        # - Jack of All Trades applies only to skill checks, not Initiative.

    char_data["initiative_modifier"] = (
        get_modifier(dex_score)
        + init_bonus
        + char_data.get("initiative_bonus", 0)
        + equip_check_bonus
        + dm_check_bonus
        - exhaustion_penalty
    )

    has_init_adv = False
    has_ath_adv = False
    if is_2024 and remarkable:
        has_init_adv = True
        has_ath_adv = True

    for f in char_data.get("features_traits", []) or []:
        fname = (f.get("name") if isinstance(f, dict) else str(f)).lower()
        if "feral instinct" in fname:
            has_init_adv = True
        if isinstance(f, dict):
            if f.get("initiative_advantage"):
                has_init_adv = True
            if f.get("athletics_advantage"):
                has_ath_adv = True

    if not magic_items_suppressed:
        init_attuned_count = 0
        for eq in char_data.get("equipment", []) or []:
            if not isinstance(eq, dict) or not eq.get("equipped", False):
                continue
            if eq.get("attuned", False):
                init_attuned_count += 1
                if init_attuned_count > max_attuned:
                    continue
            eq_name = (eq.get("name") or "").lower()
            eq_db = _find_catalog_item(eq_name, all_items)
            if (
                "weapon of warning" in eq_name
                or "sentinel shield" in eq_name
                or (eq_db and eq_db.get("initiative_advantage"))
            ):
                has_init_adv = True

    char_data["initiative_advantage"] = has_init_adv
    char_data["athletics_advantage"] = has_ath_adv

    use_martial_arts = monk_level >= 1 and not has_equipped_armor and not has_equipped_shield
    martial_arts_die = None
    if use_martial_arts:
        if is_2024_sheet:
            martial_arts_die = (
                "1d12"
                if monk_level >= 17
                else ("1d10" if monk_level >= 11 else ("1d8" if monk_level >= 5 else "1d6"))
            )
        else:
            martial_arts_die = (
                "1d10"
                if monk_level >= 17
                else ("1d8" if monk_level >= 11 else ("1d6" if monk_level >= 5 else "1d4"))
            )

    weapon_profs = get_character_weapon_proficiencies(char_data, class_data)
    char_data["weapon_proficiencies"] = sorted(weapon_profs)

    weapons = char_data.get("weapons", [])
    updated_weapons = []
    edited_weapon_rows = weapon_deltas.get("edited_rows", {}) if weapon_deltas else {}
    from backend.core.schemas import Weapon

    for idx, w in enumerate(weapons):
        w_dict = (
            w
            if isinstance(w, dict)
            else (w.model_dump() if hasattr(w, "model_dump") else {"name": str(w)})
        )

        idx_str = str(idx)
        if idx_str in edited_weapon_rows:
            changes = edited_weapon_rows[idx_str]
            normalized_changes = Weapon.normalize_dict(changes)
            w_dict.update(normalized_changes)

            combat_keys = {"attack_bonus", "damage_dice", "damage_bonus"}
            if (
                any(k in combat_keys for k in normalized_changes)
                and "is_custom" not in normalized_changes
            ):
                w_dict["is_custom"] = True
            if (
                "attack_bonus" in normalized_changes
                and "exhaustion_attack_penalty_applied" not in normalized_changes
            ):
                w_dict["exhaustion_attack_penalty_applied"] = 0

            if any(k in ["damage_dice", "damage_bonus"] for k in normalized_changes):
                w_dict["damage"] = rebuild_damage_formula(
                    w_dict.get("damage_dice"), w_dict.get("damage_bonus")
                )

        updated_weapons.append(
            calculate_weapon_stats(
                w_dict,
                stats,
                prof_bonus,
                homebrew_content,
                features_traits=char_data.get("features_traits", []),
                suppress_magic_items=magic_items_suppressed,
                martial_arts_die=martial_arts_die,
                use_martial_arts=use_martial_arts,
                weapon_proficiencies=weapon_profs,
                bow_damage_bonus=equip_bow_dmg_bonus,
            )
        )

    if weapon_deltas and "deleted_rows" in weapon_deltas:
        deleted_indices = sorted(weapon_deltas["deleted_rows"], reverse=True)
        for idx in deleted_indices:
            if idx < len(updated_weapons):
                updated_weapons.pop(idx)

    if weapon_deltas and "added_rows" in weapon_deltas:
        for row in weapon_deltas["added_rows"]:
            new_w_data = Weapon.normalize_dict(row)
            new_w = {
                "name": new_w_data.get("name", "New Weapon"),
                "magic_bonus": int(new_w_data.get("magic_bonus", 0)),
                "attack_bonus": new_w_data.get("attack_bonus", "+0"),
                "damage_dice": new_w_data.get("damage_dice", "1d4"),
                "damage_bonus": new_w_data.get("damage_bonus", "+0"),
                "properties": new_w_data.get("properties", ""),
                "range": new_w_data.get("range", ""),
                "is_custom": new_w_data.get("is_custom", False),
            }
            new_w = calculate_weapon_stats(
                new_w,
                stats,
                prof_bonus,
                homebrew_content,
                features_traits=char_data.get("features_traits", []),
                suppress_magic_items=magic_items_suppressed,
                martial_arts_die=martial_arts_die,
                use_martial_arts=use_martial_arts,
                weapon_proficiencies=weapon_profs,
                bow_damage_bonus=equip_bow_dmg_bonus,
            )
            updated_weapons.append(new_w)

    for w in updated_weapons:
        apply_character_weapon_modifiers(w, char_data)

    char_data["weapons"] = updated_weapons

    # Infer & Calculate Spellcasting Stats (DC & Attack Bonus)
    def _has_populated_spells(spells_val: Any) -> bool:
        if isinstance(spells_val, dict):
            return any(isinstance(v, list) and len(v) > 0 for v in spells_val.values())
        if isinstance(spells_val, list):
            return len(spells_val) > 0
        return False

    def _has_populated_spell_slots(slots_val: Any) -> bool:
        if isinstance(slots_val, dict):
            for v in slots_val.values():
                if isinstance(v, dict) and int(v.get("max", 0) or 0) > 0:
                    return True
                if isinstance(v, int) and v > 0:
                    return True
        return False

    def _norm_sp_name(raw_name: Any) -> str:
        return str(raw_name or "").strip().lower().replace("\u2019", "'").replace("\u2018", "'")

    def _get_innate_racial_spell_info() -> tuple[set[str], Optional[str]]:
        r_name = str(char_data.get("race") or "").strip()
        r_data = repo.get_race_data(r_name, edition) if r_name else None
        innate = (r_data or {}).get("innate_spells") or {}
        names: set[str] = set()
        for sp_list in (innate.get("by_level") or {}).values():
            for sp_n in sp_list or []:
                nm = _norm_sp_name(sp_n)
                if nm:
                    names.add(nm)
        r_low = r_name.lower()
        if "high elf" in r_low or innate.get("cantrip_choice"):
            # Exclude all Wizard cantrips from Eldritch Knight auto-inference when Fighter has no leveled spells
            for sp in repo.get_all_spells(edition):
                if not isinstance(sp, dict):
                    continue
                sp_classes = [str(c).strip().lower() for c in (sp.get("classes") or [])]
                if str(sp.get("level", "")).lower() in ("0", "cantrip") and "wizard" in sp_classes:
                    sp_nm = _norm_sp_name(sp.get("name"))
                    if sp_nm:
                        names.add(sp_nm)
        return names, innate.get("ability")

    innate_spell_names, innate_spell_ability = _get_innate_racial_spell_info()

    def _has_non_racial_spells(spells_val: Any) -> bool:
        if isinstance(spells_val, dict):
            for bucket, v in spells_val.items():
                if not isinstance(v, list) or not v:
                    continue
                for item in v:
                    nm = (
                        item.get("name") or item.get("spell_name")
                        if isinstance(item, dict)
                        else str(item)
                    )
                    nm_low = _norm_sp_name(nm)
                    if not nm_low:
                        continue
                    if bucket == "cantrips":
                        if nm_low not in innate_spell_names:
                            return True
                    elif nm_low not in innate_spell_names:
                        return True
            return False
        if isinstance(spells_val, list):
            return any(
                _norm_sp_name(x.get("name") if isinstance(x, dict) else x) not in innate_spell_names
                for x in spells_val
            )
        return False

    fighter_entries = [
        c for c in classes if (c.get("class_name") or "").strip().lower() == "fighter"
    ]
    fighter_level = sum(int(c.get("level", 0) or 0) for c in fighter_entries)
    fighter_subclass = next(
        (c.get("subclass") for c in fighter_entries if c.get("subclass")), None
    ) or (char_data.get("subclass") if (char_class or "").lower() == "fighter" else None)

    standard_spell_abilities = {
        "wizard": "INT",
        "artificer": "INT",
        "cleric": "WIS",
        "druid": "WIS",
        "ranger": "WIS",
        "paladin": "CHA",
        "sorcerer": "CHA",
        "warlock": "CHA",
        "bard": "CHA",
    }
    caster_class_ability = next(
        (
            standard_spell_abilities[(c.get("class_name") or "").strip().lower()]
            for c in classes
            if (c.get("class_name") or "").strip().lower() in standard_spell_abilities
        ),
        None,
    )
    has_casting_class_in_classes = caster_class_ability is not None or any(
        "eldritch knight" in str(c.get("subclass") or "").lower()
        or "arcane trickster" in str(c.get("subclass") or "").lower()
        for c in classes
    )

    spell_ability = char_data.get("spell_ability")
    if not spell_ability or spell_ability == "None":
        if class_data and "spellcasting_ability" in class_data:
            spell_ability = class_data.get("spellcasting_ability")
        else:
            class_lower = (char_class or "").lower()
            subclass_lower = (classes[0].get("subclass") or char_data.get("subclass") or "").lower()
            feats_str = str(char_data.get("features_traits", [])).lower()
            if class_lower in standard_spell_abilities:
                spell_ability = standard_spell_abilities[class_lower]
            elif caster_class_ability is not None:
                spell_ability = caster_class_ability
            elif (
                "eldritch knight" in subclass_lower
                or "arcane trickster" in subclass_lower
                or "eldritch knight" in feats_str
                or "arcane trickster" in feats_str
                or (
                    class_lower == "fighter"
                    and fighter_level >= 3
                    and not fighter_subclass
                    and not has_casting_class_in_classes
                    and (
                        _has_populated_spell_slots(char_data.get("spell_slots"))
                        or _has_non_racial_spells(char_data.get("spells"))
                    )
                )
            ):
                spell_ability = "INT"
            elif (
                innate_spell_ability
                and _has_populated_spells(char_data.get("spells"))
                and not _has_non_racial_spells(char_data.get("spells"))
            ):
                spell_ability = innate_spell_ability
            elif (
                _has_populated_spells(char_data.get("spells"))
                or bool(char_data.get("prepared_spells"))
                or _has_populated_spell_slots(char_data.get("spell_slots"))
            ):
                mental_stats = {
                    "INT": stats.get("INT", 10),
                    "WIS": stats.get("WIS", 10),
                    "CHA": stats.get("CHA", 10),
                }
                spell_ability = max(mental_stats, key=mental_stats.get)

    if spell_ability and spell_ability != "None":
        char_data["spell_ability"] = spell_ability
        spell_stats = calculate_spell_stats(spell_ability, stats, prof_bonus)
        char_data["spell_save_dc"] = (
            spell_stats["spell_save_dc"] + equip_spell_dc_bonus + dm_spell_dc_bonus
        )
        try:
            s_atk = int(str(spell_stats["spell_attack_bonus"]).replace("+", "").strip())
            s_atk = s_atk + equip_spell_atk_bonus - exhaustion_penalty + dm_atk_bonus
            char_data["spell_attack_bonus"] = f"+{s_atk}" if s_atk >= 0 else str(s_atk)
        except (ValueError, TypeError):
            char_data["spell_attack_bonus"] = spell_stats["spell_attack_bonus"]

    subclass = classes[0].get("subclass") or char_data.get("subclass")
    if (
        not fighter_subclass
        and fighter_entries
        and fighter_level >= 3
        and not has_casting_class_in_classes
        and _has_non_racial_spells(char_data.get("spells"))
    ):
        fighter_entries[0]["subclass"] = "Eldritch Knight"
        if (char_class or "").lower() == "fighter":
            subclass = "Eldritch Knight"
            char_data["subclass"] = subclass

    for cls in classes:
        cname = cls.get("class_name")
        if (
            not cls.get("subclass")
            and subclass
            and (cname or "").lower() == (char_class or "").lower()
        ):
            cls["subclass"] = subclass
        cls_data = repo.get_class_progression(cname, edition)
        if cls_data and "caster_type" in cls_data:
            cls["caster_type"] = cls_data.get("caster_type")

    max_slots = calculate_max_spell_slots(
        char_class, level, subclass=subclass, caster_type=None, classes=classes, edition=edition
    )

    # Rebuild spell_slots cleanly according to class/level max slots rules
    new_spell_slots = {}
    for slot_lvl, max_val in max_slots.items():
        existing = (char_data.get("spell_slots") or {}).get(slot_lvl)
        used_val = 0
        if isinstance(existing, dict):
            used_val = min(existing.get("used", 0), max_val)
        elif isinstance(existing, int) and existing <= max_val:
            used_val = existing
        new_spell_slots[slot_lvl] = {"max": max_val, "used": used_val}

    # Track Warlock Pact Magic metadata separately on multiclass casters so Short Rests
    # only recharge Pact Magic slots and never restore regular Spellcasting slots.
    warlock_mc_level = sum(
        int(c.get("level", 0) or 0)
        for c in classes
        if (c.get("class_name") or "").lower() == "warlock"
    )
    has_other_caster = any(
        (c.get("class_name") or "").lower() != "warlock"
        and (
            (c.get("caster_type") or "").lower() in ("full", "half", "third")
            or (
                int(c.get("level", 1) or 1) >= 3
                and (
                    "eldritch knight" in (c.get("subclass") or "").lower()
                    or "arcane trickster" in (c.get("subclass") or "").lower()
                )
            )
        )
        for c in classes
    )
    if warlock_mc_level > 0 and has_other_caster:
        pact_count, pact_lvl = _WARLOCK_PACT_SLOTS.get(min(20, warlock_mc_level), (1, 1))
        pact_key = f"level_{pact_lvl}"
        existing_pact = (char_data.get("spell_slots") or {}).get("pact") or {}
        pact_used = (
            min(int(existing_pact.get("used", 0) or 0), pact_count)
            if isinstance(existing_pact, dict)
            else 0
        )
        new_spell_slots["pact"] = {"max": pact_count, "used": pact_used, "level": pact_lvl}
        if pact_key in new_spell_slots:
            new_spell_slots[pact_key]["pact_max"] = pact_count
            new_spell_slots[pact_key]["pact_used"] = min(
                int(
                    (char_data.get("spell_slots") or {}).get(pact_key, {}).get("pact_used", 0) or 0
                ),
                pact_count,
            )

    char_data["spell_slots"] = new_spell_slots

    # Enforce Spell Level Caps (Stops AI from hallucinating spells higher than allowed)
    spells_dict = char_data.get("spells")
    if isinstance(spells_dict, dict):
        max_spell_level = 0
        for i in range(1, 10):
            if new_spell_slots.get(f"level_{i}", {}).get("max", 0) > 0:
                max_spell_level = i
        # Dynamically determine if the class progression grants high-level spells beyond basic slots (e.g., Mystic Arcanum)
        if class_data and "progression" in class_data:
            import re

            for lvl_idx in range(1, level + 1):
                lvl_data = class_data["progression"].get(str(lvl_idx), {})
                for feature in lvl_data.get("features", []):
                    f_name = feature.get("name", "")
                    # Look for explicit spell level grants in feature names (e.g. "Mystic Arcanum (6th level)")
                    match = re.search(r"\((\d)(?:st|nd|rd|th)\s+level\)", f_name, re.IGNORECASE)
                    if match:
                        max_spell_level = max(max_spell_level, int(match.group(1)))

        # Allow innate/racial spells (up to level 3) for characters with few/no slots
        max_spell_level = max(max_spell_level, min(3, math.ceil(level / 2)))

        # Exempt unlocked subclass bonus spells (e.g. Wild Heart L10 Commune with Nature,
        # Psi Warrior L18 Telekinesis) from max_spell_level hallucination stripping.
        exempt_subclass_spells = {
            _norm_spell_key(sp)
            for sp in collect_always_prepared_spells(
                char_data=char_data,
                classes=classes,
                char_class=char_class,
                subclass=subclass,
                level=level,
                edition=edition,
                repo=repo,
            )
        }

        for i in range(max_spell_level + 1, 10):
            lvl_key = f"level_{i}"
            if spells_dict.get(lvl_key):
                kept_exempt = [
                    s
                    for s in spells_dict[lvl_key]
                    if _norm_spell_key(_extract_spell_name(s)) in exempt_subclass_spells
                ]
                if len(kept_exempt) < len(spells_dict[lvl_key]):
                    logger.info(
                        f"Removing hallucinated {lvl_key} spells (max allowed for this build is {max_spell_level})"
                    )
                spells_dict[lvl_key] = kept_exempt

        # Update prepared_spells as well to remove spells we just deleted (case-insensitive)
        valid_spell_names = set()
        for s in spells_dict.get("cantrips", []) or []:
            s_norm = _norm_spell_key(_extract_spell_name(s))
            if s_norm:
                valid_spell_names.add(s_norm)
        for i in range(1, 10):
            for s in spells_dict.get(f"level_{i}", []) or []:
                s_norm = _norm_spell_key(_extract_spell_name(s))
                if s_norm:
                    valid_spell_names.add(s_norm)

        if "prepared_spells" in char_data and isinstance(char_data["prepared_spells"], list):
            char_data["prepared_spells"] = [
                _extract_spell_name(ps)
                for ps in char_data["prepared_spells"]
                if _norm_spell_key(_extract_spell_name(ps)) in valid_spell_names
            ]

    char_data["max_prepared_spells"] = calculate_max_prepared_spells(
        classes=classes,
        char_class=char_class,
        subclass=subclass,
        level=level,
        stats=stats,
        edition=edition,
    )
    always_prepared = collect_always_prepared_spells(
        char_data=char_data,
        classes=classes,
        char_class=char_class,
        subclass=subclass,
        level=level,
        edition=edition,
        repo=repo,
    )
    char_data["always_prepared_spells"] = always_prepared

    rogue_level = 0
    for cls in classes:
        c_dict = (
            cls
            if isinstance(cls, dict)
            else (cls.model_dump() if hasattr(cls, "model_dump") else {})
        )
        if (c_dict.get("class_name") or "").lower() == "rogue":
            rogue_level += c_dict.get("level", 1)

    if rogue_level == 0 and (char_class or "").lower() == "rogue":
        rogue_level = level

    if rogue_level > 0:
        sneak_attack_dice = (rogue_level + 1) // 2
        sneak_attack_str = f"{sneak_attack_dice}d6"
        for ft in char_data.get("features_traits", []):
            if isinstance(ft, dict) and ft.get("name") == "Sneak Attack":
                desc = ft.get("description", "")
                if "extra 1d6 damage" in desc:
                    ft["description"] = desc.replace(
                        "extra 1d6 damage", f"extra {sneak_attack_str} damage"
                    )
                elif "extra" in desc and "damage" in desc:
                    import re

                    ft["description"] = re.sub(
                        r"extra \d+d6 damage", f"extra {sneak_attack_str} damage", desc
                    )

    # ----------------------------------------------------
    # 2024 Edition Rules (5.5e) Enhancements: Masteries, Fighter Features, Spell Cleanup
    # ----------------------------------------------------
    if is_2024:
        # A. Weapon Masteries (per-class martial scaling summed across multiclass builds)
        target_masteries_count = 0
        for cls in classes:
            c_low = (cls.get("class_name") or "").strip().lower()
            c_lvl = int(cls.get("level", 1) or 1)
            if c_low == "fighter":
                target_masteries_count += (
                    6 if c_lvl >= 16 else (5 if c_lvl >= 10 else (4 if c_lvl >= 4 else 3))
                )
            elif c_low == "barbarian":
                target_masteries_count += 4 if c_lvl >= 10 else (3 if c_lvl >= 4 else 2)
            elif c_low in ("paladin", "ranger", "rogue"):
                target_masteries_count += 2

        if target_masteries_count > 0:
            existing_masteries = list(char_data.get("weapon_masteries") or [])
            all_weapons = _merge_homebrew_weapons(repo.get_all_weapons(), homebrew_content)

            # Prioritize masteries matching equipped weapons
            equipped_weapon_masteries = []
            for w in char_data.get("weapons", []):
                if isinstance(w, dict):
                    w_name = (w.get("name") or "").lower()
                    w_data = get_base_weapon(w_name, all_weapons)
                    if w_data and "mastery" in w_data:
                        m_string = f"{w_data['mastery']} ({w_data['name']})"
                        if m_string not in equipped_weapon_masteries:
                            equipped_weapon_masteries.append(m_string)

            # Preserve existing masteries that already match equipped weapons first,
            # then newly equipped weapon masteries, then any other existing masteries.
            kept_equipped = [m for m in existing_masteries if m in equipped_weapon_masteries]
            new_equipped = [m for m in equipped_weapon_masteries if m not in kept_equipped]
            other_existing = [m for m in existing_masteries if m not in equipped_weapon_masteries]
            merged_masteries = kept_equipped + new_equipped + other_existing

            # Popular defaults to ensure we have a good pool of different masteries
            default_weapon_names = [
                "Longsword",
                "Light Crossbow",
                "Greatsword",
                "Dagger",
                "Warhammer",
                "Shortsword",
                "Pike",
                "Greataxe",
            ]
            for def_name in default_weapon_names:
                w_data = next(
                    (x for x in all_weapons if x.get("name", "").lower() == def_name.lower()), None
                )
                if w_data and "mastery" in w_data:
                    m_string = f"{w_data['mastery']} ({w_data['name']})"
                    if len(merged_masteries) >= target_masteries_count:
                        break
                    if m_string not in merged_masteries:
                        merged_masteries.append(m_string)

            char_data["weapon_masteries"] = merged_masteries[:target_masteries_count]

            for w in char_data.get("weapons", []):
                if isinstance(w, dict):
                    w_name = (w.get("name") or "").lower()
                    raw_props = w.get("properties") or ""
                    props = (
                        ", ".join(str(p) for p in raw_props)
                        if isinstance(raw_props, list)
                        else str(raw_props)
                    )
                    if "mastery" not in props.lower():
                        w_data = get_base_weapon(w_name, all_weapons)
                        if w_data and "mastery" in w_data:
                            w["properties"] = f"{props}, Mastery: {w_data['mastery']}".strip(", ")

        # C. 2024 Fighter Class Features (Tactical Mind & Tactical Shift)
        if (char_class or "").lower() == "fighter":
            ft_names = [f.get("name", "").lower() for f in char_data.get("features_traits", [])]
            if level >= 2 and not any("tactical mind" in n for n in ft_names):
                char_data.setdefault("features_traits", []).append(
                    {
                        "name": "Tactical Mind (2024)",
                        "description": "When you fail an Ability Check, you can spend 1 use of Second Wind to roll 1d10 and add it to the check. If you still fail, the Second Wind use is not expended.",
                    }
                )
            if level >= 5 and not any("tactical shift" in n for n in ft_names):
                char_data.setdefault("features_traits", []).append(
                    {
                        "name": "Tactical Shift (2024)",
                        "description": "As part of the Bonus Action you take to use Second Wind, you can move up to half your Speed without provoking Opportunity Attacks.",
                    }
                )

        # D. Clean up miscategorized spells (move cantrips out of leveled slots)
        spells_dict = char_data.get("spells")
        if isinstance(spells_dict, dict):
            cantrips = spells_dict.get("cantrips", [])
            if not isinstance(cantrips, list):
                cantrips = []

            undeniable_cantrips = {
                "booming blade",
                "green-flame blade",
                "eldritch blast",
                "fire bolt",
                "mage hand",
                "prestidigitation",
                "minor illusion",
                "ray of frost",
                "shocking grasp",
            }
            edition_val = (
                char_data.get("dnd_edition") or char_data.get("ruleset_version") or "2014 Edition"
            )
            known_cantrips_lower = (
                set(_get_known_cantrips_for_edition(edition_val)) | undeniable_cantrips
            )

            for lvl in [f"level_{i}" for i in range(1, 10)]:
                lvl_spells = spells_dict.get(lvl, [])
                if isinstance(lvl_spells, list):
                    new_lvl_spells = []
                    for spell in lvl_spells:
                        spell_clean = str(spell).strip().lower()
                        is_cantrip = spell_clean in known_cantrips_lower
                        if not is_cantrip:
                            for uc in undeniable_cantrips:
                                if uc in spell_clean:
                                    is_cantrip = True
                                    break

                        if is_cantrip:
                            if spell not in cantrips:
                                cantrips.append(spell)
                        else:
                            new_lvl_spells.append(spell)
                    spells_dict[lvl] = new_lvl_spells

            clean_cantrips = [
                (c.get("name") or c.get("spell_name") if isinstance(c, dict) else str(c)).strip()
                for c in cantrips
                if c
            ]
            spells_dict["cantrips"] = list(dict.fromkeys(c for c in clean_cantrips if c))

        # E. (Removed) Eldritch Knight / Arcane Trickster Cantrip Limit
        # This was flawed as it did not account for racial cantrips (e.g. High Elf) or feats (Magic Initiate)

    # Senses & Save Advantages (Racial + Class/Subclass traits), plus 2014/2024 Damage Defenses
    race_name_for_traits = str(char_data.get("race") or "").strip()
    race_meta = repo.get_race_data(race_name_for_traits, edition) if race_name_for_traits else None
    senses_list = [
        str(s).strip() for s in ((race_meta or {}).get("senses") or []) if str(s).strip()
    ]
    save_advs = [
        str(a).strip() for a in ((race_meta or {}).get("save_advantages") or []) if str(a).strip()
    ]

    ft_entries = char_data.get("features_traits") or []

    for f in ft_entries:
        fn = str((f.get("name") if isinstance(f, dict) else f) or "").strip().lower()
        if "blind fighting" in fn and "Blindsight 10 ft." not in senses_list:
            senses_list.append("Blindsight 10 ft.")
        if "devil's sight" in fn and "Devil's Sight 120 ft." not in senses_list:
            senses_list.append("Devil's Sight 120 ft.")
        if "eyes of the dark" in fn and not any(
            "darkvision" in s.lower() and "120" in s for s in senses_list
        ):
            senses_list = [s for s in senses_list if "darkvision 60" not in s.lower()]
            senses_list.append("Darkvision 120 ft.")
        if "danger sense" in fn:
            adv_txt = "Advantage on DEX saving throws vs visible effects (Danger Sense)"
            if adv_txt not in save_advs:
                save_advs.append(adv_txt)
        if "mindless rage" in fn:
            adv_txt = "Immune to Charmed & Frightened while Raging (Mindless Rage)"
            if adv_txt not in save_advs:
                save_advs.append(adv_txt)
        if "aura of devotion" in fn:
            adv_txt = "Immune to Charmed within 10 ft aura (Aura of Devotion)"
            if adv_txt not in save_advs:
                save_advs.append(adv_txt)
        if "aura of courage" in fn:
            adv_txt = "Immune to Frightened within aura (Aura of Courage)"
            if adv_txt not in save_advs:
                save_advs.append(adv_txt)
        if "brave" in fn and (
            fn == "brave"
            or "frightened"
            in str((f.get("description") if isinstance(f, dict) else "") or "").lower()
        ):
            adv_txt = "Advantage on saving throws against being Frightened (Brave)"
            if adv_txt not in save_advs:
                save_advs.append(adv_txt)
        if "war caster" in fn or "eldritch mind" in fn:
            adv_txt = "Advantage on CON saves to maintain Concentration"
            if adv_txt not in save_advs:
                save_advs.append(adv_txt)

    # Gloom Stalker Umbral Sight runs after racial senses and Eyes of the Dark so 120ft / 60ft upgrade cleanly
    has_gloom_umbral = any(
        "gloom stalker" in str(c.get("subclass") or "").lower() and int(c.get("level") or 0) >= 3
        for c in classes
    ) or any(
        "umbral sight" in str((f.get("name") if isinstance(f, dict) else f) or "").lower()
        for f in ft_entries
    )
    if has_gloom_umbral:
        if any("darkvision" in s.lower() and "120" in s for s in senses_list):
            senses_list = [
                "Superior Darkvision 150 ft." if ("darkvision" in s.lower() and "120" in s) else s
                for s in senses_list
            ]
        elif any("darkvision" in s.lower() and "60" in s for s in senses_list):
            senses_list = [
                "Darkvision 90 ft." if ("darkvision" in s.lower() and "60" in s) else s
                for s in senses_list
            ]
        elif not any("darkvision" in s.lower() for s in senses_list):
            senses_list.append("Darkvision 60 ft.")

    derived_res, derived_imm, derived_vuln, src_res, src_imm = compute_damage_defense_state(
        char_data, race_meta=race_meta, edition=edition
    )
    char_data["senses"] = list(dict.fromkeys(senses_list))
    char_data["damage_resistances"] = derived_res
    char_data["damage_immunities"] = derived_imm
    char_data["damage_vulnerabilities"] = derived_vuln
    char_data["derived_damage_resistances"] = src_res
    char_data["derived_damage_immunities"] = src_imm
    char_data["save_advantages"] = list(dict.fromkeys(save_advs))

    # G. Class & racial resource pools (Sorcery Points, Ki/Focus, Rage, Breath Weapon, ...)
    # follow class levels, race, and ability scores; hand-made pools are left alone.
    from backend.services.class_resources_service import sync_class_resources

    current_resources = [
        r.model_dump() if hasattr(r, "model_dump") else r
        for r in (char_data.get("class_resources") or [])
    ]
    char_data["class_resources"] = sync_class_resources(
        current_resources,
        classes,
        char_data.get("stats") or {},
        edition,
        race=char_data.get("race"),
        total_level=level,
        subclass=char_data.get("subclass"),
        features_traits=char_data.get("features_traits"),
        char_class=char_class,
    )

    from backend.services.inventory_service import sync_character_inventory

    sync_character_inventory(
        char_data,
        repo=repo,
        all_items=all_items,
        homebrew_content=homebrew_content,
        race_meta=race_meta,
        preserve_existing_on_miss=(homebrew_content is None),
    )

    from backend.services.companion_service import sync_character_companions

    sync_character_companions(char_data)

    if effective_exh >= 6:
        # Both 2014 & 2024 RAW: Exhaustion Level 6 = Death unless bypassed by the DM.
        char_data["speed"] = 0
        char_data["hp_current"] = 0
        char_data["concentrating_on"] = None

    return char_data
