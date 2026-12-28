"""Phase B of character stat sync: attuned/equipped magic items, speed/exhaustion, HP, and AC."""

from typing import Optional

from backend.services.stats.ac_hp import calculate_ac, calculate_hp
from backend.services.stats.core import (
    _find_catalog_item,
    _is_shield_item,
    _merge_homebrew_items,
    calculate_proficiency_bonus,
    get_modifier,
    restore_base_hp_max,
)
from backend.services.stats.sync_context import SyncContext
from backend.services.validation_service import (
    calculate_feature_flat_hp_bonus,
    calculate_feature_hp_bonus_per_level,
    calculate_feature_speed_bonus,
    get_heavy_armor_strength_penalty,
)


def run_items_defenses_hp_phase(ctx: SyncContext) -> None:
    """Apply magic item modifiers, movement/exhaustion locks, HP derivation, and AC breakdown."""
    char_data = ctx.char_data
    repo = ctx.repo
    class_data = ctx.class_data
    homebrew_content = ctx.homebrew_content
    exhaustion_bypass = ctx.exhaustion_bypass
    magic_items_suppressed = ctx.magic_items_suppressed
    dm_mods = ctx.dm_mods
    base_stats = ctx.base_stats
    stats = ctx.stats
    classes = ctx.classes
    level = ctx.level
    edition = ctx.edition
    is_2024 = ctx.is_2024
    char_class = ctx.char_class
    subclass = ctx.subclass
    max_attuned = ctx.max_attuned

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

    from backend.services.condition_rules import has_speed_zero_condition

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
    ranger_level = next(
        (
            int(c.get("level") or 0)
            for c in classes
            if str(c.get("class_name") or "").lower() == "ranger"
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
    if is_2024 and ranger_level >= 6 and not has_equipped_heavy_armor:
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

    from backend.services.validation_service import get_missing_race_hp_bonus_per_level

    features = char_data.get("features_traits", [])
    hp_bonus_per_level, _ = calculate_feature_hp_bonus_per_level(
        features,
        edition=edition,
        homebrew_content=homebrew_content,
        count_draconic=False,
    )
    hp_bonus_per_level += get_missing_race_hp_bonus_per_level(
        char_data.get("race"), features, edition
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
        isinstance(f, dict) and "draconic resilience" in (f.get("name") or "").lower()
        for f in features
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

    ctx.all_items = all_items
    ctx.prof_bonus = prof_bonus
    ctx.dex_score = dex_score
    ctx.wis_score = wis_score
    ctx.features = features
    ctx.is_2024_sheet = is_2024_sheet
    ctx.monk_level = monk_level
    ctx.has_equipped_armor = has_equipped_armor
    ctx.has_equipped_shield = has_equipped_shield
    ctx.effective_exh = effective_exh
    ctx.exhaustion_penalty = exhaustion_penalty
    ctx.equip_check_bonus = equip_check_bonus
    ctx.equip_save_bonus = equip_save_bonus
    ctx.equip_save_bonuses = equip_save_bonuses
    ctx.equip_bow_dmg_bonus = equip_bow_dmg_bonus
    ctx.equip_spell_atk_bonus = equip_spell_atk_bonus
    ctx.equip_spell_dc_bonus = equip_spell_dc_bonus
    ctx.dm_atk_bonus = dm_atk_bonus
    ctx.dm_check_bonus = dm_check_bonus
    ctx.dm_save_bonus = dm_save_bonus
    ctx.dm_passive_bonus = dm_passive_bonus
    ctx.dm_spell_dc_bonus = dm_spell_dc_bonus
