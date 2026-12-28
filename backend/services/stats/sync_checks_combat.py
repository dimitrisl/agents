"""Phase C of character stat sync: Passive Perception, skills, saving throws, initiative, and weapons."""

import math
import re

from backend.services.dice_service import rebuild_damage_formula
from backend.services.stats.core import _find_catalog_item, get_modifier
from backend.services.stats.skills_saves import (
    calculate_passive_perception,
    calculate_saving_throws,
    calculate_skills,
    has_jack_of_all_trades,
    has_remarkable_athlete,
)
from backend.services.stats.sync_context import SyncContext
from backend.services.stats.weapons import apply_character_weapon_modifiers, calculate_weapon_stats
from backend.services.validation_service import (
    build_feat_lookup,
    get_character_weapon_proficiencies,
    is_feat_repeatable,
    resolve_known_feat,
)


def run_checks_combat_phase(ctx: SyncContext) -> None:
    """Sync Passive Perception, skills, saving throws, initiative, Martial Arts, and weapons."""
    char_data = ctx.char_data
    class_data = ctx.class_data
    weapon_deltas = ctx.weapon_deltas
    homebrew_content = ctx.homebrew_content
    is_initial_sync = ctx.is_initial_sync
    magic_items_suppressed = ctx.magic_items_suppressed
    stats = ctx.stats
    classes = ctx.classes
    level = ctx.level
    edition = ctx.edition
    is_2024 = ctx.is_2024
    char_class = ctx.char_class
    prof_bonus = ctx.prof_bonus
    max_attuned = ctx.max_attuned
    all_items = ctx.all_items
    dex_score = ctx.dex_score
    wis_score = ctx.wis_score
    features = ctx.features
    is_2024_sheet = ctx.is_2024_sheet
    monk_level = ctx.monk_level
    has_equipped_armor = ctx.has_equipped_armor
    has_equipped_shield = ctx.has_equipped_shield
    effective_exh = ctx.effective_exh
    exhaustion_penalty = ctx.exhaustion_penalty
    equip_check_bonus = ctx.equip_check_bonus
    equip_save_bonus = ctx.equip_save_bonus
    equip_save_bonuses = ctx.equip_save_bonuses
    equip_bow_dmg_bonus = ctx.equip_bow_dmg_bonus
    dm_check_bonus = ctx.dm_check_bonus
    dm_save_bonus = ctx.dm_save_bonus
    dm_passive_bonus = ctx.dm_passive_bonus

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
            fname = ((f.get("name") or "") if isinstance(f, dict) else str(f or "")).lower()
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
        ((f.get("name") or "") if isinstance(f, dict) else str(f or "")).strip().lower()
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
    ranger_lvl = _class_lvl("ranger")
    top_subclass_low = str(char_data.get("subclass") or "").strip().lower()

    def _has_class_subclass(target_cls: str, target_sub: str, min_lvl: int) -> bool:
        for c in classes:
            if not isinstance(c, dict):
                continue
            cname = str(c.get("class_name") or "").strip().lower()
            csub = str(c.get("subclass") or "").strip().lower()
            if cname == target_cls and target_sub in csub and int(c.get("level") or 0) >= min_lvl:
                return True
        return (
            (char_class or "").strip().lower() == target_cls
            and target_sub in top_subclass_low
            and int(level or 1) >= min_lvl
        )

    is_gloom_stalker_3 = _has_class_subclass("ranger", "gloom stalker", 3) or any(
        "dread ambusher" in fn for fn in ft_names_low
    )
    is_gloom_stalker_7 = _has_class_subclass("ranger", "gloom stalker", 7) or (
        ranger_lvl >= 7 and any("iron mind" in fn for fn in ft_names_low)
    )
    is_assassin_3 = _has_class_subclass("rogue", "assassin", 3) or any(
        "assassinate" in fn for fn in ft_names_low
    )

    norm_saves: list[str] = []
    for s in char_data.get("saving_throws", []) or []:
        s_up = str(s or "").strip().upper()
        s_code = _save_alias_map.get(s_up, s_up[:3] if len(s_up) > 3 else s_up)
        if s_code in ("STR", "DEX", "CON", "INT", "WIS", "CHA") and s_code not in norm_saves:
            norm_saves.append(s_code)

    # Scan advancements for Resilient (<Stat>) save proficiencies
    for adv in char_data.get("advancements", []) or []:
        if not isinstance(adv, dict):
            continue
        adv_name = str(adv.get("name") or "")
        adv_desc = str(adv.get("description") or "")
        if "resilient" in adv_name.lower():
            m_res = re.search(
                r"\b(strength|dexterity|constitution|intelligence|wisdom|charisma|str|dex|con|int|wis|cha)\b",
                f"{adv_name} {adv_desc}",
                flags=re.IGNORECASE,
            )
            if m_res:
                tok = m_res.group(1).upper()
                res_code = _save_alias_map.get(tok, tok[:3])
                if (
                    res_code in ("STR", "DEX", "CON", "INT", "WIS", "CHA")
                    and res_code not in norm_saves
                ):
                    norm_saves.append(res_code)

    if monk_level >= 14 or any(
        "diamond soul" in fn or "disciplined survivor" in fn for fn in ft_names_low
    ):
        for s_code in ("STR", "DEX", "CON", "INT", "WIS", "CHA"):
            if s_code not in norm_saves:
                norm_saves.append(s_code)
    if rogue_lvl_for_saves >= 15 or any("slippery mind" in fn for fn in ft_names_low):
        if "WIS" not in norm_saves:
            norm_saves.append("WIS")
        if is_2024 and "CHA" not in norm_saves:
            norm_saves.append("CHA")
    if is_gloom_stalker_7:
        for cand_save in ("WIS", "INT", "CHA"):
            if cand_save not in norm_saves:
                norm_saves.append(cand_save)
                break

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
    feat_sources_for_init = list(features)
    for adv in char_data.get("advancements", []) or []:
        if isinstance(adv, dict) and str(adv.get("type") or "").strip().lower() == "feat":
            feat_sources_for_init.append(
                {"name": adv.get("name"), "source": "Feat", "description": adv.get("description")}
            )

    for f in feat_sources_for_init:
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

    if is_gloom_stalker_3:
        init_bonus += get_modifier(stats.get("WIS", 10))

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
    if is_2024 and is_assassin_3:
        has_init_adv = True

    for f in char_data.get("features_traits", []) or []:
        fname = ((f.get("name") or "") if isinstance(f, dict) else str(f or "")).lower()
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
                is_2024="2024"
                in str(char_data.get("dnd_edition") or char_data.get("ruleset_version") or ""),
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
                is_2024="2024"
                in str(char_data.get("dnd_edition") or char_data.get("ruleset_version") or ""),
            )
            updated_weapons.append(new_w)

    for w in updated_weapons:
        apply_character_weapon_modifiers(w, char_data)

    char_data["weapons"] = updated_weapons
