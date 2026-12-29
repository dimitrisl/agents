"""Core D&D stat helpers, DM control parsing, homebrew merging, and item lookup."""

import functools
import logging
import math
import re
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger("DnDAssistant.StatsService")


_ITEM_TYPES = ("item", "armor", "shield", "weapon")


def _parse_dm_controls(char_data: Dict[str, Any]) -> Tuple[bool, bool, Dict[str, Any]]:
    """Extracts exhaustion_bypass, magic_items_suppressed, and validated DM modifiers."""
    from pydantic import ValidationError

    from backend.core.schemas import DmModifiersSchema

    bypass = bool(char_data.get("exhaustion_bypass", False))
    suppress_magic = bool(char_data.get("magic_items_suppressed", False))
    raw_mods = char_data.get("dm_modifiers")
    try:
        mods = DmModifiersSchema.model_validate(raw_mods or {}).model_dump()
    except (ValidationError, TypeError, ValueError):
        mods = DmModifiersSchema().model_dump()
    return bypass, suppress_magic, mods


def _merge_homebrew_items(
    base_items: List[Dict[str, Any]], homebrew_content: List[Dict[str, Any]] | None
) -> List[Dict[str, Any]]:
    """Merge homebrew items/armor/shields/weapons into the static item list."""
    if not homebrew_content:
        return base_items
    return base_items + [i for i in homebrew_content if i.get("homebrew_type") in _ITEM_TYPES]


def _merge_homebrew_weapons(
    base_weapons: List[Dict[str, Any]], homebrew_content: List[Dict[str, Any]] | None
) -> List[Dict[str, Any]]:
    """Merge homebrew weapons into the static weapon list."""
    if not homebrew_content:
        return base_weapons
    return base_weapons + [w for w in homebrew_content if w.get("homebrew_type") == "weapon"]


@functools.lru_cache(maxsize=128)
def get_modifier(score: int) -> int:
    """Calculates the D&D ability modifier from a score."""
    return math.floor((score - 10) / 2)


def normalize_feature_key(name: Any) -> str:
    """Normalize a feature/trait name so hyphen/case/punctuation variants deduplicate cleanly."""
    return re.sub(r"[^a-z0-9]+", " ", str(name or "").lower()).strip()


_SCALING_TIER_PAREN_RE = re.compile(
    r"\s*\(\s*(?:"
    r"(\d+)\s*(?:uses?|/rest|/short\s+rest|/long\s+rest|die|dice|types?|enemies|terrain\s+types?)"
    r"|(two|three|four)\s+uses?"
    r"|cr\s*(\d+(?:/\d+)?)(?:\s+or\s+below)?(?:\s*,\s*[^)]*)?"
    r"|1?d(\d+)"
    r"|(\d+)"
    r")\s*\)\s*$",
    re.IGNORECASE,
)

_WORD_NUM_MAP = {"two": 2.0, "three": 3.0, "four": 4.0}

GENERIC_CHOICE_PARENT_KEYS: frozenset[str] = frozenset(
    {
        "fighting style",
        "divine order",
        "primal order",
        "pact boon",
        "blessed strikes",
        "elemental fury",
    }
)

SUBCLASS_QUALIFIED_PARENT_KEYS: frozenset[str] = frozenset(
    {
        "divine strike",
        "improved critical",
        "channel divinity",
    }
)


def feature_scaling_base_key(name: Any) -> str:
    """Normalize a feature name stripping trailing scaling-tier counts like '(1 use)', '(2)', '(CR 1/2)'."""
    stripped = _SCALING_TIER_PAREN_RE.sub("", str(name or "")).strip()
    return normalize_feature_key(stripped)


def feature_scaling_tier_rank(name: Any) -> float:
    """Return numeric tier rank for trailing scaling counts (0.0 if bare, higher supersedes lower)."""
    m = _SCALING_TIER_PAREN_RE.search(str(name or ""))
    if not m:
        return 0.0
    if m.group(1):
        return float(int(m.group(1)))
    if m.group(2):
        return _WORD_NUM_MAP.get(m.group(2).lower(), 1.0)
    if m.group(3):
        raw_cr = m.group(3)
        if "/" in raw_cr:
            num, den = raw_cr.split("/", 1)
            return float(num) / max(1.0, float(den))
        return float(raw_cr)
    if m.group(4):
        return float(int(m.group(4)))
    if m.group(5):
        return float(int(m.group(5)))
    return 1.0


def split_combined_feature_keys(name: Any) -> list[str]:
    """Split combined subclass feature titles like 'Arcane Archer Lore & Arcane Shot' into normalized parts."""
    raw = str(name or "").strip()
    if "&" not in raw:
        return []
    # Strip trailing subclass qualifier like '(Warrior of the Elements)' before splitting
    cleaned = re.sub(r"\s*\([^)]*\)\s*$", "", raw).strip()
    parts = [normalize_feature_key(p) for p in re.split(r"\s*&\s*|\s*,\s*", cleaned)]
    parts = [p for p in parts if len(p) >= 4]
    return parts if len(parts) >= 2 else []


@functools.lru_cache(maxsize=2)
def _get_known_cantrips_for_edition(edition: str) -> set:
    from backend.repositories.rules_repository import RulesRepository

    repo = RulesRepository()
    spells = repo.get_all_spells(edition)
    return frozenset(
        s.get("name", "").strip().lower()
        for s in spells
        if str(s.get("level", "")).lower() in ["0", "cantrip"]
    )


def calculate_proficiency_bonus(level: int, class_data: Dict[str, Any] = None) -> int:
    """Calculates proficiency bonus."""
    if class_data:
        progression = class_data.get("progression", {})
        level_data = progression.get(str(level), {})
        if "proficiency_bonus" in level_data:
            return level_data["proficiency_bonus"]
    return math.ceil(level / 4) + 1


_DERIVED_CHARACTER_KEYS = (
    "armor_class",
    "ac_breakdown",
    "proficiency_bonus",
    "skills",
    "saving_throw_values",
    "spell_save_dc",
    "spell_attack_bonus",
    "spell_slots",
    "always_prepared_spells",
    "max_prepared_spells",
    "hit_dice",
    "initiative_modifier",
    "initiative_bonus",
    "initiative_advantage",
    "athletics_advantage",
    "speed",
    "base_speed",
    "heavy_armor_speed_penalty",
    "passive_perception",
    "global_attack_bonus",
    "global_damage_bonus",
    "equip_stat_bonuses",
    "equip_hp_bonus",
    "feat_hp_bonus",
    "con_mod_applied",
    "base_hp_max",
    "pre_dm_hp_max",
    "class_resources",
    "base_stats",
    "total_weight_lb",
    "carrying_capacity_lb",
    "encumbrance_status",
    "weight_breakdown",
)


def strip_derived_character_fields(
    char_data: Dict[str, Any],
    *,
    strip_hp: bool = True,
    strip_weapon_bonuses: bool = True,
) -> Dict[str, Any]:
    """Remove derived/computed fields so deterministic rules math always owns them."""
    if not isinstance(char_data, dict):
        return char_data

    for key in _DERIVED_CHARACTER_KEYS:
        char_data.pop(key, None)

    if isinstance(char_data.get("equipment"), list):
        for eq in char_data["equipment"]:
            if isinstance(eq, dict):
                eq.pop("resolved_weight_lb", None)

    if strip_hp:
        char_data.pop("hp_max", None)
        char_data.pop("hp_current", None)

    if strip_weapon_bonuses and isinstance(char_data.get("weapons"), list):
        cleaned_weapons = []
        for w in char_data["weapons"]:
            if isinstance(w, dict):
                w_copy = dict(w)
                for w_key in (
                    "attack_bonus",
                    "damage_bonus",
                    "damage",
                    "is_custom",
                    "resolved_weight_lb",
                ):
                    w_copy.pop(w_key, None)
                cleaned_weapons.append(w_copy)
            else:
                cleaned_weapons.append(w)
        char_data["weapons"] = cleaned_weapons

    return char_data


def restore_base_hp_max(
    existing_hp: Optional[int],
    stored_base_hp_max: Optional[int],
    stored_pre_dm_hp_max: Optional[int] = None,
) -> Tuple[Optional[int], bool]:
    """
    Restore pre-DM / pre-halving `hp_max` from dedicated `pre_dm_hp_max` or `base_hp_max`.
    Returns `(effective_hp, restored_from_pre_dm_clamp)` where the boolean indicates
    that `effective_hp` already excludes negative DM modifiers (`dm_hp_bonus_applied`).
    """
    if stored_pre_dm_hp_max and int(stored_pre_dm_hp_max) > 0:
        if existing_hp == 1:
            return int(stored_pre_dm_hp_max), True
    if not stored_base_hp_max:
        return existing_hp, False
    stored_int = int(stored_base_hp_max)
    if stored_int > 0 and existing_hp == max(1, stored_int // 2):
        return stored_int, False
    return existing_hp, False


def _parse_item_name(raw_name: str) -> Tuple[str, int]:
    """Normalises an equipment name for catalog lookup and reads its magic bonus.

    "Studded Leather Armor +1 (13 + Dex)" -> ("studded leather", 1)
    "Half Plate Armor (+1 Infused: Enhanced Defense)" -> ("half plate", 1)
    "Infused Splint Armor" -> ("splint", 0)
    "Wand of the War Mage (+2)" -> ("wand of the war mage", 2)
    "Shield +2" -> ("shield", 2); "Leather Armor" -> ("leather", 0)
    Notes containing stat abbreviations like "(+2 DEX)" are ignored.
    """
    text = (raw_name or "").lower()
    # Promote bare bonus parentheticals like "(+2)" or infusion bonuses like "(+1 infused: ...)"
    # while keeping ability notes like "(+2 dex)" ignored.
    text = re.sub(r"\(\s*\+\s*([1-3])\s*(?:infused[^)]*)?\)", r" +\1 ", text)
    name = re.sub(r"\([^)]*\)", " ", text)
    magic = re.search(r"\+\s*([1-3])\b", name)
    name = re.sub(r"\+\s*\d+", " ", name)
    name = re.sub(r"[(),]", " ", name)
    name = re.sub(r"\b(?:armou?r|infused)\b", " ", name)
    return re.sub(r"\s+", " ", name).strip(), int(magic.group(1)) if magic else 0


def _find_catalog_item(raw_name: str, all_items: List[Dict[str, Any]]) -> Dict[str, Any] | None:
    """Exact name first, then (normalised, magic_num), then normalised base name."""
    lowered = (raw_name or "").strip().lower()
    if not lowered:
        return None
    exact = next(
        (i for i in all_items if str(i.get("name") or "").strip().lower() == lowered), None
    )
    if exact:
        return exact
    normalised, magic_num = _parse_item_name(raw_name)
    if magic_num > 0:
        tier_match = next(
            (
                i
                for i in all_items
                if _parse_item_name(i.get("name", "")) == (normalised, magic_num)
            ),
            None,
        )
        if tier_match:
            return tier_match
    if not normalised:
        return None
    return next(
        (i for i in all_items if _parse_item_name(i.get("name", ""))[0] == normalised), None
    )


def _is_shield_item(raw_name: str, item_data: Optional[Dict[str, Any]] = None) -> bool:
    """Accurately identifies if an equipment item is an actual shield.
    Prevents false-positives on wondrous items like 'Brooch of Shielding'.
    """
    if item_data:
        itype = (item_data.get("type") or "").strip().lower()
        if itype == "shield":
            return True
        if itype and itype != "shield":
            return False

    name = (raw_name or "").strip().lower()
    if not name:
        return False

    # Exclude non-shield accessories, rings, wondrous items, spells, and scrolls
    if any(
        term in name
        for term in (
            "brooch",
            "amulet",
            "ring",
            "scroll",
            "potion",
            "cloak",
            "wand",
            "staff",
            "bracers",
            "robe",
        )
    ):
        return False

    if name in ("shield", "wooden shield", "steel shield", "buckler", "tower shield"):
        return True
    if re.match(r"^shield(\s*,\s*|\s+)\+[1-3]$", name):
        return True
    norm_name, _ = _parse_item_name(raw_name)
    if norm_name in ("shield", "wooden shield", "steel shield", "buckler", "tower shield"):
        return True
    return False


_LINEAGE_TRAIT_KEYWORDS: tuple[str, ...] = (
    "fiendish legacy",
    "elven lineage",
    "gnomish lineage",
    "draconic ancestry",
)
_NON_RACE_TRAIT_SOURCES: frozenset[str] = frozenset(
    {"class", "subclass", "feat", "background", "spell", "item"}
)


def resolve_species_lineage(
    race_name: Any,
    features_traits: Any,
    candidates: List[str] | Tuple[str, ...],
    *,
    canonical_map: Optional[Dict[str, str]] = None,
) -> Optional[str]:
    """Deterministically resolve a species sub-lineage (Tiefling/Elf/Gnome) in strict precedence order.

    1. Explicit `race_name` string (e.g. "Abyssal Tiefling", "Wood Elf", "Forest Gnome").
    2. Species/lineage feature **name** (ignoring class/subclass/feat/background/spell/item entries).
    3. Unambiguous species/lineage feature **description** (ignoring choice tables and language prose).

    `canonical_map` optionally maps synonymous keys (e.g. "drow" and "dark elf") to a shared
    canonical key so naming both in one feature does not count as ambiguous.
    """
    ordered = sorted(
        {str(c).strip().lower() for c in candidates if str(c).strip()},
        key=len,
        reverse=True,
    )
    if not ordered:
        return None
    patterns = [
        (key, re.compile(rf"(?<![a-z0-9]){re.escape(key)}(?![a-z0-9])", re.IGNORECASE))
        for key in ordered
    ]

    def _detect_unique(text: str) -> Optional[str]:
        if not text:
            return None
        matched_keys = [key for key, rx in patterns if rx.search(text)]
        if not matched_keys:
            return None
        canon_hits = {(canonical_map.get(k, k) if canonical_map else k) for k in matched_keys}
        return matched_keys[0] if len(canon_hits) == 1 else None

    race_low = str(race_name or "").strip().lower()
    found = _detect_unique(race_low)
    if found is not None:
        return found

    ft_entries = features_traits if isinstance(features_traits, list) else []

    def _is_lineage_entry(fn: str, src: str) -> bool:
        if any(tok in fn for tok in _LINEAGE_TRAIT_KEYWORDS):
            return True
        if src == "race":
            return True
        if src and src in _NON_RACE_TRAIT_SOURCES:
            return False
        return "lineage" in fn or "legacy" in fn or "ancestry" in fn

    for entry in ft_entries:
        if isinstance(entry, dict):
            fn = str(entry.get("name") or "").strip().lower()
            src = str(entry.get("source") or "").strip().lower()
        else:
            fn = str(entry or "").split(":", 1)[0].strip().lower()
            src = ""
        if not fn or not _is_lineage_entry(fn, src):
            continue
        found = _detect_unique(fn)
        if found is not None:
            return found

    for entry in ft_entries:
        if isinstance(entry, dict):
            fn = str(entry.get("name") or "").strip().lower()
            fd = str(entry.get("description") or "").strip().lower()
            src = str(entry.get("source") or "").strip().lower()
        else:
            raw = str(entry or "")
            fn = raw.split(":", 1)[0].strip().lower()
            fd = raw.split(":", 1)[1].strip().lower() if ":" in raw else ""
            src = ""
        if not fd or not _is_lineage_entry(fn, src):
            continue
        if (
            "language" in fn
            or "choose " in fd
            or "language" in fd
            or "you speak" in fd
            or "can speak" in fd
            or "speak abyssal" in fd
            or "speak infernal" in fd
            or "speak celestial" in fd
        ):
            continue
        found = _detect_unique(fd)
        if found is not None:
            return found

    return None
