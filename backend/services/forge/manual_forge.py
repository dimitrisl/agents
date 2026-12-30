"""Manual character forging enrichment, playstyle guides, and stat-delta updates."""

import re
import uuid

from backend.core.constants import EDITION_2014
from backend.core.prompts import MANUAL_CHARACTER_ENRICH_PROMPT, PLAYSTYLE_GUIDE_PROMPT
from backend.core.schemas import CharacterSchema
from backend.core.state_manager import get_default_character
from backend.services.forge.choices import validate_manual_class_choices
from backend.services.forge.core import (
    _STAT_KEYS,
    _extract_resilient_stat,
    _get_class_stat_priority,
    _get_rules_repo,
    _seed_class_saving_throws,
    apply_manual_asi_choice,
    generate_ai_json,
    generate_ai_response,
    logger,
    resolve_generate_ai_json,
    resolve_generate_ai_response,
)
from backend.services.forge.subclasses import resolve_level_up_automatic_features
from backend.services.rules_service import (
    autofix_character_build,
    inject_mandatory_character_grants,
)
from backend.services.stats_service import (
    normalize_feature_key,
    strip_derived_character_fields,
    sync_character_stats,
)
from backend.services.validation_service import deterministic_validate_build


def forge_character_manual(
    target_level: int,
    race: str,
    char_class: str,
    background: str,
    subclass: str,
    alignment: str,
    gender: str,
    name: str,
    base_stats: dict,
    skill_proficiencies: list,
    saving_throws: list,
    spell_ability: str,
    concept: str,
    edition: str = EDITION_2014,
    custom_preferences: str = None,
    auto_spells: bool = True,
    auto_feats: bool = True,
    chosen_spells: list = None,
    chosen_feats: list = None,
    chosen_equipment: list = None,
    chosen_class_choices: list = None,
) -> dict:
    """Enriches and builds a manual character based on user selections and AI helper."""
    from backend.repositories.rules_repository import RulesRepository

    repo = RulesRepository()
    validated_class_choices = validate_manual_class_choices(
        chosen_class_choices=chosen_class_choices,
        char_class=char_class,
        target_level=target_level,
        subclass=subclass,
        edition=edition,
        repo=repo,
    )

    pref_instructions = []
    if custom_preferences and custom_preferences.strip():
        pref_instructions.append(
            f"USER CUSTOM BUILD PREFERENCES (FEATS, SPELLS, ASIs):\n{custom_preferences}"
        )
    if validated_class_choices:
        pref_instructions.append(
            f"USER CHOSEN CLASS OPTIONS (STRICTLY INCLUDE THESE): {', '.join(c['name'] for c in validated_class_choices)}"
        )
    if chosen_spells:
        pref_instructions.append(
            f"USER CHOSEN SPELLS (STRICTLY USE THESE): {', '.join(chosen_spells)}"
        )
    elif not auto_spells:
        pref_instructions.append(
            "DO NOT auto-select spells for this character. Leave 'spells' as an empty dictionary {} and 'prepared_spells' as an empty list []."
        )
    if chosen_feats:
        pref_instructions.append(
            f"USER CHOSEN FEATS (STRICTLY USE THESE): {', '.join(chosen_feats)}"
        )
    elif not auto_feats:
        pref_instructions.append(
            "DO NOT auto-select Feats or ASIs for this character. Leave 'advancements' as an empty list [] and do NOT add Feat traits."
        )

    custom_pref_inst = "\n".join(pref_instructions) if pref_instructions else ""

    prompt = MANUAL_CHARACTER_ENRICH_PROMPT.format(
        edition=edition,
        name=name,
        gender=gender,
        race=race,
        class_name=char_class,
        subclass=subclass if subclass else "None",
        target_level=target_level,
        background=background,
        alignment=alignment,
        base_stats=base_stats,
        skill_proficiencies=skill_proficiencies,
        saving_throws=saving_throws,
        spell_ability=spell_ability,
        concept=concept,
        custom_preferences_instruction=custom_pref_inst,
    )
    try:
        result = resolve_generate_ai_json(generate_ai_json)(prompt)
    except Exception as exc:
        status_code = getattr(exc, "status_code", None)
        if status_code in (429, 500, 502, 503, 504) or "high demand" in str(exc).lower():
            logger.warning(
                f"AI JSON generation transiently unavailable ({exc}); falling back to deterministic manual build."
            )
            result = None
        else:
            raise
    if not isinstance(result, dict) or not result:
        logger.warning(
            "AI JSON generation returned None in manual forge. Generating default fallback character."
        )
        result = get_default_character()

    # Strip any LLM-hallucinated derived stats before merging manual choices
    strip_derived_character_fields(result, strip_hp=True, strip_weapon_bonuses=True)

    # Merge manual choices
    result["char_name"] = name
    result["gender"] = gender
    result["char_class"] = char_class
    result["subclass"] = subclass
    result["char_level"] = target_level
    result["race"] = race
    result["background"] = background
    result["alignment"] = alignment
    result["stats"] = dict(base_stats)
    result["saving_throws"] = saving_throws
    result["skill_proficiencies"] = skill_proficiencies
    result["spell_ability"] = spell_ability
    result["dnd_edition"] = edition

    result["char_id"] = str(uuid.uuid4())[:8]

    # Fix Custom Background (Bug 3 & 4)
    # Custom Background is now entirely handled by the AI prompt.
    if "custom" in str(result.get("background", "")).lower():
        pass

    # Prune known future-level leaks and 2014-only features on 2024 builds before merging static grants
    is_2024_ed = "2024" in str(edition or "")
    cls_low = str(char_class or "").strip().lower()
    _2014_ONLY_ON_2024 = {
        "song of rest",
        "destroy undead",
        "ki-empowered strikes",
        "purity of body",
        "tranquility",
        "blindsense",
        "land's stride",
        "divine health",
        "cleansing touch",
        "dwarven combat training",
        "shelter of the faithful",
        "military rank",
        "discovery",
    }
    pruned_ai_feats = []
    for ft in result.get("features_traits") or []:
        ft_name = str((ft.get("name") if isinstance(ft, dict) else ft) or "").strip()
        ft_low = ft_name.lower()
        if cls_low == "druid" and target_level < 18 and "timeless body" in ft_low:
            continue
        if cls_low == "sorcerer" and target_level < 18 and "draconic presence" in ft_low:
            continue
        if is_2024_ed and any(bad in ft_low for bad in _2014_ONLY_ON_2024):
            continue
        pruned_ai_feats.append(ft)
    result["features_traits"] = pruned_ai_feats

    # Add missing static class & subclass features (Bug 7 + L15+ concrete subclass resolution)
    all_static_features = []
    for lvl in range(1, target_level + 1):
        all_static_features.extend(
            resolve_level_up_automatic_features(
                char_class=char_class,
                target_level=lvl,
                subclass_to_use=subclass,
                edition=edition,
            )
        )

    # Canonical static features supersede AI-generated features with the same normalized key
    static_by_key: dict[str, dict] = {}
    for feat in all_static_features:
        f_key = normalize_feature_key(feat.get("name", ""))
        if f_key:
            static_by_key[f_key] = feat

    merged_ft = []
    seen_ft_keys: set[str] = set()
    for ft in result.get("features_traits") or []:
        f_key = normalize_feature_key((ft.get("name") if isinstance(ft, dict) else ft) or "")
        if f_key in static_by_key:
            if f_key not in seen_ft_keys:
                merged_ft.append(static_by_key[f_key])
                seen_ft_keys.add(f_key)
        else:
            merged_ft.append(ft)
            if f_key:
                seen_ft_keys.add(f_key)
    for f_key, feat in static_by_key.items():
        if f_key not in seen_ft_keys:
            merged_ft.append(feat)
            seen_ft_keys.add(f_key)
    result["features_traits"] = merged_ft
    existing_feat_names = {
        normalize_feature_key((f.get("name") if isinstance(f, dict) else f) or "")
        for f in result["features_traits"]
    }

    if validated_class_choices:
        chosen_names_low = {c["name"].strip().lower() for c in validated_class_choices}
        chose_divine_order = any(n.startswith("divine order:") for n in chosen_names_low)
        chose_primal_order = any(n.startswith("primal order:") for n in chosen_names_low)
        if chose_divine_order or chose_primal_order:
            pruned_ft = []
            for ft in result.get("features_traits") or []:
                fn = str((ft.get("name") if isinstance(ft, dict) else ft) or "").strip().lower()
                if (
                    chose_divine_order
                    and fn not in chosen_names_low
                    and (
                        (
                            "protector" in fn
                            and "thaumaturge" not in fn
                            and ("divine" in fn or fn == "protector")
                        )
                        or ("thaumaturge" in fn and "protector" not in fn)
                    )
                ):
                    continue
                if (
                    chose_primal_order
                    and fn not in chosen_names_low
                    and (
                        (
                            "warden" in fn
                            and "magician" not in fn
                            and ("primal" in fn or fn == "warden")
                        )
                        or (
                            "magician" in fn
                            and "warden" not in fn
                            and ("primal" in fn or "druid" in fn or fn == "magician")
                        )
                    )
                ):
                    continue
                pruned_ft.append(ft)
            result["features_traits"] = pruned_ft
            existing_feat_names = {
                normalize_feature_key((f.get("name") if isinstance(f, dict) else f) or "")
                for f in result["features_traits"]
            }

        for choice_entry in validated_class_choices:
            clean_choice = choice_entry["name"]
            c_key = normalize_feature_key(clean_choice)
            if c_key and c_key not in existing_feat_names:
                result.setdefault("features_traits", []).append(
                    {
                        "name": clean_choice,
                        "description": choice_entry["description"]
                        or f"Selected class option: {clean_choice}",
                        "source": "Class",
                    }
                )
                existing_feat_names.add(c_key)

    if chosen_spells is not None:
        all_rules_spells = {
            str(s.get("name") or "")
            .strip()
            .lower()
            .replace("\u2019", "'")
            .replace("\u2018", "'"): s
            for s in repo.get_all_spells(edition)
            if isinstance(s, dict) and s.get("name")
        }
        other_edition = "2014 Edition" if "2024" in str(edition or "") else "2024 Revision (5.5e)"
        fallback_rules_spells = {
            str(s.get("name") or "")
            .strip()
            .lower()
            .replace("\u2019", "'")
            .replace("\u2018", "'"): s
            for s in repo.get_all_spells(other_edition)
            if isinstance(s, dict) and s.get("name")
        }
        spells_dict: dict[str, list[str]] = {}
        prepared: list[str] = []
        for s_name in chosen_spells:
            s_key = str(s_name or "").strip().lower().replace("\u2019", "'").replace("\u2018", "'")
            s_data = all_rules_spells.get(s_key) or fallback_rules_spells.get(s_key)
            # Default unknown custom spells to Level 1 rather than silently demoting them to Cantrips.
            lvl = int(s_data.get("level", 1)) if s_data and s_data.get("level") is not None else 1
            lvl_key = "cantrips" if lvl == 0 else f"level_{lvl}"
            clean_name = s_data["name"] if s_data else s_name
            bucket = spells_dict.setdefault(lvl_key, [])
            if clean_name not in bucket:
                bucket.append(clean_name)
            if lvl > 0 and clean_name not in prepared:
                prepared.append(clean_name)
        result["spells"] = spells_dict
        result["prepared_spells"] = prepared
    elif not auto_spells:
        result["spells"] = {}
        result["prepared_spells"] = []
    else:
        # Re-bucket LLM spells by canonical spell level, cap Warlock Mystic Arcanum to 1/tier,
        # strip hallucinated spells on non-casters without Magic Initiate / racial spells,
        # and populate prepared_spells with leveled spells ONLY (never cantrips).
        all_rules_spells = {
            s["name"].strip().lower().replace("\u2019", "'").replace("\u2018", "'"): s
            for s in repo.get_all_spells(edition)
        }
        raw_spells = result.get("spells", {})
        rebucketed: dict[str, list[str]] = {}
        if isinstance(raw_spells, dict):
            for lvl_k, spell_list in raw_spells.items():
                if not isinstance(spell_list, list):
                    continue
                for spell_name in spell_list:
                    sp_str = str(spell_name or "").strip()
                    if not sp_str:
                        continue
                    sp_lookup = sp_str.lower().replace("\u2019", "'").replace("\u2018", "'")
                    sp_meta = all_rules_spells.get(sp_lookup)
                    if sp_meta is not None:
                        canon_lvl = int(sp_meta.get("level", 0) or 0)
                        dest_key = "cantrips" if canon_lvl == 0 else f"level_{canon_lvl}"
                        canon_name = sp_meta["name"]
                    else:
                        dest_key = lvl_k
                        canon_name = sp_str
                    bucket = rebucketed.setdefault(dest_key, [])
                    if canon_name not in bucket:
                        bucket.append(canon_name)

        # Warlock Mystic Arcanum: strictly 1 spell per unlocked tier (L11->6, L13->7, L15->8, L17->9)
        if cls_low == "warlock":
            arcanum_unlocks = {6: 11, 7: 13, 8: 15, 9: 17}
            for arc_lvl, min_lvl in arcanum_unlocks.items():
                ak = f"level_{arc_lvl}"
                if ak in rebucketed:
                    if target_level < min_lvl:
                        del rebucketed[ak]
                    else:
                        rebucketed[ak] = rebucketed[ak][:1]

        # Pure non-casters with non-spell backgrounds (e.g. 2024 Hermit Monk) must not keep hallucinated spells
        sub_low_sp = str(subclass or "").strip().lower()
        is_pure_noncaster = cls_low in ("barbarian", "fighter", "monk", "rogue") and not any(
            k in sub_low_sp for k in ("eldritch knight", "arcane trickster", "four elements")
        )
        bg_data_sp = repo.get_background_data(background, edition) or {}
        bg_origin_feat = str(bg_data_sp.get("origin_feat") or "").strip().lower()
        has_magic_init = "magic initiate" in bg_origin_feat
        race_low_sp = str(race or "").strip().lower()
        has_innate_race_spells = any(
            r_tok in race_low_sp
            for r_tok in ("tiefling", "elf", "drow", "gnome", "aasimar", "gith")
        )
        if is_pure_noncaster and not has_magic_init and not has_innate_race_spells:
            rebucketed = {}
            result["spell_ability"] = None
            result["features_traits"] = [
                ft
                for ft in (result.get("features_traits") or [])
                if "magic initiate"
                not in str((ft.get("name") if isinstance(ft, dict) else ft) or "").lower()
            ]

        result["spells"] = rebucketed
        prepared = [
            s
            for s in (result.get("prepared_spells") or [])
            if s not in (rebucketed.get("cantrips") or [])
        ]
        seen_prep = {str(s).strip().lower() for s in prepared}
        for lvl_num in range(9, 0, -1):
            for spell_name in rebucketed.get(f"level_{lvl_num}", []):
                if spell_name.lower() not in seen_prep:
                    prepared.append(spell_name)
                    seen_prep.add(spell_name.lower())
        result["prepared_spells"] = prepared

    if chosen_feats is not None:
        all_rules_feats = {f["name"].lower(): f for f in repo.get_all_feats(edition)}
        advancements = []
        feat_traits = []
        cur_stats = dict(result.get("stats") or base_stats)
        is_2024_ed = "2024" in str(edition or "")
        priority_order = _get_class_stat_priority(char_class, repo, edition)

        def _trunc_desc(text: str, limit: int = 200) -> str:
            t = str(text or "").strip()
            if len(t) <= limit:
                return t
            cut = t[:limit].rsplit(" ", 1)[0].rstrip(" ,;:-")
            return f"{cut}..." if cut else t[:limit]

        class_low_asi = str(char_class or "").strip().lower()
        race_low_asi = str(race or "").strip().lower()
        asi_milestones = (
            (4, 6, 8, 12, 14, 16, 19)
            if class_low_asi == "fighter"
            else ((4, 8, 10, 12, 16, 19) if class_low_asi == "rogue" else (4, 8, 12, 16, 19))
        )
        remaining_milestones = [lvl_m for lvl_m in asi_milestones if target_level >= lvl_m]
        if not is_2024_ed and ("variant human" in race_low_asi or "custom lineage" in race_low_asi):
            remaining_milestones = [1, *remaining_milestones]
        lessons_origin_bonus = (
            sum(
                1
                for f in (result.get("features_traits") or [])
                if "lessons of the first ones"
                in str((f.get("name") if isinstance(f, dict) else f) or "").lower()
            )
            if is_2024_ed and class_low_asi == "warlock"
            else 0
        )
        remaining_origin_slots = (
            (2 if ("human" in race_low_asi and "half" not in race_low_asi) else 1)
            + lessons_origin_bonus
            if is_2024_ed
            else 0
        )

        for f_name in chosen_feats:
            f_clean = str(f_name or "").strip()
            if not f_clean:
                continue
            asi_matches = list(
                re.finditer(
                    r"(?:\+\s*([12])\s*(strength|dexterity|constitution|intelligence|wisdom|charisma|str|dex|con|int|wis|cha)\b"
                    r"|\b(strength|dexterity|constitution|intelligence|wisdom|charisma|str|dex|con|int|wis|cha)\s*\+\s*([12]))",
                    f_clean,
                    flags=re.IGNORECASE,
                )
            )
            f_base = re.sub(r"\s*\([^)]*\)\s*$", "", f_clean).strip()
            f_data = all_rules_feats.get(f_clean.lower()) or all_rules_feats.get(f_base.lower())
            if f_base.lower() in ("ability score improvement", "asi") or (
                bool(asi_matches) and f_data is None
            ):
                # Class ASIs require a level >= 4 milestone (never 2014 Variant Human / Custom Lineage L1 feat slot)
                asi_idx = next(
                    (i for i, lvl_m in enumerate(remaining_milestones) if lvl_m >= 4), None
                )
                if asi_idx is None:
                    continue
                adv_lvl = remaining_milestones[asi_idx]
                asi_adv = apply_manual_asi_choice(
                    f_clean, asi_matches, cur_stats, priority_order, adv_lvl
                )
                if asi_adv is not None:
                    remaining_milestones.pop(asi_idx)
                    advancements.append(asi_adv)
                continue

            name = f_data["name"] if f_data else f_clean
            desc = f_data.get("description", "") if f_data else ""
            cat_low = (
                f_data.get("category", "General Feats") if f_data else "General Feats"
            ).lower()
            is_origin_feat = "origin" in cat_low
            is_epic_boon = is_2024_ed and (
                "epic boon" in cat_low or name.lower().startswith("boon of ")
            )
            if is_origin_feat:
                if remaining_origin_slots > 0:
                    remaining_origin_slots -= 1
                    adv_level = 1
                elif remaining_milestones:
                    adv_level = remaining_milestones.pop(0)
                else:
                    continue
                feat_cap = 20
            elif is_epic_boon:
                if target_level < 19 or 19 not in remaining_milestones:
                    continue
                remaining_milestones.remove(19)
                adv_level = 19
                feat_cap = 30
            else:
                if not remaining_milestones:
                    continue
                adv_level = remaining_milestones.pop(0)
                feat_cap = 20
            advancements.append(
                {
                    "level": adv_level,
                    "type": "Feat",
                    "name": name,
                    "description": _trunc_desc(desc, 200),
                }
            )
            feat_traits.append({"name": f"Feat: {name}", "description": desc, "source": "Feat"})
            chosen_save: str | None = None
            if name.lower() == "resilient":
                cur_saves = _seed_class_saving_throws(
                    result.get("saving_throws"), char_class, repo, edition
                )
                chosen_save = _extract_resilient_stat(f_clean) or next(
                    (
                        s
                        for s in ["CON", "WIS", "DEX", *priority_order, *_STAT_KEYS]
                        if s not in cur_saves
                    ),
                    None,
                )
                if chosen_save and chosen_save not in cur_saves:
                    cur_saves.append(chosen_save)
                result["saving_throws"] = cur_saves
            if f_data:
                for sk, bv in (f_data.get("stat_bonus") or {}).items():
                    if bv and int(bv) > 0:
                        code = str(sk).upper()[:3]
                        cur_v = int(cur_stats.get(code, 10) or 10)
                        cur_stats[code] = max(cur_v, min(feat_cap, cur_v + int(bv)))
                if f_data.get("has_stat_choice"):
                    explicit_st = chosen_save or _extract_resilient_stat(f_clean)
                    allowed_opts = [
                        str(o).upper()[:3]
                        for o in (f_data.get("stat_choice_options") or [])
                        if str(o).strip()
                    ]
                    if explicit_st and (not allowed_opts or explicit_st in allowed_opts):
                        pick_st = explicit_st
                    else:
                        cand_pool = [
                            s for s in priority_order if not allowed_opts or s in allowed_opts
                        ]
                        cand_pool.extend(
                            s for s in (allowed_opts or _STAT_KEYS) if s not in cand_pool
                        )
                        pick_st = next(
                            (
                                s
                                for s in cand_pool
                                if int(cur_stats.get(s, 10)) < feat_cap
                                and int(cur_stats.get(s, 10)) % 2 == 1
                            ),
                            None,
                        ) or next(
                            (s for s in cand_pool if int(cur_stats.get(s, 10)) < feat_cap),
                            cand_pool[0] if cand_pool else None,
                        )
                    if pick_st:
                        cur_v = int(cur_stats.get(pick_st, 10) or 10)
                        cur_stats[pick_st] = max(cur_v, min(feat_cap, cur_v + 1))

        advancements.sort(key=lambda a: int(a.get("level") or 0))
        result["stats"] = cur_stats
        result["advancements"] = advancements
        existing_traits = [
            f
            for f in result.get("features_traits", [])
            if not (isinstance(f, dict) and f.get("name", "").lower().startswith("feat:"))
        ]
        existing_traits.extend(feat_traits)
        result["features_traits"] = existing_traits
    elif not auto_feats:
        result["advancements"] = []
        if "features_traits" in result and isinstance(result["features_traits"], list):
            result["features_traits"] = [
                f
                for f in result["features_traits"]
                if not (isinstance(f, dict) and f.get("name", "").lower().startswith("feat:"))
            ]

    # Apply AI-generated advancements (ASIs & half-feats) to stats and features_traits
    # when chosen_feats was not explicitly provided so Level 4/6/8/10/12/14 boosts take effect.
    if chosen_feats is None and auto_feats and isinstance(result.get("advancements"), list):
        from backend.services.forge.choices import apply_manual_advancements

        apply_manual_advancements(
            result,
            base_stats=base_stats,
            char_class=char_class,
            background=background,
            target_level=target_level,
            edition=edition,
            repo=repo,
            seed_saves_fn=_seed_class_saving_throws,
            extract_resilient_fn=_extract_resilient_stat,
            stat_priority_fn=_get_class_stat_priority,
        )

    if chosen_equipment is not None:
        result["equipment"] = [{"name": it, "equipped": True} for it in chosen_equipment]

    # Deterministically inject mandatory Class, Subclass, Species/Race, and Background grants
    result = inject_mandatory_character_grants(
        result,
        edition=edition,
        is_forge=True,
        auto_feats=auto_feats,
        auto_spells=auto_spells,
        chosen_feats=chosen_feats,
        chosen_spells=chosen_spells,
        chosen_equipment=chosen_equipment,
    )
    if isinstance(result.get("advancements"), list):
        result["advancements"].sort(
            key=lambda a: int(a.get("level") or 0) if isinstance(a, dict) else 0
        )

    from backend.services.forge.choices import ensure_class_skill_expertise

    ensure_class_skill_expertise(
        result, char_class=char_class, target_level=target_level, edition=edition
    )

    # Synchronize derived stats (HP, AC, Proficiency, etc.)
    class_data = _get_rules_repo().get_class_progression(char_class, edition)
    result = sync_character_stats(result, class_data)
    result["hp_current"] = result.get("hp_max", 10)

    # D&D Rules Autofix & Deep Validation
    try:
        autofix_result = autofix_character_build(result)
        result = autofix_result.get("character", result)
        result["hp_current"] = result.get("hp_max", 10)
    except Exception as e:
        logger.error(f"Rule autofix failed during manual forge: {e}")

    # Mandatory Schema & Build Validation
    try:
        validated = CharacterSchema.model_validate(result, strict=False)
        return validated.model_dump()
    except Exception as e:
        logger.warning(
            f"Manual character failed initial validation: {e}. Coercing schema defaults."
        )

        fallback = get_default_character()
        fallback.update({k: v for k, v in result.items() if v is not None})
        strip_derived_character_fields(fallback, strip_hp=True, strip_weapon_bonuses=False)
        fallback = sync_character_stats(fallback, class_data)
        fallback["hp_current"] = fallback.get("hp_max", 10)
        return CharacterSchema.model_validate(fallback, strict=False).model_dump()


def generate_playstyle_guide(char_data: dict) -> str:
    """Generates a detailed strategic and roleplay guide for a character."""
    # Extract flattened spell names
    raw_spells = char_data.get("spells", {})
    spell_names = []
    if isinstance(raw_spells, dict):
        for lvl_spells in raw_spells.values():
            if isinstance(lvl_spells, list):
                for s in lvl_spells:
                    spell_names.append(s.get("name") if isinstance(s, dict) else str(s))
    elif isinstance(raw_spells, list):
        for s in raw_spells:
            spell_names.append(s.get("name") if isinstance(s, dict) else str(s))

    weapon_names = [
        w.get("name") if isinstance(w, dict) else str(w) for w in char_data.get("weapons", [])
    ]

    prompt = PLAYSTYLE_GUIDE_PROMPT.format(
        edition=char_data.get("dnd_edition", EDITION_2014),
        name=char_data.get("char_name", "Unknown"),
        class_name=char_data.get("char_class", "Unknown"),
        subclass=char_data.get("subclass", "N/A"),
        level=char_data.get("char_level", 1),
        race=char_data.get("race", "Unknown"),
        background=char_data.get("background", "Unknown"),
        stats=char_data.get("stats", {}),
        weapons=weapon_names or "Standard weapons",
        spells=spell_names or "No spells recorded",
        features=[
            f.get("name") if isinstance(f, dict) else str(f)
            for f in char_data.get("features_traits", [])
        ],
    )
    return resolve_generate_ai_response(generate_ai_response)(prompt)


def process_character_update(
    current_char: dict,
    stat_updates: dict = None,
    equipment_deltas: dict = None,
    weapon_deltas: dict = None,
    homebrew_content: list[dict] | None = None,
) -> dict:
    """
    Processes character updates (stats and equipment) and returns synchronized character data.
    All calculations and data manipulation happen here, in the backend.
    """
    updated_char = current_char.copy()
    if isinstance(updated_char.get("stats"), dict):
        updated_char["stats"] = dict(updated_char["stats"])
    if isinstance(updated_char.get("base_stats"), dict):
        updated_char["base_stats"] = dict(updated_char["base_stats"])

    # 1. Apply Stat Updates & Level
    if stat_updates:
        for k, v in stat_updates.items():
            if k == "char_level":
                updated_char["char_level"] = v
            elif k in updated_char.get("stats", {}):
                old_val = updated_char["stats"][k]
                updated_char["stats"][k] = v
                if (
                    isinstance(updated_char.get("base_stats"), dict)
                    and k in updated_char["base_stats"]
                ):
                    updated_char["base_stats"][k] += v - old_val

    # 2. Apply Equipment Deltas
    if equipment_deltas:
        current_list = updated_char.get("equipment", [])

        # Apply edits
        for idx_str, changes in equipment_deltas.get("edited_rows", {}).items():
            logger.info(f"APPLYING EDITS FOR ROW {idx_str}: {changes}")
            idx = int(idx_str)
            if idx < len(current_list):
                mapping = {
                    "Item": "name",
                    "Equipped": "equipped",
                    "Attuned": "attuned",
                    "AC": "ac_bonus",
                    "Mod 1": "mod1",
                    "Val 1": "val1",
                    "Mod 2": "mod2",
                    "Val 2": "val2",
                }
                for ui_key, val in changes.items():
                    backend_key = mapping.get(ui_key)
                    if backend_key:
                        current_list[idx][backend_key] = val

        # Apply additions
        for row in equipment_deltas.get("added_rows", []):
            current_list.append(
                {
                    "name": row.get("Item", "New Item"),
                    "equipped": row.get("Equipped", False),
                    "attuned": row.get("Attuned", False),
                    "ac_bonus": row.get("AC", 0),
                    "mod1": row.get("Mod 1", "None"),
                    "val1": row.get("Val 1", 0),
                    "mod2": row.get("Mod 2", "None"),
                    "val2": row.get("Val 2", 0),
                }
            )

        # Apply deletions
        deleted_indices = sorted(equipment_deltas.get("deleted_rows", []), reverse=True)
        for idx in deleted_indices:
            if idx < len(current_list):
                current_list.pop(idx)

        updated_char["equipment"] = current_list

    updated_char, _ = deterministic_validate_build(updated_char)

    # 3. Synchronize derived stats
    class_data = _get_rules_repo().get_class_progression(
        updated_char.get("char_class"), updated_char.get("dnd_edition", "2014 Edition")
    )
    return sync_character_stats(updated_char, class_data, weapon_deltas, homebrew_content)
