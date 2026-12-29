import io
import json
import logging
import os

import requests
import urllib3
from pypdf import PdfReader, PdfWriter, generic
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas
from requests.adapters import HTTPAdapter

from backend.core.constants import (
    PDF_PORTRAIT_HEIGHT,
    PDF_PORTRAIT_WIDTH,
    PDF_PORTRAIT_X,
    PDF_PORTRAIT_Y,
)
from backend.services.stats.core import (
    GENERIC_CHOICE_PARENT_KEYS,
    SUBCLASS_QUALIFIED_PARENT_KEYS,
    feature_scaling_base_key,
    feature_scaling_tier_rank,
    split_combined_feature_keys,
)
from backend.services.stats.sync_spellcasting import (
    STANDARD_SPELL_ABILITIES,
    character_has_spell_granting_feat,
    class_casts_spells,
    resolve_caster_subclass_ability,
)
from backend.services.stats_service import get_modifier as calculate_modifier
from backend.services.stats_service import normalize_feature_key

logger = logging.getLogger("DnDAssistant.PDFExporter")


def _format_companion_attack_summary(atk: dict) -> str:
    name = str(atk.get("name") or "Action")
    kind = str(atk.get("kind") or "attack").lower()
    dmg = str(atk.get("damage") or "").strip()
    if kind == "save":
        return f"{name} (Save · {dmg})" if dmg else f"{name} (Save)"
    if kind == "utility":
        return f"{name} ({dmg})" if dmg and dmg != "0" else name
    bonus_txt = format_mod(int(atk.get("attack_bonus") or 0))
    return f"{name} ({bonus_txt} · {dmg})" if dmg else f"{name} ({bonus_txt})"


def format_mod(mod: int) -> str:
    return f"+{mod}" if mod >= 0 else str(mod)


_SAVE_ALIAS_MAP = {
    "STRENGTH": "STR",
    "DEXTERITY": "DEX",
    "CONSTITUTION": "CON",
    "INTELLIGENCE": "INT",
    "WISDOM": "WIS",
    "CHARISMA": "CHA",
}

# Narrow weapon fields in WotC 5E_CharacterSheet_Fillable.pdf ship with fixed 12pt /DA,
# clipping names like "Quarterstaff" / "Unarmed Strike" and damage like "1d8 + 5 bludgeoning".
_AUTO_FIT_WEAPON_FIELDS = frozenset(
    {
        "Wpn Name",
        "Wpn Name 2",
        "Wpn Name 3",
        "Wpn1 Damage",
        "Wpn2 Damage ",
        "Wpn3 Damage ",
    }
)

_PAGE1_FEATURES_CHAR_BUDGET = 1850
_VALID_STAT_CODES = frozenset({"STR", "DEX", "CON", "INT", "WIS", "CHA"})
_ARCANE_ARCHER_UTILITY_CANTRIPS = frozenset({"prestidigitation", "druidcraft"})


def _dedupe_feature_entries(feats: list) -> list[str]:
    """Format and deduplicate features_traits (collapsing hyphen/case, scaling-tier, generic choice, and combined duplicates)."""
    # entries: (exact_key, base_key, rank, name_only, formatted, is_canonical)
    entries: list[tuple[str, str, float, str, str, bool]] = []
    index_by_base: dict[str, int] = {}

    for f in feats or []:
        if isinstance(f, str):
            raw = f.strip()
            if not raw:
                continue
            name_part = raw.split(":", 1)[0].strip()
            key = normalize_feature_key(name_part)
            base_key = feature_scaling_base_key(name_part) or key
            rank = feature_scaling_tier_rank(name_part)
            is_canonical = False
            formatted = raw
        elif isinstance(f, dict):
            f_name = str(f.get("name") or "").strip()
            f_desc = str(f.get("description") or "").strip()
            if not f_name and not f_desc:
                continue
            name_part = f_name or f_desc
            key = normalize_feature_key(name_part)
            base_key = feature_scaling_base_key(name_part) or key
            rank = feature_scaling_tier_rank(name_part)
            src_low = str(f.get("source") or "").strip().lower()
            is_canonical = src_low in ("class", "subclass", "species", "race", "background", "feat")
            formatted = f"{f_name}: {f_desc}" if f_desc else f_name
        else:
            continue

        if base_key and base_key in index_by_base:
            prev_idx = index_by_base[base_key]
            _, _, prev_rank, _, prev_fmt, prev_canon = entries[prev_idx]
            if (
                rank > prev_rank
                or (rank == prev_rank and is_canonical and not prev_canon)
                or (
                    rank == prev_rank
                    and is_canonical == prev_canon
                    and len(formatted) > len(prev_fmt)
                )
            ):
                entries[prev_idx] = (key, base_key, rank, name_part, formatted, is_canonical)
        else:
            if base_key:
                index_by_base[base_key] = len(entries)
            entries.append((key, base_key, rank, name_part, formatted, is_canonical))

    all_exact_keys = {e[0] for e in entries if e[0]}
    all_base_keys = {e[1] for e in entries if e[1]}
    canonical_component_keys = {e[0] for e in entries if e[0] and e[5]} | {
        e[1] for e in entries if e[1] and e[5]
    }

    cleaned: list[str] = []
    for key, _, _, name_part, formatted, is_canonical in entries:
        # Drop generic choice placeholder ('Fighting Style') or bare parent ('Divine Strike', 'Channel Divinity')
        # when a concrete/subclass-qualified variant is present.
        if (key in GENERIC_CHOICE_PARENT_KEYS or key in SUBCLASS_QUALIFIED_PARENT_KEYS) and any(
            k.startswith(f"{key} ") for k in all_exact_keys
        ):
            continue
        # Drop combined subclass header ('Arcane Archer Lore & Arcane Shot') only when all component features
        # exist with at least equal canonical authority (never drop a canonical 2024 entry in favor of AI text).
        parts = split_combined_feature_keys(name_part)
        if parts:
            if is_canonical and all(p in canonical_component_keys for p in parts):
                continue
            if not is_canonical and all(p in all_exact_keys or p in all_base_keys for p in parts):
                continue
        cleaned.append(formatted)

    return cleaned


def _has_subclass(char_data: dict, target_sub: str, min_level: int = 3) -> bool:
    target = target_sub.strip().lower()
    classes = char_data.get("classes") or []
    char_class = (
        str(char_data.get("char_class") or char_data.get("class_name") or "").strip().lower()
    )
    top_sub = str(char_data.get("subclass") or "").strip().lower()
    if isinstance(classes, list) and classes:
        for entry in classes:
            if not isinstance(entry, dict):
                continue
            cname = str(entry.get("class_name") or "").strip().lower()
            try:
                clvl = int(entry.get("level") or 0)
            except (ValueError, TypeError):
                clvl = 0
            sub = str(entry.get("subclass") or "").strip().lower()
            if not sub and cname == char_class:
                sub = top_sub
            if clvl >= min_level and target in sub:
                return True
        return False
    try:
        top_lvl = int(char_data.get("char_level") or 1)
    except (ValueError, TypeError):
        top_lvl = 1
    return top_lvl >= min_level and target in top_sub


def _get_class_level(char_data: dict, target_class: str) -> int:
    target = target_class.strip().lower()
    classes = char_data.get("classes") or []
    total = 0
    if isinstance(classes, list) and classes:
        for entry in classes:
            if (
                isinstance(entry, dict)
                and str(entry.get("class_name") or "").strip().lower() == target
            ):
                try:
                    total += int(entry.get("level") or 0)
                except (ValueError, TypeError):
                    pass
    if total == 0:
        primary = (
            str(char_data.get("char_class") or char_data.get("class_name") or "").strip().lower()
        )
        if primary == target:
            try:
                total = int(char_data.get("char_level") or 1)
            except (ValueError, TypeError):
                total = 1
    return total


def _resolve_spellcasting_context(
    char_data: dict,
    char_spells: dict,
    char_slots: dict,
    prepared_spells: set[str],
    always_prepared_spells: set[str],
) -> tuple[bool, str, str | None]:
    """Return (has_spellcasting, display_class, spell_ability) for PDF output."""
    has_spells = any(isinstance(v, list) and len(v) > 0 for v in (char_spells or {}).values())
    has_slots = any(
        (isinstance(v, dict) and int(v.get("max", 0) or 0) > 0) or (isinstance(v, int) and v > 0)
        for v in (char_slots or {}).values()
    )
    has_prepared = bool(prepared_spells or always_prepared_spells)

    classes = char_data.get("classes") or []
    char_class = str(char_data.get("char_class") or char_data.get("class_name") or "").strip()
    top_subclass = str(char_data.get("subclass") or "").strip()
    edition_str = str(
        char_data.get("dnd_edition") or char_data.get("ruleset_version") or "2014 Edition"
    )
    is_2024_sheet = "2024" in edition_str

    caster_class_name = ""
    inferred_ability: str | None = None

    has_explicit_classes = isinstance(classes, list) and len(classes) > 0
    if has_explicit_classes:
        parsed_classes: list[tuple[str, str, int, str]] = []
        for entry in classes:
            if not isinstance(entry, dict):
                continue
            cname = str(entry.get("class_name") or "").strip()
            clow = cname.lower()
            try:
                clvl = int(entry.get("level") or 0)
            except (ValueError, TypeError):
                clvl = 0
            raw_entry_sub = str(entry.get("subclass") or "").strip()
            if not raw_entry_sub and clow == char_class.lower():
                raw_entry_sub = top_subclass
            parsed_classes.append((cname, clow, clvl, raw_entry_sub))

        # Pass 1: Mirror sync_spellcasting.py by prioritizing standard casting classes over subclass casters.
        for cname, clow, clvl, _ in parsed_classes:
            if class_casts_spells(clow, clvl, is_2024_sheet):
                caster_class_name = cname
                inferred_ability = STANDARD_SPELL_ABILITIES[clow]
                break

        # Pass 2: Fall back to unlocked caster subclasses (Eldritch Knight, Wild Heart, Psi Warrior L18, etc.).
        if not inferred_ability:
            for cname, _, clvl, raw_entry_sub in parsed_classes:
                sub_ab = resolve_caster_subclass_ability(raw_entry_sub, clvl)
                if sub_ab:
                    caster_class_name = cname or char_class
                    inferred_ability = sub_ab
                    break

    if not inferred_ability and not has_explicit_classes:
        try:
            top_lvl = int(char_data.get("char_level") or 1)
        except (ValueError, TypeError):
            top_lvl = 1
        if class_casts_spells(char_class.lower(), top_lvl, is_2024_sheet):
            caster_class_name = char_class
            inferred_ability = STANDARD_SPELL_ABILITIES[char_class.lower()]
        else:
            sub_ab = resolve_caster_subclass_ability(top_subclass, top_lvl)
            if sub_ab:
                caster_class_name = char_class
                inferred_ability = sub_ab

    has_spell_granting_feat = False
    if not (inferred_ability or has_spells or has_slots or has_prepared):
        has_spell_granting_feat = character_has_spell_granting_feat(char_data, edition_str)

    # Arcane Archer (2014) grants only 1 utility cantrip (Prestidigitation/Druidcraft) and Arcane Shot DC
    # without Spellcasting or spell slots — omit the blank Page 3 Spellcasting Sheet when cantrip-only.
    has_leveled_spells = any(
        isinstance(v, list) and len(v) > 0
        for k, v in (char_spells or {}).items()
        if k != "cantrips"
    )
    cantrip_names = {
        str((s.get("name") if isinstance(s, dict) else s) or "").strip().lower()
        for s in (char_spells or {}).get("cantrips", [])
        if s
    }
    non_aa_prepared = (prepared_spells | always_prepared_spells) - _ARCANE_ARCHER_UTILITY_CANTRIPS
    if (
        not inferred_ability
        and not has_slots
        and not has_leveled_spells
        and not non_aa_prepared
        and _has_subclass(char_data, "arcane archer", min_level=3)
        and cantrip_names.issubset(_ARCANE_ARCHER_UTILITY_CANTRIPS)
        and not character_has_spell_granting_feat(char_data, edition_str)
    ):
        return False, "", None

    # Barbarian Totem Warrior / Wild Heart ritual-only traits do not warrant a Spellcasting Page 3
    _totem_rituals = {"speak with animals", "beast sense", "commune with nature"}
    all_listed_spells = {
        str((s.get("name") if isinstance(s, dict) else s) or "").strip().lower()
        for v in (char_spells or {}).values()
        if isinstance(v, list)
        for s in v
        if s
    }
    if (
        not inferred_ability
        and not has_slots
        and (
            _has_subclass(char_data, "totem warrior", min_level=3)
            or _has_subclass(char_data, "wild heart", min_level=3)
        )
        and all_listed_spells.issubset(_totem_rituals)
        and (prepared_spells | always_prepared_spells).issubset(_totem_rituals)
        and not character_has_spell_granting_feat(char_data, edition_str)
    ):
        return False, "", None

    has_spellcasting = bool(
        inferred_ability or has_spells or has_slots or has_prepared or has_spell_granting_feat
    )
    if not has_spellcasting:
        return False, "", None

    raw_ab = str(char_data.get("spell_ability") or "").strip().upper()
    explicit_ab = _SAVE_ALIAS_MAP.get(raw_ab, raw_ab)
    if explicit_ab in _VALID_STAT_CODES:
        resolved_ab = explicit_ab
    elif inferred_ability:
        resolved_ab = inferred_ability
    else:
        stats = char_data.get("stats") or {}
        mental = {k: int(stats.get(k, 10) or 10) for k in ("INT", "WIS", "CHA")}
        resolved_ab = max(mental, key=mental.get)

    return True, caster_class_name or char_class, resolved_ab


class PDFMappingProvider:
    """Loads and provides PDF field mappings from JSON files."""

    def __init__(self, mapping_name: str = "standard_5e"):
        self.mapping_path = os.path.join("data", "pdf_mappings", f"{mapping_name}.json")
        self.mapping = self._load_mapping()

    def _load_mapping(self) -> dict:
        try:
            if not os.path.exists(self.mapping_path):
                logger.error(f"Mapping file not found: {self.mapping_path}")
                return {}
            with open(self.mapping_path, "r") as f:
                return json.load(f)
        except Exception as e:
            logger.error(f"Failed to load PDF mapping: {e}")
            return {}

    def get_field_data(self, char_data: dict) -> dict:
        """Translates character data into PDF form fields based on the mapping."""
        if not self.mapping:
            return {}

        field_data = {}
        stats = char_data.get("stats", {})
        prof_bonus = char_data.get("proficiency_bonus", 2)

        # 1. Identity
        for pdf_key, data_key in self.mapping.get("identity", {}).items():
            if data_key == "char_class_level":
                char_c = char_data.get("char_class") or char_data.get("class_name", "")
                field_data[pdf_key] = f"{char_c} {char_data.get('char_level', '')}".strip()
            elif data_key == "proficiency_bonus_mod":
                field_data[pdf_key] = format_mod(prof_bonus)
            else:
                field_data[pdf_key] = str(char_data.get(data_key, ""))

        # 2. Stats & Mods
        for stat, pdf_key in self.mapping.get("stats", {}).items():
            val = stats.get(stat, 10)
            field_data[pdf_key] = str(val)

            mod_pdf_key = self.mapping.get("stat_mods", {}).get(stat)
            if mod_pdf_key:
                field_data[mod_pdf_key] = format_mod(calculate_modifier(val))

        # 3. Combat
        combat_map = self.mapping.get("combat", {})
        if "Initiative" in combat_map:
            init_mod = char_data.get("initiative_modifier")
            if init_mod is None:
                init_mod = calculate_modifier(stats.get("DEX", 10))
            field_data["Initiative"] = format_mod(int(init_mod))

        if char_data.get("hp_current") is not None:
            field_data["HPCurrent"] = str(char_data["hp_current"])
        if int(char_data.get("hp_temp") or 0) > 0:
            field_data["HPTemp"] = str(int(char_data["hp_temp"]))

        # 4. Skills
        char_skills = char_data.get("skills", {})
        skill_profs = [str(s).strip().lower() for s in char_data.get("skill_proficiencies", [])]
        skill_exps = [str(s).strip().lower() for s in char_data.get("skill_expertise", [])]

        logger.debug(f"Exporting skills. Proficiencies: {skill_profs}, Expertise: {skill_exps}")

        skill_checks_map = {k.strip(): v for k, v in self.mapping.get("skill_checks", {}).items()}
        for skill_name, pdf_key in self.mapping.get("skills", {}).items():
            clean_skill = skill_name.strip()
            raw_skill_val = (
                char_skills[clean_skill]
                if clean_skill in char_skills
                else char_skills.get(skill_name)
            )
            if raw_skill_val is not None:
                try:
                    field_data[pdf_key] = format_mod(int(raw_skill_val))
                except (ValueError, TypeError):
                    field_data[pdf_key] = str(raw_skill_val)

            check_pdf_key = skill_checks_map.get(clean_skill)
            if check_pdf_key:
                clean_name_lower = clean_skill.lower()
                is_prof = clean_name_lower in skill_profs or clean_name_lower in skill_exps
                field_data[check_pdf_key] = "Yes" if is_prof else "/Off"

        # 5. Saving Throws
        raw_char_saves = char_data.get("saving_throws", []) or []
        char_saves: set[str] = set()
        for s in raw_char_saves:
            s_up = str(s or "").strip().upper()
            s_code = _SAVE_ALIAS_MAP.get(s_up, s_up[:3] if len(s_up) > 3 else s_up)
            if s_code in ("STR", "DEX", "CON", "INT", "WIS", "CHA"):
                char_saves.add(s_code)
        save_values = char_data.get("saving_throw_values") or {}
        for stat, pdf_key in self.mapping.get("saving_throws", {}).items():
            if stat in save_values:
                field_data[pdf_key] = format_mod(int(save_values[stat]))
            else:
                val = stats.get(stat, 10)
                mod = calculate_modifier(val) + (prof_bonus if stat in char_saves else 0)
                field_data[pdf_key] = format_mod(mod)

            check_pdf_key = self.mapping.get("save_checks", {}).get(stat)
            if check_pdf_key:
                field_data[check_pdf_key] = "Yes" if stat in char_saves else "/Off"

        # 6. Personality
        for pdf_key, data_key in self.mapping.get("personality", {}).items():
            field_data[pdf_key] = str(char_data.get(data_key, ""))

        # 7. Weapons
        weapons = char_data.get("weapons", [])
        weapon_mappings = self.mapping.get("weapons", [])
        from backend.services.dice_service import rebuild_damage_formula

        for i, w_map in enumerate(weapon_mappings):
            if i < len(weapons):
                w = weapons[i]
                field_data[w_map["name"]] = w.get("name", "")
                atk = str(w.get("attack_bonus", ""))
                if atk and not atk.startswith("+") and not atk.startswith("-"):
                    try:
                        atk_val = int(atk)
                        atk = f"+{atk_val}" if atk_val >= 0 else str(atk_val)
                    except ValueError:
                        pass
                field_data[w_map["atk"]] = atk
                field_data[w_map["dmg"]] = w.get("damage") or rebuild_damage_formula(
                    w.get("damage_dice"), w.get("damage_bonus")
                )

        # 8. Equipment & Features
        blocks = self.mapping.get("blocks", {})
        if "Equipment" in blocks:
            # Handle both old string format and new dict format for equipment
            equip_list = char_data.get("equipment", [])
            equip_strings = []
            for e in equip_list:
                if isinstance(e, str):
                    equip_strings.append(e)
                elif isinstance(e, dict):
                    name = e.get("name", "Unknown Item")
                    equipped_mark = " [E]" if e.get("equipped") else ""
                    equip_strings.append(f"{name}{equipped_mark}")

            field_data[blocks["Equipment"]] = "\n".join(equip_strings)

        currency = char_data.get("currency")
        if isinstance(currency, dict):
            for c_key, pdf_key in (
                ("cp", "CP"),
                ("sp", "SP"),
                ("ep", "EP"),
                ("gp", "GP"),
                ("pp", "PP"),
            ):
                try:
                    c_val = int(currency.get(c_key) or 0)
                except (ValueError, TypeError):
                    c_val = 0
                if c_val > 0:
                    field_data[pdf_key] = str(c_val)

        if "Features and Traits" in blocks:
            feats = char_data.get("features_traits", [])
            header_strings = []

            subclass_val = char_data.get("subclass")
            if subclass_val:
                header_strings.append(f"SUBCLASS: {subclass_val}")

            resources = char_data.get("class_resources") or []
            if resources:
                res_parts = []
                for r in resources:
                    if isinstance(r, dict) and r.get("name"):
                        res_parts.append(
                            f"{r['name']} ({r.get('current', r.get('max', 0))}/{r.get('max', 0)})"
                        )
                if res_parts:
                    header_strings.append(f"CLASS RESOURCES: {', '.join(res_parts)}")

            species_traits = char_data.get("species_traits") or []
            if species_traits:
                sp_parts = []
                for st in species_traits:
                    if isinstance(st, str):
                        sp_parts.append(st)
                    elif isinstance(st, dict) and st.get("name"):
                        sp_parts.append(f"{st['name']}: {st.get('description', '')}")
                if sp_parts:
                    header_strings.append("SPECIES TRAITS: " + " | ".join(sp_parts))

            # 2024 Weapon Masteries section
            masteries = char_data.get("weapon_masteries", [])
            if masteries:
                header_strings.append(f"WEAPON MASTERIES (2024): {', '.join(masteries)}")

            deduped_feats = _dedupe_feature_entries(feats)
            all_lines = list(header_strings)
            if all_lines and deduped_feats:
                all_lines.append("")
            all_lines.extend(deduped_feats)

            full_features_text = "\n".join(all_lines)
            overflow_field = blocks.get("Additional Features and Traits")
            if overflow_field and len(full_features_text) > _PAGE1_FEATURES_CHAR_BUDGET:
                page1_lines = list(header_strings)
                if page1_lines and deduped_feats:
                    page1_lines.append("")
                current_len = sum(len(line) + 1 for line in page1_lines)
                page2_lines: list[str] = []
                overflowing = False
                for idx, entry_line in enumerate(deduped_feats):
                    if not overflowing and (
                        idx == 0 or current_len + len(entry_line) + 1 <= _PAGE1_FEATURES_CHAR_BUDGET
                    ):
                        page1_lines.append(entry_line)
                        current_len += len(entry_line) + 1
                    else:
                        overflowing = True
                        page2_lines.append(entry_line)
                if page2_lines:
                    page1_lines.append("")
                    page1_lines.append("(Continued on Page 2 — Additional Features & Traits)")
                    field_data[overflow_field] = "\n".join(page2_lines)
                field_data[blocks["Features and Traits"]] = "\n".join(page1_lines)
            else:
                field_data[blocks["Features and Traits"]] = full_features_text

        if "Proficiencies and Languages" in blocks:
            langs = char_data.get("languages", [])
            tools = char_data.get("tool_proficiencies", [])
            armors = char_data.get("armor_proficiencies", [])
            weapons_p = char_data.get("weapon_proficiencies", [])
            combined = []
            if langs:
                combined.append(f"Languages: {', '.join(langs)}")
            if tools:
                combined.append(f"Tools: {', '.join(tools)}")
            if armors:
                combined.append(f"Armor: {', '.join(dict.fromkeys(str(a) for a in armors))}")
            if weapons_p:
                combined.append(f"Weapons: {', '.join(dict.fromkeys(str(w) for w in weapons_p))}")

            field_data[blocks["Proficiencies and Languages"]] = "\n".join(combined)

        # 9. Spells & Slot Totals
        raw_spells = char_data.get("spells", {})
        if isinstance(raw_spells, list):
            char_spells = {
                "cantrips": [],
                "level_1": [],
                "level_2": [],
                "level_3": [],
                "level_4": [],
                "level_5": [],
                "level_6": [],
                "level_7": [],
                "level_8": [],
                "level_9": [],
            }
            try:
                from backend.repositories.rules_repository import RulesRepository

                repo = RulesRepository()
                all_spells_list = list(repo.get_all_spells("2014")) + list(
                    repo.get_all_spells("2024")
                )
                spell_level_lookup = {
                    s["name"].lower(): s.get("level", 1)
                    for s in all_spells_list
                    if isinstance(s, dict) and "name" in s
                }
            except Exception:
                spell_level_lookup = {}

            for item in raw_spells:
                s_name = item.get("name", "") if isinstance(item, dict) else str(item)
                if not s_name:
                    continue
                lvl = (
                    item.get("level")
                    if isinstance(item, dict)
                    else spell_level_lookup.get(s_name.strip().lower(), 1)
                )
                lvl_key = "cantrips" if lvl == 0 else f"level_{lvl}"
                if lvl_key in char_spells:
                    char_spells[lvl_key].append(item)
                else:
                    char_spells["level_1"].append(item)
        elif isinstance(raw_spells, dict):
            char_spells = raw_spells
        else:
            char_spells = {}
        prepared_spells = set(
            str(s).strip().lower() for s in char_data.get("prepared_spells", []) if s
        )
        always_prepared_spells = set(
            str(s).strip().lower() for s in char_data.get("always_prepared_spells", []) if s
        )
        from backend.services.stats.spellcasting import warlock_mystic_arcanum_spell_keys

        arcanum_spells = warlock_mystic_arcanum_spell_keys(char_data)
        manual_prepared = prepared_spells - always_prepared_spells - arcanum_spells
        spell_mapping = self.mapping.get("spells", {})
        spell_checks = self.mapping.get("spell_checks", {})
        slot_totals = self.mapping.get("slot_totals", {})
        char_slots = char_data.get("spell_slots", {})

        # 10. Spellcasting Stats (only populated for actual spellcasters — never pollute Page 3 for non-casters)
        is_companion_sheet = bool(char_data.get("_is_companion_sheet"))
        spellcasting = self.mapping.get("spellcasting", {})
        has_spellcasting, caster_class_label, spell_stat = _resolve_spellcasting_context(
            char_data, char_spells, char_slots, prepared_spells, always_prepared_spells
        )

        if has_spellcasting and not is_companion_sheet:
            for lvl, pdf_keys in spell_mapping.items():
                if lvl in char_spells:
                    s_list = char_spells[lvl]
                    for i, spell in enumerate(s_list):
                        if i < len(pdf_keys):
                            s_name = (
                                spell.get("name", "") if isinstance(spell, dict) else str(spell)
                            )
                            pdf_key = pdf_keys[i]
                            field_data[pdf_key] = s_name

                            cb_key = spell_checks.get(pdf_key)
                            if cb_key:
                                # If explicitly in prepared_spells/always_prepared_spells or no explicit manual prepared set
                                # (for known casters like Ranger, Bard, Sorcerer, all known spells are prepared)
                                s_low = s_name.strip().lower()
                                is_prep = (
                                    True
                                    if not manual_prepared
                                    else (
                                        s_low in prepared_spells
                                        or s_low in always_prepared_spells
                                        or s_low in arcanum_spells
                                    )
                                )
                                field_data[cb_key] = "Yes" if is_prep else "/Off"

            for lvl_key, pdf_field in slot_totals.items():
                slot_info = char_slots.get(lvl_key)
                if isinstance(slot_info, dict):
                    max_val = slot_info.get("max", 0)
                    used_val = slot_info.get("used", 0)
                    if max_val > 0:
                        field_data[pdf_field] = str(max_val)
                        rem_field = pdf_field.replace("SlotsTotal", "SlotsRemaining")
                        field_data[rem_field] = str(max_val - used_val)
                elif isinstance(slot_info, int) and slot_info > 0:
                    field_data[pdf_field] = str(slot_info)

        spell_dc = None
        spell_atk = None
        if has_spellcasting and spell_stat and not is_companion_sheet:
            spell_mod = calculate_modifier(stats.get(spell_stat, 10))
            raw_dc = char_data.get("spell_save_dc")
            raw_atk = char_data.get("spell_attack_bonus")
            spell_dc = raw_dc if raw_dc not in (None, "") else (8 + spell_mod + prof_bonus)
            if raw_atk not in (None, ""):
                try:
                    spell_atk = format_mod(int(str(raw_atk).replace("+", "").strip()))
                except (ValueError, TypeError):
                    spell_atk = str(raw_atk)
            else:
                spell_atk = format_mod(spell_mod + prof_bonus)
            field_data[spellcasting["class"]] = caster_class_label
            field_data[spellcasting["ability"]] = spell_stat
            field_data[spellcasting["dc"]] = str(spell_dc)
            field_data[spellcasting["bonus"]] = str(spell_atk)

        # 11. Attacks & Spellcasting on Page 1
        atk_spell_lines = []
        if len(weapons) > 3:
            for extra_w in weapons[3:]:
                w_name = extra_w.get("name", "")
                w_atk = extra_w.get("attack_bonus", "")
                w_dmg = extra_w.get("damage", "")
                atk_spell_lines.append(f"{w_name}: {w_atk} ({w_dmg})")

        if has_spellcasting and spell_stat and not is_companion_sheet:
            atk_spell_lines.append(
                f"Spellcasting: {caster_class_label} ({spell_stat}) | DC {spell_dc} | Atk {spell_atk}"
            )

        if not is_companion_sheet:
            monk_lvl = _get_class_level(char_data, "monk")
            if monk_lvl >= 1:
                is_2024_sheet = "2024" in str(
                    char_data.get("dnd_edition") or char_data.get("ruleset_version") or ""
                )
                ma_die = (
                    (
                        "1d12"
                        if monk_lvl >= 17
                        else ("1d10" if monk_lvl >= 11 else ("1d8" if monk_lvl >= 5 else "1d6"))
                    )
                    if is_2024_sheet
                    else (
                        "1d10"
                        if monk_lvl >= 17
                        else ("1d8" if monk_lvl >= 11 else ("1d6" if monk_lvl >= 5 else "1d4"))
                    )
                )
                if monk_lvl >= 2:
                    ki_dc = 8 + calculate_modifier(stats.get("WIS", 10)) + int(prof_bonus or 2)
                    dc_label = "Focus Save DC" if is_2024_sheet else "Ki Save DC"
                    atk_spell_lines.append(f"{dc_label}: {ki_dc} (WIS) | Martial Arts: {ma_die}")
                else:
                    atk_spell_lines.append(f"Martial Arts: {ma_die}")
            if _has_subclass(char_data, "arcane archer", min_level=3):
                aa_dc = 8 + calculate_modifier(stats.get("INT", 10)) + int(prof_bonus or 2)
                atk_spell_lines.append(f"Arcane Shot Save DC: {aa_dc} (INT)")

        # Highlight key combat/subclass traits
        combat_traits = []
        seen_combat_keys: set[str] = set()
        for feat in char_data.get("features_traits", []):
            f_name = feat.get("name", "") if isinstance(feat, dict) else str(feat)
            f_lower = f_name.lower()
            if any(
                k in f_lower
                for k in [
                    "planar warrior",
                    "distant strike",
                    "spectral defense",
                    "sneak attack",
                    "action surge",
                    "second wind",
                    "divine smite",
                    "rage",
                    "favored enemy",
                    "archery",
                    "flurry of blows",
                    "stunning strike",
                    "open hand technique",
                    "deflect missiles",
                    "deflect attacks",
                ]
            ):
                c_key = feature_scaling_base_key(f_name) or normalize_feature_key(f_name)
                if c_key not in seen_combat_keys:
                    seen_combat_keys.add(c_key)
                    combat_traits.append(f_name)
        if combat_traits:
            atk_spell_lines.append("Features: " + ", ".join(combat_traits))

        # Known / Prepared Spells Summary by level
        for lvl_k, lvl_label in [
            ("cantrips", "Cantrips"),
            ("level_1", "1st Level"),
            ("level_2", "2nd Level"),
            ("level_3", "3rd Level"),
            ("level_4", "4th Level"),
            ("level_5", "5th Level"),
            ("level_6", "6th Level"),
            ("level_7", "7th Level"),
            ("level_8", "8th Level"),
            ("level_9", "9th Level"),
        ]:
            s_list = char_spells.get(lvl_k, [])
            if s_list:
                s_names = [s.get("name", "") if isinstance(s, dict) else str(s) for s in s_list]
                slots_str = ""
                slot_info = char_slots.get(lvl_k, {})
                s_max = slot_info.get("max", 0) if isinstance(slot_info, dict) else (slot_info or 0)
                if s_max:
                    slots_str = f" ({s_max} slots)"
                atk_spell_lines.append(f"{lvl_label}{slots_str}: " + ", ".join(s_names))

        field_data["AttacksSpellcasting"] = "\n".join(atk_spell_lines)

        # 12. Page 2 Allies / Companions directory (native AcroForm field)
        if char_data.get("char_name"):
            field_data["CharacterName 2"] = str(char_data.get("char_name", ""))

        allies_override = char_data.get("_allies_summary")
        if allies_override:
            field_data["Allies"] = str(allies_override)
        else:
            allies_lines: list[str] = []
            ws = char_data.get("wild_shape")
            if isinstance(ws, dict) and ws.get("active"):
                ws_atks = ", ".join(
                    _format_companion_attack_summary(a)
                    for a in (ws.get("attacks") or [])
                    if isinstance(a, dict)
                )
                ws_hp_part = (
                    f"Temp HP +{ws.get('temp_hp_granted', 0)} (Druid HP)"
                    if ws.get("edition_mode") == "2024"
                    else f"HP {ws.get('beast_hp_current', 0)}/{ws.get('beast_hp_max', 0)}"
                )
                allies_lines.append(
                    f"[ACTIVE WILD SHAPE] {ws.get('beast_name', 'Beast')} (CR {ws.get('cr', '?')}) — "
                    f"AC {ws.get('beast_ac', 10)} | {ws_hp_part} | "
                    f"Spd {ws.get('beast_speed', '30 ft.')}" + (f" | {ws_atks}" if ws_atks else "")
                )

            for comp in char_data.get("companions") or []:
                if not isinstance(comp, dict):
                    continue
                status_tag = "" if comp.get("is_active", True) else " [Dismissed]"
                c_atks = ", ".join(
                    _format_companion_attack_summary(a)
                    for a in (comp.get("attacks") or [])
                    if isinstance(a, dict)
                )
                allies_lines.append(
                    f"{comp.get('name', 'Companion')} ({comp.get('creature_type', 'Beast')}){status_tag} — "
                    f"AC {comp.get('ac', 10)} | HP {comp.get('hp_current', 0)}/{comp.get('hp_max', 0)} | "
                    f"Spd {comp.get('speed', '30 ft.')}" + (f" | {c_atks}" if c_atks else "")
                )
            if allies_lines:
                field_data["Allies"] = "\n\n".join(allies_lines)

        return field_data


PORTRAIT_DIR = os.path.join("data", "portraits")
_MAX_PORTRAIT_BYTES = 10 * 1024 * 1024
_MAX_PORTRAIT_PIXELS = 25_000_000
_PORTRAIT_CONNECT_TIMEOUT = 5.0
_PORTRAIT_READ_TIMEOUT = 10.0
_PORTRAIT_TOTAL_DEADLINE_SECONDS = 15.0
_LOCAL_PORTRAIT_LOOPBACK_HOSTS = frozenset(
    {"localhost", "127.0.0.1", "::1", "localhost.localdomain"}
)


class _PinnedIPHTTPAdapter(HTTPAdapter):
    """HTTPAdapter that pins TCP connections to a pre-validated IP while preserving TLS SNI & hostname checks."""

    def __init__(self, pinned_ip: str, original_host: str, **kwargs):
        self._pinned_ip = pinned_ip
        self._original_host = original_host
        super().__init__(**kwargs)

    def request_url(self, request, proxies):
        # Always send origin-form request targets; proxies are intentionally disabled for SSRF safety.
        return super().request_url(request, proxies=None)

    def get_connection_with_tls_context(self, request, verify, proxies=None, cert=None):
        # Intentionally ignore proxies so env/caller proxy configuration cannot bypass SSRF IP pinning.
        host_params, pool_kwargs = self.build_connection_pool_key_attributes(request, verify, cert)
        host_params["host"] = self._pinned_ip
        if host_params.get("scheme") == "https":
            pool_kwargs["assert_hostname"] = self._original_host
            pool_kwargs["server_hostname"] = self._original_host
        return self.poolmanager.connection_from_host(**host_params, pool_kwargs=pool_kwargs)


def _select_pinned_ip_candidates(resolved_ips: list[str], limit: int = 4) -> list[str]:
    """Interleave IPv4 and IPv6 candidates (IPv4 first) so dual-stack CDNs work on IPv4-only Docker hosts."""
    v4 = [ip for ip in resolved_ips if ":" not in ip]
    v6 = [ip for ip in resolved_ips if ":" in ip]
    candidates: list[str] = []
    idx = 0
    while len(candidates) < limit and (idx < len(v4) or idx < len(v6)):
        if idx < len(v4):
            candidates.append(v4[idx])
        if len(candidates) < limit and idx < len(v6):
            candidates.append(v6[idx])
        idx += 1
    return candidates


def _is_local_app_portrait_host(hostname: str | None) -> bool:
    """Return True only for loopback hosts or the configured FRONTEND_URL app origin."""
    if not hostname:
        return False
    norm = hostname.strip().lower().rstrip(".")
    if norm in _LOCAL_PORTRAIT_LOOPBACK_HOSTS:
        return True
    try:
        from urllib.parse import urlparse

        from server.config import settings

        frontend_url = (getattr(settings, "FRONTEND_URL", "") or "").strip()
        if frontend_url:
            frontend_host = (urlparse(frontend_url).hostname or "").strip().lower().rstrip(".")
            if frontend_host and norm == frontend_host:
                return True
    except Exception:
        pass
    return False


def _normalize_portrait_image_bytes(raw_bytes: bytes) -> io.BytesIO | None:
    """Validate and normalize portrait image bytes via Pillow (EXIF transpose, WebP/GIF/CMYK safe)."""
    if not raw_bytes:
        return None
    try:
        from PIL import Image, ImageOps

        with Image.open(io.BytesIO(raw_bytes)) as img:
            if img.width <= 0 or img.height <= 0:
                return None
            if img.width * img.height > _MAX_PORTRAIT_PIXELS:
                logger.warning(
                    "Rejected oversized portrait dimensions: %dx%d", img.width, img.height
                )
                return None
            img = ImageOps.exif_transpose(img)
            has_alpha = img.mode in ("RGBA", "LA", "PA") or (
                img.mode == "P" and "transparency" in img.info
            )
            out = io.BytesIO()
            if has_alpha:
                img.convert("RGBA").save(out, format="PNG", optimize=True)
            else:
                img.convert("RGB").save(out, format="JPEG", quality=88, optimize=True)
            out.seek(0)
            return out
    except Exception as exc:
        logger.warning("Rejected unreadable or unsafe portrait image payload: %s", exc)
        return None


def _extract_response_socket(resp: requests.Response):
    """Best-effort extraction of underlying TCP socket from a streamed requests response (keep-alive & close)."""
    try:
        raw = getattr(resp, "raw", None)
        conn = getattr(raw, "_connection", None)
        sock = getattr(conn, "sock", None)
        if sock is None:
            fp = getattr(raw, "_fp", None)
            inner_fp = getattr(fp, "fp", None)
            sock_io = getattr(inner_fp, "raw", None)
            sock = getattr(sock_io, "_sock", None)
        return sock
    except Exception:
        return None


def _extract_peer_ip(resp: requests.Response) -> str | None:
    """Best-effort extraction of connected peer IP from a streamed requests response (keep-alive & close)."""
    try:
        sock = _extract_response_socket(resp)
        if sock is not None and hasattr(sock, "getpeername"):
            peer = sock.getpeername()
            if isinstance(peer, tuple) and peer and isinstance(peer[0], str):
                return peer[0].split("%", 1)[0]
    except Exception:
        pass
    return None


def _read_stream_within_deadline(
    resp: requests.Response,
    deadline: float,
    host_header: str,
) -> bytes | None:
    """Read streamed response body via single-recv read1() enforcing strict wall-clock deadline and byte cap."""
    import time

    raw = getattr(resp, "raw", None)
    if raw is None or not hasattr(raw, "read1"):
        logger.warning("External portrait response from %s lacks raw.read1 stream", host_header)
        return None

    buf = bytearray()
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            logger.warning(
                "Aborted slow-read external portrait from %s (>%.1fs)",
                host_header,
                _PORTRAIT_TOTAL_DEADLINE_SECONDS,
            )
            return None
        sock = _extract_response_socket(resp)
        if sock is not None and hasattr(sock, "settimeout"):
            try:
                sock.settimeout(remaining)
            except OSError:
                pass
        chunk = raw.read1(65536, decode_content=False)
        if not chunk:
            break
        if time.monotonic() > deadline:
            logger.warning(
                "Aborted slow-read external portrait from %s (>%.1fs)",
                host_header,
                _PORTRAIT_TOTAL_DEADLINE_SECONDS,
            )
            return None
        buf.extend(chunk)
        if len(buf) > _MAX_PORTRAIT_BYTES:
            logger.warning(
                "Rejected oversized streamed portrait (>%d bytes)",
                _MAX_PORTRAIT_BYTES,
            )
            return None

    return bytes(buf)


def _fetch_pinned_portrait_bytes(
    safe_url: str,
    host_header: str,
    original_host: str,
    resolved_ips: list[str],
) -> io.BytesIO | None:
    """Fetch an external portrait pinned strictly to pre-validated public IPs with total transfer deadline."""
    import ipaddress
    import time

    from backend.utils.image_utils import validate_image_magic_bytes
    from backend.utils.url_safety import is_public_routable_ip

    deadline = time.monotonic() + _PORTRAIT_TOTAL_DEADLINE_SECONDS
    headers = {
        "Host": host_header,
        "User-Agent": "PhyrexianForge-PDFExporter/1.0",
        "Accept": "image/*",
        "Accept-Encoding": "identity",
    }

    for pinned_ip in _select_pinned_ip_candidates(resolved_ips, limit=4):
        if time.monotonic() >= deadline:
            logger.warning(
                "Aborted external portrait fetch (%s): total deadline exceeded", host_header
            )
            return None
        try:
            with requests.Session() as session:
                session.trust_env = False
                adapter = _PinnedIPHTTPAdapter(pinned_ip, original_host)
                session.mount("http://", adapter)
                session.mount("https://", adapter)

                remaining = max(0.5, deadline - time.monotonic())
                timeout = (
                    min(_PORTRAIT_CONNECT_TIMEOUT, remaining),
                    min(_PORTRAIT_READ_TIMEOUT, remaining),
                )
                with session.get(
                    safe_url,
                    timeout=timeout,
                    allow_redirects=False,
                    stream=True,
                    headers=headers,
                ) as resp:
                    if resp.status_code != 200:
                        logger.warning(
                            "Skipped external portrait (%s): HTTP %s",
                            host_header,
                            resp.status_code,
                        )
                        return None

                    peer_ip_raw = _extract_peer_ip(resp)
                    if peer_ip_raw:
                        try:
                            peer_ip = ipaddress.ip_address(peer_ip_raw)
                        except ValueError:
                            peer_ip = None
                        if peer_ip is not None and not is_public_routable_ip(peer_ip):
                            logger.warning("Blocked non-public portrait peer IP %s", peer_ip_raw)
                            return None

                    content_encoding = (resp.headers.get("content-encoding") or "").strip().lower()
                    if content_encoding and content_encoding != "identity":
                        logger.warning(
                            "Rejected compressed portrait Content-Encoding %r from %s",
                            content_encoding,
                            host_header,
                        )
                        return None

                    content_type = (
                        (resp.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
                    )
                    if not content_type.startswith("image/") or content_type == "image/svg+xml":
                        logger.warning(
                            "Rejected non-raster portrait content-type %r from %s",
                            content_type,
                            host_header,
                        )
                        return None

                    content_length = (resp.headers.get("content-length") or "").strip()
                    if content_length.isdigit() and int(content_length) > _MAX_PORTRAIT_BYTES:
                        logger.warning(
                            "Rejected oversized external portrait (%s bytes)", content_length
                        )
                        return None

                    raw_bytes = _read_stream_within_deadline(resp, deadline, host_header)
                    if not raw_bytes:
                        return None
                    if not any(
                        validate_image_magic_bytes(raw_bytes[:16], ext)
                        for ext in (".png", ".jpg", ".webp", ".gif")
                    ):
                        logger.warning(
                            "Rejected external portrait with invalid image magic bytes from %s",
                            host_header,
                        )
                        return None
                    return _normalize_portrait_image_bytes(raw_bytes)
        except requests.exceptions.SSLError as e:
            logger.warning("TLS verification failed fetching portrait from %s: %s", host_header, e)
            return None
        except requests.ConnectionError as e:
            logger.warning(
                "Connection error fetching external portrait from %s via %s: %s",
                host_header,
                pinned_ip,
                e,
            )
            continue
        except (requests.RequestException, urllib3.exceptions.HTTPError, OSError) as e:
            logger.warning(f"Failed to fetch external portrait: {e}")
            return None

    return None


def _load_portrait_bytes(image_url: str) -> io.BytesIO | None:
    """Safely load portrait image bytes from local PORTRAIT_DIR or IP-pinned public HTTP(S) URLs."""
    if not image_url or not isinstance(image_url, str):
        return None
    cleaned_url = image_url.strip()
    if not cleaned_url or cleaned_url.lower().startswith("data:"):
        return None
    try:
        from urllib.parse import unquote, urlparse

        from backend.utils.path_safety import safe_path
        from backend.utils.url_safety import resolve_public_image_url

        parsed = urlparse(cleaned_url)
        scheme = (parsed.scheme or "").lower()

        if scheme == "data":
            return None

        decoded_path = unquote(parsed.path or "")
        if ".." in decoded_path or "\\" in decoded_path:
            logger.warning("Blocked path traversal attempt in portrait URL")
            return None

        if scheme in ("http", "https"):
            # 1. Local portrait endpoint URLs strictly on loopback / configured app origin
            # with a single filename segment resolve from PORTRAIT_DIR without a loopback request.
            if _is_local_app_portrait_host(parsed.hostname):
                rel_name = None
                for prefix in ("/api/v1/portraits/", "/portraits/"):
                    if decoded_path.startswith(prefix):
                        candidate = decoded_path[len(prefix) :]
                        if candidate and "/" not in candidate:
                            rel_name = candidate
                        break
                if rel_name:
                    try:
                        target_path = safe_path(
                            os.path.join(PORTRAIT_DIR, rel_name), scope="portraits"
                        )
                        if os.path.isfile(target_path):
                            with open(target_path, "rb") as f:
                                return _normalize_portrait_image_bytes(f.read())
                    except ValueError as e:
                        logger.warning(f"Blocked path traversal attempt: {e}")
                        return None

            # 2. Strict fail-closed SSRF resolution & IP-pinned fetch (zero second DNS lookup).
            try:
                safe_url, resolved_ips = resolve_public_image_url(cleaned_url)
            except ValueError as e:
                logger.warning(
                    "Blocked SSRF attempt for portrait domain %s: %s",
                    parsed.hostname or "<invalid-host>",
                    e,
                )
                return None

            safe_parsed = urlparse(safe_url)
            raw_host = (safe_parsed.hostname or "").strip().lower().rstrip(".")
            try:
                orig_host = raw_host if ":" in raw_host else raw_host.encode("idna").decode("ascii")
            except UnicodeError:
                logger.warning("Rejected invalid IDN portrait hostname")
                return None
            host_base = f"[{orig_host}]" if ":" in orig_host else orig_host
            host_header = f"{host_base}:{safe_parsed.port}" if safe_parsed.port else host_base
            return _fetch_pinned_portrait_bytes(safe_url, host_header, orig_host, resolved_ips)

        if scheme or parsed.netloc:
            logger.warning(
                "Blocked unsupported or protocol-relative portrait URI: scheme=%r host=%r",
                scheme,
                parsed.hostname or "<invalid-host>",
            )
            return None

        # Local relative path (e.g. /api/v1/portraits/hero.png or data/portraits/hero.png)
        decoded_full = unquote(cleaned_url)
        if ".." in decoded_full or "\\" in decoded_full:
            logger.warning("Blocked path traversal attempt in local portrait path")
            return None

        try:
            raw_filename = decoded_path if decoded_path else decoded_full
            filename = os.path.basename(raw_filename)
            target_path = None
            if filename:
                try:
                    target_path = safe_path(os.path.join(PORTRAIT_DIR, filename), scope="portraits")
                except ValueError:
                    pass
            if not target_path or not os.path.isfile(target_path):
                target_path = safe_path(decoded_full, scope="portraits")

            if target_path and os.path.isfile(target_path):
                with open(target_path, "rb") as f:
                    return _normalize_portrait_image_bytes(f.read())
        except ValueError as e:
            logger.warning(f"Blocked path traversal attempt: {e}")
            return None

        return None
    except Exception as e:
        logger.error(f"Failed to load portrait image bytes: {e}")
        return None


def create_image_overlay(image_url: str) -> io.BytesIO | None:
    """Downloads or reads an image and creates a single-page transparent PDF overlay."""
    # SSRF hardening: _load_portrait_bytes strictly enforces requests.get(..., allow_redirects=False)
    img_data = _load_portrait_bytes(image_url)
    if not img_data:
        if image_url and isinstance(image_url, str):
            cleaned = image_url.strip()
            if cleaned and not cleaned.lower().startswith("data:"):
                from urllib.parse import urlparse

                parsed_log = urlparse(cleaned)
                safe_label = (
                    parsed_log.hostname or os.path.basename(parsed_log.path) or "<portrait>"
                )
                logger.warning("Could not load portrait from %s", safe_label)
        return None

    try:
        overlay_stream = io.BytesIO()
        from reportlab.lib.pagesizes import letter

        can = canvas.Canvas(overlay_stream, pagesize=letter)
        can.drawImage(
            ImageReader(img_data),
            PDF_PORTRAIT_X,
            PDF_PORTRAIT_Y,
            width=PDF_PORTRAIT_WIDTH,
            height=PDF_PORTRAIT_HEIGHT,
            mask="auto",
        )
        can.showPage()
        can.save()

        overlay_stream.seek(0)
        return overlay_stream
    except Exception as e:
        logger.error(f"Failed to create image overlay: {e}")
        return None


def export_character_to_pdf(
    char_data: dict,
    template_path: str | None = None,
    *,
    layout: str = "fillable",
) -> bytes | None:
    """Export char_data as either a clean ReportLab vector 5e sheet ('vector') or filled AcroForm ('fillable')."""
    if layout not in ("vector", "fillable"):
        raise ValueError(f"Unsupported PDF layout: {layout!r}. Expected 'vector' or 'fillable'.")
    logger.info(f"Exporting character {char_data.get('char_name')} to PDF (layout={layout}).")

    edition = str(
        char_data.get("dnd_edition") or char_data.get("ruleset_version") or "2014 Edition"
    )
    mapping_name = "standard_2024" if "2024" in edition else "standard_5e"

    if layout == "vector":
        try:
            from backend.utils.vector_pdf_sheet import render_vector_character_sheet

            mapping_provider = PDFMappingProvider(mapping_name)
            if not mapping_provider.mapping:
                logger.error(f"PDF mapping '{mapping_name}' could not be loaded.")
                return None
            field_data = mapping_provider.get_field_data(char_data)
            spell_slots = char_data.get("spell_slots")
            has_pact_slots = isinstance(spell_slots, dict) and bool(spell_slots.get("pact"))
            has_page3_content = has_pact_slots or any(
                k == "Spellcasting Class 2" or k.startswith(("Spells ", "SlotsTotal "))
                for k in field_data
            )
            portrait_url = char_data.get("char_portrait")
            portrait_stream = _load_portrait_bytes(portrait_url) if portrait_url else None
            return render_vector_character_sheet(
                char_data,
                field_data,
                mapping_provider.mapping,
                has_page3_content=has_page3_content,
                portrait_stream=portrait_stream,
            )
        except Exception as e:
            logger.error(f"Failed to generate vector PDF: {e}", exc_info=True)
            return None

    if not template_path or not os.path.exists(template_path):
        logger.error(f"Template PDF not found: {template_path}")
        return None

    try:
        # Load mapping and translate data before assembling pages so non-spellcasters
        # omit the blank Page 3 Spellcasting Sheet cleanly.
        mapping_provider = PDFMappingProvider(mapping_name)
        field_data = mapping_provider.get_field_data(char_data)

        has_page3_content = any(
            k == "Spellcasting Class 2" or k.startswith(("Spells ", "SlotsTotal "))
            for k in field_data
        )

        reader = PdfReader(template_path)
        writer = PdfWriter()
        if not has_page3_content and len(reader.pages) >= 3:
            writer.append(reader, pages=[0, 1])
        else:
            writer.append(reader)

        # Set NeedAppearances to True to ensure the viewer renders the form fields
        try:
            if "/AcroForm" not in writer.root_object:
                writer.root_object.update(
                    {
                        generic.NameObject("/AcroForm"): generic.DictionaryObject(
                            {generic.NameObject("/NeedAppearances"): generic.BooleanObject(True)}
                        )
                    }
                )
            else:
                writer.root_object["/AcroForm"].update(
                    {generic.NameObject("/NeedAppearances"): generic.BooleanObject(True)}
                )
        except Exception as e:
            logger.warning(f"Failed to set NeedAppearances: {e}")

        # 11. Final preparation of field data for pypdf
        # Checkboxes need NameObjects starting with /
        final_field_data = {}
        checkbox_fields = set()
        for k, v in field_data.items():
            if v == "Yes":
                final_field_data[k] = generic.NameObject("/Yes")
                checkbox_fields.add(k)
            elif v == "/Off":
                final_field_data[k] = generic.NameObject("/Off")
                checkbox_fields.add(k)
            else:
                final_field_data[k] = v

        # Fill fields
        for page in writer.pages:
            # Switch fixed 12pt /DA on narrow weapon name/damage fields to auto-fit (0 Tf)
            # before generating appearances so text like "Quarterstaff" / "1d8 + 5 bludgeoning" never clips.
            if "/Annots" in page:
                for annot in page["/Annots"]:
                    obj = annot.get_object()
                    if "/T" in obj and str(obj["/T"]) in _AUTO_FIT_WEAPON_FIELDS:
                        obj.update(
                            {generic.NameObject("/DA"): generic.TextStringObject("/Helv 0 Tf 0 g")}
                        )

            writer.update_page_form_field_values(page, final_field_data)

            # CRITICAL: Manually sync the Appearance State (/AS) for checkboxes
            # Many PDF viewers (like Chrome) won't show the dot without this.
            if "/Annots" in page:
                for annot in page["/Annots"]:
                    obj = annot.get_object()
                    if "/T" in obj and obj["/T"] in checkbox_fields:
                        val = final_field_data[obj["/T"]]
                        obj.update(
                            {
                                generic.NameObject("/AS"): val,
                                generic.NameObject("/V"): val,
                            }
                        )

        # Add portrait overlay
        portrait_url = char_data.get("char_portrait")
        portrait_merged = False
        if portrait_url:
            logger.info("Generating portrait overlay for PDF...")
            overlay_stream = create_image_overlay(portrait_url)
            if overlay_stream:
                overlay_reader = PdfReader(overlay_stream)
                overlay_page = overlay_reader.pages[0]
                if len(writer.pages) > 1:
                    writer.pages[1].merge_page(overlay_page)
                    logger.info("Merged portrait overlay onto page 2.")
                    portrait_merged = True

        output_stream = io.BytesIO()
        writer.write(output_stream)
        pdf_bytes = output_stream.getvalue()
        output_stream.close()

        if portrait_url and not portrait_merged:
            logger.info("PDF generation successful (without portrait overlay).")
        else:
            logger.info("PDF generation successful.")
        return pdf_bytes

    except Exception as e:
        logger.error(f"Failed to generate PDF: {e}", exc_info=True)
        return None


def build_companion_pdf_data(
    owner_char: dict,
    source: dict,
    *,
    is_wild_shape: bool = False,
) -> dict:
    """
    Translates a CompanionSchema or active WildShapeStateSchema dict into a
    CharacterSchema-compatible payload so the standard 5e fillable PDF template
    renders a standalone printable sheet for the companion or Wild Shape form.
    """
    owner_name = str(owner_char.get("char_name") or "Hero")
    owner_class = str(owner_char.get("char_class") or "")
    owner_level = owner_char.get("char_level") or 1
    edition = str(owner_char.get("dnd_edition") or "2014 Edition")
    pb = int(owner_char.get("proficiency_bonus") or 2)

    owner_stats = owner_char.get("stats") or {}

    def _read_stat(block: dict, key: str, fallback: int = 10) -> int:
        val = block.get(key, block.get(key.lower()))
        if val is None or isinstance(val, bool):
            return fallback
        try:
            return int(val)
        except (ValueError, TypeError):
            return fallback

    if is_wild_shape:
        ws_mode = str(source.get("edition_mode") or ("2024" if "2024" in edition else "2014"))
        is_2024_ws = ws_mode == "2024"
        name = f"{source.get('beast_name') or 'Wild Shape'} (Wild Shape)"
        kind_label = f"Wild Shape CR {source.get('cr') or '0'}"
        creature_label = "Beast"
        ac = int(source.get("beast_ac") or 10)
        if is_2024_ws:
            hp_max = max(1, int(owner_char.get("hp_max") or 1))
            owner_hp_curr = owner_char.get("hp_current")
            hp_curr = max(0, int(owner_hp_curr if owner_hp_curr is not None else hp_max))
            hp_temp = max(0, int(source.get("temp_hp_granted") or owner_char.get("hp_temp") or 0))
            notes = (
                f"Druid Wild Shape (2024 rules). Retains Druid HP ({hp_curr}/{hp_max}) + "
                f"{hp_temp} Temp HP. Retains Druid INT/WIS/CHA."
            )
        else:
            hp_max = max(1, int(source.get("beast_hp_max") or 1))
            hp_curr = max(
                0,
                int(
                    source.get("beast_hp_current")
                    if source.get("beast_hp_current") is not None
                    else hp_max
                ),
            )
            hp_temp = 0
            notes = (
                f"Druid Wild Shape (2014 rules). Separate Beast HP pool ({hp_curr}/{hp_max}); "
                f"excess damage carries over to Druid. Retains Druid INT/WIS/CHA."
            )
        speed = str(source.get("beast_speed") or "30 ft.")
        beast_stats = source.get("beast_stats") or {}
        # Both 2014 PHB p. 67 and 2024 PHB p. 82: replace STR/DEX/CON with beast's, retain Druid INT/WIS/CHA.
        stats = {
            "STR": _read_stat(beast_stats, "STR", 10),
            "DEX": _read_stat(beast_stats, "DEX", 10),
            "CON": _read_stat(beast_stats, "CON", 10),
            "INT": _read_stat(owner_stats, "INT", _read_stat(beast_stats, "INT", 10)),
            "WIS": _read_stat(owner_stats, "WIS", _read_stat(beast_stats, "WIS", 10)),
            "CHA": _read_stat(owner_stats, "CHA", _read_stat(beast_stats, "CHA", 10)),
        }
        senses = source.get("beast_senses") or []
        saving_throws = list(
            dict.fromkeys(
                list(owner_char.get("saving_throws") or [])
                + list(source.get("saving_throws") or [])
            )
        )
    else:
        name = str(source.get("name") or "Companion")
        if source.get("kind") == "sidekick":
            sk_cls = str(source.get("sidekick_class") or "warrior").title()
            sk_role = (
                f" ({str(source['sidekick_subclass']).title()})"
                if source.get("sidekick_subclass")
                else ""
            )
            sk_lvl = int(source.get("sidekick_level") or 1)
            cr_txt = f" · Base CR {source['cr']}" if source.get("cr") else ""
            kind_label = f"Sidekick · {sk_cls}{sk_role} Lv {sk_lvl}{cr_txt}"
            pb = 2 + (sk_lvl - 1) // 4
        else:
            kind_raw = str(source.get("kind") or "companion").replace("_", " ").title()
            cr_txt = f" · CR {source['cr']}" if source.get("cr") else ""
            kind_label = f"{kind_raw}{cr_txt}"
        size_txt = str(source.get("size") or "").strip()
        ctype_txt = str(source.get("creature_type") or "Beast").strip()
        creature_label = f"{size_txt} {ctype_txt}".strip()
        ac = int(source.get("ac") or 10)
        hp_max = max(1, int(source.get("hp_max") or 1))
        hp_curr = max(
            0, int(source.get("hp_current") if source.get("hp_current") is not None else hp_max)
        )
        hp_temp = max(0, int(source.get("hp_temp") or 0))
        speed = str(source.get("speed") or "30 ft.")
        raw_stats = source.get("stats") or {}
        stats = {
            k: _read_stat(raw_stats, k, 10) for k in ("STR", "DEX", "CON", "INT", "WIS", "CHA")
        }
        senses = source.get("senses") or []
        notes = str(source.get("notes") or "")
        saving_throws = list(source.get("saving_throws") or [])

    wis_mod = calculate_modifier(stats["WIS"])
    dex_mod = calculate_modifier(stats["DEX"])
    if is_wild_shape:
        owner_profs = {
            str(s).strip().lower() for s in (owner_char.get("skill_proficiencies") or [])
        }
        owner_exps = {str(s).strip().lower() for s in (owner_char.get("skill_expertise") or [])}
        perc_bonus = (
            2 * pb if "perception" in owner_exps else (pb if "perception" in owner_profs else 0)
        )
        passive_perception = 10 + wis_mod + perc_bonus
    else:
        passive_perception = 10 + wis_mod

    weapons = []
    for atk in source.get("attacks") or []:
        if not isinstance(atk, dict):
            continue
        kind = str(atk.get("kind") or "attack").lower()
        bonus = int(atk.get("attack_bonus") or 0)
        dmg = str(atk.get("damage") or "1").strip()
        dtype = str(atk.get("damage_type") or "").strip()
        if kind == "save":
            atk_display = "Save"
        elif kind == "utility":
            atk_display = "—"
        else:
            atk_display = format_mod(bonus)
        weapons.append(
            {
                "name": str(atk.get("name") or "Attack"),
                "attack_bonus": atk_display,
                "damage": f"{dmg} {dtype}".strip() if dmg and dmg != "0" else (dtype or "—"),
            }
        )

    traits = list(source.get("traits") or [])
    if source.get("spells"):
        spell_dc = source.get("spell_save_dc")
        dc_note = f" (DC {spell_dc})" if spell_dc else ""
        traits.append(
            {
                "name": f"Sidekick Spells{dc_note}",
                "description": ", ".join(str(s) for s in source.get("spells") or []),
            }
        )
    if notes:
        traits.append({"name": "Notes", "description": notes})

    allies_summary = (
        f"Bonded Hero: {owner_name} ({owner_class} Lvl {owner_level})\nEdition: {edition}"
    )

    return {
        "char_name": name,
        "char_class": kind_label,
        "char_level": f"({owner_name})",
        "race": creature_label,
        "background": f"Companion of {owner_name}",
        "alignment": "Bonded",
        "armor_class": ac,
        "hp_max": hp_max,
        "hp_current": hp_curr,
        "hp_temp": hp_temp,
        "speed": speed,
        "proficiency_bonus": pb,
        "passive_perception": passive_perception,
        "initiative_modifier": dex_mod,
        "stats": stats,
        "saving_throws": saving_throws,
        "weapons": weapons,
        "features_traits": traits,
        "languages": [f"Senses: {', '.join(senses)}"] if senses else [],
        "tool_proficiencies": [],
        "equipment": [],
        "spells": {},
        "dnd_edition": edition,
        "backstory": notes,
        "_allies_summary": allies_summary,
        "_is_companion_sheet": True,
    }


def export_companion_to_pdf(
    owner_char: dict,
    source: dict,
    template_path: str | None = None,
    *,
    is_wild_shape: bool = False,
    layout: str = "fillable",
) -> bytes | None:
    """Exports an individual Companion or active Wild Shape sheet using the shared 5e PDF layout."""
    companion_sheet = build_companion_pdf_data(owner_char, source, is_wild_shape=is_wild_shape)
    return export_character_to_pdf(companion_sheet, template_path, layout=layout)
