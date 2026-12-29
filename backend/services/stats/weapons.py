"""Weapon lookup, DM weapon modifiers, and per-weapon attack/damage calculation."""

import copy
from typing import Any, Dict, List, Optional

from backend.services.dice_service import rebuild_damage_formula
from backend.services.stats.core import (
    _merge_homebrew_weapons,
    _parse_dm_controls,
    get_modifier,
)
from backend.services.validation_service import is_weapon_proficient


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


def apply_character_weapon_modifiers(
    weapon: Dict[str, Any],
    char_data: Dict[str, Any],
) -> Dict[str, Any]:
    """
    Apply character DM attack/damage modifiers, equipped global gear bonuses, and 2024 Exhaustion
    penalty onto a weapon idempotently, tracking differential deltas on `is_custom` weapons.
    """
    exhaustion_bypass, magic_items_suppressed, dm_mods = _parse_dm_controls(char_data)
    edition = char_data.get("dnd_edition") or char_data.get("ruleset_version") or ""
    is_2024_sheet = "2024" in str(edition or "")
    exhaustion_level = max(0, min(6, int(char_data.get("exhaustion_level", 0) or 0)))
    effective_exh = 0 if exhaustion_bypass else exhaustion_level
    exhaustion_penalty = (2 * effective_exh) if is_2024_sheet else 0
    dm_atk_bonus = int(dm_mods.get("attack_bonus", 0) or 0)
    dm_dmg_bonus = int(dm_mods.get("damage_bonus", 0) or 0)
    global_atk_bonus = (
        0 if magic_items_suppressed else int(char_data.get("global_attack_bonus", 0) or 0)
    )
    global_dmg_bonus = (
        0 if magic_items_suppressed else int(char_data.get("global_damage_bonus", 0) or 0)
    )

    prev_exh = int(weapon.get("exhaustion_attack_penalty_applied") or 0)
    prev_dm_atk = int(weapon.get("dm_attack_bonus_applied") or 0)
    prev_dm_dmg = int(weapon.get("dm_damage_bonus_applied") or 0)
    prev_global_atk = int(weapon.get("global_attack_bonus_applied") or 0)
    prev_global_dmg = int(weapon.get("global_damage_bonus_applied") or 0)
    is_custom_weapon = bool(weapon.get("is_custom", False))
    effective_penalty = (exhaustion_penalty - prev_exh) if is_custom_weapon else exhaustion_penalty
    effective_dm_atk = (dm_atk_bonus - prev_dm_atk) if is_custom_weapon else dm_atk_bonus
    effective_dm_dmg = (dm_dmg_bonus - prev_dm_dmg) if is_custom_weapon else dm_dmg_bonus
    effective_global_atk = (
        (global_atk_bonus - prev_global_atk) if is_custom_weapon else global_atk_bonus
    )
    effective_global_dmg = (
        (global_dmg_bonus - prev_global_dmg) if is_custom_weapon else global_dmg_bonus
    )

    net_atk_delta = effective_dm_atk + effective_global_atk - effective_penalty
    if net_atk_delta != 0:
        try:
            atk_val = int(str(weapon.get("attack_bonus", "+0")).replace("+", "").strip())
            atk_val += net_atk_delta
            weapon["attack_bonus"] = f"+{atk_val}" if atk_val >= 0 else str(atk_val)
        except (ValueError, TypeError):
            pass
    net_dmg_delta = effective_dm_dmg + effective_global_dmg
    if net_dmg_delta != 0:
        try:
            dmg_b = int(str(weapon.get("damage_bonus", "+0")).replace("+", "").strip())
            dmg_b += net_dmg_delta
            weapon["damage_bonus"] = f"+{dmg_b}" if dmg_b >= 0 else str(dmg_b)
            weapon["damage"] = rebuild_damage_formula(
                weapon.get("damage_dice"), weapon.get("damage_bonus")
            )
        except (ValueError, TypeError):
            pass
    weapon["exhaustion_attack_penalty_applied"] = exhaustion_penalty
    weapon["dm_attack_bonus_applied"] = dm_atk_bonus
    weapon["dm_damage_bonus_applied"] = dm_dmg_bonus
    weapon["global_attack_bonus_applied"] = global_atk_bonus
    weapon["global_damage_bonus_applied"] = global_dmg_bonus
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
    is_2024: bool = False,
    classes: Optional[List[Dict[str, Any]]] = None,
    subclass: Optional[str] = None,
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

    is_unarmed = "unarmed" in name
    if weapon_data:
        category = (weapon_data.get("category") or "").lower()
        props = [p.lower() for p in weapon_data.get("properties", [])]
        is_ranged = "ranged" in category or any("ammunition" in p for p in props)
        is_finesse = any("finesse" in p for p in props)
        is_two_handed = any("two-handed" in p for p in props)
        is_heavy = any("heavy" in p for p in props)
        is_light = any("light" in p for p in props)
        is_monk_weapon = (
            is_unarmed
            or ("shortsword" in name)
            or ("simple" in category and "melee" in category and not is_heavy and not is_two_handed)
            or (is_2024 and "martial" in category and "melee" in category and is_light)
        )
    else:
        raw_props = str(weapon.get("properties") or "").lower()
        is_ranged = any(word in name for word in ["bow", "crossbow", "sling", "dart", "blowgun"])
        is_finesse = any(
            word in name for word in ["rapier", "dagger", "scimitar", "shortsword", "whip"]
        )
        is_two_handed = "two-handed" in raw_props
        is_heavy = "heavy" in raw_props
        is_light = "light" in raw_props
        is_monk_weapon = (
            (
                is_unarmed
                or (is_2024 and not is_ranged and (is_light or "scimitar" in name))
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

    # Battle Smith Artificer (Battle Ready): magic weapons may use INT instead of STR/DEX
    has_battle_ready = any(
        "battle ready" in (f if isinstance(f, str) else str(f.get("name") or "")).lower()
        for f in (features_traits or [])
        if isinstance(f, (str, dict))
    )
    is_magic_weapon = (
        raw_magic_bonus > 0
        or "magic" in str(weapon.get("properties") or "").lower()
        or "magic" in str(weapon.get("description") or "").lower()
    )
    if not ability_override and has_battle_ready and is_magic_weapon:
        int_mod = get_modifier(stats.get("INT", 10))
        if int_mod > mod:
            mod = int_mod

    # 2014 Hexblade (Hex Warrior) & 2024 Warlock (Pact of the Blade): melee weapons use CHA
    has_pact_of_the_blade = any(
        "pact of the blade" in (f if isinstance(f, str) else str(f.get("name") or "")).lower()
        for f in (features_traits or [])
        if isinstance(f, (str, dict))
    )
    has_hex_warrior = (
        "hexblade" in str(subclass or "").lower()
        or any(
            isinstance(c, dict)
            and str(c.get("class_name") or "").strip().lower() == "warlock"
            and "hexblade" in str(c.get("subclass") or "").lower()
            for c in (classes or [])
        )
        or any(
            "hex warrior" in (f if isinstance(f, str) else str(f.get("name") or "")).lower()
            for f in (features_traits or [])
            if isinstance(f, (str, dict))
        )
    )
    is_pact_blade_2024_weapon = (
        is_2024 and has_pact_of_the_blade and not is_ranged and not is_unarmed
    )
    is_hex_warrior_weapon = (
        has_hex_warrior
        and not is_ranged
        and not is_unarmed
        and (not is_two_handed or has_pact_of_the_blade)
    )
    if not ability_override and (is_pact_blade_2024_weapon or is_hex_warrior_weapon):
        cha_mod = get_modifier(stats.get("CHA", 10))
        if cha_mod > mod:
            mod = cha_mod

    # Fighting styles, Invocations & proficiency
    has_archery = False
    has_dueling = False
    has_agonizing_blast = False
    has_enhanced_unarmed = False
    if features_traits:
        for f in features_traits:
            if not isinstance(f, (str, dict)):
                continue
            f_name = (f if isinstance(f, str) else (f.get("name") or "")).lower()
            f_desc = ("" if isinstance(f, str) else (f.get("description") or "")).lower()
            if (
                "archery" in f_name
                or "+2 bonus to attack rolls you make with ranged weapons" in f_desc
            ):
                has_archery = True
            if "dueling" in f_name or "+2 bonus to damage rolls with that weapon" in f_desc:
                has_dueling = True
            if "agonizing blast" in f_name:
                has_agonizing_blast = True
            if (
                "unarmed fighting" in f_name
                or "unarmed fighting" in f_desc
                or re.search(
                    r"\b(?:cat['’]s claws|claws|talons|hungry jaws|horns|hooves|natural weapons?)\b",
                    f_name,
                )
            ):
                has_enhanced_unarmed = True

    archery_bonus = 2 if (has_archery and is_ranged) else 0
    # RAW: Dueling requires wielding a melee weapon in one hand (not unarmed strikes).
    dueling_bonus = (
        2 if (has_dueling and not is_ranged and not is_two_handed and not is_unarmed) else 0
    )

    if is_pact_blade_2024_weapon:
        is_proficient = True
        weapon["proficient"] = True
    elif weapon_proficiencies is not None:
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
    flat_unarmed_match = (
        re.match(
            r"^\s*1(?:\s*[+-]\s*\d+)?(?:\s+([a-zA-Z][a-zA-Z\s]*?))?(?:\s*[+-]\s*\d+)?\s*$",
            damage_raw or "",
        )
        if (not dice_match and use_martial_arts and is_unarmed and martial_arts_die)
        else None
    )
    if dice_match or flat_unarmed_match:
        dice_part = dice_match.group(1) if dice_match else martial_arts_die
        if use_martial_arts and is_monk_weapon and martial_arts_die:
            ma_match = re.match(r"^\s*1d(\d+)", martial_arts_die, re.I)
            cur_match = re.match(r"^\s*1d(\d+)", dice_part, re.I)
            if ma_match and cur_match:
                if (is_unarmed and not has_enhanced_unarmed) or int(ma_match.group(1)) > int(
                    cur_match.group(1)
                ):
                    dice_part = f"1d{ma_match.group(1)}"
        if flat_unarmed_match:
            dmg_type = (flat_unarmed_match.group(1) or "").strip()
        else:
            cleaned_dmg = re.sub(r"\s*[+-]\s*\d+\s*$", "", damage_raw)
            type_match = re.search(r"([a-zA-Z][a-zA-Z\s]*)$", cleaned_dmg)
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
