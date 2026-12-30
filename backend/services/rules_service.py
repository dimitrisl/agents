import copy
import functools
import json
import logging
import re
from typing import Any

from backend.core.ai_client import generate_ai_json, generate_ai_response
from backend.core.constants import EDITION_2014, EDITION_2024
from backend.core.prompts import (
    PDF_PARSING_STEP1_PROMPT,
    PDF_PARSING_STEP2_PROMPT,
    RULE_COMPARISON_PROMPT,
    RULES_ORACLE_PROMPT,
)
from backend.core.schemas import CharacterSchema
from backend.core.state_manager import get_default_character
from backend.repositories.rules_repository import RulesRepository

logger = logging.getLogger("DnDAssistant.RulesService")


@functools.lru_cache(maxsize=1)
def _get_rules_repo():
    return RulesRepository()


def query_rules(query: str, edition: str = EDITION_2014) -> str:
    """Uses AI to answer questions about D&D rules."""
    prompt = RULES_ORACLE_PROMPT.format(
        edition=edition,
        query=query,
    )
    return generate_ai_response(prompt)


def compare_rules(query: str) -> str:
    """Uses AI to compare 2014 and 2024 rules."""
    prompt = RULE_COMPARISON_PROMPT.format(query=query)
    return generate_ai_response(prompt)


def _format_classes_brief(char_data: dict) -> str:
    classes = char_data.get("classes") or []
    if isinstance(classes, list) and classes:
        parts = []
        for entry in classes:
            if isinstance(entry, dict):
                cname = str(entry.get("class_name") or "").strip()
                clvl = entry.get("level") or 1
                csub = str(entry.get("subclass") or "").strip()
                if cname:
                    parts.append(f"{cname} {clvl}" + (f" ({csub})" if csub else ""))
        if parts:
            return " / ".join(parts)
    cname = str(char_data.get("char_class") or "Adventurer").strip()
    clvl = char_data.get("char_level") or 1
    csub = str(char_data.get("subclass") or "").strip()
    return f"{cname} {clvl}" + (f" ({csub})" if csub else "")


def build_character_advisor_snapshot(char_data: dict) -> str:
    """Build a compact, rules-synced character sheet snapshot for the AI Build Advisor."""
    from backend.services.stats_service import sync_character_stats

    synced = sync_character_stats(copy.deepcopy(char_data))
    edition = str(
        synced.get("dnd_edition") or synced.get("ruleset_version") or EDITION_2014
    ).strip()
    stats = synced.get("stats") or {}
    stats_str = ", ".join(
        f"{k} {stats.get(k, 10)}" for k in ("STR", "DEX", "CON", "INT", "WIS", "CHA")
    )
    saves = ", ".join(synced.get("saving_throws") or []) or "None"
    skills = ", ".join(synced.get("skill_proficiencies") or []) or "None"
    expertise = ", ".join(synced.get("skill_expertise") or [])
    weapons = [
        f"{w.get('name', '?')} ({w.get('attack_bonus', '')} / {w.get('damage', w.get('damage_dice', ''))})".strip()
        for w in (synced.get("weapons") or [])[:6]
        if isinstance(w, dict) and w.get("name")
    ]
    equipped = []
    attuned_count = 0
    for eq in synced.get("equipment") or []:
        if isinstance(eq, dict) and eq.get("name"):
            if eq.get("attuned"):
                attuned_count += 1
            if eq.get("equipped") or eq.get("attuned"):
                tag = " [Attuned]" if eq.get("attuned") else ""
                equipped.append(f"{eq['name']}{tag}")
    feats = [
        str(adv.get("name") or "").strip()
        for adv in (synced.get("advancements") or [])
        if isinstance(adv, dict) and adv.get("name")
    ]
    features = [
        str((ft.get("name") if isinstance(ft, dict) else ft) or "").strip()
        for ft in (synced.get("features_traits") or [])[:25]
        if (ft.get("name") if isinstance(ft, dict) else ft)
    ]

    spells_dict = synced.get("spells") if isinstance(synced.get("spells"), dict) else {}
    spell_bits: list[str] = []
    for k in ("cantrips", *(f"level_{i}" for i in range(1, 10))):
        lst = spells_dict.get(k) or []
        if isinstance(lst, list) and lst:
            names = [str(s.get("name") if isinstance(s, dict) else s).strip() for s in lst if s]
            if names:
                label = "Cantrips" if k == "cantrips" else f"L{k.split('_')[1]}"
                spell_bits.append(f"{label}: {', '.join(names[:10])}")

    lines = [
        f"Name: {synced.get('char_name', 'Hero')} | Edition: {edition}",
        f"Class/Level: {_format_classes_brief(synced)} | Species/Race: {synced.get('race', 'Unknown')} | Background: {synced.get('background', 'Unknown')}",
        f"Stats: {stats_str} | PB: +{synced.get('proficiency_bonus', 2)}",
        f"AC: {synced.get('armor_class', 10)} | HP Max: {synced.get('hp_max', 10)} | Speed: {synced.get('speed', 30)} ft | Initiative: {synced.get('initiative_modifier', 0):+d}",
        f"Saving Throw Proficiencies: {saves}",
        f"Skills: {skills}" + (f" | Expertise: {expertise}" if expertise else ""),
        f"Weapons: {', '.join(weapons) or 'None'}",
        f"Equipped/Attuned Gear ({attuned_count} attuned): {', '.join(equipped[:12]) or 'None'}",
    ]
    if feats:
        lines.append(f"Feats/ASIs: {', '.join(feats[:12])}")
    if synced.get("spell_ability") or spell_bits:
        lines.append(
            f"Spellcasting: {synced.get('spell_ability') or 'None'} | DC {synced.get('spell_save_dc') or '—'} | Atk {synced.get('spell_attack_bonus') or '—'}"
        )
    if spell_bits:
        lines.append("Spells: " + " ; ".join(spell_bits))
    if features:
        lines.append(f"Key Features: {', '.join(features[:20])}")
    return "\n".join(lines)


def build_party_ally_summary(ally_doc: dict) -> tuple[str, str]:
    """Return (display_name, public_summary_line) for a non-NPC party PC without leaking private/DM data."""
    name = str(ally_doc.get("char_name") or "Ally").strip()
    cls_str = _format_classes_brief(ally_doc)
    race = str(ally_doc.get("race") or "").strip()
    ac = ally_doc.get("armor_class")
    hp_max = ally_doc.get("hp_max")
    weapons = [
        str(w.get("name") or "").strip()
        for w in (ally_doc.get("weapons") or [])[:3]
        if isinstance(w, dict) and w.get("name")
    ]
    spells_dict = ally_doc.get("spells") if isinstance(ally_doc.get("spells"), dict) else {}
    notable_spells: list[str] = []
    for lvl in range(9, 0, -1):
        for s in (spells_dict.get(f"level_{lvl}") or [])[:3]:
            s_name = str(s.get("name") if isinstance(s, dict) else s).strip()
            if s_name and len(notable_spells) < 8:
                notable_spells.append(s_name)

    parts = [f"{name} — {cls_str}"]
    if race:
        parts[0] += f" ({race})"
    if ac is not None or hp_max is not None:
        parts.append(
            f"AC {ac if ac is not None else '?'}, HP {hp_max if hp_max is not None else '?'}"
        )
    if weapons:
        parts.append(f"Weapons: {', '.join(weapons)}")
    if notable_spells:
        parts.append(f"Notable Spells: {', '.join(notable_spells)}")
    return name, " | ".join(parts)


def advise_character_chat(
    messages: list[dict],
    *,
    edition: str = EDITION_2014,
    character_snapshot: str | None = None,
    party_summaries: list[str] | None = None,
) -> str:
    """Answer multi-turn D&D build/item/feat/spell strategy questions grounded in character & optional party context."""
    trimmed = messages[-12:]
    transcript_lines = []
    for msg in trimmed:
        role_lbl = "PLAYER" if msg.get("role") == "user" else "ADVISOR"
        transcript_lines.append(f"{role_lbl}: {str(msg.get('content') or '').strip()}")
    transcript = "\n\n".join(transcript_lines)

    char_block = (
        f"## ACTIVE CHARACTER SHEET\n{character_snapshot}"
        if character_snapshot
        else "## ACTIVE CHARACTER SHEET\nNo specific character selected (answer as general D&D rules/build advice)."
    )
    party_block = (
        "## PARTY COMPOSITION (OTHER PCs IN THE SAME CAMPAIGN)\n"
        + "\n".join(f"- {line}" for line in party_summaries)
        if party_summaries
        else "## PARTY COMPOSITION\nNot included (evaluate solo without assuming party roles)."
    )

    prompt = (
        f"You are an expert D&D {edition} Rules Lawyer and Build Strategist for Phyrexian Forge.\n"
        "Respond in the SAME language as the player's latest message (e.g. Greek if they write in Greek/Greeklish, English if in English).\n"
        "Strictly follow the active D&D edition rules (never confuse 2014 5e and 2024 5.5e mechanics).\n\n"
        "When the player asks whether an item, feat, spell, multiclass dip, or tactic is worth taking:\n"
        "1. Give a clear verdict up front.\n"
        "2. Explain **What You Gain** (concrete synergy with their exact stats, class features, weapons, and spells).\n"
        "3. Explain **What You Lose / Trade-offs** (opportunity cost vs ASI/other feats, action/bonus-action economy, concentration conflicts, attunement slots).\n"
        "4. If PARTY COMPOSITION is provided, explicitly evaluate **Party Synergy** (overlap, combos, or gaps covered for their allies).\n"
        "Keep the response structured, practical, and concise with clear Markdown formatting.\n\n"
        f"{char_block}\n\n"
        f"{party_block}\n\n"
        f"## CONVERSATION HISTORY\n{transcript}\n\n"
        "ADVISOR:"
    )
    return generate_ai_response(prompt)


_DEFAULT_STARTING_EQUIPMENT_BY_CLASS: dict[str, list[dict]] = {
    "paladin": [
        {"name": "Chain Mail", "equipped": True},
        {"name": "Shield", "equipped": True},
        {"name": "Holy Symbol", "equipped": False},
        {"name": "Priest's Pack", "equipped": False},
    ],
    "fighter": [
        {"name": "Chain Mail", "equipped": True},
        {"name": "Shield", "equipped": True},
        {"name": "Dungeoneer's Pack", "equipped": False},
    ],
    "barbarian": [
        {"name": "Explorer's Pack", "equipped": False},
    ],
    "monk": [
        {"name": "Explorer's Pack", "equipped": False},
    ],
    "rogue": [
        {"name": "Leather Armor", "equipped": True},
        {"name": "Thieves' Tools", "equipped": False},
        {"name": "Burglar's Pack", "equipped": False},
    ],
    "ranger": [
        {"name": "Studded Leather Armor", "equipped": True},
        {"name": "Explorer's Pack", "equipped": False},
    ],
    "cleric": [
        {"name": "Chain Shirt", "equipped": True},
        {"name": "Shield", "equipped": True},
        {"name": "Holy Symbol", "equipped": False},
        {"name": "Priest's Pack", "equipped": False},
    ],
    "druid": [
        {"name": "Leather Armor", "equipped": True},
        {"name": "Wooden Shield", "equipped": True},
        {"name": "Druidic Focus", "equipped": False},
        {"name": "Explorer's Pack", "equipped": False},
    ],
    "bard": [
        {"name": "Leather Armor", "equipped": True},
        {"name": "Lute", "equipped": False},
        {"name": "Entertainer's Pack", "equipped": False},
    ],
    "wizard": [
        {"name": "Spellbook", "equipped": False},
        {"name": "Arcane Focus", "equipped": False},
        {"name": "Scholar's Pack", "equipped": False},
    ],
    "sorcerer": [
        {"name": "Arcane Focus", "equipped": False},
        {"name": "Dungeoneer's Pack", "equipped": False},
    ],
    "warlock": [
        {"name": "Leather Armor", "equipped": True},
        {"name": "Arcane Focus", "equipped": False},
        {"name": "Scholar's Pack", "equipped": False},
    ],
    "artificer": [
        {"name": "Studded Leather Armor", "equipped": True},
        {"name": "Thieves' Tools", "equipped": False},
        {"name": "Dungeoneer's Pack", "equipped": False},
    ],
}

_DEFAULT_STARTING_WEAPONS_BY_CLASS: dict[str, list[dict]] = {
    "paladin": [
        {"name": "Longsword", "damage_dice": "1d8"},
        {"name": "Javelin", "damage_dice": "1d6"},
    ],
    "fighter": [
        {"name": "Longsword", "damage_dice": "1d8"},
        {"name": "Light Crossbow", "damage_dice": "1d8"},
    ],
    "barbarian": [
        {"name": "Greataxe", "damage_dice": "1d12"},
        {"name": "Handaxe", "damage_dice": "1d6"},
    ],
    "monk": [
        {"name": "Unarmed Strike", "damage_dice": "1d4", "damage_type": "bludgeoning"},
        {"name": "Quarterstaff", "damage_dice": "1d6"},
        {"name": "Dagger", "damage_dice": "1d4"},
    ],
    "rogue": [
        {"name": "Shortsword", "damage_dice": "1d6"},
        {"name": "Shortbow", "damage_dice": "1d6"},
        {"name": "Dagger", "damage_dice": "1d4"},
    ],
    "ranger": [
        {"name": "Longbow", "damage_dice": "1d8"},
        {"name": "Shortsword", "damage_dice": "1d6"},
    ],
    "cleric": [
        {"name": "Mace", "damage_dice": "1d6"},
        {"name": "Light Crossbow", "damage_dice": "1d8"},
    ],
    "druid": [
        {"name": "Quarterstaff", "damage_dice": "1d6"},
        {"name": "Dagger", "damage_dice": "1d4"},
    ],
    "bard": [
        {"name": "Rapier", "damage_dice": "1d8"},
        {"name": "Dagger", "damage_dice": "1d4"},
    ],
    "wizard": [
        {"name": "Quarterstaff", "damage_dice": "1d6"},
        {"name": "Dagger", "damage_dice": "1d4"},
    ],
    "sorcerer": [
        {"name": "Quarterstaff", "damage_dice": "1d6"},
        {"name": "Light Crossbow", "damage_dice": "1d8"},
    ],
    "warlock": [
        {"name": "Quarterstaff", "damage_dice": "1d6"},
        {"name": "Dagger", "damage_dice": "1d4"},
    ],
    "artificer": [
        {"name": "Light Crossbow", "damage_dice": "1d8"},
        {"name": "Dagger", "damage_dice": "1d4"},
    ],
}

_DEFAULT_STARTING_SPELLS_BY_CLASS: dict[str, dict[str, list[str]]] = {
    "wizard": {
        "cantrips": ["Fire Bolt", "Mage Hand", "Prestidigitation"],
        "level_1": ["Shield", "Magic Missile", "Detect Magic", "Mage Armor"],
    },
    "cleric": {
        "cantrips": ["Sacred Flame", "Guidance", "Thaumaturgy"],
        "level_1": ["Bless", "Cure Wounds", "Guiding Bolt", "Healing Word"],
    },
    "druid": {
        "cantrips": ["Produce Flame", "Guidance"],
        "level_1": ["Entangle", "Healing Word", "Faerie Fire", "Goodberry"],
    },
    "bard": {
        "cantrips": ["Vicious Mockery", "Minor Illusion"],
        "level_1": ["Healing Word", "Faerie Fire", "Dissonant Whispers", "Charm Person"],
    },
    "sorcerer": {
        "cantrips": ["Fire Bolt", "Ray of Frost", "Mage Hand", "Prestidigitation"],
        "level_1": ["Shield", "Magic Missile"],
    },
    "warlock": {
        "cantrips": ["Eldritch Blast", "Minor Illusion"],
        "level_1": ["Hex", "Armor of Agathys"],
    },
    "paladin": {
        "cantrips": [],
        "level_1": ["Bless", "Cure Wounds"],
    },
    "ranger": {
        "cantrips": [],
        "level_1": ["Hunter's Mark", "Cure Wounds"],
    },
    "artificer": {
        "cantrips": ["Fire Bolt", "Mending"],
        "level_1": ["Cure Wounds", "Faerie Fire"],
    },
}

_RACIAL_LANGUAGE_MAP: dict[str, str] = {
    "elf": "Elvish",
    "drow": "Elvish",
    "half-elf": "Elvish",
    "dwarf": "Dwarvish",
    "halfling": "Halfling",
    "gnome": "Gnomish",
    "dragonborn": "Draconic",
    "tiefling": "Infernal",
    "orc": "Orc",
    "half-orc": "Orc",
    "goliath": "Giant",
    "aasimar": "Celestial",
}


def grant_subclass_bonus_spells(
    char_data: dict,
    class_name: str,
    subclass_name: str | None,
    class_level: int,
    edition: str,
    repo: RulesRepository | None = None,
) -> None:
    """Grant Domain/Oath/Circle/Patron bonus spells unlocked up to class_level deterministically."""
    if not class_name or not subclass_name:
        return
    repo = repo or RulesRepository()
    sub_entry = repo.get_subclass_entry(class_name, subclass_name, edition)
    bonus_spells_map = (sub_entry or {}).get("bonus_spells") or {}
    if not isinstance(bonus_spells_map, dict) or not bonus_spells_map:
        return

    def _norm_spell_key(name: str) -> str:
        return str(name or "").strip().lower().replace("\u2019", "'").replace("\u2018", "'")

    all_ed_spells = repo.get_all_spells(edition)
    spell_lvl_lookup = {
        _norm_spell_key(sp.get("name")): (
            str(sp.get("name") or "").strip(),
            int(sp["level"]) if sp.get("level") is not None else 1,
        )
        for sp in all_ed_spells
        if isinstance(sp, dict) and sp.get("name")
    }
    sp_dict = char_data.setdefault("spells", {})
    if not isinstance(sp_dict, dict):
        sp_dict = {}
        char_data["spells"] = sp_dict
    prep_list = char_data.setdefault("prepared_spells", [])
    if not isinstance(prep_list, list):
        prep_list = []
        char_data["prepared_spells"] = prep_list
    prep_low = {_norm_spell_key(p) for p in prep_list}

    for req_lvl_str, sp_names in bonus_spells_map.items():
        try:
            req_lvl = int(req_lvl_str)
        except (TypeError, ValueError):
            continue
        if class_level < req_lvl:
            continue
        for raw_sp in sp_names or []:
            sp_clean = str(raw_sp or "").strip()
            if not sp_clean:
                continue
            sp_key = _norm_spell_key(sp_clean)
            canon, sp_tier = spell_lvl_lookup.get(sp_key, (sp_clean, max(1, (req_lvl + 1) // 2)))
            b_key = "cantrips" if sp_tier == 0 else f"level_{sp_tier}"
            bucket = sp_dict.setdefault(b_key, [])
            if not any(_norm_spell_key(x) == _norm_spell_key(canon) for x in bucket):
                bucket.append(canon)
            if sp_tier > 0 and _norm_spell_key(canon) not in prep_low:
                prep_list.append(canon)
                prep_low.add(_norm_spell_key(canon))


def inject_mandatory_character_grants(
    char_data: dict,
    edition: str | None = None,
    is_forge: bool = False,
    auto_feats: bool = True,
    auto_spells: bool = True,
    chosen_feats: list | None = None,
    chosen_spells: list | None = None,
    chosen_equipment: list | None = None,
    chosen_class_choices: list | None = None,
) -> dict:
    """
    Deterministically injects all mandatory D&D 5e (2014) and 5.5e (2024 Revision)
    features, traits, skill proficiencies, tool proficiencies, origin feats, racial speed,
    and fallback starting gear/spells from static JSON rulesets in RulesRepository.
    """
    repo = _get_rules_repo()
    edition_str = str(edition or char_data.get("dnd_edition") or EDITION_2014)
    is_2024 = "2024" in edition_str

    char_class = str(char_data.get("char_class") or "").strip()
    class_lower = char_class.lower()
    subclass = str(char_data.get("subclass") or "").strip()
    level = int(char_data.get("char_level") or 1)
    race = str(char_data.get("race") or "").strip()
    background = str(char_data.get("background") or "").strip()

    class_data = repo.get_class_progression(char_class, edition_str) if char_class else None
    race_data = repo.get_race_data(race, edition_str) if race else None
    bg_data = repo.get_background_data(background, edition_str) if background else None

    # Normalize features_traits list
    raw_features = char_data.get("features_traits") or []
    features_list: list[dict] = []
    for f in raw_features:
        if isinstance(f, dict):
            features_list.append(f)
        elif hasattr(f, "model_dump"):
            features_list.append(f.model_dump())
        elif isinstance(f, str) and f.strip():
            features_list.append({"name": f.strip(), "description": "", "source": "Imported"})
    char_data["features_traits"] = features_list

    from backend.services.stats.core import (
        GENERIC_CHOICE_PARENT_KEYS,
        SUBCLASS_QUALIFIED_PARENT_KEYS,
        feature_scaling_base_key,
        feature_scaling_tier_rank,
        normalize_feature_key,
        split_combined_feature_keys,
    )

    existing_names = {
        normalize_feature_key(f.get("name") or "") for f in features_list if isinstance(f, dict)
    }

    _CHOICE_BEARING_FEATURE_KEYS = frozenset(
        {
            "fighting style",
            "divine order",
            "primal order",
            "ability score improvement",
            "expertise",
            "metamagic",
            "eldritch invocations",
            "pact boon",
            "aspect of the beast",
            "totem spirit",
            "totemic attunement",
            "blessed strikes",
            "elemental fury",
            "weapon mastery",
            "hunter s prey",
            "defensive tactics",
            "multiattack",
            "superior hunter s defense",
            "mystic arcanum",
            "magical secrets",
            "favored enemy",
            "natural explorer",
            "spell mastery",
            "signature spell",
            "signature spells",
            "epic boon",
            "combat superiority",
            "infuse item",
            "deft explorer",
            "disciple of the elements",
            "elemental disciplines",
            "additional arcane shot",
            "rune carver",
            "dragon ancestor",
            "blessings of knowledge",
            "arcane initiate",
        }
    )
    _CHOICE_BEARING_PREFIXES = (
        "fighting style",
        "divine order",
        "primal order",
        "mystic arcanum",
        "aspect of the beast",
        "totem spirit",
        "totemic attunement",
        "hunter s prey",
        "signature spell",
        "epic boon",
        "deft explorer",
        "disciple of the elements",
        "elemental disciplines",
        "combat superiority",
        "arcane archer lore",
        "additional arcane shot",
        "dragon ancestor",
        "bonus proficiencies rune carver",
    )
    _CHOICE_PROMPT_RE = re.compile(
        r"\b(?:choose|select|pick\s+(?:one|an?|any)|of your choice|one of the following|"
        r"learn\s+(?:\d+|an?\s+additional|an?\s+extra|two|three)\s+|"
        r"inscribe\s+\d+\s+magical\s+runes|"
        r"expertise\s+in\s+(?:one|two)\s+of|"
        r"arcane\s+shot\s+options?)\b",
        re.IGNORECASE,
    )
    canonicalized_keys: set[str] = set()

    def _is_choice_bearing(norm_key: str, canonical_desc: str) -> bool:
        if norm_key in _CHOICE_BEARING_FEATURE_KEYS:
            return True
        if any(norm_key.startswith(pref) for pref in _CHOICE_BEARING_PREFIXES):
            return True
        return bool(_CHOICE_PROMPT_RE.search(canonical_desc))

    def _add_feature(
        name: str, description: str, source: str, *, replace_canonical: bool = False
    ) -> None:
        clean_name = name.strip()
        if not clean_name:
            return
        norm = normalize_feature_key(clean_name)
        if not norm:
            return

        # 1. Skip generic choice parent (e.g. 'Fighting Style') or bare parent ('Divine Strike', 'Channel Divinity')
        #    if a concrete/subclass-qualified variant already exists.
        if (norm in GENERIC_CHOICE_PARENT_KEYS or norm in SUBCLASS_QUALIFIED_PARENT_KEYS) and any(
            ex.startswith(f"{norm} ") for ex in existing_names
        ):
            return

        # 1b. Circle of the Moon overrides base Wild Shape CR cap via Circle Forms
        base_key = feature_scaling_base_key(clean_name)
        if base_key == "wild shape" and any("circle forms" in ex for ex in existing_names):
            return
        if "circle forms" in norm:
            features_list[:] = [
                f
                for f in features_list
                if not (
                    isinstance(f, dict)
                    and feature_scaling_base_key(f.get("name") or "") == "wild shape"
                )
            ]
            existing_names.clear()
            existing_names.update(
                normalize_feature_key(f.get("name") or "")
                for f in features_list
                if isinstance(f, dict)
            )

        # 2. Skip combined subclass header ('A & B') when all constituent sub-features are already present
        combined_parts = split_combined_feature_keys(clean_name)
        if combined_parts:
            existing_base_keys = {
                feature_scaling_base_key(f.get("name") or "")
                for f in features_list
                if isinstance(f, dict)
            }
            if all(p in existing_names or p in existing_base_keys for p in combined_parts):
                return

        if norm in existing_names:
            if replace_canonical and description.strip() and norm not in canonicalized_keys:
                for entry in features_list:
                    if not isinstance(entry, dict):
                        continue
                    if normalize_feature_key(entry.get("name") or "") == norm:
                        existing_src = str(entry.get("source") or "").strip().lower()
                        existing_desc = str(entry.get("description") or "").strip()
                        if _is_choice_bearing(norm, description) and existing_desc:
                            canonicalized_keys.add(norm)
                            break
                        if existing_src in ("", "none", "class", "subclass"):
                            entry["name"] = clean_name
                            entry["description"] = description.strip()
                            entry["source"] = source
                            canonicalized_keys.add(norm)
                        break
            return

        # 3. Collapse scaling-tier variants (e.g. 'Action Surge' vs 'Action Surge (1 use)',
        #    'Extra Attack' vs 'Extra Attack (2)', 'Indomitable (1 use)' vs 'Indomitable (2 uses)').
        new_rank = feature_scaling_tier_rank(clean_name)
        if base_key:
            for entry in features_list:
                if not isinstance(entry, dict):
                    continue
                entry_name = str(entry.get("name") or "").strip()
                entry_src = str(entry.get("source") or "").strip().lower()
                if entry_src not in ("", "none", "class", "subclass"):
                    continue
                if feature_scaling_base_key(entry_name) == base_key:
                    old_norm = normalize_feature_key(entry_name)
                    old_rank = feature_scaling_tier_rank(entry_name)
                    if new_rank > old_rank:
                        existing_names.discard(old_norm)
                        entry["name"] = clean_name
                        if description.strip() and (
                            replace_canonical or not str(entry.get("description") or "").strip()
                        ):
                            entry["description"] = description.strip()
                        if source:
                            entry["source"] = source
                        existing_names.add(norm)
                        if replace_canonical:
                            canonicalized_keys.add(norm)
                    return

        # Avoid duplicate feat prefixes (e.g. "Feat: Alert" vs "Origin Feat: Alert" vs "Alert")
        # while never letting a non-feat racial/class homonym (e.g. Halfling "Lucky") block a Feat trait.
        bare = re.sub(r"^(?:origin\s+)?feat\s+", "", norm).strip()
        if source.lower() == "feat":
            from backend.services.validation_service import (
                _NON_FEAT_SOURCES,
                _is_racial_homonym_entry,
            )

            non_feat_srcs = _NON_FEAT_SOURCES | {"lineage", "racial trait"}
            for entry in features_list:
                if not isinstance(entry, dict):
                    continue
                e_raw = str(entry.get("name") or "").strip()
                e_low = e_raw.lower()
                e_prefixed = e_low.startswith(("feat:", "origin feat:", "feat (", "origin feat ("))
                e_src = str(entry.get("source") or "").strip().lower()
                if not e_prefixed and (
                    e_src in non_feat_srcs or _is_racial_homonym_entry(entry, bare)
                ):
                    continue
                e_norm = normalize_feature_key(e_raw)
                e_bare = re.sub(r"^(?:origin\s+)?feat\s+", "", e_norm).strip()
                if e_bare == bare:
                    return
        features_list.append(
            {"name": clean_name, "description": description.strip(), "source": source}
        )
        existing_names.add(norm)
        if replace_canonical:
            canonicalized_keys.add(norm)

    # 1. Mandatory Species / Racial Traits & Base Speed
    racial_mandatory_skills: list[str] = []
    has_skill_versatility_one = False
    has_skill_versatility_two = False

    if race_data:
        race_speed = race_data.get("speed")
        if isinstance(race_speed, int) and char_data.get("base_speed") is None:
            if char_data.get("speed") in (None, 30):
                char_data["speed"] = race_speed
                char_data["base_speed"] = race_speed

        for trait in race_data.get("traits", []):
            if not isinstance(trait, dict):
                continue
            t_name = str(trait.get("name") or "").strip()
            t_desc = str(trait.get("description") or "").strip()
            t_low = t_name.lower()
            desc_low = t_desc.lower()

            if t_low == "ability score increase":
                continue

            if t_low == "keen senses" or "proficiency in the perception skill" in desc_low:
                racial_mandatory_skills.append("Perception")
            elif (
                t_low == "naturally stealthy" and is_2024
            ) or "proficiency in the stealth skill" in desc_low:
                racial_mandatory_skills.append("Stealth")
            elif t_low == "menacing" or "proficiency in the intimidation skill" in desc_low:
                racial_mandatory_skills.append("Intimidation")
            elif "proficiency in two skills of your choice" in desc_low:
                has_skill_versatility_two = True
            elif "proficiency in one skill of your choice" in desc_low:
                has_skill_versatility_one = True

            # Skip pure character-creation choice instructions on forged sheets (already fulfilled by skills/feats/languages)
            if (
                is_forge
                and t_low in ("skills", "bonus feat", "extra language")
                and "of your choice" in desc_low
            ):
                continue

            _add_feature(t_name, t_desc, "Race")

    # 2. Mandatory Static Class & Subclass Features (per-class level for multiclass safety)
    raw_classes = char_data.get("classes")
    class_entries: list[tuple[str, int, str]] = []
    if isinstance(raw_classes, list):
        for entry in raw_classes:
            if not isinstance(entry, dict):
                continue
            cname = str(entry.get("class_name") or "").strip()
            if not cname:
                continue
            try:
                clvl = max(1, min(20, int(entry.get("level") or 1)))
            except (TypeError, ValueError):
                clvl = 1
            csub = str(
                entry.get("subclass") or (subclass if cname.lower() == class_lower else "") or ""
            ).strip()
            class_entries.append((cname, clvl, csub))
    if not class_entries and char_class and level >= 1:
        class_entries = [(char_class, max(1, min(20, level)), subclass)]

    pending_subclass_bonus_spells: list[tuple[str, str, int]] = []
    if class_entries:
        from backend.services.forge_service import (
            is_subclass_placeholder_name,
            resolve_level_up_automatic_features,
        )

        any_active_subclass = any(
            csub and csub.lower() not in ("none", "n/a") and not (is_2024 and clvl < 3)
            for _, clvl, csub in class_entries
        )
        if any_active_subclass:
            features_list[:] = [
                f for f in features_list if not is_subclass_placeholder_name(f.get("name", ""))
            ]
            existing_names.clear()
            existing_names.update(
                normalize_feature_key(f.get("name") or "")
                for f in features_list
                if isinstance(f, dict)
            )

        if is_forge:
            # Strip strictly future-level class/subclass hallucinations (e.g. L17 Quivering Palm
            # or L18 Empty Body emitted by an LLM on a L15 Monk) and redundant racial ASI boilerplate.
            unlocked_static_keys: set[str] = set()
            future_static_keys: set[str] = set()

            def _feature_match_keys(raw_name: str) -> set[str]:
                keys: set[str] = set()
                k_full = normalize_feature_key(raw_name)
                if k_full:
                    keys.add(k_full)
                base_name = re.sub(r"\s*\([^)]*\)\s*$", "", str(raw_name or "")).strip()
                k_base = normalize_feature_key(base_name)
                if k_base:
                    keys.add(k_base)
                return keys

            _UNLOCKED_MECHANIC_ALIASES = {
                "disciple of the elements": ("elemental disciplines",),
                "deft explorer": ("expertise",),
            }
            _LEVEL_TIER_PAREN_RE = re.compile(r"\(\s*\d+(?:st|nd|rd|th)\s+level\s*\)\s*$", re.I)

            for cname, clvl, csub in class_entries:
                valid_sub = csub if (csub and csub.lower() not in ("none", "n/a")) else None
                effective_sub = valid_sub if (valid_sub and not (is_2024 and clvl < 3)) else None
                for lvl in range(1, clvl + 1):
                    for feat in resolve_level_up_automatic_features(
                        char_class=cname,
                        target_level=lvl,
                        subclass_to_use=effective_sub,
                        edition=edition_str,
                    ):
                        if isinstance(feat, dict):
                            f_keys = _feature_match_keys(str(feat.get("name") or ""))
                            unlocked_static_keys.update(f_keys)
                            for fk in f_keys:
                                unlocked_static_keys.update(_UNLOCKED_MECHANIC_ALIASES.get(fk, ()))
                for future_lvl in range(clvl + 1, 21):
                    future_sub = (
                        valid_sub if (valid_sub and not (is_2024 and future_lvl < 3)) else None
                    )
                    for feat in resolve_level_up_automatic_features(
                        char_class=cname,
                        target_level=future_lvl,
                        subclass_to_use=future_sub,
                        edition=edition_str,
                    ):
                        if isinstance(feat, dict):
                            raw_fname = str(feat.get("name") or "")
                            k_full = normalize_feature_key(raw_fname)
                            if k_full:
                                future_static_keys.add(k_full)
                            # Preserve bare base names of multi-tier choice features like
                            # 'Elemental Disciplines (6th Level)' so unlocked L3 entries aren't stripped.
                            base_name = re.sub(r"\s*\([^)]*\)\s*$", "", raw_fname).strip()
                            k_base = normalize_feature_key(base_name)
                            if k_base and not (
                                _LEVEL_TIER_PAREN_RE.search(raw_fname)
                                and k_base in _CHOICE_BEARING_FEATURE_KEYS
                            ):
                                future_static_keys.add(k_base)

            strictly_future_keys = future_static_keys - unlocked_static_keys
            preserved_sources = {"feat", "homebrew", "race", "species", "background"}
            features_list[:] = [
                f
                for f in features_list
                if not (
                    isinstance(f, dict)
                    and (
                        (
                            str(f.get("source") or "").strip().lower() not in preserved_sources
                            and bool(
                                _feature_match_keys(str(f.get("name") or "")) & strictly_future_keys
                            )
                        )
                        or (
                            str(f.get("source") or "").strip().lower() != "homebrew"
                            and normalize_feature_key(f.get("name") or "").startswith(
                                "ability score increase"
                            )
                        )
                    )
                )
            ]
            existing_names.clear()
            existing_names.update(
                normalize_feature_key(f.get("name") or "")
                for f in features_list
                if isinstance(f, dict)
            )

        for cname, clvl, csub in class_entries:
            effective_sub = (
                csub
                if csub and csub.lower() not in ("none", "n/a") and not (is_2024 and clvl < 3)
                else None
            )
            for lvl in range(1, clvl + 1):
                for feat in resolve_level_up_automatic_features(
                    char_class=cname,
                    target_level=lvl,
                    subclass_to_use=effective_sub,
                    edition=edition_str,
                ):
                    if isinstance(feat, dict):
                        _add_feature(
                            str(feat.get("name") or ""),
                            str(feat.get("description") or ""),
                            str(feat.get("source") or "Class"),
                            replace_canonical=is_forge,
                        )

            if effective_sub:
                sub_entry = repo.get_subclass_entry(cname, effective_sub, edition_str) or {}
                for entry in (sub_entry.get("scaling") or {}).values():
                    if not isinstance(entry, dict):
                        continue
                    valid_steps = [
                        st
                        for st in (entry.get("steps") or [])
                        if isinstance(st, dict) and int(st.get("level", 99)) <= clvl
                    ]
                    if valid_steps:
                        best_step = max(valid_steps, key=lambda s: int(s.get("level", 0)))
                        s_name = str(entry.get("name") or "").strip()
                        hint = str(entry.get("hint") or "").strip()
                        notation = str(best_step.get("notation") or "").strip()
                        s_desc = f"{hint} ({notation})".strip() if notation else hint
                        _add_feature(s_name, s_desc, "Subclass")

                # Queue Domain/Oath/Circle/Patron bonus spells so base-class auto-spells seed first
                pending_subclass_bonus_spells.append((cname, effective_sub, clvl))

    # 3. Mandatory Background Features, Tools & Skills
    bg_mandatory_skills: list[str] = []
    bg_valid_tools: list[str] = []
    if bg_data:
        for s in bg_data.get("skills", []) or []:
            s_str = str(s).strip()
            if s_str and "any " not in s_str.lower():
                bg_mandatory_skills.append(s_str)

        for t in bg_data.get("tools", []) or []:
            t_str = str(t).strip()
            if t_str and "any " not in t_str.lower():
                bg_valid_tools.append(t_str)

        if not is_2024 and isinstance(bg_data.get("feature"), dict):
            bf_name = str(bg_data["feature"].get("name") or "").strip()
            bf_desc = str(bg_data["feature"].get("description") or "").strip()
            if bf_name:
                _add_feature(bf_name, bf_desc, "Background")

        if bg_valid_tools:
            bg_label = bg_data.get("name", background)
            _add_feature(
                f"Background Tool Proficiency ({bg_label})",
                f"Tool Proficiency granted by {bg_label} background: {', '.join(bg_valid_tools)}.",
                "Background",
            )
            existing_tools = list(char_data.get("tool_proficiencies") or [])
            seen_tools = {str(t).strip().lower() for t in existing_tools if str(t).strip()}
            for t_name in bg_valid_tools:
                if t_name.lower() not in seen_tools:
                    existing_tools.append(t_name)
                    seen_tools.add(t_name.lower())
            char_data["tool_proficiencies"] = existing_tools

    # Merge mandatory Background & Racial skill proficiencies on character forge (or initial sync with explicit background)
    if is_forge:
        skill_profs = [
            str(s).strip() for s in (char_data.get("skill_proficiencies") or []) if str(s).strip()
        ]
        had_no_user_skills = len(skill_profs) == 0
        seen_skills = {s.lower() for s in skill_profs}

        def _add_skill(sk: str) -> bool:
            sk_clean = sk.strip()
            if sk_clean and sk_clean.lower() not in seen_skills:
                skill_profs.append(sk_clean)
                seen_skills.add(sk_clean.lower())
                return True
            return False

        # Always merge mandatory Background skills
        for b_sk in bg_mandatory_skills:
            _add_skill(b_sk)

        # Always merge mandatory Racial skills (e.g., Elf Perception, Halfling Stealth)
        for r_sk in racial_mandatory_skills:
            _add_skill(r_sk)

        # If user omitted class skills completely, deterministically fill class skill slots from class options
        class_skills_cfg = (
            (class_data or {}).get("starting_proficiencies", {}).get("skills", {})
            if isinstance(class_data, dict)
            else {}
        )
        class_skill_count = int(class_skills_cfg.get("count", 2) or 2)
        class_skill_options = list(class_skills_cfg.get("options") or [])

        if had_no_user_skills and class_skill_options:
            added_class_skills = 0
            for opt in class_skill_options:
                if added_class_skills >= class_skill_count:
                    break
                if _add_skill(str(opt)):
                    added_class_skills += 1

        # Bonus skill choices from Species (Human 2024 Skill Versatility / Warforged Specialized Design / Half-Elf / Variant Human)
        bonus_racial_choices = (
            2 if has_skill_versatility_two else (1 if has_skill_versatility_one else 0)
        )
        if (
            bonus_racial_choices > 0
            and (
                had_no_user_skills
                or len(skill_profs)
                <= len(bg_mandatory_skills) + len(racial_mandatory_skills) + class_skill_count
            )
            and class_skill_options
        ):
            added_bonus = 0
            for opt in class_skill_options + [
                "Perception",
                "Insight",
                "Athletics",
                "Stealth",
                "Investigation",
            ]:
                if added_bonus >= bonus_racial_choices:
                    break
                if _add_skill(str(opt)):
                    added_bonus += 1

        # College of Lore (Bard L3): Bonus Proficiencies grants 3 extra skills of choice
        if (
            class_lower == "bard"
            and "lore" in subclass.lower()
            and level >= 3
            and len(skill_profs)
            < len(bg_mandatory_skills)
            + len(racial_mandatory_skills)
            + class_skill_count
            + bonus_racial_choices
            + 3
        ):
            added_lore = 0
            for opt in [
                "Arcana",
                "History",
                "Investigation",
                "Nature",
                "Perception",
                "Persuasion",
                "Stealth",
                "Insight",
                "Deception",
            ]:
                if added_lore >= 3:
                    break
                if _add_skill(opt):
                    added_lore += 1

        char_data["skill_proficiencies"] = skill_profs

    # 4. Mandatory 2024 Background Origin Feat, Human Versatile Origin Feat & 2014 Variant Human Bonus Feat
    if is_2024 and auto_feats and is_forge:
        all_feats_2024 = repo.get_all_feats("2024")
        feats_by_name = {
            str(f.get("name") or "").lower(): f for f in all_feats_2024 if isinstance(f, dict)
        }

        def _find_feat_meta(feat_label: str) -> tuple[str, str]:
            clean_lbl = feat_label.strip()
            low_lbl = clean_lbl.lower()
            base_lbl = low_lbl.split("(")[0].strip()
            f_obj = feats_by_name.get(low_lbl) or feats_by_name.get(base_lbl)
            desc = (
                str(f_obj.get("description") or "")
                if f_obj
                else f"2024 Origin Feat granted by {background or 'Background'}."
            )
            return clean_lbl, desc

        bg_feat_raw = str((bg_data or {}).get("feat") or "").strip()
        if not bg_feat_raw or "any origin feat" in bg_feat_raw.lower():
            bg_feat_raw = "Skilled"

        from backend.services.validation_service import (
            _NON_FEAT_SOURCES,
            _is_racial_homonym_entry,
            is_feat_repeatable,
        )

        is_2024_human = "human" in race.lower() and "half" not in race.lower()
        lessons_origin_bonus = 0
        if class_lower == "warlock":
            if chosen_class_choices is not None:
                lessons_origin_bonus = sum(
                    1
                    for c in chosen_class_choices
                    if "lessons of the first ones"
                    in str((c.get("name") if isinstance(c, dict) else c) or "").lower()
                )
            elif any(
                "lessons of the first ones"
                in str((f.get("name") if isinstance(f, dict) else f) or "").lower()
                for f in features_list
            ):
                lessons_origin_bonus = 1
        entitled_origin_count = (2 if is_2024_human else 1) + lessons_origin_bonus

        advancements = list(char_data.get("advancements") or [])
        existing_adv_names = {
            str(a.get("name") or "").strip().lower().split("(")[0].strip()
            for a in advancements
            if isinstance(a, dict)
        }
        existing_l1_origin_count = sum(
            1
            for a in advancements
            if isinstance(a, dict)
            and str(a.get("type") or "").strip().lower() == "feat"
            and int(a.get("level") or 0) == 1
        )
        explicit_origin_count = 0
        seen_explicit_non_rep: set[str] = set()
        for cf in chosen_feats or []:
            cf_clean = str(cf or "").strip().lower()
            cf_base = cf_clean.split("(")[0].strip()
            cf_obj = feats_by_name.get(cf_clean) or feats_by_name.get(cf_base)
            if cf_obj and "origin" in str(cf_obj.get("category") or "").lower():
                canon_cf = str(cf_obj.get("name") or cf_base).strip().lower()
                if not is_feat_repeatable(cf_obj, canon_cf):
                    if canon_cf in seen_explicit_non_rep:
                        continue
                    seen_explicit_non_rep.add(canon_cf)
                explicit_origin_count += 1
        present_origin_count = max(existing_l1_origin_count, explicit_origin_count)

        _non_feat_sources = _NON_FEAT_SOURCES | {"lineage", "racial trait"}

        def _inject_origin_feat(feat_title: str) -> bool:
            name_val, desc_val = _find_feat_meta(feat_title)
            base_key = name_val.lower().split("(")[0].strip()
            has_feat_trait = False
            for f in features_list:
                if not isinstance(f, dict):
                    continue
                raw_fn = str(f.get("name") or "").strip().lower()
                is_prefixed = raw_fn.startswith(
                    ("feat:", "origin feat:", "feat (", "origin feat (")
                )
                src_low = str(f.get("source") or "").strip().lower()
                if not is_prefixed and (
                    src_low in _non_feat_sources or _is_racial_homonym_entry(f, base_key)
                ):
                    continue
                norm_fn = re.sub(r"^(?:origin\s+)?feat\s*:\s*", "", raw_fn).split("(")[0].strip()
                if norm_fn == base_key:
                    has_feat_trait = True
                    break
            if not has_feat_trait:
                _add_feature(f"Origin Feat: {name_val}", desc_val, "Feat")
            if base_key not in existing_adv_names:
                advancements.append(
                    {
                        "level": 1,
                        "type": "Feat",
                        "name": name_val,
                        "description": desc_val[:200],
                    }
                )
                existing_adv_names.add(base_key)
                return True
            return False

        if present_origin_count < entitled_origin_count:
            # Ensure Background's mandatory Origin Feat is present
            if _inject_origin_feat(bg_feat_raw):
                present_origin_count += 1

            # Fill any remaining L1 Origin Feat slots (2024 Human Versatile and/or Warlock Lessons of the First Ones)
            for fallback_pick in ("Skilled", "Tough", "Alert"):
                if present_origin_count >= entitled_origin_count:
                    break
                if fallback_pick.lower() not in existing_adv_names:
                    if _inject_origin_feat(fallback_pick):
                        present_origin_count += 1

        advancements.sort(key=lambda a: int(a.get("level") or 0) if isinstance(a, dict) else 0)
        char_data["advancements"] = advancements
    elif (
        not is_2024
        and auto_feats
        and is_forge
        and ("variant human" in race.lower() or "custom lineage" in race.lower())
    ):
        advancements = list(char_data.get("advancements") or [])
        has_l1_feat = any(
            isinstance(a, dict)
            and str(a.get("type") or "").strip().lower() == "feat"
            and int(a.get("level") or 0) == 1
            for a in advancements
        )
        higher_adv_feats = {
            normalize_feature_key(a.get("name") or "")
            for a in advancements
            if isinstance(a, dict)
            and str(a.get("type") or "").strip().lower() == "feat"
            and int(a.get("level") or 0) >= 4
        }
        has_unassigned_feat = any(
            isinstance(f, dict)
            and str(f.get("name") or "").lower().startswith("feat:")
            and normalize_feature_key(
                re.sub(r"^feat\s*:\s*", "", str(f.get("name") or ""), flags=re.IGNORECASE)
            )
            not in higher_adv_feats
            for f in features_list
        )
        from backend.services.forge.core import parse_manual_asi_choice

        all_feats_2014 = repo.get_all_feats("2014")
        feats_by_low = {
            str(f.get("name") or "").lower(): f for f in all_feats_2014 if isinstance(f, dict)
        }
        has_explicit_non_asi_feat = any(
            not parse_manual_asi_choice(str(cf or "").strip(), feats_by_low)[0]
            for cf in (chosen_feats or [])
            if str(cf or "").strip()
        )
        if not has_l1_feat and not has_unassigned_feat and not has_explicit_non_asi_feat:
            taken_keys = higher_adv_feats | {
                normalize_feature_key(
                    re.sub(r"^feat\s*:\s*", "", str(f.get("name") or ""), flags=re.IGNORECASE)
                )
                for f in features_list
                if isinstance(f, dict) and str(f.get("name") or "").lower().startswith("feat:")
            }
            is_ranged_build = "arcane archer" in subclass.lower() or any(
                "archery" in str(f.get("name") or "").lower()
                for f in features_list
                if isinstance(f, dict)
            )
            preferred = (
                ["Sharpshooter", "Tough", "Alert", "Lucky"]
                if is_ranged_build
                else ["Tough", "Alert", "Lucky"]
            )
            picked_name = next(
                (c for c in preferred if normalize_feature_key(c) not in taken_keys),
                "Tough",
            )
            picked_obj = feats_by_low.get(picked_name.lower())
            vh_desc = (
                str(picked_obj.get("description") or "")
                if picked_obj
                else "Your hit point maximum increases by an amount equal to twice your level."
            )
            _add_feature(f"Feat: {picked_name}", vh_desc, "Feat")
            advancements.insert(
                0,
                {
                    "level": 1,
                    "type": "Feat",
                    "name": picked_name,
                    "description": vh_desc[:200],
                },
            )
            advancements.sort(key=lambda a: int(a.get("level") or 0) if isinstance(a, dict) else 0)
        char_data["advancements"] = advancements

    # 5. Deterministic Starting Languages, Equipment, Weapons & Spells Fallback (on Forge)
    if is_forge:
        # Languages
        if not char_data.get("languages"):
            langs = ["Common"]
            r_low = race.lower()
            for r_key, lang_name in _RACIAL_LANGUAGE_MAP.items():
                if r_key in r_low and lang_name not in langs:
                    langs.append(lang_name)
                    break
            if len(langs) == 1:
                langs.append("Dwarvish" if "soldier" in background.lower() else "Elvish")
            char_data["languages"] = langs

        # Starting Equipment
        if chosen_equipment is None and not char_data.get("equipment"):
            default_eq = [
                dict(item)
                for item in _DEFAULT_STARTING_EQUIPMENT_BY_CLASS.get(
                    class_lower, [{"name": "Explorer's Pack", "equipped": False}]
                )
            ]
            # 2024 College of Dance Bard (L3+): keep starting Leather Armor unequipped when Dazzling Footwork AC beats it
            if (
                is_2024
                and class_lower == "bard"
                and level >= 3
                and "college of dance" in str(char_data.get("subclass") or "").lower()
            ):
                cha_score = int((char_data.get("stats") or {}).get("CHA", 10) or 10)
                if 10 + (cha_score - 10) // 2 > 11:
                    for item in default_eq:
                        if str(item.get("name") or "").strip().lower() in (
                            "leather armor",
                            "leather",
                        ):
                            item["equipped"] = False
            eq_names_lower = {it["name"].lower() for it in default_eq}
            for tool_name in bg_valid_tools:
                if tool_name.lower() not in eq_names_lower:
                    default_eq.append({"name": tool_name, "equipped": False})
                    eq_names_lower.add(tool_name.lower())
            char_data["equipment"] = default_eq

        # Starting Weapons
        if not char_data.get("weapons"):
            default_weapons = [
                dict(w)
                for w in _DEFAULT_STARTING_WEAPONS_BY_CLASS.get(
                    class_lower, [{"name": "Longsword", "damage_dice": "1d8"}]
                )
            ]
            char_data["weapons"] = default_weapons

        # Starting Spells (for spellcasters when auto_spells=True and chosen_spells is None)
        if auto_spells and chosen_spells is None:
            from backend.services.stats_service import calculate_max_spell_slots

            current_spells = char_data.get("spells") or {}
            has_any_spells = isinstance(current_spells, dict) and any(
                isinstance(v, list) and len(v) > 0 for v in current_spells.values()
            )
            sub_low = subclass.lower()
            spell_cls_low = (
                "wizard"
                if (
                    (class_lower == "fighter" and "eldritch knight" in sub_low)
                    or (class_lower == "rogue" and "arcane trickster" in sub_low)
                )
                else class_lower
            )
            max_slots = calculate_max_spell_slots(
                char_class, level, subclass=subclass, edition=edition_str
            )
            unlocked_tiers = [i for i in range(1, 10) if max_slots.get(f"level_{i}", 0) > 0]
            if class_lower == "warlock":
                pact_max_tier = max(unlocked_tiers, default=1)
                unlocked_tiers = list(range(1, min(5, pact_max_tier) + 1))
                if level >= 11:
                    unlocked_tiers.append(6)
                if level >= 13:
                    unlocked_tiers.append(7)
                if level >= 15:
                    unlocked_tiers.append(8)
                if level >= 17:
                    unlocked_tiers.append(9)

            expected_cantrips = 0
            if class_lower in ("wizard", "cleric"):
                expected_cantrips = 3 if level < 4 else (4 if level < 10 else 5)
            elif class_lower == "sorcerer":
                expected_cantrips = 4 if level < 4 else (5 if level < 10 else 6)
            elif class_lower in ("bard", "druid", "warlock"):
                expected_cantrips = 2 if level < 4 else (3 if level < 10 else 4)
            elif class_lower == "artificer":
                expected_cantrips = 2 if level < 10 else (3 if level < 14 else 4)
            elif class_lower == "fighter" and "eldritch knight" in sub_low and level >= 3:
                expected_cantrips = 2 if level < 10 else 3
            elif class_lower == "rogue" and "arcane trickster" in sub_low and level >= 3:
                expected_cantrips = 3 if level < 10 else 4

            if is_2024:
                ft_low = [
                    str((f.get("name") if isinstance(f, dict) else f) or "").strip().lower()
                    for f in (char_data.get("features_traits") or [])
                ]
                if class_lower == "cleric" and any(
                    "thaumaturge" in fn and "protector" not in fn for fn in ft_low
                ):
                    expected_cantrips += 1
                if class_lower == "druid" and any(
                    "warden" not in fn
                    and (
                        "primal order: magician" in fn
                        or fn == "magician"
                        or ("magician" in fn and ("primal" in fn or "druid" in fn))
                    )
                    for fn in ft_low
                ):
                    expected_cantrips += 1

            can_cast_at_lvl = bool(unlocked_tiers) or expected_cantrips > 0

            if not has_any_spells and can_cast_at_lvl:
                starter_src = _DEFAULT_STARTING_SPELLS_BY_CLASS.get(spell_cls_low, {})
                starter_spells = {k: list(v) for k, v in starter_src.items() if v}
                char_data["spells"] = starter_spells
                current_spells = starter_spells

            # If fallback or high-level caster lacks spells at newly unlocked tiers (or lacks cantrips),
            # fill deterministically from static rules without discarding existing picks.
            current_cantrip_count = (
                len(current_spells.get("cantrips") or []) if isinstance(current_spells, dict) else 0
            )
            if can_cast_at_lvl and (
                not has_any_spells
                or current_cantrip_count < expected_cantrips
                or not any(current_spells.get(f"level_{t}") for t in unlocked_tiers if t >= 2)
            ):
                spells_dict = (
                    dict(current_spells) if isinstance(current_spells, dict) else {"cantrips": []}
                )
                all_edition_spells = repo.get_all_spells(edition_str)
                known_lower = {
                    str(s.get("name") if isinstance(s, dict) else s).strip().lower()
                    for lst in spells_dict.values()
                    if isinstance(lst, list)
                    for s in lst
                }

                # Fill missing cantrips up to expected count
                cantrips_list = list(spells_dict.get("cantrips") or [])
                if len(cantrips_list) < expected_cantrips:
                    for sp in all_edition_spells:
                        if len(cantrips_list) >= expected_cantrips:
                            break
                        if sp.get("level", 0) != 0:
                            continue
                        sp_classes = [str(c).lower() for c in sp.get("classes", [])]
                        if not sp_classes or spell_cls_low in sp_classes:
                            sname = sp.get("name", "")
                            if sname and sname.lower() not in known_lower:
                                cantrips_list.append(sname)
                                known_lower.add(sname.lower())
                if cantrips_list:
                    spells_dict["cantrips"] = cantrips_list

                # Known-caster leveled spell caps (2014 PHB / 2024 PHB)
                _KNOWN_SPELLS_TABLES = {
                    "bard": [
                        0,
                        4,
                        5,
                        6,
                        7,
                        8,
                        9,
                        10,
                        11,
                        12,
                        14,
                        15,
                        15,
                        16,
                        18,
                        19,
                        19,
                        20,
                        22,
                        22,
                        22,
                    ],
                    "sorcerer": [
                        0,
                        2,
                        3,
                        4,
                        5,
                        6,
                        7,
                        8,
                        9,
                        10,
                        11,
                        12,
                        12,
                        13,
                        13,
                        14,
                        14,
                        15,
                        15,
                        15,
                        15,
                    ],
                    "warlock": [
                        0,
                        2,
                        3,
                        4,
                        5,
                        6,
                        7,
                        8,
                        9,
                        10,
                        10,
                        11,
                        11,
                        12,
                        12,
                        13,
                        13,
                        14,
                        14,
                        15,
                        15,
                    ],
                    "ranger": [0, 0, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11],
                }
                target_known = None
                if class_lower in _KNOWN_SPELLS_TABLES:
                    tbl = _KNOWN_SPELLS_TABLES[class_lower]
                    target_known = tbl[min(20, max(1, level))]
                    if class_lower == "bard" and "lore" in sub_low and level >= 6:
                        target_known += 2
                    if class_lower == "ranger" and is_2024 and level == 1:
                        target_known = 2

                def _current_leveled_count(sd: dict) -> int:
                    cap_tier = 5 if class_lower == "warlock" else 9
                    return sum(
                        len(sd.get(f"level_{t}") or [])
                        for t in range(1, cap_tier + 1)
                        if isinstance(sd.get(f"level_{t}"), list)
                    )

                # Fill up to 2 curated spells per unlocked tier that is currently empty (respecting target_known cap)
                for tier in sorted(set(unlocked_tiers)):
                    tier_key = f"level_{tier}"
                    if spells_dict.get(tier_key):
                        continue
                    is_arcanum = class_lower == "warlock" and tier >= 6
                    if target_known is not None and not is_arcanum:
                        remaining_known = target_known - _current_leveled_count(spells_dict)
                        if remaining_known <= 0:
                            continue
                        per_tier_cap = min(2, remaining_known)
                    else:
                        per_tier_cap = 1 if is_arcanum else 2
                    tier_picks: list[str] = []
                    for sp in all_edition_spells:
                        if sp.get("level", 0) != tier:
                            continue
                        sp_classes = [str(c).lower() for c in sp.get("classes", [])]
                        if not sp_classes or spell_cls_low in sp_classes:
                            sname = sp.get("name", "")
                            if sname and sname.lower() not in known_lower:
                                tier_picks.append(sname)
                                known_lower.add(sname.lower())
                                if len(tier_picks) >= per_tier_cap:
                                    break
                    if tier_picks:
                        spells_dict[tier_key] = tier_picks

                # If a Known Caster (Bard, Warlock, Ranger) is still short of target_known, top up across unlocked tiers
                if target_known is not None and _current_leveled_count(spells_dict) < target_known:
                    max_fill_tier = (
                        5 if class_lower == "warlock" else max(unlocked_tiers, default=1)
                    )
                    for tier in range(min(max_fill_tier, 5), 0, -1):
                        if _current_leveled_count(spells_dict) >= target_known:
                            break
                        if tier not in unlocked_tiers:
                            continue
                        tier_key = f"level_{tier}"
                        bucket = list(spells_dict.get(tier_key) or [])
                        for sp in all_edition_spells:
                            if _current_leveled_count(spells_dict) >= target_known:
                                break
                            if sp.get("level", 0) != tier:
                                continue
                            sp_classes = [str(c).lower() for c in sp.get("classes", [])]
                            if not sp_classes or spell_cls_low in sp_classes:
                                sname = sp.get("name", "")
                                if sname and sname.lower() not in known_lower:
                                    bucket.append(sname)
                                    known_lower.add(sname.lower())
                                    spells_dict[tier_key] = bucket

                # Trim excess starter spells if a Known Caster (e.g. Sorcerer) exceeded target_known
                if target_known is not None and _current_leveled_count(spells_dict) > target_known:
                    for tier in range(1, 10):
                        if _current_leveled_count(spells_dict) <= target_known:
                            break
                        tier_key = f"level_{tier}"
                        bucket = list(spells_dict.get(tier_key) or [])
                        while (
                            len(bucket) > 1 and _current_leveled_count(spells_dict) > target_known
                        ):
                            bucket.pop()
                            spells_dict[tier_key] = bucket

                char_data["spells"] = spells_dict
                from backend.services.stats_service import calculate_max_prepared_spells

                prep_cap = calculate_max_prepared_spells(
                    classes=(char_data.get("classes") or []),
                    char_class=char_data.get("char_class"),
                    subclass=char_data.get("subclass"),
                    level=level,
                    stats=char_data.get("stats") or {},
                    edition=edition_str,
                )
                prepared = [
                    s
                    for s in (char_data.get("prepared_spells") or [])
                    if s not in (spells_dict.get("cantrips") or [])
                ]
                seen_prep = {str(s).strip().lower() for s in prepared}
                # Seed leveled spells round-robin from highest tier down so L6-L8 spells are never starved
                tier_lists = [
                    spells_dict.get(f"level_{lvl}") or []
                    for lvl in range(9, 0, -1)
                    if isinstance(spells_dict.get(f"level_{lvl}"), list)
                    and spells_dict.get(f"level_{lvl}")
                ]
                leveled_seeded = len(prepared)
                if tier_lists:
                    max_len = max(len(tl) for tl in tier_lists)
                    for idx in range(max_len):
                        for tl in tier_lists:
                            if idx >= len(tl):
                                continue
                            s_name = tl[idx]
                            if prep_cap is not None and leveled_seeded >= prep_cap:
                                break
                            if str(s_name).strip().lower() not in seen_prep:
                                prepared.append(s_name)
                                seen_prep.add(str(s_name).strip().lower())
                                leveled_seeded += 1
                char_data["prepared_spells"] = prepared

    # Grant Domain/Oath/Circle/Patron/Specialist bonus spells AFTER base-class auto-spell seeding
    for cname, effective_sub, clvl in pending_subclass_bonus_spells:
        grant_subclass_bonus_spells(char_data, cname, effective_sub, clvl, edition_str, repo=repo)

    # 2024 base-class always-prepared spells + racial innate/lineage spells (mandatory grants)
    inject_unlocked_innate_and_base_always_spells(
        char_data,
        edition_str,
        repo=repo,
        is_forge=is_forge,
        chosen_spells=chosen_spells,
    )

    if auto_spells:
        from backend.services.stats_service import cap_prepared_leveled_spells

        cap_prepared_leveled_spells(char_data, edition_str, repo=repo)

    return char_data


def inject_unlocked_innate_and_base_always_spells(
    char_data: dict,
    edition: str,
    repo=None,
    *,
    is_forge: bool = False,
    chosen_spells: list | None = None,
) -> dict:
    """
    Deterministically populate unlocked 2024 base-class always-prepared spells (Hunter's Mark,
    Divine Smite, Find Steed, Contact Other Plane, Words of Creation) and unlocked racial
    `innate_spells` / `lineage_spells` (Tiefling, Elf, Gnome, etc.) into `spells` and
    `prepared_spells` on both character creation and level-up.
    """
    if repo is None:
        from backend.repositories.rules_repository import RulesRepository

        repo = RulesRepository()

    edition_str = str(
        edition
        or char_data.get("dnd_edition")
        or char_data.get("ruleset_version")
        or "2014 Edition"
    )
    is_2024 = "2024" in edition_str
    char_class = str(char_data.get("char_class") or "").strip()
    class_lower = char_class.lower()
    level = max(1, int(char_data.get("char_level") or 1))
    sp_dict = char_data.setdefault("spells", {})
    if not isinstance(sp_dict, dict):
        return char_data
    prep_list = char_data.setdefault("prepared_spells", [])
    if not isinstance(prep_list, list):
        prep_list = []
        char_data["prepared_spells"] = prep_list

    def _norm(val: object) -> str:
        return str(val or "").strip().lower().replace("\u2019", "'").replace("\u2018", "'")

    all_ed_spells = repo.get_all_spells(edition_str) or []
    other_ed = "2014 Edition" if is_2024 else "2024 Revision (5.5e)"
    sp_lookup: dict[str, tuple[str, int]] = {}
    for sp in repo.get_all_spells(other_ed) or []:
        if isinstance(sp, dict) and sp.get("name"):
            sp_lookup[_norm(sp["name"])] = (
                str(sp["name"]).strip(),
                int(sp.get("level", 0) or 0),
            )
    for sp in all_ed_spells:
        if isinstance(sp, dict) and sp.get("name"):
            sp_lookup[_norm(sp["name"])] = (
                str(sp["name"]).strip(),
                int(sp.get("level", 0) or 0),
            )

    known_low = {
        _norm(s.get("name") if isinstance(s, dict) else s)
        for lst in sp_dict.values()
        if isinstance(lst, list)
        for s in lst
    }
    prep_low = {_norm(s) for s in prep_list}

    def _grant_spell(sp_title: str, *, mark_prepared: bool = True) -> None:
        canon, tier = sp_lookup.get(_norm(sp_title), (sp_title, 1))
        key = "cantrips" if tier == 0 else f"level_{tier}"
        lst = sp_dict.setdefault(key, [])
        c_norm = _norm(canon)
        if c_norm not in known_low:
            lst.append(canon)
            known_low.add(c_norm)
        if mark_prepared and tier > 0 and c_norm not in prep_low:
            prep_list.append(canon)
            prep_low.add(c_norm)

    # 1. 2024 base-class always-prepared spells
    if is_2024:
        cls_entries = [
            (
                str((c if isinstance(c, dict) else {}).get("class_name") or "").strip().lower(),
                max(1, int((c if isinstance(c, dict) else {}).get("level") or 1)),
            )
            for c in (char_data.get("classes") or [])
            if isinstance(c, dict) and c.get("class_name")
        ]
        if not cls_entries and char_class:
            cls_entries = [(class_lower, level)]
        base_always_2024 = (
            ("ranger", 1, "Hunter's Mark"),
            ("paladin", 2, "Divine Smite"),
            ("paladin", 5, "Find Steed"),
            ("warlock", 9, "Contact Other Plane"),
            ("bard", 20, "Power Word Heal"),
            ("bard", 20, "Power Word Kill"),
        )
        for cname_low, clvl in cls_entries:
            for req_cls, req_lvl, sp_name in base_always_2024:
                if cname_low == req_cls and clvl >= req_lvl:
                    _grant_spell(sp_name, mark_prepared=True)

    # 2. Racial innate_spells (2014) and lineage_spells (2024 Tiefling, Elf, Gnome)
    race_name = str(char_data.get("race") or "").strip()
    race_data = repo.get_race_data(race_name, edition_str) if race_name else None
    if race_name and not (
        isinstance((race_data or {}).get("innate_spells"), dict)
        or isinstance((race_data or {}).get("lineage_spells"), dict)
    ):
        race_data = repo.get_race_data(race_name, "2014 Edition")

    def _apply_innate_block(block: dict) -> None:
        for req_str, sp_list in (block.get("by_level") or {}).items():
            try:
                req_l = int(req_str)
            except (TypeError, ValueError):
                continue
            if level >= req_l and isinstance(sp_list, list):
                for sp_title in sp_list:
                    _grant_spell(str(sp_title), mark_prepared=True)
        for k, val in block.items():
            if not isinstance(val, list):
                continue
            if str(k).isdigit():
                if level < int(k):
                    continue
            elif not (k == "always" or str(k).startswith("level_")):
                continue
            for sp_title in val:
                _grant_spell(str(sp_title), mark_prepared=True)

    if race_data and isinstance(race_data.get("innate_spells"), dict):
        innate = race_data["innate_spells"]
        _apply_innate_block(innate)
        if innate.get("cantrip_choice") and is_forge and chosen_spells is None:
            cantrip_bucket = sp_dict.setdefault("cantrips", [])
            if not cantrip_bucket:
                _grant_spell("Prestidigitation", mark_prepared=False)
            elif class_lower == "wizard":
                wiz_base_cantrips = 3 if level < 4 else (4 if level < 10 else 5)
                if len(cantrip_bucket) <= wiz_base_cantrips:
                    for cand_c in (
                        "Prestidigitation",
                        "Minor Illusion",
                        "Ray of Frost",
                        "Mage Hand",
                        "Light",
                    ):
                        if _norm(cand_c) not in known_low:
                            _grant_spell(cand_c, mark_prepared=False)
                            break

    lineage_map = (race_data or {}).get("lineage_spells")
    if isinstance(lineage_map, dict) and lineage_map:
        from backend.services.stats.core import resolve_species_lineage

        lineage_entries = {
            str(k).strip().lower(): blk
            for k, blk in lineage_map.items()
            if k != "_default" and isinstance(blk, dict)
        }
        canonical_map = {
            k: str(sorted((str(bk), str(bv)) for bk, bv in blk.items()))
            for k, blk in lineage_entries.items()
        }
        matched_key = resolve_species_lineage(
            race_name,
            char_data.get("features_traits") or [],
            list(lineage_entries.keys()),
            canonical_map=canonical_map,
        )
        matched_lineage = (
            lineage_entries.get(matched_key) if matched_key else lineage_map.get("_default")
        )
        if isinstance(matched_lineage, dict):
            _apply_innate_block(matched_lineage)

    return char_data


def autofix_character_build(char_data: dict, homebrew_content: list[dict] | None = None) -> dict:
    """Validates character build against edition rules deterministically, applies corrections, and resynchronizes mechanics."""
    from backend.services.stats_service import sync_character_stats
    from backend.services.validation_service import (
        build_armor_items_lookup,
        collect_build_suggestions,
        deterministic_validate_build,
    )

    # 1. Deterministic Validation & Corrections
    corrected_char, issues = deterministic_validate_build(char_data)

    # We create a dummy validation result to keep compatibility with any frontend code expecting it
    validation = {
        "is_valid": len(issues) == 0,
        "issues": issues,
        "suggestions": [],
        "corrections": {},
    }

    edition = corrected_char.get("dnd_edition", EDITION_2014)
    # Check if character contains 2024 indicators (masteries, origin feats, etc.)
    if (
        "2024" in str(edition)
        or corrected_char.get("weapon_masteries")
        or any("origin feat" in str(f).lower() for f in corrected_char.get("features_traits", []))
    ):
        edition = EDITION_2024
        corrected_char["dnd_edition"] = edition

    char_class = corrected_char.get("char_class", "")
    level = corrected_char.get("char_level", 1)

    # Edition 2024 Rule: Subclasses are gained exclusively at Level 3
    if "2024" in edition and level < 3:
        corrected_char["subclass"] = ""

    # Deterministically inject mandatory Class, Subclass, Species/Race, and Background traits
    corrected_char = inject_mandatory_character_grants(
        corrected_char, edition=edition, is_forge=False
    )

    # Re-sync derived stats using mechanics engine for the specific edition
    class_data = _get_rules_repo().get_class_progression(char_class, edition)
    synced_char = sync_character_stats(
        corrected_char, class_data, homebrew_content=homebrew_content
    )
    items_lookup = build_armor_items_lookup(homebrew_content) if homebrew_content else None
    for suggestion in collect_build_suggestions(synced_char, items_lookup=items_lookup):
        if suggestion not in validation["suggestions"]:
            validation["suggestions"].append(suggestion)

    try:
        validated = CharacterSchema.model_validate(synced_char, strict=False)
        return {"validation_result": validation, "character": validated.model_dump()}
    except Exception as e:
        logger.warning(f"Autofix validation failed: {e}")
        return {"validation_result": validation, "character": synced_char}


def parse_character_from_text(
    sheet_text: str, edition: str = EDITION_2014, homebrew_content: list[dict] | None = None
) -> dict:
    """
    Parses raw text extracted from a D&D Character Sheet PDF into the app's JSON structure.
    Uses a 2-step chained process for maximum precision.
    """
    bounded_text = (sheet_text or "")[:30000]
    fenced_text = f"<document>\n{bounded_text}\n</document>"

    if edition == EDITION_2014 and (
        "2024 player's handbook" in bounded_text.lower()
        or "weapon mastery" in bounded_text.lower()
        or "origin feat" in bounded_text.lower()
    ):
        edition = EDITION_2024

    logger.info(f"Starting Chained Character Parsing (Edition: {edition}, Step 1: Core Stats)...")

    # STEP 1: Core Statistics & Identity
    step1_prompt = PDF_PARSING_STEP1_PROMPT.format(
        edition=edition,
        sheet_text=fenced_text,
    )
    core_data = generate_ai_json(step1_prompt)
    if not isinstance(core_data, dict):
        logger.error("Step 1 of chained parsing failed.")
        return None

    logger.info(f"Step 1 Complete (Name: {core_data.get('char_name')}). Starting Step 2...")

    # STEP 2: Combat, Equipment, Spells & Lore
    step2_prompt = PDF_PARSING_STEP2_PROMPT.format(
        edition=edition,
        core_json=json.dumps(core_data),
        sheet_text=fenced_text,
    )
    combat_data = generate_ai_json(step2_prompt)
    if not isinstance(combat_data, dict):
        logger.warning(
            "Step 2 of chained parsing failed; weapons, equipment and spells will be empty."
        )
        combat_data = {}

    # Allowlist safe merge keys instead of raw dict spread
    allowed_fields = set(CharacterSchema.model_fields.keys()) - {
        "owner_id",
        "active_campaign",
        "char_id",
    }
    merged = {k: v for k, v in core_data.items() if k in allowed_fields}
    for k, v in combat_data.items():
        if k in allowed_fields:
            merged[k] = v
    final_raw = merged
    final_raw["dnd_edition"] = edition

    # Strip LLM-guessed derived math so deterministic rules calculations own them.
    # For imported PDFs, preserve hp_max ONLY when within legal D&D Hit Die bounds.
    from backend.services.progression_service import get_level_up_vitals
    from backend.services.stats_service import strip_derived_character_fields, sync_character_stats

    strip_derived_character_fields(final_raw, strip_hp=False, strip_weapon_bonuses=False)

    def _safe_int(val: Any, default: int) -> int:
        if isinstance(val, bool) or val is None:
            return default
        try:
            return int(float(val))
        except (TypeError, ValueError):
            return default

    parsed_level = max(1, min(20, _safe_int(final_raw.get("char_level"), 1)))
    final_raw["char_level"] = parsed_level
    raw_stats = final_raw.get("stats") if isinstance(final_raw.get("stats"), dict) else {}
    stat_keys = ("STR", "DEX", "CON", "INT", "WIS", "CHA")
    parsed_stats = {k: max(1, min(30, _safe_int(raw_stats.get(k), 10))) for k in stat_keys}
    final_raw["stats"] = parsed_stats
    parsed_con = parsed_stats["CON"]

    raw_classes = final_raw.get("classes")
    valid_classes = (
        [c for c in raw_classes if isinstance(c, dict) and c.get("class_name")]
        if isinstance(raw_classes, list)
        else []
    )
    baked_feat_hp = 0
    if valid_classes:
        min_legal_hp = 0
        max_legal_hp = 0
        total_cls_levels = 0
        for cls_entry in valid_classes:
            cls_name = str(cls_entry.get("class_name") or "Fighter")
            cls_lvl = max(1, min(20, _safe_int(cls_entry.get("level"), 1)))
            cls_sub = cls_entry.get("subclass") or final_raw.get("subclass")
            cls_vitals = get_level_up_vitals(
                char_class=cls_name,
                current_level=cls_lvl,
                con_score=parsed_con,
                edition=edition,
                features=final_raw.get("features_traits", []),
                subclass=cls_sub,
                race=final_raw.get("race"),
            )
            min_legal_hp += cls_lvl * max(
                1, 1 + cls_vitals["con_mod"] + cls_vitals["hp_bonus_per_level"]
            )
            max_legal_hp += cls_lvl * cls_vitals["max_hp_gain"]
            baked_feat_hp += cls_lvl * cls_vitals["hp_bonus_per_level"]
            total_cls_levels += cls_lvl
        if total_cls_levels > 0:
            parsed_level = total_cls_levels
    else:
        parsed_vitals = get_level_up_vitals(
            char_class=str(final_raw.get("char_class") or "Fighter"),
            current_level=parsed_level,
            con_score=parsed_con,
            edition=edition,
            features=final_raw.get("features_traits", []),
            subclass=final_raw.get("subclass"),
            race=final_raw.get("race"),
        )
        min_legal_hp = parsed_level * max(
            1, 1 + parsed_vitals["con_mod"] + parsed_vitals["hp_bonus_per_level"]
        )
        max_legal_hp = parsed_level * parsed_vitals["max_hp_gain"]
        baked_feat_hp += parsed_level * parsed_vitals["hp_bonus_per_level"]

    from backend.services.validation_service import calculate_feature_flat_hp_bonus

    flat_feat_hp = calculate_feature_flat_hp_bonus(
        final_raw.get("features_traits", []),
        edition=edition,
        homebrew_content=homebrew_content,
    )
    min_legal_hp += flat_feat_hp
    max_legal_hp += flat_feat_hp
    baked_feat_hp += flat_feat_hp

    raw_hp = final_raw.get("hp_max")
    hp_max_rejected = False
    if raw_hp is not None:
        try:
            hp_int = int(raw_hp)
            if hp_int < min_legal_hp or hp_int > max_legal_hp:
                final_raw.pop("hp_max", None)
                hp_max_rejected = True
            elif baked_feat_hp > 0:
                # Preserve feat HP already included on imported PDF so sync doesn't double-add it
                final_raw["feat_hp_bonus"] = baked_feat_hp
        except (TypeError, ValueError):
            final_raw.pop("hp_max", None)
            hp_max_rejected = True

    class_data = _get_rules_repo().get_class_progression(final_raw.get("char_class", ""), edition)
    final_raw = sync_character_stats(final_raw, class_data, homebrew_content=homebrew_content)
    synced_hp_max = int(final_raw.get("hp_max") or 10)
    if hp_max_rejected or final_raw.get("hp_current") is None:
        final_raw["hp_current"] = synced_hp_max
    else:
        raw_cur = final_raw.get("hp_current")
        try:
            cur_int = int(raw_cur)
            final_raw["hp_current"] = max(0, min(synced_hp_max, cur_int))
        except (TypeError, ValueError):
            final_raw["hp_current"] = synced_hp_max

    try:
        # Validate against schema to ensure data integrity
        validated = CharacterSchema(**final_raw)
        logger.info("Chained parsing successfully completed and validated.")
        return validated.model_dump()
    except Exception as e:
        logger.warning(
            f"Parsed data failed validation: {e}. Falling back to clean schema representation."
        )
        # Attempt to construct a safe fallback dictionary
        fallback_data = {
            "char_name": str(final_raw.get("char_name") or "New Hero"),
            "char_class": str(final_raw.get("char_class") or "Paladin"),
            "race": str(final_raw.get("race") or "Human"),
            "background": str(final_raw.get("background") or "Acolyte"),
        }
        # Copy basic scalar/identifying fields safely
        basic_fields = [
            "char_id",
            "gender",
            "char_level",
            "subclass",
            "alignment",
            "backstory",
            "armor_class",
            "hp_max",
            "speed",
            "proficiency_bonus",
            "personality_traits",
            "ideals",
            "bonds",
            "flaws",
            "languages",
            "tool_proficiencies",
            "dnd_edition",
        ]
        for key in basic_fields:
            if key in final_raw:
                fallback_data[key] = final_raw[key]

        try:
            fallback_data = sync_character_stats(fallback_data)
            if fallback_data.get("hp_current") is None:
                fallback_data["hp_current"] = fallback_data.get("hp_max", 10)
            validated = CharacterSchema.model_validate(fallback_data, strict=False)
            return validated.model_dump()
        except Exception as fallback_err:
            logger.error(
                f"Fallback validation failed: {fallback_err}. Returning default character."
            )

            default_char = get_default_character()
            # Overlay simple fields
            for k in [
                "char_name",
                "char_class",
                "subclass",
                "char_level",
                "race",
                "background",
            ]:
                if final_raw.get(k):
                    default_char[k] = final_raw[k]
            default_char["dnd_edition"] = edition
            default_char = sync_character_stats(default_char)
            default_char["hp_current"] = default_char.get("hp_max", 10)
            return default_char
