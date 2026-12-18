"""Typed inter-phase state container for `sync_character_stats()`."""

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional


@dataclass
class SyncContext:
    """Explicit state handoff across the 5 phases of `sync_character_stats()`."""

    # Inputs (initialized by sync.py)
    char_data: Dict[str, Any]
    repo: Any
    class_data: Optional[Dict[str, Any]] = None
    weapon_deltas: Optional[Dict[str, Any]] = None
    homebrew_content: Optional[List[Dict[str, Any]]] = None

    # Produced by Phase A (`sync_normalization.py`)
    exhaustion_bypass: bool = False
    magic_items_suppressed: bool = False
    dm_mods: Dict[str, Any] = field(default_factory=dict)
    is_initial_sync: bool = False
    base_stats: Dict[str, int] = field(default_factory=dict)
    stats: Dict[str, int] = field(default_factory=dict)  # aliases char_data["stats"]
    classes: List[Dict[str, Any]] = field(default_factory=list)
    level: int = 1
    edition: str = "2014 Edition"
    is_2024: bool = False
    char_class: str = "Fighter"
    subclass: Optional[str] = None
    prof_bonus: int = 2
    max_attuned: int = 3

    # Produced by Phase B (`sync_items_defenses_hp.py`)
    all_items: List[Dict[str, Any]] = field(default_factory=list)
    dex_score: int = 10
    wis_score: int = 10
    features: List[Any] = field(default_factory=list)
    is_2024_sheet: bool = False
    monk_level: int = 0
    has_equipped_armor: bool = False
    has_equipped_shield: bool = False
    effective_exh: int = 0
    exhaustion_penalty: int = 0
    equip_check_bonus: int = 0
    equip_save_bonus: int = 0
    equip_save_bonuses: Dict[str, int] = field(default_factory=dict)
    equip_bow_dmg_bonus: int = 0
    equip_spell_atk_bonus: int = 0
    equip_spell_dc_bonus: int = 0
    dm_atk_bonus: int = 0
    dm_check_bonus: int = 0
    dm_save_bonus: int = 0
    dm_passive_bonus: int = 0
    dm_spell_dc_bonus: int = 0
