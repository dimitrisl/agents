"""AI-assisted character generation & deterministic build enforcement."""

import random
import re
import uuid
from typing import Any

from backend.core.constants import EDITION_2014, GENDERS
from backend.core.prompts import CHARACTER_FORGE_PROMPT
from backend.core.schemas import CharacterSchema
from backend.core.state_manager import get_default_character
from backend.repositories.rules_repository import RulesRepository
from backend.services.forge.core import (
    _STANDARD_ARRAY,
    _STAT_KEYS,
    _assign_array_by_priority,
    _coerce_stats_dict,
    _extract_resilient_stat,
    _get_class_stat_priority,
    _get_rules_repo,
    _is_valid_point_buy,
    _seed_class_saving_throws,
    generate_ai_json,
    logger,
    resolve_generate_ai_json,
)
from backend.services.progression_service import check_progression_features
from backend.services.rules_service import (
    autofix_character_build,
    inject_mandatory_character_grants,
)
from backend.services.stats_service import strip_derived_character_fields, sync_character_stats


def _enforce_deterministic_forge_stats(
    char_data: dict,
    char_class: str,
    race: str,
    background: str,
    target_level: int,
    edition: str,
    stats_mode: str,
    rolled_stats: list[int] | None,
    auto_feats: bool,
    repo: RulesRepository,
) -> None:
    """Enforce legal base stats (Standard Array / Point Buy / Rolled), 2014/2024 bonuses, and ASIs."""
    is_2024 = "2024" in str(edition or "")
    priority_order = _get_class_stat_priority(
        char_class,
        repo,
        edition,
        subclass=char_data.get("subclass"),
        features_traits=char_data.get("features_traits"),
    )
    raw_stats = _coerce_stats_dict(char_data.get("stats"))

    if stats_mode == "rolled" and rolled_stats and len(rolled_stats) == 6:
        target_sorted = sorted(rolled_stats, reverse=True)
        if raw_stats and sorted(raw_stats.values(), reverse=True) == target_sorted:
            base = {k: raw_stats[k] for k in _STAT_KEYS}
        else:
            base = _assign_array_by_priority(target_sorted, raw_stats, priority_order)
    elif stats_mode == "point_buy":
        if raw_stats and _is_valid_point_buy(raw_stats):
            base = {k: raw_stats[k] for k in _STAT_KEYS}
        else:
            base = _assign_array_by_priority(_STANDARD_ARRAY, raw_stats, priority_order)
    else:
        if raw_stats and sorted(raw_stats.values(), reverse=True) == _STANDARD_ARRAY:
            base = {k: raw_stats[k] for k in _STAT_KEYS}
        else:
            base = _assign_array_by_priority(_STANDARD_ARRAY, raw_stats, priority_order)

    # Apply edition-specific origin ability bonuses deterministically
    if is_2024:
        bg_data = repo.get_background_data(background, edition) or {}
        ab_cfg = bg_data.get("ability_scores") or {}
        options_groups = ab_cfg.get("options") or []
        allowed_pool = (
            [str(x).strip().upper()[:3] for x in options_groups[0]]
            if options_groups and isinstance(options_groups[0], list)
            else []
        )
        valid_pool = [s for s in priority_order if s in allowed_pool]
        if len(valid_pool) >= 2:
            base[valid_pool[0]] = min(20, base[valid_pool[0]] + 2)
            base[valid_pool[1]] = min(20, base[valid_pool[1]] + 1)
        elif len(valid_pool) == 1:
            base[valid_pool[0]] = min(20, base[valid_pool[0]] + 2)
    else:
        race_data = repo.get_race_data(race, edition) or {}
        stat_bonuses = race_data.get("stat_bonuses") or {}
        if isinstance(stat_bonuses, dict):
            chosen_flex_stats: set[str] = set()
            for k, bonus in stat_bonuses.items():
                key = str(k).strip().upper()[:3]
                if key in base:
                    base[key] = min(20, base[key] + int(bonus or 0))
                    chosen_flex_stats.add(key)
                elif key == "CHO" or str(k).strip().lower() in ("choice", "any", "flex"):
                    for p in priority_order:
                        if p not in stat_bonuses and p not in chosen_flex_stats:
                            base[p] = min(20, base[p] + int(bonus or 0))
                            chosen_flex_stats.add(p)
                            break

    # Apply deterministic Level >= 4 ASI / Epic Boon advancements
    def _safe_adv_level(raw_lvl: Any) -> int:
        if raw_lvl is None or isinstance(raw_lvl, bool):
            return 0
        if isinstance(raw_lvl, (int, float)):
            return int(raw_lvl)
        match = re.match(r"^\s*(\d+)", str(raw_lvl))
        return int(match.group(1)) if match else 0

    def _sync_feat_to_traits(feat_obj: dict) -> None:
        feat_name = str(feat_obj.get("name") or "").strip()
        if not feat_name:
            return
        features_list = char_data.setdefault("features_traits", [])
        if not isinstance(features_list, list):
            features_list = []
            char_data["features_traits"] = features_list
        feat_low = feat_name.lower()
        for existing in features_list:
            if not isinstance(existing, dict):
                continue
            ex_name = str(existing.get("name") or "").strip().lower()
            ex_clean = ex_name.removeprefix("origin feat: ").removeprefix("feat: ").strip()
            if ex_clean == feat_low:
                return
        features_list.append(
            {
                "name": f"Feat: {feat_name}",
                "description": str(feat_obj.get("description") or "").strip(),
                "source": "Feat",
            }
        )

    asi_levels: list[int] = []
    if auto_feats and target_level >= 4:
        for lvl in range(1, target_level + 1):
            prog = check_progression_features(char_class, lvl, edition)
            if prog.get("is_asi_level"):
                asi_levels.append(lvl)

    is_variant_human_2014 = not is_2024 and "variant human" in (race or "").lower()
    cleaned_advs: list[dict] = []
    vh_l1_advs: list[dict] = []
    if auto_feats and (asi_levels or is_variant_human_2014):
        all_feats = {
            f["name"].lower(): f
            for f in repo.get_all_feats(edition)
            if isinstance(f, dict)
            and "name" in f
            and f["name"].strip().lower() != "ability score improvement"
        }
        used_feat_names: set[str] = set()

        def _apply_picked_feat(
            feat_obj: dict, raw_cand_name: str, cap: int, adv_level: int
        ) -> dict:
            used_feat_names.add(feat_obj["name"].lower())
            for sk, bv in (feat_obj.get("stat_bonus") or {}).items():
                if bv and sk in base:
                    base[sk] = min(cap, base[sk] + int(bv))
            if feat_obj.get("has_stat_choice"):
                allowed_opts = {
                    str(opt).strip().upper()[:3]
                    for opt in (feat_obj.get("stat_choice_options") or [])
                    if str(opt).strip()
                }
                is_resilient = feat_obj["name"].strip().lower() == "resilient"
                explicit_save = _extract_resilient_stat(raw_cand_name) if is_resilient else None
                search_order = [s for s in priority_order if not allowed_opts or s in allowed_opts]
                for s in _STAT_KEYS:
                    if (not allowed_opts or s in allowed_opts) and s not in search_order:
                        search_order.append(s)
                seeded_saves: list[str] = []
                if is_resilient:
                    seeded_saves = _seed_class_saving_throws(
                        char_data.get("saving_throws"), char_class, repo, edition
                    )
                    existing_saves = set(seeded_saves)
                    # Prefer CON/WIS/DEX non-proficient saves for Resilient unless explicitly requested
                    non_prof = [
                        s
                        for s in (["CON", "WIS", "DEX"] + search_order)
                        if (not allowed_opts or s in allowed_opts) and s not in existing_saves
                    ]
                    search_order = (
                        ([explicit_save] if explicit_save else []) + non_prof + search_order
                    )
                    search_order = list(dict.fromkeys(search_order))
                chosen_choice_stat = None
                for p in search_order:
                    if base[p] < cap:
                        base[p] = min(cap, base[p] + 1)
                        chosen_choice_stat = p
                        break
                if is_resilient:
                    resilient_stat = explicit_save or chosen_choice_stat
                    if resilient_stat and resilient_stat not in seeded_saves:
                        seeded_saves.append(resilient_stat)
                    if seeded_saves:
                        char_data["saving_throws"] = seeded_saves
            _sync_feat_to_traits(feat_obj)
            return {
                "level": adv_level,
                "type": "Feat",
                "name": feat_obj["name"],
                "description": str(feat_obj.get("description") or "")[:200],
            }

        # Preserve and apply a valid Level 1 Bonus Feat for 2014 Variant Human builds
        if is_variant_human_2014:
            for a in char_data.get("advancements") or []:
                if (
                    not isinstance(a, dict)
                    or str(a.get("type") or "").strip().lower() != "feat"
                    or _safe_adv_level(a.get("level")) != 1
                ):
                    continue
                cand_name = str(a.get("name") or "").strip()
                cand_low = cand_name.lower()
                if not cand_low or cand_low == "ability score improvement":
                    continue
                cand_base_low = re.sub(r"\s*\([^)]*\)\s*$", "", cand_low).strip()
                f_obj = all_feats.get(cand_low) or all_feats.get(cand_base_low)
                if not f_obj or f_obj["name"].lower() in used_feat_names:
                    continue
                prereqs = f_obj.get("prerequisites") or {}
                if _safe_adv_level(prereqs.get("min_level")) > 1:
                    continue
                vh_l1_advs.append(_apply_picked_feat(f_obj, cand_name, 20, 1))
                break

        raw_advs = [
            a
            for a in (char_data.get("advancements") or [])
            if isinstance(a, dict)
            and str(a.get("type") or "").strip().lower() == "feat"
            and _safe_adv_level(a.get("level")) != 1
        ]
        consumed_adv_indices: set[int] = set()
        for asi_lvl in asi_levels:
            stat_cap = 30 if (is_2024 and asi_lvl >= 19) else 20
            picked_feat = None
            picked_cand_name = ""

            # Prefer explicit level match first, otherwise next unused feat entry <= asi_lvl
            candidate_indices = [
                i
                for i, a in enumerate(raw_advs)
                if i not in consumed_adv_indices and _safe_adv_level(a.get("level")) == asi_lvl
            ] + [
                i
                for i, a in enumerate(raw_advs)
                if i not in consumed_adv_indices
                and _safe_adv_level(a.get("level")) in (0, *range(2, asi_lvl + 1))
            ]

            for idx in candidate_indices:
                cand_name = str(raw_advs[idx].get("name") or "").strip()
                cand_low = cand_name.lower()
                if not cand_low or cand_low == "ability score improvement":
                    consumed_adv_indices.add(idx)
                    break
                cand_base_low = re.sub(r"\s*\([^)]*\)\s*$", "", cand_low).strip()
                f_obj = all_feats.get(cand_low) or all_feats.get(cand_base_low)
                if not f_obj or f_obj["name"].lower() in used_feat_names:
                    continue
                prereqs = f_obj.get("prerequisites") or {}
                min_req_lvl = _safe_adv_level(prereqs.get("min_level"))
                if min_req_lvl > asi_lvl:
                    continue
                picked_feat = f_obj
                picked_cand_name = cand_name
                consumed_adv_indices.add(idx)
                break

            if picked_feat:
                cleaned_advs.append(
                    _apply_picked_feat(picked_feat, picked_cand_name, stat_cap, asi_lvl)
                )
            else:
                remaining_points = 2
                applied_parts: list[str] = []
                for p in priority_order:
                    if remaining_points <= 0:
                        break
                    room = stat_cap - base[p]
                    if room > 0:
                        delta = min(remaining_points, room)
                        base[p] += delta
                        remaining_points -= delta
                        applied_parts.append(f"+{delta} {p}")
                if applied_parts:
                    title = (
                        f"Epic Boon ({', '.join(applied_parts)})"
                        if (is_2024 and asi_lvl >= 19)
                        else f"Ability Score Improvement ({', '.join(applied_parts)})"
                    )
                    cleaned_advs.append(
                        {
                            "level": asi_lvl,
                            "type": "ASI",
                            "name": title,
                            "description": f"Deterministic level {asi_lvl} increase: {', '.join(applied_parts)}",
                        }
                    )

    if is_2024:
        # Preserve any level 1 Origin Feat entries so inject_mandatory_character_grants doesn't duplicate
        origin_advs = []
        for a in char_data.get("advancements") or []:
            if isinstance(a, dict) and _safe_adv_level(a.get("level")) == 1:
                adv_name = str(a.get("name") or "").strip()
                origin_advs.append(
                    {
                        "level": 1,
                        "type": str(a.get("type") or "Feat").strip() or "Feat",
                        "name": adv_name or "Origin Feat",
                        "description": str(a.get("description") or "").strip() or adv_name,
                    }
                )
        char_data["advancements"] = origin_advs + cleaned_advs
    elif auto_feats:
        char_data["advancements"] = vh_l1_advs + cleaned_advs

    overall_cap = 30 if (is_2024 and target_level >= 19) else 20

    # Level 20 Class Stat Capstones (Primal Champion / Body and Mind)
    c_low = (char_class or "").strip().lower()
    if target_level >= 20:
        if c_low == "barbarian":
            champ_cap = 25 if is_2024 else 24
            base["STR"] = min(champ_cap, base["STR"] + 4)
            base["CON"] = min(champ_cap, base["CON"] + 4)
            overall_cap = max(overall_cap, champ_cap)
        elif c_low == "monk" and is_2024:
            base["DEX"] = min(25, base["DEX"] + 4)
            base["WIS"] = min(25, base["WIS"] + 4)
            overall_cap = max(overall_cap, 25)

    char_data["stats"] = {k: max(1, min(overall_cap, int(base[k]))) for k in _STAT_KEYS}


def forge_character(
    target_level: int,
    forge_race: str,
    forge_class: str,
    forge_background: str,
    concept: str,
    name: str = "AI Choice",
    gender: str = "AI Choice",
    stats_mode: str = "standard",
    alignment: str = "AI Choice",
    edition: str = EDITION_2014,
    subclass: str = None,
    custom_preferences: str = None,
    auto_spells: bool = True,
    auto_feats: bool = True,
) -> dict:
    """Generates a full D&D character using AI."""
    repo = _get_rules_repo()
    current_races = repo.get_available_races(edition)
    current_classes = repo.get_available_classes(edition)
    current_backgrounds = repo.get_available_backgrounds(edition)

    race_prompt = (
        forge_race
        if forge_race != "AI Choice"
        else f"Choose one from: {', '.join([r['name'] for r in current_races])}"
    )
    class_prompt = (
        forge_class
        if forge_class != "AI Choice"
        else f"Choose one from: {', '.join(current_classes)}"
    )
    bg_prompt = (
        forge_background
        if forge_background != "AI Choice"
        else f"Choose one from: {', '.join([b['name'] for b in current_backgrounds])}"
    )
    gender_prompt = gender if gender != "AI Choice" else f"Choose from: {', '.join(GENDERS)}"

    name_instruction = (
        f"The character's name MUST be: {name}"
        if name != "AI Choice"
        else "Assign them a creative and thematic name."
    )

    if stats_mode == "standard":
        stats_instruction = f"Assign the values from the Standard Array (15, 14, 13, 12, 10, 8) to the character's base ability scores. You MUST logically distribute these scores to best fit the primary ability scores of the {forge_class} class (e.g., highest to STR for Barbarian). DO NOT just assign them in descending order to STR, DEX, CON, INT, WIS, CHA."
    elif stats_mode == "point_buy":
        stats_instruction = f"Assign base ability scores using the standard Point Buy system (27 points total, stats between 8 and 15 before racial bonuses). You MUST logically distribute these scores to best fit the primary ability scores of the {forge_class} class."
    else:

        def roll_stat():
            rolls = [random.randint(1, 6) for _ in range(4)]
            rolls.remove(min(rolls))
            return sum(rolls)

        rolled_stats = sorted([roll_stat() for _ in range(6)], reverse=True)
        stats_instruction = f"Assign exactly these rolled scores: {rolled_stats} to the character's base ability scores. You MUST logically distribute these scores to best fit the primary ability scores of the {forge_class} class. DO NOT just assign them in descending order to STR, DEX, CON, INT, WIS, CHA."

    if stats_mode != "rolled":
        rolled_stats = None

    pref_instructions = []
    if custom_preferences and custom_preferences.strip():
        pref_instructions.append(
            f"USER CUSTOM BUILD PREFERENCES (FEATS, SPELLS, ASIs):\n{custom_preferences}"
        )
    if not auto_spells:
        pref_instructions.append(
            "DO NOT auto-select spells for this character. Leave 'spells' as an empty dictionary {} and 'prepared_spells' as an empty list []."
        )
    if not auto_feats:
        pref_instructions.append(
            "DO NOT auto-select Feats or ASIs for this character. Leave 'advancements' as an empty list [] and do NOT add Feat traits."
        )

    custom_pref_inst = "\n".join(pref_instructions) if pref_instructions else ""

    prompt = CHARACTER_FORGE_PROMPT.format(
        target_level=target_level,
        edition=edition,
        name_instruction=name_instruction,
        gender=gender_prompt,
        race=race_prompt,
        class_name=class_prompt,
        background=bg_prompt,
        concept=concept,
        subclass=subclass if subclass else "AI Choice",
        alignment=alignment,
        current_races=current_races,
        current_classes=current_classes,
        current_backgrounds=current_backgrounds,
        stats_instruction=stats_instruction,
        custom_preferences_instruction=custom_pref_inst,
    )

    result = resolve_generate_ai_json(generate_ai_json)(prompt)
    if not isinstance(result, dict) or not result:
        logger.warning("AI JSON generation returned None. Generating default fallback character.")
        result = get_default_character()
        resolved_fb_class = forge_class if forge_class != "AI Choice" else "Fighter"
        fb_priority = _get_class_stat_priority(resolved_fb_class, repo, edition)
        result.update(
            {
                "char_name": name if name != "AI Choice" else "Forged Hero",
                "gender": gender if gender != "AI Choice" else "Male",
                "char_class": resolved_fb_class,
                "subclass": subclass if subclass and subclass != "AI Choice" else None,
                "char_level": target_level,
                "race": forge_race if forge_race != "AI Choice" else "Human",
                "background": forge_background if forge_background != "AI Choice" else "Soldier",
                "alignment": alignment if alignment != "AI Choice" else "True Neutral",
                "stats": _assign_array_by_priority(_STANDARD_ARRAY, None, fb_priority),
                "concept": concept or "",
                "dnd_edition": edition,
            }
        )

    # Enforce explicit user selections and strip any LLM-computed derived numbers
    if name != "AI Choice":
        result["char_name"] = name
    if gender != "AI Choice":
        result["gender"] = gender
    if forge_race != "AI Choice":
        result["race"] = forge_race
    if forge_class != "AI Choice":
        result["char_class"] = forge_class
    elif not str(result.get("char_class") or "").strip():
        result["char_class"] = "Fighter"
    if forge_background != "AI Choice":
        result["background"] = forge_background
    if alignment != "AI Choice":
        result["alignment"] = alignment
    if subclass and subclass != "AI Choice":
        result["subclass"] = subclass
    result["char_level"] = max(1, min(20, int(target_level)))
    result["dnd_edition"] = edition

    strip_derived_character_fields(result, strip_hp=True, strip_weapon_bonuses=True)

    is_2024 = "2024" in str(edition or "")
    resolved_class = str(result.get("char_class") or "Fighter").strip()
    if not result.get("subclass"):
        sub_unlock = 3
        if not is_2024:
            if resolved_class.title() in ("Cleric", "Sorcerer", "Warlock"):
                sub_unlock = 1
            elif resolved_class.title() in ("Wizard", "Druid"):
                sub_unlock = 2
        if result["char_level"] >= sub_unlock:
            avail_subs = repo.get_subclasses(resolved_class, edition)
            if avail_subs:
                result["subclass"] = avail_subs[0]

    _enforce_deterministic_forge_stats(
        result,
        char_class=resolved_class,
        race=str(result.get("race") or "Human"),
        background=str(result.get("background") or "Soldier"),
        target_level=result["char_level"],
        edition=edition,
        stats_mode=stats_mode,
        rolled_stats=rolled_stats,
        auto_feats=auto_feats,
        repo=repo,
    )

    # Fix Custom Background (Bug 3 & 4)
    # Custom Background is now entirely handled by the AI prompt.
    if "custom" in str(result.get("background", "")).lower():
        pass

    result["dnd_edition"] = edition
    if not result.get("char_id"):
        result["char_id"] = str(uuid.uuid4())[:8]

    if not auto_spells:
        result["spells"] = {}
        result["prepared_spells"] = []
    else:
        # Flatten spells into prepared_spells for the UI
        spells_dict = result.get("spells", {})
        prepared = result.get("prepared_spells", [])
        if isinstance(spells_dict, dict):
            for lvl, spell_list in spells_dict.items():
                if isinstance(spell_list, list):
                    for spell_name in spell_list:
                        if spell_name not in prepared:
                            prepared.append(spell_name)
        result["prepared_spells"] = prepared
    if not auto_feats:
        result["advancements"] = []
        if "features_traits" in result and isinstance(result["features_traits"], list):
            result["features_traits"] = [
                f
                for f in result["features_traits"]
                if not (isinstance(f, dict) and f.get("name", "").lower().startswith("feat:"))
            ]

    # Deterministically inject mandatory Class, Subclass, Species/Race, and Background grants
    result = inject_mandatory_character_grants(
        result,
        edition=edition,
        is_forge=True,
        auto_feats=auto_feats,
        auto_spells=auto_spells,
    )

    # Synchronize derived stats (HP, AC, Proficiency, etc.) deterministically
    class_data = _get_rules_repo().get_class_progression(result.get("char_class"), edition)
    result = sync_character_stats(result, class_data)
    result["hp_current"] = result.get("hp_max", 10)

    # D&D Rules Autofix & Deep Validation
    try:
        autofix_result = autofix_character_build(result)
        result = autofix_result.get("character", result)
        result["hp_current"] = result.get("hp_max", 10)
    except Exception as e:
        logger.error(f"Rule autofix failed during AI forge: {e}")

    # Mandatory Schema & Build Validation
    if not isinstance(result, dict):
        result = {}
    try:
        validated = CharacterSchema.model_validate(result, strict=False)
        return validated.model_dump()
    except Exception as e:
        logger.warning(
            f"Forged character failed initial validation: {e}. Returning sanitized default character."
        )

        fallback = get_default_character()
        for k in (
            "char_name",
            "char_class",
            "race",
            "background",
            "alignment",
            "gender",
            "dnd_edition",
            "subclass",
        ):
            v = result.get(k)
            if isinstance(v, str) and v.strip():
                fallback[k] = v.strip()
        fallback["char_level"] = max(1, min(20, int(target_level)))
        fallback = inject_mandatory_character_grants(
            fallback,
            edition=edition,
            is_forge=True,
            auto_feats=auto_feats,
            auto_spells=auto_spells,
        )
        fb_class_data = _get_rules_repo().get_class_progression(fallback.get("char_class"), edition)
        fallback = sync_character_stats(fallback, fb_class_data)
        fallback["hp_current"] = fallback.get("hp_max", 10)
        return CharacterSchema.model_validate(fallback, strict=False).model_dump()
