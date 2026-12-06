"""Orchestrator for `sync_character_stats()` across Phases A–E."""

import copy
from typing import Any, Dict, List

from backend.services.stats.sync_checks_combat import run_checks_combat_phase
from backend.services.stats.sync_context import SyncContext
from backend.services.stats.sync_items_defenses_hp import run_items_defenses_hp_phase
from backend.services.stats.sync_normalization import run_normalization_phase
from backend.services.stats.sync_spellcasting import run_spellcasting_phase
from backend.services.stats.sync_traits_delegates import run_traits_delegates_phase


def sync_character_stats(
    char_data: Dict[str, Any],
    class_data: Dict[str, Any] = None,
    weapon_deltas: Dict[str, Any] = None,
    homebrew_content: List[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Synchronizes all derived character stats."""
    from backend.repositories.rules_repository import RulesRepository

    ctx = SyncContext(
        char_data=copy.deepcopy(char_data),
        repo=RulesRepository(),
        class_data=class_data,
        weapon_deltas=weapon_deltas,
        homebrew_content=homebrew_content,
    )
    run_normalization_phase(ctx)
    run_items_defenses_hp_phase(ctx)
    run_checks_combat_phase(ctx)
    run_spellcasting_phase(ctx)
    run_traits_delegates_phase(ctx)
    return ctx.char_data
