import io
import json
import logging
import os

import requests
from pypdf import PdfReader, PdfWriter, generic
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas

from backend.core.constants import (
    PDF_PORTRAIT_HEIGHT,
    PDF_PORTRAIT_WIDTH,
    PDF_PORTRAIT_X,
    PDF_PORTRAIT_Y,
)
from backend.services.mechanics_service import get_modifier as calculate_modifier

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

        if char_data.get("_is_companion_sheet") and char_data.get("hp_current") is not None:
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
            if clean_skill in char_skills:
                field_data[pdf_key] = str(char_skills[clean_skill])
            elif skill_name in char_skills:
                field_data[pdf_key] = str(char_skills[skill_name])

            check_pdf_key = skill_checks_map.get(clean_skill)
            if check_pdf_key:
                clean_name_lower = clean_skill.lower()
                is_prof = clean_name_lower in skill_profs or clean_name_lower in skill_exps
                field_data[check_pdf_key] = "Yes" if is_prof else "/Off"

        # 5. Saving Throws
        char_saves = char_data.get("saving_throws", [])
        save_values = char_data.get("saving_throw_values") or {}
        for stat, pdf_key in self.mapping.get("saving_throws", {}).items():
            if stat in save_values:
                field_data[pdf_key] = format_mod(int(save_values[stat]))
            elif stat in char_saves:
                val = stats.get(stat, 10)
                mod = calculate_modifier(val) + prof_bonus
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
        from backend.services.mechanics_service import rebuild_damage_formula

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

        if "Features and Traits" in blocks:
            feats = char_data.get("features_traits", [])
            ft_strings = []

            subclass_val = char_data.get("subclass")
            if subclass_val:
                ft_strings.append(f"SUBCLASS: {subclass_val}")

            resources = char_data.get("class_resources") or []
            if resources:
                res_parts = []
                for r in resources:
                    if isinstance(r, dict) and r.get("name"):
                        res_parts.append(
                            f"{r['name']} ({r.get('current', r.get('max', 0))}/{r.get('max', 0)})"
                        )
                if res_parts:
                    ft_strings.append(f"CLASS RESOURCES: {', '.join(res_parts)}")

            species_traits = char_data.get("species_traits") or []
            if species_traits:
                sp_parts = []
                for st in species_traits:
                    if isinstance(st, str):
                        sp_parts.append(st)
                    elif isinstance(st, dict) and st.get("name"):
                        sp_parts.append(f"{st['name']}: {st.get('description', '')}")
                if sp_parts:
                    ft_strings.append("SPECIES TRAITS: " + " | ".join(sp_parts))

            # 2024 Weapon Masteries section
            masteries = char_data.get("weapon_masteries", [])
            if masteries:
                ft_strings.append(f"WEAPON MASTERIES (2024): {', '.join(masteries)}")

            if ft_strings:
                ft_strings.append("")

            for f in feats:
                if isinstance(f, str):
                    ft_strings.append(f)
                elif isinstance(f, dict):
                    ft_strings.append(f"{f.get('name', '')}: {f.get('description', '')}")

            field_data[blocks["Features and Traits"]] = "\n".join(ft_strings)

        if "Proficiencies and Languages" in blocks:
            langs = char_data.get("languages", [])
            tools = char_data.get("tool_proficiencies", [])
            combined = []
            if langs:
                combined.append(f"Languages: {', '.join(langs)}")
            if tools:
                combined.append(f"Tools: {', '.join(tools)}")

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
        manual_prepared = prepared_spells - always_prepared_spells
        spell_mapping = self.mapping.get("spells", {})
        spell_checks = self.mapping.get("spell_checks", {})

        for lvl, pdf_keys in spell_mapping.items():
            if lvl in char_spells:
                s_list = char_spells[lvl]
                for i, spell in enumerate(s_list):
                    if i < len(pdf_keys):
                        s_name = spell.get("name", "") if isinstance(spell, dict) else str(spell)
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
                                else (s_low in prepared_spells or s_low in always_prepared_spells)
                            )
                            field_data[cb_key] = "Yes" if is_prep else "/Off"

        slot_totals = self.mapping.get("slot_totals", {})
        char_slots = char_data.get("spell_slots", {})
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

        # 10. Spellcasting Stats
        is_companion_sheet = bool(char_data.get("_is_companion_sheet"))
        char_class = char_data.get("char_class") or char_data.get("class_name") or ""
        spellcasting = self.mapping.get("spellcasting", {})
        spell_ability_map = {
            "Wizard": "INT",
            "Artificer": "INT",
            "Cleric": "WIS",
            "Druid": "WIS",
            "Ranger": "WIS",
            "Paladin": "CHA",
            "Sorcerer": "CHA",
            "Warlock": "CHA",
            "Bard": "CHA",
        }
        spell_stat = char_data.get("spell_ability", spell_ability_map.get(char_class, "INT"))
        spell_mod = calculate_modifier(stats.get(spell_stat, 10))
        spell_dc = char_data.get("spell_save_dc", 8 + spell_mod + prof_bonus)
        spell_atk = char_data.get("spell_attack_bonus", format_mod(spell_mod + prof_bonus))

        if not is_companion_sheet:
            field_data[spellcasting["class"]] = char_class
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

        if spell_stat and not is_companion_sheet:
            atk_spell_lines.append(
                f"Spellcasting: {char_class} ({spell_stat}) | DC {spell_dc} | Atk {spell_atk}"
            )

        # Highlight key combat/subclass traits
        combat_traits = []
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
                ]
            ):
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


def create_image_overlay(image_url: str) -> io.BytesIO:
    """Creates a transparent PDF page with the image at specific coordinates."""
    if not image_url or not isinstance(image_url, str):
        return None

    try:
        from urllib.parse import unquote, urlparse

        from backend.utils.path_safety import safe_path

        img_data = None
        parsed = urlparse(image_url)

        if parsed.scheme == "data":
            # Client-side SVG/data URI placeholders are not filesystem paths or remote assets.
            return None
        if parsed.scheme in ("http", "https"):
            # Prevent SSRF by only allowing external image hosts without following redirects
            allowed_hosts = [
                "image.pollinations.ai",
                "raw.githubusercontent.com",
                "imgur.com",
                "i.imgur.com",
            ]
            if parsed.netloc in allowed_hosts:
                try:
                    resp = requests.get(image_url, timeout=10, allow_redirects=False)
                    if resp.status_code == 200:
                        img_data = io.BytesIO(resp.content)
                except requests.RequestException as e:
                    logger.warning(f"Failed to fetch external portrait: {e}")
            else:
                # Local or self-hosted portrait URL (e.g. http://localhost:8000/api/v1/portraits/{file})
                filename = os.path.basename(unquote(parsed.path))
                if filename:
                    try:
                        target_path = safe_path(
                            os.path.join(PORTRAIT_DIR, filename), scope="portraits"
                        )
                        if os.path.exists(target_path):
                            with open(target_path, "rb") as f:
                                img_data = io.BytesIO(f.read())
                    except ValueError as e:
                        logger.warning(f"Blocked path traversal attempt: {e}")
                        return None
                if not img_data:
                    logger.warning(f"Blocked SSRF attempt for portrait domain: {parsed.netloc}")
                    return None
        else:
            try:
                raw_filename = unquote(parsed.path) if parsed.path else unquote(image_url)
                filename = os.path.basename(raw_filename)
                target_path = None
                if filename:
                    try:
                        target_path = safe_path(
                            os.path.join(PORTRAIT_DIR, filename), scope="portraits"
                        )
                    except ValueError:
                        pass
                if not target_path or not os.path.exists(target_path):
                    target_path = safe_path(unquote(image_url), scope="portraits")

                if target_path and os.path.exists(target_path):
                    with open(target_path, "rb") as f:
                        img_data = io.BytesIO(f.read())
            except ValueError as e:
                logger.warning(f"Blocked path traversal attempt: {e}")
                return None

        if not img_data:
            logger.warning(f"Could not load portrait from {image_url}")
            return None

        overlay_stream = io.BytesIO()

        # Create a canvas for a Letter size page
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


def export_character_to_pdf(char_data: dict, template_path: str) -> bytes:
    """Read template_path, fill fields with char_data, and return PDF bytes."""
    logger.info(f"Exporting character {char_data.get('char_name')} to PDF.")

    if not os.path.exists(template_path):
        logger.error(f"Template PDF not found: {template_path}")
        return None

    try:
        reader = PdfReader(template_path)
        writer = PdfWriter()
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

        # Load mapping and translate data
        edition = char_data.get("dnd_edition", "2014 Edition")
        mapping_name = "standard_5e"
        if "2024" in edition:
            mapping_name = "standard_2024"

        mapping_provider = PDFMappingProvider(mapping_name)
        field_data = mapping_provider.get_field_data(char_data)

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
    template_path: str,
    *,
    is_wild_shape: bool = False,
) -> bytes | None:
    """Exports an individual Companion or active Wild Shape sheet using the shared 5e PDF template."""
    companion_sheet = build_companion_pdf_data(owner_char, source, is_wild_shape=is_wild_shape)
    return export_character_to_pdf(companion_sheet, template_path)
