"""Phase D of character stat sync: spellcasting stats, slots, Warlock Pact Magic, and prepared limits."""

import math
import re
from typing import Any, Optional

from backend.services.stats.core import logger, normalize_feature_key
from backend.services.stats.spellcasting import (
    _WARLOCK_PACT_SLOTS,
    _extract_spell_name,
    _norm_spell_key,
    calculate_max_prepared_spells,
    calculate_max_spell_slots,
    calculate_spell_stats,
    collect_always_prepared_spells,
)
from backend.services.stats.sync_context import SyncContext

STANDARD_SPELL_ABILITIES: dict[str, str] = {
    "wizard": "INT",
    "artificer": "INT",
    "cleric": "WIS",
    "druid": "WIS",
    "ranger": "WIS",
    "paladin": "CHA",
    "sorcerer": "CHA",
    "warlock": "CHA",
    "bard": "CHA",
}

# (subclass_substring_lower, min_class_level, spellcasting_ability)
# Covers 1/3 casters and martial subclasses granting innate/bonus spells at a fixed class level.
CASTER_SUBCLASS_SPECS: tuple[tuple[str, int, str], ...] = (
    ("eldritch knight", 3, "INT"),
    ("arcane trickster", 3, "INT"),
    ("way of the four elements", 3, "WIS"),
    ("warrior of the elements", 3, "WIS"),
    ("way of shadow", 3, "WIS"),
    ("warrior of shadow", 3, "WIS"),
    ("path of the wild heart", 3, "WIS"),
    ("psi warrior", 18, "INT"),
)

SPELL_GRANTING_FEATS: frozenset[str] = frozenset(
    {
        "magic initiate",
        "fey touched",
        "shadow touched",
        "fey teleportation",
        "svirfneblin magic",
        "ritual caster",
        "spell sniper",
        "telekinetic",
        "telepathic",
        "aberrant dragonmark",
        "drow high magic",
        "wood elf magic",
        "strixhaven initiate",
        "artificer initiate",
    }
)

_NON_FEAT_FEATURE_SOURCES: frozenset[str] = frozenset({"class", "subclass", "race", "species"})


def _normalize_spell_feat_candidate(raw_name: Any) -> str:
    """Normalize a feat title (stripping 'Feat:'/'Origin Feat:' prefix, trailing '(...)', and hyphens)."""
    text = str(raw_name or "").strip()
    if not text:
        return ""
    text = re.sub(
        r"^(?:(?:origin|general|fighting\s+style|epic\s+boon)\s+)?feat\s*:\s*",
        "",
        text,
        flags=re.IGNORECASE,
    )
    text = re.sub(r"\s*\([^)]*\)\s*$", "", text).strip()
    return normalize_feature_key(text)


def class_casts_spells(class_name_lower: str, class_level: int, is_2024: bool) -> bool:
    """Return True if a standard spellcasting class has unlocked Spellcasting at class_level."""
    if class_name_lower not in STANDARD_SPELL_ABILITIES:
        return False
    if class_name_lower in ("paladin", "ranger") and not is_2024:
        return class_level >= 2
    return class_level >= 1


def resolve_caster_subclass_ability(subclass_name: str, class_level: int) -> Optional[str]:
    """Return the casting ability for an unlocked caster subclass at class_level, or None."""
    sub_low = str(subclass_name or "").strip().lower()
    if not sub_low:
        return None
    for sub_key, min_lvl, ability in CASTER_SUBCLASS_SPECS:
        if class_level >= min_lvl and sub_key in sub_low:
            return ability
    return None


def character_has_spell_granting_feat(
    char_data: dict[str, Any],
    edition: str,
    homebrew_content: Optional[list[dict[str, Any]]] = None,
) -> bool:
    """Return True if char_data holds a canonical spell-granting feat in features_traits or advancements."""
    from backend.services.validation_service import build_feat_lookup, resolve_known_feat

    feat_lookup = build_feat_lookup(edition, homebrew_content=homebrew_content)
    for f in char_data.get("features_traits") or []:
        if isinstance(f, dict):
            f_name = f.get("name")
            f_source = f.get("source")
            resolved = resolve_known_feat(f_name, feat_lookup, source=f_source)
        elif isinstance(f, str):
            f_name = f
            f_source = None
            resolved = resolve_known_feat(f_name, feat_lookup)
        else:
            continue
        if resolved and _normalize_spell_feat_candidate(resolved[0]) in SPELL_GRANTING_FEATS:
            return True
        src_low = str(f_source or "").strip().lower()
        if (
            src_low not in _NON_FEAT_FEATURE_SOURCES
            and _normalize_spell_feat_candidate(f_name) in SPELL_GRANTING_FEATS
        ):
            return True
    for adv in char_data.get("advancements") or []:
        if isinstance(adv, dict) and str(adv.get("type") or "").strip().lower() == "feat":
            adv_name = adv.get("name")
            resolved = resolve_known_feat(adv_name, feat_lookup, source="Feat")
            if resolved and _normalize_spell_feat_candidate(resolved[0]) in SPELL_GRANTING_FEATS:
                return True
            if _normalize_spell_feat_candidate(adv_name) in SPELL_GRANTING_FEATS:
                return True
    return False


def run_spellcasting_phase(ctx: SyncContext) -> None:
    """Sync spellcasting ability, DC/attack, spell slots, prepared caps, and Cunning Strike DC."""
    char_data = ctx.char_data
    repo = ctx.repo
    class_data = ctx.class_data
    stats = ctx.stats
    classes = ctx.classes
    level = ctx.level
    edition = ctx.edition
    char_class = ctx.char_class
    prof_bonus = ctx.prof_bonus
    exhaustion_penalty = ctx.exhaustion_penalty
    equip_spell_atk_bonus = ctx.equip_spell_atk_bonus
    equip_spell_dc_bonus = ctx.equip_spell_dc_bonus
    dm_atk_bonus = ctx.dm_atk_bonus
    dm_spell_dc_bonus = ctx.dm_spell_dc_bonus

    # Infer & Calculate Spellcasting Stats (DC & Attack Bonus)
    def _has_populated_spells(spells_val: Any) -> bool:
        if isinstance(spells_val, dict):
            return any(isinstance(v, list) and len(v) > 0 for v in spells_val.values())
        if isinstance(spells_val, list):
            return len(spells_val) > 0
        return False

    def _has_populated_spell_slots(slots_val: Any) -> bool:
        if isinstance(slots_val, dict):
            for v in slots_val.values():
                if isinstance(v, dict) and int(v.get("max", 0) or 0) > 0:
                    return True
                if isinstance(v, int) and v > 0:
                    return True
        return False

    def _norm_sp_name(raw_name: Any) -> str:
        return str(raw_name or "").strip().lower().replace("\u2019", "'").replace("\u2018", "'")

    def _get_innate_racial_spell_info() -> tuple[set[str], Optional[str]]:
        r_name = str(char_data.get("race") or "").strip()
        r_data = repo.get_race_data(r_name, edition) if r_name else None
        innate = (r_data or {}).get("innate_spells") or {}
        names: set[str] = set()
        for sp_list in (innate.get("by_level") or {}).values():
            for sp_n in sp_list or []:
                nm = _norm_sp_name(sp_n)
                if nm:
                    names.add(nm)
        # 2024 species (Elf, Gnome, Tiefling) store innate spells under `lineage_spells`.
        lineage_spells = (r_data or {}).get("lineage_spells") or {}
        if isinstance(lineage_spells, dict):
            for lin_cfg in lineage_spells.values():
                if not isinstance(lin_cfg, dict):
                    continue
                for sp_list in (lin_cfg.get("by_level") or {}).values():
                    for sp_n in sp_list or []:
                        nm = _norm_sp_name(sp_n)
                        if nm:
                            names.add(nm)
        r_low = r_name.lower()
        ft_text_low = " ".join(
            str((f.get("name") if isinstance(f, dict) else f) or "").lower()
            for f in (char_data.get("features_traits") or [])
        )
        is_high_elf = (
            "high elf" in r_low
            or innate.get("cantrip_choice")
            or ("elf" in r_low and "high elf" in ft_text_low)
        )
        if is_high_elf:
            # Exclude all Wizard cantrips from Eldritch Knight auto-inference when Fighter has no leveled spells
            for sp in repo.get_all_spells(edition):
                if not isinstance(sp, dict):
                    continue
                sp_classes = [str(c).strip().lower() for c in (sp.get("classes") or [])]
                if str(sp.get("level", "")).lower() in ("0", "cantrip") and "wizard" in sp_classes:
                    sp_nm = _norm_sp_name(sp.get("name"))
                    if sp_nm:
                        names.add(sp_nm)
        return names, innate.get("ability")

    innate_spell_names, innate_spell_ability = _get_innate_racial_spell_info()

    def _has_non_racial_spells(spells_val: Any) -> bool:
        if isinstance(spells_val, dict):
            for bucket, v in spells_val.items():
                if not isinstance(v, list) or not v:
                    continue
                for item in v:
                    nm = (
                        item.get("name") or item.get("spell_name")
                        if isinstance(item, dict)
                        else str(item)
                    )
                    nm_low = _norm_sp_name(nm)
                    if not nm_low:
                        continue
                    if bucket == "cantrips":
                        if nm_low not in innate_spell_names:
                            return True
                    elif nm_low not in innate_spell_names:
                        return True
            return False
        if isinstance(spells_val, list):
            return any(
                _norm_sp_name(x.get("name") if isinstance(x, dict) else x) not in innate_spell_names
                for x in spells_val
            )
        return False

    fighter_entries = [
        c for c in classes if (c.get("class_name") or "").strip().lower() == "fighter"
    ]
    fighter_level = sum(int(c.get("level", 0) or 0) for c in fighter_entries)
    fighter_subclass = next(
        (c.get("subclass") for c in fighter_entries if c.get("subclass")), None
    ) or (char_data.get("subclass") if (char_class or "").lower() == "fighter" else None)

    is_2024_edition = "2024" in str(edition or "")

    class_lower = (char_class or "").strip().lower()
    primary_class_level = sum(
        int(c.get("level", 0) or 0)
        for c in classes
        if (c.get("class_name") or "").strip().lower() == class_lower
    ) or int(level or 1)

    caster_class_ability = next(
        (
            STANDARD_SPELL_ABILITIES[(c.get("class_name") or "").strip().lower()]
            for c in classes
            if class_casts_spells(
                (c.get("class_name") or "").strip().lower(),
                int(c.get("level", 0) or 0),
                is_2024_edition,
            )
        ),
        None,
    )

    # Resolve subclass & caster_type BEFORE spellcasting eligibility / always_prepared_spells
    # so sync_character_stats() is strictly idempotent on the first pass.
    subclass = (classes[0].get("subclass") if classes else None) or char_data.get("subclass")
    pre_has_casting_class = caster_class_ability is not None or any(
        resolve_caster_subclass_ability(c.get("subclass") or "", int(c.get("level", 0) or 0))
        is not None
        for c in classes
    )
    if (
        not fighter_subclass
        and fighter_entries
        and fighter_level >= 3
        and not pre_has_casting_class
        and _has_non_racial_spells(char_data.get("spells"))
    ):
        fighter_entries[0]["subclass"] = "Eldritch Knight"
        if class_lower == "fighter":
            subclass = "Eldritch Knight"
            char_data["subclass"] = subclass

    for cls in classes:
        cname = cls.get("class_name")
        if not cls.get("subclass") and subclass and (cname or "").strip().lower() == class_lower:
            cls["subclass"] = subclass
        cls_data = repo.get_class_progression(cname, edition)
        if cls_data and "caster_type" in cls_data:
            cls["caster_type"] = cls_data.get("caster_type")

    max_slots = calculate_max_spell_slots(
        char_class, level, subclass=subclass, caster_type=None, classes=classes, edition=edition
    )

    # Rebuild spell_slots cleanly according to class/level max slots rules
    new_spell_slots = {}
    for slot_lvl, max_val in max_slots.items():
        existing = (char_data.get("spell_slots") or {}).get(slot_lvl)
        used_val = 0
        if isinstance(existing, dict):
            used_val = min(existing.get("used", 0), max_val)
        elif isinstance(existing, int) and existing <= max_val:
            used_val = existing
        new_spell_slots[slot_lvl] = {"max": max_val, "used": used_val}

    # Track Warlock Pact Magic metadata separately on multiclass casters so Short Rests
    # only recharge Pact Magic slots and never restore regular Spellcasting slots.
    warlock_mc_level = sum(
        int(c.get("level", 0) or 0)
        for c in classes
        if (c.get("class_name") or "").lower() == "warlock"
    )
    has_other_caster = any(
        (c.get("class_name") or "").lower() != "warlock"
        and (
            (c.get("caster_type") or "").lower() in ("full", "half", "third")
            or (
                int(c.get("level", 1) or 1) >= 3
                and (
                    "eldritch knight" in (c.get("subclass") or "").lower()
                    or "arcane trickster" in (c.get("subclass") or "").lower()
                )
            )
        )
        for c in classes
    )
    if warlock_mc_level > 0 and has_other_caster:
        pact_count, pact_lvl = _WARLOCK_PACT_SLOTS.get(min(20, warlock_mc_level), (1, 1))
        pact_key = f"level_{pact_lvl}"
        existing_pact = (char_data.get("spell_slots") or {}).get("pact") or {}
        pact_used = (
            min(int(existing_pact.get("used", 0) or 0), pact_count)
            if isinstance(existing_pact, dict)
            else 0
        )
        new_spell_slots["pact"] = {"max": pact_count, "used": pact_used, "level": pact_lvl}
        if pact_key in new_spell_slots:
            new_spell_slots[pact_key]["pact_max"] = pact_count
            new_spell_slots[pact_key]["pact_used"] = min(
                int(
                    (char_data.get("spell_slots") or {}).get(pact_key, {}).get("pact_used", 0) or 0
                ),
                pact_count,
            )

    char_data["spell_slots"] = new_spell_slots

    always_prepared = collect_always_prepared_spells(
        char_data=char_data,
        classes=classes,
        char_class=char_class,
        subclass=subclass,
        level=level,
        edition=edition,
        repo=repo,
    )
    char_data["always_prepared_spells"] = always_prepared

    # Enforce Spell Level Caps (Stops AI from hallucinating spells higher than allowed)
    spells_dict = char_data.get("spells")
    if isinstance(spells_dict, dict):
        max_spell_level = 0
        for i in range(1, 10):
            if new_spell_slots.get(f"level_{i}", {}).get("max", 0) > 0:
                max_spell_level = i
        # Dynamically determine if the class progression grants high-level spells beyond basic slots (e.g., Mystic Arcanum)
        if class_data and "progression" in class_data:
            import re

            for lvl_idx in range(1, level + 1):
                lvl_data = class_data["progression"].get(str(lvl_idx), {})
                for feature in lvl_data.get("features", []):
                    f_name = feature.get("name", "")
                    # Look for explicit spell level grants in feature names (e.g. "Mystic Arcanum (6th level)")
                    match = re.search(r"\((\d)(?:st|nd|rd|th)\s+level\)", f_name, re.IGNORECASE)
                    if match:
                        max_spell_level = max(max_spell_level, int(match.group(1)))

        # Allow innate/racial spells (up to level 3) for characters with few/no slots
        max_spell_level = max(max_spell_level, min(3, math.ceil(level / 2)))

        # Exempt unlocked subclass bonus spells (e.g. Wild Heart L10 Commune with Nature,
        # Psi Warrior L18 Telekinesis) from max_spell_level hallucination stripping.
        exempt_subclass_spells = {_norm_spell_key(sp) for sp in always_prepared}

        for i in range(max_spell_level + 1, 10):
            lvl_key = f"level_{i}"
            if spells_dict.get(lvl_key):
                kept_exempt = [
                    s
                    for s in spells_dict[lvl_key]
                    if _norm_spell_key(_extract_spell_name(s)) in exempt_subclass_spells
                ]
                if len(kept_exempt) < len(spells_dict[lvl_key]):
                    logger.info(
                        f"Removing hallucinated {lvl_key} spells (max allowed for this build is {max_spell_level})"
                    )
                spells_dict[lvl_key] = kept_exempt

        # Update prepared_spells as well to remove spells we just deleted (case-insensitive)
        valid_spell_names = set()
        for s in spells_dict.get("cantrips", []) or []:
            s_norm = _norm_spell_key(_extract_spell_name(s))
            if s_norm:
                valid_spell_names.add(s_norm)
        for i in range(1, 10):
            for s in spells_dict.get(f"level_{i}", []) or []:
                s_norm = _norm_spell_key(_extract_spell_name(s))
                if s_norm:
                    valid_spell_names.add(s_norm)

        if "prepared_spells" in char_data and isinstance(char_data["prepared_spells"], list):
            char_data["prepared_spells"] = [
                _extract_spell_name(ps)
                for ps in char_data["prepared_spells"]
                if _norm_spell_key(_extract_spell_name(ps)) in valid_spell_names
            ]

    # Resolve spell-granting feats strictly via canonical feat catalog (never substring-matching
    # class/subclass prose such as Astral Self's "telepathic voice" or Psi Warrior's "Telekinetic Movement").
    has_spell_granting_feat = character_has_spell_granting_feat(
        char_data, edition, homebrew_content=ctx.homebrew_content
    )

    subclass_lower = (
        (classes[0].get("subclass") if classes else None) or char_data.get("subclass") or ""
    ).lower()
    ft_names_low = [
        str((f.get("name") if isinstance(f, dict) else f) or "").strip().lower()
        for f in (char_data.get("features_traits") or [])
    ]
    subclass_caster_ability = next(
        (
            ab
            for c in classes
            if (
                ab := resolve_caster_subclass_ability(
                    c.get("subclass") or "", int(c.get("level", 0) or 0)
                )
            )
            is not None
        ),
        None,
    )
    if subclass_caster_ability is None and not classes:
        subclass_caster_ability = resolve_caster_subclass_ability(
            subclass_lower, primary_class_level
        )
    has_ek_or_at_feature_name = any(
        "eldritch knight" in fn or "arcane trickster" in fn for fn in ft_names_low
    )
    primary_casts = class_casts_spells(class_lower, primary_class_level, is_2024_edition)
    class_data_casts = bool(
        class_data
        and class_data.get("spellcasting_ability")
        and not (
            class_lower in ("paladin", "ranger") and not is_2024_edition and primary_class_level < 2
        )
    )
    has_casting_class_in_classes = (
        caster_class_ability is not None or subclass_caster_ability is not None
    )
    has_any_spells_or_slots = (
        _has_populated_spells(char_data.get("spells"))
        or bool(char_data.get("prepared_spells"))
        or bool(always_prepared)
        or _has_populated_spell_slots(new_spell_slots)
    )
    is_eligible_caster = bool(
        class_data_casts
        or primary_casts
        or has_casting_class_in_classes
        or has_ek_or_at_feature_name
        or has_spell_granting_feat
        or has_any_spells_or_slots
    )

    always_prepared_norms = {_norm_sp_name(sp) for sp in always_prepared if _norm_sp_name(sp)}
    has_innate_always_prepared = bool(
        innate_spell_ability
        and always_prepared_norms
        and always_prepared_norms.issubset(innate_spell_names)
    )

    ability_name_to_code = {
        "STR": "STR",
        "STRENGTH": "STR",
        "DEX": "DEX",
        "DEXTERITY": "DEX",
        "CON": "CON",
        "CONSTITUTION": "CON",
        "INT": "INT",
        "INTELLIGENCE": "INT",
        "WIS": "WIS",
        "WISDOM": "WIS",
        "CHA": "CHA",
        "CHARISMA": "CHA",
    }
    raw_spell_ab = str(char_data.get("spell_ability") or "").strip().upper()
    spell_ability = ability_name_to_code.get(raw_spell_ab)
    if not is_eligible_caster:
        # Clear stale / LLM-hallucinated spellcasting fields on pure non-casters (e.g. Open Hand Monk, Barbarian, 2014 L1 Paladin).
        spell_ability = None
        char_data["spell_ability"] = None
        char_data["spell_save_dc"] = None
        char_data["spell_attack_bonus"] = None
    elif not spell_ability:
        if class_data_casts:
            spell_ability = class_data.get("spellcasting_ability")
        elif primary_casts:
            spell_ability = STANDARD_SPELL_ABILITIES[class_lower]
        elif caster_class_ability is not None:
            spell_ability = caster_class_ability
        elif subclass_caster_ability is not None:
            spell_ability = subclass_caster_ability
        elif has_ek_or_at_feature_name or (
            class_lower == "fighter"
            and fighter_level >= 3
            and not fighter_subclass
            and not has_casting_class_in_classes
            and (
                _has_populated_spell_slots(new_spell_slots)
                or _has_non_racial_spells(char_data.get("spells"))
            )
        ):
            spell_ability = "INT"
        elif innate_spell_ability and (
            (
                _has_populated_spells(char_data.get("spells"))
                and not _has_non_racial_spells(char_data.get("spells"))
            )
            or (not _has_populated_spells(char_data.get("spells")) and has_innate_always_prepared)
        ):
            spell_ability = innate_spell_ability
        elif has_any_spells_or_slots or has_spell_granting_feat:
            if "totem warrior" in subclass_lower or "wild heart" in subclass_lower:
                spell_ability = "WIS"
            else:
                mental_stats = {
                    "INT": stats.get("INT", 10),
                    "WIS": stats.get("WIS", 10),
                    "CHA": stats.get("CHA", 10),
                }
                spell_ability = max(mental_stats, key=mental_stats.get)

    if spell_ability and spell_ability != "None":
        char_data["spell_ability"] = spell_ability
        spell_stats = calculate_spell_stats(spell_ability, stats, prof_bonus)
        char_data["spell_save_dc"] = (
            spell_stats["spell_save_dc"] + equip_spell_dc_bonus + dm_spell_dc_bonus
        )
        try:
            s_atk = int(str(spell_stats["spell_attack_bonus"]).replace("+", "").strip())
            s_atk = s_atk + equip_spell_atk_bonus - exhaustion_penalty + dm_atk_bonus
            char_data["spell_attack_bonus"] = f"+{s_atk}" if s_atk >= 0 else str(s_atk)
        except (ValueError, TypeError):
            char_data["spell_attack_bonus"] = spell_stats["spell_attack_bonus"]

    char_data["max_prepared_spells"] = calculate_max_prepared_spells(
        classes=classes,
        char_class=char_class,
        subclass=subclass,
        level=level,
        stats=stats,
        edition=edition,
    )

    rogue_level = 0
    for cls in classes:
        c_dict = (
            cls
            if isinstance(cls, dict)
            else (cls.model_dump() if hasattr(cls, "model_dump") else {})
        )
        if (c_dict.get("class_name") or "").lower() == "rogue":
            rogue_level += c_dict.get("level", 1)

    if rogue_level == 0 and (char_class or "").lower() == "rogue":
        rogue_level = level

    if rogue_level > 0:
        sneak_attack_dice = (rogue_level + 1) // 2
        sneak_attack_str = f"{sneak_attack_dice}d6"
        for ft in char_data.get("features_traits", []):
            if isinstance(ft, dict) and ft.get("name") == "Sneak Attack":
                desc = ft.get("description", "")
                if "extra 1d6 damage" in desc:
                    ft["description"] = desc.replace(
                        "extra 1d6 damage", f"extra {sneak_attack_str} damage"
                    )
                elif "extra" in desc and "damage" in desc:
                    import re

                    ft["description"] = re.sub(
                        r"extra \d+d6 damage", f"extra {sneak_attack_str} damage", desc
                    )
