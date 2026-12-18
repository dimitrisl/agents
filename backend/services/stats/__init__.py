"""Modular character statistics & rules-sync package (Issue #280 PR 2)."""

from backend.services.stats import (
    ac_hp,
    core,
    skills_saves,
    spellcasting,
    sync,
    sync_checks_combat,
    sync_context,
    sync_items_defenses_hp,
    sync_normalization,
    sync_spellcasting,
    sync_traits_delegates,
    weapons,
)

__all__ = [
    "ac_hp",
    "core",
    "skills_saves",
    "spellcasting",
    "sync",
    "sync_checks_combat",
    "sync_context",
    "sync_items_defenses_hp",
    "sync_normalization",
    "sync_spellcasting",
    "sync_traits_delegates",
    "weapons",
]
