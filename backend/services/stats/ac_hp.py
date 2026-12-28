"""Hit Point and Armor Class breakdown calculators."""

from typing import Any, Dict, List, Tuple, Union

from backend.services.stats.core import (
    _find_catalog_item,
    _is_shield_item,
    _merge_homebrew_items,
    _parse_item_name,
    get_modifier,
)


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
                fname = ((f.get("name") or "") if isinstance(f, dict) else str(f or "")).lower()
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
    is_2024_ac = "2024" in str(edition or "")
    has_draconic_resilience = False
    has_dance_unarmored = False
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
            if cn == "monk":
                has_monk_unarmored = True
            elif cn == "barbarian":
                has_barbarian_unarmored = True
            elif cn == "sorcerer" and "draconic" in csub:
                if not is_2024_ac or clvl >= 3:
                    has_draconic_resilience = True
            elif is_2024_ac and cn == "bard" and "college of dance" in csub and clvl >= 3:
                has_dance_unarmored = True
    else:
        if "draconic" in str(subclass or "").lower() and (
            not is_2024_ac or char_level is None or int(char_level) >= 3
        ):
            has_draconic_resilience = True
        if (
            is_2024_ac
            and (char_class or "").strip().lower() == "bard"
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
            name_lower = (f.get("name") or "").lower().strip()
            desc_lower = (f.get("description") or "").lower()
            if (
                "defense" in name_lower
                and ("fighting style" in name_lower or name_lower == "defense")
            ) or (name_lower == "fighting style" and "defense" in desc_lower):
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
