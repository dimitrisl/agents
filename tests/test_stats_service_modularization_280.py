"""Regression tests for Issue #280 PR 2 (`backend/services/stats_service.py` modularization)."""

import inspect
import pathlib
import subprocess
import sys

import pytest

from backend.core.constants import EDITION_2014, EDITION_2024
from backend.services import stats_service
from backend.services.stats import (
    ac_hp,
    core,
    skills_saves,
    spellcasting,
    sync,
    weapons,
)


def test_stats_facade_reexports_match_canonical_symbols():
    """All symbols in `stats_service.__all__` must stay exported and match canonical modules."""
    expected_pairs = [
        ("_ITEM_TYPES", core._ITEM_TYPES),
        ("_DERIVED_CHARACTER_KEYS", core._DERIVED_CHARACTER_KEYS),
        ("logger", core.logger),
        ("_parse_dm_controls", core._parse_dm_controls),
        ("_merge_homebrew_items", core._merge_homebrew_items),
        ("_merge_homebrew_weapons", core._merge_homebrew_weapons),
        ("get_modifier", core.get_modifier),
        ("normalize_feature_key", core.normalize_feature_key),
        ("_get_known_cantrips_for_edition", core._get_known_cantrips_for_edition),
        ("calculate_proficiency_bonus", core.calculate_proficiency_bonus),
        ("strip_derived_character_fields", core.strip_derived_character_fields),
        ("restore_base_hp_max", core.restore_base_hp_max),
        ("_parse_item_name", core._parse_item_name),
        ("_find_catalog_item", core._find_catalog_item),
        ("_is_shield_item", core._is_shield_item),
        ("calculate_hp", ac_hp.calculate_hp),
        ("calculate_ac", ac_hp.calculate_ac),
        ("calculate_passive_perception", skills_saves.calculate_passive_perception),
        ("has_jack_of_all_trades", skills_saves.has_jack_of_all_trades),
        ("has_remarkable_athlete", skills_saves.has_remarkable_athlete),
        ("calculate_skills", skills_saves.calculate_skills),
        ("calculate_saving_throws", skills_saves.calculate_saving_throws),
        ("get_base_weapon", weapons.get_base_weapon),
        ("apply_character_weapon_modifiers", weapons.apply_character_weapon_modifiers),
        ("calculate_weapon_stats", weapons.calculate_weapon_stats),
        ("calculate_spell_stats", spellcasting.calculate_spell_stats),
        ("_WARLOCK_PACT_SLOTS", spellcasting._WARLOCK_PACT_SLOTS),
        ("calculate_max_spell_slots", spellcasting.calculate_max_spell_slots),
        ("_2024_PREPARED_TABLES", spellcasting._2024_PREPARED_TABLES),
        ("_extract_spell_name", spellcasting._extract_spell_name),
        ("_norm_spell_key", spellcasting._norm_spell_key),
        ("calculate_max_prepared_spells", spellcasting.calculate_max_prepared_spells),
        ("collect_always_prepared_spells", spellcasting.collect_always_prepared_spells),
        ("cap_prepared_leveled_spells", spellcasting.cap_prepared_leveled_spells),
        (
            "hydrate_character_spellcasting_and_resources",
            spellcasting.hydrate_character_spellcasting_and_resources,
        ),
        ("sync_character_stats", sync.sync_character_stats),
    ]
    assert set(stats_service.__all__) == {name for name, _ in expected_pairs}
    for name, canonical_obj in expected_pairs:
        assert getattr(stats_service, name) is canonical_obj


def test_stats_signatures_lru_caches_and_logger_preserved():
    """Preserve `sync_character_stats` 4-arg signature, `@lru_cache`, and logger name."""
    sig = inspect.signature(stats_service.sync_character_stats)
    assert list(sig.parameters.keys()) == [
        "char_data",
        "class_data",
        "weapon_deltas",
        "homebrew_content",
    ]
    assert sig.parameters["class_data"].default is None
    assert sig.parameters["weapon_deltas"].default is None
    assert sig.parameters["homebrew_content"].default is None

    assert hasattr(stats_service.get_modifier, "cache_info")
    assert stats_service.get_modifier.cache_info().maxsize == 128
    assert hasattr(stats_service._get_known_cantrips_for_edition, "cache_info")
    assert stats_service._get_known_cantrips_for_edition.cache_info().maxsize == 2
    assert stats_service.logger.name == "DnDAssistant.StatsService"


def test_stats_submodules_import_standalone_without_cycles():
    """Each submodule under `backend/services/stats` must import cleanly standalone."""
    root = pathlib.Path(__file__).resolve().parent.parent / "backend" / "services" / "stats"
    module_names = [
        f"backend.services.stats.{p.stem}"
        for p in sorted(root.glob("*.py"))
        if p.stem != "__init__"
    ]
    script = "; ".join(f"import {mod}" for mod in module_names)
    proc = subprocess.run(
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr


def test_stats_service_modules_respect_line_ceiling():
    """Facade and every module under `backend/services/stats/` must stay <= 800 lines."""
    root = pathlib.Path(__file__).resolve().parent.parent / "backend" / "services"
    targets = [root / "stats_service.py", *sorted((root / "stats").glob("*.py"))]
    assert len(targets) == 14
    for file_path in targets:
        line_count = len(file_path.read_text(encoding="utf-8").splitlines())
        assert line_count <= 800, f"{file_path.name} exceeded 800 lines ({line_count})"


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
def test_sync_character_stats_five_phases_2014_and_2024_parity(edition):
    """End-to-end 5-phase sync exercises items, AC/HP, saves, Pact Magic, Athas, and Exhaustion."""
    base_hero = {
        "char_id": "pal_war_test",
        "char_name": "Kael",
        "race": "High Elf",
        "dnd_edition": edition,
        "ruleset_version": edition,
        "base_stats": {"STR": 14, "DEX": 12, "CON": 14, "INT": 10, "WIS": 12, "CHA": 16},
        "stats": {"STR": 14, "DEX": 12, "CON": 14, "INT": 10, "WIS": 12, "CHA": 16},
        "classes": [
            {"class_name": "Paladin", "level": 6, "subclass": "Oath of Devotion"},
            {"class_name": "Warlock", "level": 2, "subclass": "The Fiend"},
        ],
        "equipment": [
            {"name": "Chain Mail", "type": "Armor", "equipped": True},
            {
                "name": "Belt of Hill Giant Strength",
                "type": "Item",
                "equipped": True,
                "attuned": True,
            },
        ],
        "weapons": [{"name": "Longsword", "equipped": True}],
        "spells": {"cantrips": ["Eldritch Blast"], "level_1": ["Bless", "Hex"]},
        "dm_modifiers": {"ac_bonus": 1, "saving_throws_bonus": 1, "spell_save_dc_bonus": 1},
        "exhaustion_level": 2,
    }

    synced = stats_service.sync_character_stats(
        base_hero,
        weapon_deltas={"added_rows": [{"name": "Dagger", "damage_dice": "1d4"}]},
    )
    # Phase A & B: Belt sets STR 21, Paladin + Chain Mail (+1 DM AC), base_speed intact
    assert synced["stats"]["STR"] == 21
    assert synced["armor_class"] == 17  # Chain Mail 16 + DM +1
    assert synced["proficiency_bonus"] == 3  # Level 8 PB
    # Phase C: Paladin L6 Aura of Protection (+3 CHA) + DM +1 save bonus + weapon_deltas
    # CON save = +2 CON + 3 Aura + 1 DM (+ 0 or -4 if 2024 exhaustion)
    exh_pen = 4 if edition == EDITION_2024 else 0
    assert synced["saving_throw_values"]["CON"] == 2 + 3 + 1 - exh_pen
    assert synced["weapons"][0]["attack_bonus"] == f"+{3 + 5 - exh_pen}"
    assert any(w.get("name") == "Dagger" for w in synced["weapons"])

    # Phase D: Multiclass Paladin/Warlock Pact Magic metadata preserved
    assert synced["spell_slots"]["pact"]["max"] == 2
    assert synced["spell_slots"]["level_1"]["pact_max"] == 2
    assert synced["spell_save_dc"] == 8 + 3 + 3 + 1
    assert synced["spell_attack_bonus"] == f"+{3 + 3 - exh_pen}"

    # Phase B & E: Athas suppresses Belt of Hill Giant Strength -> STR reverts to base 14
    suppressed = stats_service.sync_character_stats(
        {**synced, "magic_items_suppressed": True, "exhaustion_level": 6}
    )
    assert suppressed["stats"]["STR"] == 14
    assert suppressed["hp_current"] == 0
    assert suppressed["speed"] == 0
