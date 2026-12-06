"""Deterministic level-up progression analysis, HP delta previewing, and choice generation."""

import re
from typing import Any

from backend.services.forge.choices import (
    _build_level_up_class_choices,
    _build_level_up_order_choices,
)
from backend.services.forge.core import _STAT_KEYS
from backend.services.forge.level_up_spell_skill_choices import _append_spell_and_skill_choices
from backend.services.forge.spell_swaps import resolve_spell_list_class
from backend.services.forge.subclasses import resolve_level_up_automatic_features
from backend.services.progression_service import get_level_up_vitals
from backend.services.stats_service import calculate_max_spell_slots
from backend.services.validation_service import (
    build_feat_lookup,
    get_owned_non_repeatable_feats,
    is_feat_repeatable,
    resolve_known_feat,
    stat_choice_keys_for,
)


def _extract_level_up_hp_deltas(
    char_data: dict,
    user_choices: dict,
    feat_lookup: dict[str, dict[str, Any]],
    owned_non_repeatable: set[str],
    target_total_level: int,
    edition: str,
) -> tuple[int, int, int]:
    """Compute (con_mod_delta, added_feat_hp_per_level, added_flat_hp) from pending level-up ASI/feat choices."""
    from backend.services.stats_service import get_modifier

    is_2024 = "2024" in str(edition)
    stat_cap = 30 if (is_2024 and target_total_level >= 19) else 20
    stats = char_data.get("stats") or {}
    old_con = int(stats.get("CON", 10) or 10)
    con_bump = 0
    added_feat_hp_per_level = 0
    added_flat_hp = 0
    seen_new_feats: set[str] = set()

    for choice_key, choice_val in (user_choices or {}).items():
        if (
            not choice_val
            or "_stat1_" in choice_key
            or "_stat2_" in choice_key
            or choice_key
            in ("level_up_class", "hp_method", "custom_hp_increase", "hp_bonus_included")
        ):
            continue
        base_type = choice_key.rsplit("_", 1)[0] if "_" in choice_key else choice_key
        if base_type in (
            "subclass",
            "spell",
            "spell_secret_1",
            "spell_secret_2",
            "expertise_1",
            "expertise_2",
        ):
            continue
        if (
            base_type != "feat"
            and "feat" not in choice_key.lower()
            and choice_val
            not in (
                "+2 to one Stat",
                "+1 to two Stats",
            )
        ):
            continue

        stat1_key, stat2_key = stat_choice_keys_for(choice_key)
        stat1 = str((user_choices or {}).get(stat1_key) or "").strip().upper()
        stat2 = str((user_choices or {}).get(stat2_key) or "").strip().upper()

        val_str = str(choice_val).strip()
        if val_str == "+2 to one Stat":
            if stat1 == "CON":
                con_bump += 2
        elif val_str == "+1 to two Stats":
            if stat1 == "CON":
                con_bump += 1
            if stat2 == "CON" and stat2 != stat1:
                con_bump += 1
        else:
            resolved = resolve_known_feat(val_str, feat_lookup, source="Feat")
            if not resolved:
                continue
            canon_name, feat_data = resolved
            canon_low = canon_name.lower()
            if not is_feat_repeatable(feat_data, canon_low) and canon_low in owned_non_repeatable:
                continue

            con_bonus = int((feat_data.get("stat_bonus") or {}).get("CON") or 0)
            if con_bonus > 0:
                con_bump += con_bonus

            if feat_data.get("has_stat_choice") and stat1 == "CON":
                allowed_opts = {
                    str(opt).strip().upper()[:3]
                    for opt in (feat_data.get("stat_choice_options") or [])
                    if str(opt).strip()
                }
                if not allowed_opts or "CON" in allowed_opts:
                    con_bump += 1

            per_lvl = int(feat_data.get("hp_bonus_per_level") or 0)
            flat_hp = int(feat_data.get("flat_hp_bonus") or 0)
            if per_lvl > 0 or flat_hp > 0:
                if is_feat_repeatable(feat_data, canon_low) or canon_low not in seen_new_feats:
                    seen_new_feats.add(canon_low)
                    added_feat_hp_per_level += per_lvl
                    added_flat_hp += flat_hp

    new_con = min(stat_cap, old_con + con_bump)
    con_mod_delta = get_modifier(new_con) - get_modifier(old_con)
    return con_mod_delta, added_feat_hp_per_level, added_flat_hp


def analyze_level_up(char_data: dict, user_choices: dict = None) -> dict:
    """Determines level up changes deterministically without an LLM call."""
    import math

    from backend.repositories.rules_repository import RulesRepository
    from backend.services.validation_service import (
        canonicalize_class_name,
        get_multiclass_eligibility,
        validate_multiclass_target,
    )

    classes = char_data.get("classes", [])
    user_choices = user_choices or {}

    target_class = canonicalize_class_name(
        user_choices.get("level_up_class") or char_data.get("char_class") or "Fighter"
    )

    # Calculate the current level of the TARGET class
    class_current_level = 0
    if classes:
        for cls in classes:
            if cls.get("class_name", "").lower() == target_class.lower():
                class_current_level = cls.get("level", 0)
                break
    else:
        if target_class.lower() == char_data.get("char_class", "Fighter").lower():
            class_current_level = char_data.get("char_level", 1)

    target_level = class_current_level + 1
    current_total_level = char_data.get("char_level", 1)
    target_total_level = current_total_level + 1

    if target_total_level > 20:
        raise ValueError("Character cannot exceed level 20.")

    edition = char_data.get("dnd_edition") or char_data.get("ruleset_version") or "2014 Edition"
    is_2024 = "2024" in str(edition)

    has_existing_class = bool(classes) or bool(str(char_data.get("char_class") or "").strip())
    is_new_multiclass = has_existing_class and class_current_level == 0
    multiclass_options = get_multiclass_eligibility(char_data, edition=edition)
    mc_target_info = (
        validate_multiclass_target(char_data, target_class, edition=edition)
        if is_new_multiclass
        else None
    )

    # Override char_class to target_class for the rest of this function
    char_class = target_class

    rules_repo = RulesRepository()
    static_features = rules_repo.get_features_at_level(char_class, target_level, edition)

    # Resolve subclass early so Draconic Sorcerer HP vitals and feature placeholders match
    current_subclass = None
    for cls in classes:
        if cls.get("class_name", "").lower() == char_class.lower():
            current_subclass = cls.get("subclass")
            break
    if not classes and char_class.lower() == char_data.get("char_class", "").lower():
        current_subclass = char_data.get("subclass")
    chosen_subclass_choice = user_choices.get("subclass") or next(
        (
            str(v)
            for k, v in user_choices.items()
            if v and (k == "subclass" or k.startswith("subclass_"))
        ),
        None,
    )
    subclass_to_use = current_subclass or chosen_subclass_choice

    hp_bonus_per_level = 0
    try:
        vitals = get_level_up_vitals(
            char_class=char_class,
            current_level=class_current_level,
            con_score=char_data.get("stats", {}).get("CON", 10),
            edition=edition,
            features=char_data.get("features_traits", []),
            subclass=subclass_to_use,
        )
        hp_increase = max(1, vitals.get("average_hp_gain", 1))
        max_legal_hp_gain = max(1, vitals.get("max_hp_gain", hp_increase))
        hp_bonus_per_level = int(vitals.get("hp_bonus_per_level") or 0)
    except Exception:
        hp_increase = 1
        max_legal_hp_gain = 1
        hp_bonus_per_level = 0

    hp_method = str(user_choices.get("hp_method") or "").strip().lower()
    custom_hp = user_choices.get("custom_hp_increase")
    rolled_custom_hp = False
    if custom_hp is not None and hp_method != "average":
        try:
            hp_increase = max(1, min(max_legal_hp_gain, int(custom_hp)))
            rolled_custom_hp = True
        except (ValueError, TypeError):
            pass

    retroactive_hp_bonus = 0
    if (
        is_2024
        and char_class.lower() == "sorcerer"
        and not current_subclass
        and "draconic" in str(subclass_to_use or "").lower()
        and target_level >= 3
    ):
        retroactive_hp_bonus = class_current_level

    feat_lookup = build_feat_lookup(edition)
    owned_non_repeatable = get_owned_non_repeatable_feats(
        char_data, edition=edition, feat_lookup=feat_lookup
    )
    con_mod_delta, added_feat_hp_per_level, added_flat_hp = _extract_level_up_hp_deltas(
        char_data=char_data,
        user_choices=user_choices,
        feat_lookup=feat_lookup,
        owned_non_repeatable=owned_non_repeatable,
        target_total_level=target_total_level,
        edition=edition,
    )
    hp_bonus_per_level += added_feat_hp_per_level
    per_level_choice_delta = con_mod_delta + added_feat_hp_per_level
    if rolled_custom_hp:
        preview_new_total_hp = (
            char_data.get("hp_max", 0)
            + hp_increase
            + retroactive_hp_bonus
            + added_flat_hp
            + per_level_choice_delta * target_total_level
        )
    else:
        hp_increase = max(1, hp_increase + per_level_choice_delta)
        preview_new_total_hp = (
            char_data.get("hp_max", 0)
            + hp_increase
            + retroactive_hp_bonus
            + added_flat_hp
            + per_level_choice_delta * current_total_level
        )

    updated_pb = math.ceil(target_total_level / 4) + 1

    choices = []
    static_features = resolve_level_up_automatic_features(
        char_class, target_level, subclass_to_use, edition
    )
    if is_new_multiclass and mc_target_info is not None:
        granted_list = mc_target_info.get("granted_proficiencies") or []
        prof_summary = (
            ", ".join(granted_list)
            if granted_list
            else "No additional armor, weapon, or tool proficiencies"
        )
        static_features = [
            {
                "name": f"Multiclass Proficiencies ({char_class})",
                "description": (
                    f"PHB Multiclassing grants: {prof_summary}. "
                    f"(Does not grant {char_class} saving throw proficiencies.)"
                ),
                "source": "Class",
            },
            *static_features,
        ]

    if not current_subclass:
        subclasses = rules_repo.get_subclasses(char_class, edition)
        if subclasses:
            subclass_level = 3
            if not is_2024:
                if char_class.title() in ["Cleric", "Sorcerer", "Warlock"]:
                    subclass_level = 1
                elif char_class.title() in ["Wizard", "Druid"]:
                    subclass_level = 2

            if target_level >= subclass_level:
                choices.append(
                    {
                        "type": "subclass",
                        "label": f"Choose your {char_class} Subclass",
                        "options": subclasses,
                        "ai_recommendation": f"Any of these official subclasses will work perfectly for your {char_class}.",
                    }
                )

    # 2. ASI/Feat or 2024 Level 19/20 Epic Boon
    from backend.services.progression_service import is_asi_or_epic_boon_feature

    is_asi_level = any(is_asi_or_epic_boon_feature(f.get("name", "")) for f in static_features)

    c_lower = char_class.lower()
    sub_lower = str(subclass_to_use or "").lower()
    spell_list_class = resolve_spell_list_class(char_class, subclass_to_use)

    if is_asi_level:
        from backend.services.validation_service import (
            get_character_armor_proficiencies,
            get_character_weapon_proficiencies,
        )

        char_race = char_data.get("race", "").lower()
        char_stats = char_data.get("stats") or {}
        target_class_prog = rules_repo.get_class_progression(char_class, edition)
        char_armor_profs = get_character_armor_proficiencies(char_data, target_class_prog)
        char_weapon_profs = get_character_weapon_proficiencies(char_data, target_class_prog)
        has_spellcasting = bool(
            spell_list_class
            and (spell_list_class not in ("paladin", "ranger") or is_2024 or target_level >= 2)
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

        allowed_feats = []
        feat_metadata: dict[str, dict[str, Any]] = {}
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
                }

        choices.append(
            {
                "type": "feat",
                "label": "Choose a Feat or Ability Score Improvement",
                "options": ["+2 to one Stat", "+1 to two Stats"] + allowed_feats,
                "ai_recommendation": "A standard ASI/Feat level. Pick what suits your build best.",
                "feat_metadata": feat_metadata,
            }
        )

    # 2b. 2024 Level 1 Divine/Primal Order choices (emitted BEFORE Spells so choice indices stay invariant when Thaumaturge/Magician adds a 4th/3rd cantrip)
    choices_catalog = rules_repo.get_class_choices(edition)
    _owned_ft_names_low = {
        str((f.get("name") if isinstance(f, dict) else f) or "").strip().lower()
        for f in (char_data.get("features_traits") or [])
    }
    choices.extend(
        _build_level_up_order_choices(
            is_2024, c_lower, target_level, _owned_ft_names_low, choices_catalog
        )
    )

    # 3. Spells (Full Casters, Half Casters, Pact Magic + Mystic Arcanum, 1/3 Casters, & Cantrip scaling)
    _pending_choice_vals_low = {
        str(v or "").strip().lower()
        for k, v in (user_choices or {}).items()
        if isinstance(v, str) and not k.startswith(("spell_swap", "hp_"))
    }

    replaceable_spells, spell_swap_options = _append_spell_and_skill_choices(
        char_data=char_data,
        char_class=char_class,
        c_lower=c_lower,
        sub_lower=sub_lower,
        current_subclass=current_subclass,
        subclass_to_use=subclass_to_use,
        class_current_level=class_current_level,
        target_level=target_level,
        edition=edition,
        is_2024=is_2024,
        is_new_multiclass=is_new_multiclass,
        spell_list_class=spell_list_class,
        rules_repo=rules_repo,
        choices=choices,
        owned_ft_names_low=_owned_ft_names_low,
        pending_choice_vals_low=_pending_choice_vals_low,
    )

    # 5. Structured Class / Subclass Build Choices (2014 & 2024: Fighting Style, Pact Boon, Invocations, Metamagic, Maneuvers, Infusions/Plans, Hunter)
    choices.extend(
        _build_level_up_class_choices(
            is_2024, c_lower, sub_lower, target_level, _owned_ft_names_low, choices_catalog
        )
    )

    # Deterministically compute updated spell slots for the target level
    updated_classes = [dict(c) for c in classes] if classes else []
    if not updated_classes and char_data.get("char_class"):
        updated_classes = [
            {
                "class_name": str(char_data.get("char_class")).strip(),
                "level": max(1, int(char_data.get("char_level") or 1)),
                "subclass": char_data.get("subclass"),
            }
        ]
    if updated_classes:
        matched_cls = False
        for c in updated_classes:
            if (c.get("class_name") or "").lower() == char_class.lower():
                c["level"] = target_level
                if subclass_to_use and not c.get("subclass"):
                    c["subclass"] = subclass_to_use
                matched_cls = True
                break
        if not matched_cls:
            updated_classes.append(
                {
                    "class_name": char_class,
                    "level": target_level,
                    "subclass": subclass_to_use,
                }
            )
        for c in updated_classes:
            c_prog = rules_repo.get_class_progression(c.get("class_name", ""), edition)
            if c_prog and "caster_type" in c_prog:
                c["caster_type"] = c_prog.get("caster_type")

    updated_spell_slots = calculate_max_spell_slots(
        char_class,
        target_total_level,
        subclass=subclass_to_use,
        classes=updated_classes,
        edition=edition,
    )

    return {
        "automatic_changes": static_features,
        "hp_increase": hp_increase,
        "hp_bonus_per_level": hp_bonus_per_level,
        "new_total_hp": preview_new_total_hp,
        "choices_required": choices,
        "replaceable_spells": replaceable_spells,
        "spell_swap_options": spell_swap_options,
        "multiclass_options": multiclass_options,
        "updated_proficiency_bonus": updated_pb,
        "updated_spell_slots": updated_spell_slots,
        "new_spells_known": [],
        "new_features": static_features,
    }
