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
    result = resolve_generate_ai_json(generate_ai_json)(prompt)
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

    existing_feat_names = {
        normalize_feature_key((f.get("name") if isinstance(f, dict) else f) or "")
        for f in (result.get("features_traits") or [])
    }
    for feat in all_static_features:
        f_key = normalize_feature_key(feat.get("name", ""))
        if f_key and f_key not in existing_feat_names:
            result.setdefault("features_traits", []).append(feat)
            existing_feat_names.add(f_key)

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
        spells_dict: dict[str, list[str]] = {}
        prepared: list[str] = []
        for s_name in chosen_spells:
            s_key = str(s_name or "").strip().lower().replace("\u2019", "'").replace("\u2018", "'")
            s_data = all_rules_spells.get(s_key)
            lvl = s_data.get("level", 0) if s_data else 0
            lvl_key = "cantrips" if lvl == 0 else f"level_{lvl}"
            clean_name = s_data["name"] if s_data else s_name
            spells_dict.setdefault(lvl_key, []).append(clean_name)
            prepared.append(clean_name)
        result["spells"] = spells_dict
        result["prepared_spells"] = prepared
    elif not auto_spells:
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

    if chosen_feats is not None:
        all_rules_feats = {f["name"].lower(): f for f in repo.get_all_feats(edition)}
        advancements = []
        feat_traits = []
        for f_name in chosen_feats:
            f_clean = str(f_name or "").strip()
            f_base = re.sub(r"\s*\([^)]*\)\s*$", "", f_clean).strip()
            f_data = all_rules_feats.get(f_clean.lower()) or all_rules_feats.get(f_base.lower())
            name = f_data["name"] if f_data else f_clean
            desc = f_data.get("description", "") if f_data else ""
            category = f_data.get("category", "General Feats") if f_data else "General Feats"
            cat_low = category.lower()
            if "origin" in cat_low:
                adv_level = 1
            elif "epic boon" in cat_low:
                adv_level = 19
            else:
                adv_level = 4
            advancements.append(
                {
                    "level": adv_level,
                    "type": "Feat",
                    "name": name,
                    "description": desc[:200],
                }
            )
            feat_traits.append(
                {
                    "name": f"Feat: {name}",
                    "description": desc,
                    "source": "Feat",
                }
            )
            # Seed starting class saves when omitted before appending Resilient's save proficiency
            if name.lower() == "resilient":
                cur_saves = _seed_class_saving_throws(
                    result.get("saving_throws"), char_class, repo, edition
                )
                chosen_save = _extract_resilient_stat(f_clean)
                if not chosen_save:
                    priority_order = _get_class_stat_priority(char_class, repo, edition)
                    for cand_s in ["CON", "WIS", "DEX", *priority_order, *_STAT_KEYS]:
                        if cand_s not in cur_saves:
                            chosen_save = cand_s
                            break
                if chosen_save and chosen_save not in cur_saves:
                    cur_saves.append(chosen_save)
                result["saving_throws"] = cur_saves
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
