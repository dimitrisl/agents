"""Phase A of character stat sync: inputs, base_stats, classes, auto-equip, and 2024 Origin normalization."""

import re

from backend.services.stats.core import (
    _find_catalog_item,
    _is_shield_item,
    _merge_homebrew_items,
    _parse_dm_controls,
    _parse_item_name,
    calculate_proficiency_bonus,
)
from backend.services.stats.sync_context import SyncContext
from backend.services.validation_service import (
    get_character_armor_proficiencies,
    get_max_attunement_slots,
)


def run_normalization_phase(ctx: SyncContext) -> None:
    """Normalize stats, classes, starting equipment, spells, and 2024 origin grants."""
    char_data = ctx.char_data
    repo = ctx.repo
    class_data = ctx.class_data
    homebrew_content = ctx.homebrew_content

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
        c_name = ((c.get("class_name") or "") if isinstance(c, dict) else str(c or "")).lower()
        if c_name:
            all_class_names.add(c_name)

    features_list = char_data.get("features_traits", []) or []
    has_monk_unarmored = "monk" in all_class_names or any(
        "unarmored defense"
        in ((f.get("name") or "") if isinstance(f, dict) else str(f or "")).lower()
        and ("monk" in str(f).lower() or "wisdom" in str(f).lower())
        for f in features_list
    )

    is_2024_ed = "2024" in str(edition or "")
    bard_level = sum(
        int(c.get("level", 0) or 0)
        for c in classes
        if str(c.get("class_name") or "").strip().lower() == "bard"
    )
    has_college_of_dance_unarmored = is_2024_ed and (
        (
            bard_level >= 3
            and (
                "college of dance" in str(subclass or "").lower()
                or any(
                    str(c.get("class_name") or "").strip().lower() == "bard"
                    and "college of dance" in str(c.get("subclass") or "").lower()
                    for c in classes
                )
            )
        )
        or any(
            "dazzling footwork"
            in ((f.get("name") or "") if isinstance(f, dict) else str(f or "")).lower()
            for f in features_list
        )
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
        best_armor_req_prof = None
        best_shield_idx = None

        for idx, equip in enumerate(char_data["equipment"]):
            if not isinstance(equip, dict):
                continue
            item_name = (equip.get("name") or "").strip()
            item_data = _find_catalog_item(item_name, all_catalog_items)
            item_type = ((item_data.get("type") or "") if item_data else "").lower()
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
                armor_magic_bonus = 0
                if not magic_items_suppressed:
                    _, parsed_magic = _parse_item_name(item_name)
                    try:
                        explicit_magic = int(equip.get("magic_bonus", 0) or 0)
                    except (ValueError, TypeError):
                        explicit_magic = 0
                    catalog_magic = int((item_data or {}).get("magic_bonus", 0) or 0)
                    armor_magic_bonus = max(parsed_magic, explicit_magic, catalog_magic)
                effective_base_ac = base_ac + armor_magic_bonus
                if effective_base_ac > best_armor_ac:
                    best_armor_ac = effective_base_ac
                    best_armor_idx = idx
                    best_armor_req_prof = req_prof

        dance_prefers_unarmored = False
        if has_college_of_dance_unarmored:
            dex_mod_norm = (int(stats.get("DEX", 10) or 10) - 10) // 2
            cha_mod_norm = (int(stats.get("CHA", 10) or 10) - 10) // 2
            dance_unarmored_ac = 10 + dex_mod_norm + cha_mod_norm
            if best_armor_idx is not None:
                if best_armor_req_prof == "heavy armor":
                    best_armored_ac = best_armor_ac
                elif best_armor_req_prof == "medium armor":
                    best_armored_ac = best_armor_ac + min(dex_mod_norm, 2)
                else:
                    best_armored_ac = best_armor_ac + dex_mod_norm
            else:
                best_armored_ac = 10 + dex_mod_norm
            if best_shield_idx is not None:
                best_armored_ac += 2
            dance_prefers_unarmored = dance_unarmored_ac > best_armored_ac

        skip_auto_equip_armor = has_monk_unarmored or dance_prefers_unarmored
        if best_armor_idx is not None and not skip_auto_equip_armor:
            char_data["equipment"][best_armor_idx]["equipped"] = True
        if best_shield_idx is not None and not skip_auto_equip_armor:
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
                "description": "2024 Origin Feat: Add Proficiency Bonus to Initiative rolls and swap initiative with a willing ally.",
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
            "merchant": {
                "name": "Origin Feat: Lucky",
                "description": "2024 Origin Feat: Gain Luck Points equal to Proficiency Bonus to grant Advantage on d20 Tests or impose Disadvantage on enemy attacks.",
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

        origin_feat_names = {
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
        }

        def _is_origin_feat_entry(entry: dict) -> bool:
            raw_src = str(entry.get("source") or "").strip().lower()
            if raw_src in ("race", "species", "lineage", "racial trait"):
                return False
            raw_name = str(entry.get("name") or "").strip().lower()
            if "origin feat" in raw_src or raw_name.startswith("origin feat"):
                return True
            stripped = re.sub(r"^(?:origin\s+)?feat:\s*", "", raw_name)
            stripped = re.sub(r"\s*\([^)]*\)$", "", stripped).strip()
            return stripped in origin_feat_names

        has_origin_feat = any(
            _is_origin_feat_entry(f)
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

    ctx.exhaustion_bypass = exhaustion_bypass
    ctx.magic_items_suppressed = magic_items_suppressed
    ctx.dm_mods = dm_mods
    ctx.is_initial_sync = is_initial_sync
    ctx.base_stats = base_stats
    ctx.stats = stats  # exact alias of char_data["stats"]
    ctx.classes = classes
    ctx.level = level
    ctx.edition = edition
    ctx.is_2024 = is_2024
    ctx.char_class = char_class
    ctx.subclass = subclass
    ctx.class_data = class_data
    ctx.prof_bonus = prof_bonus
    ctx.max_attuned = max_attuned
