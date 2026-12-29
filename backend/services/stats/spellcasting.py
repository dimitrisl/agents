"""Spellcasting stats, slot progression tables, prepared caps, and GET hydration."""

from typing import Any, Dict, List, Optional, Tuple

from backend.services.stats.core import get_modifier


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


_FULL_CASTER_CLASSES = frozenset({"bard", "cleric", "druid", "sorcerer", "wizard"})
_HALF_CASTER_CLASSES = frozenset({"paladin", "ranger", "artificer"})


def infer_caster_type(
    class_name: str, subclass: str = "", raw_caster_type: Any = None
) -> Optional[str]:
    """Resolve caster progression ('full', 'half', 'third', 'pact', or None) for a class entry."""
    if raw_caster_type:
        return str(raw_caster_type).strip().lower()
    cname = (class_name or "").strip().lower()
    sub = (subclass or "").strip().lower()
    if cname == "warlock":
        return "pact"
    if cname in _FULL_CASTER_CLASSES:
        return "full"
    if cname in _HALF_CASTER_CLASSES:
        return "half"
    if "eldritch knight" in sub or "arcane trickster" in sub:
        return "third"
    return None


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
        ctype = infer_caster_type(cname, sub, cls.get("caster_type"))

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
            ctype = infer_caster_type(cname, sub, target_cls.get("caster_type"))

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


_2024_PREPARED_TABLES: Dict[str, tuple[int, ...]] = {
    "wizard": (4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 18, 19, 21, 22, 23, 24, 25),
    "cleric": (4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 17, 18, 18, 19, 20, 21, 22),
    "druid": (4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 17, 18, 18, 19, 20, 21, 22),
    "bard": (4, 5, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 17, 18, 18, 19, 20, 21, 22),
    "sorcerer": (2, 4, 6, 7, 9, 10, 11, 12, 14, 15, 16, 16, 17, 17, 18, 18, 19, 20, 21, 22),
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
            if cls_low == "warlock" and sc_lvl >= 9:
                _add_if_leveled("Contact Other Plane")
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
            if not isinstance(val, list):
                continue
            if str(k).isdigit():
                if char_total_level < int(k):
                    continue
            elif not (k == "always" or str(k).startswith("level_")):
                continue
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


def warlock_mystic_arcanum_spell_keys(
    char_data: Dict[str, Any],
    classes: List[Dict[str, Any]] | None = None,
    char_class: Optional[str] = None,
) -> set[str]:
    """Return normalized spell names that are Warlock Mystic Arcanum (6th–9th level, not prepared Pact spells)."""
    entries = classes if classes is not None else (char_data.get("classes") or [])
    warlock_lvl = 0
    full_caster_lvl = 0
    for c in entries:
        if not isinstance(c, dict):
            continue
        cn = str(c.get("class_name") or "").strip().lower()
        cl = int(c.get("level") or 0)
        if cn == "warlock":
            warlock_lvl += cl
        elif cn in ("bard", "cleric", "druid", "sorcerer", "wizard"):
            full_caster_lvl += cl
    if (
        warlock_lvl == 0
        and str(char_class or char_data.get("char_class") or "").strip().lower() == "warlock"
    ):
        warlock_lvl = int(char_data.get("char_level") or 1)
    if warlock_lvl < 11 or full_caster_lvl >= 11:
        return set()
    spells_dict = char_data.get("spells") or {}
    if not isinstance(spells_dict, dict):
        return set()
    keys: set[str] = set()
    for tier in (6, 7, 8, 9):
        for raw_sp in spells_dict.get(f"level_{tier}") or []:
            k = _norm_spell_key(_extract_spell_name(raw_sp))
            if k:
                keys.add(k)
    return keys


def cap_prepared_leveled_spells(
    char_data: Dict[str, Any], edition: str, repo: Any = None
) -> List[str]:
    """Keep always-prepared spells intact, strip cantrips/Mystic Arcanum, and cap daily prepared leveled spells."""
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
    arcanum_keys = warlock_mystic_arcanum_spell_keys(
        char_data, classes=classes, char_class=char_class
    )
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
        # Never keep cantrips or Warlock Mystic Arcanum in prepared_spells
        if key in cantrip_keys or key in arcanum_keys:
            continue
        if key in always_keys:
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
