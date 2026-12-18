"""Regression tests for Issue #280 PR 3 (`backend/services/forge_service.py` modularization)."""

import inspect
import pathlib
import subprocess
import sys
from unittest.mock import patch

import pytest

from backend.core.constants import EDITION_2014, EDITION_2024
from backend.services import forge_service
from backend.services.forge import (
    ai_forge,
    choices,
    core,
    level_up_analysis,
    manual_forge,
    recommendations,
    spell_swaps,
    subclasses,
)


def test_forge_facade_reexports_match_canonical_symbols():
    """All 46 symbols in `forge_service.__all__` must match canonical submodule bindings."""
    expected_pairs = [
        ("_CLASS_STAT_PRIORITY", core._CLASS_STAT_PRIORITY),
        ("_FULL_HALF_PACT_CASTERS", core._FULL_HALF_PACT_CASTERS),
        ("_POINT_BUY_COSTS", core._POINT_BUY_COSTS),
        ("_SAVE_ALIAS_MAP", core._SAVE_ALIAS_MAP),
        ("_SPELL_SWAP_CASTERS", core._SPELL_SWAP_CASTERS),
        ("_STANDARD_ARRAY", core._STANDARD_ARRAY),
        ("_STAT_KEYS", core._STAT_KEYS),
        ("_SUBCLASS_PLACEHOLDERS", subclasses._SUBCLASS_PLACEHOLDERS),
        ("KNOWN_SUBCLASS_FEATURES", subclasses.KNOWN_SUBCLASS_FEATURES),
        ("SUBCLASS_FEATURE_LEVELS", subclasses.SUBCLASS_FEATURE_LEVELS),
        ("SUBCLASS_FEATURES_DETAILS", subclasses.SUBCLASS_FEATURES_DETAILS),
        ("_assign_array_by_priority", core._assign_array_by_priority),
        ("_build_level_up_class_choices", choices._build_level_up_class_choices),
        ("_build_level_up_order_choices", choices._build_level_up_order_choices),
        ("_coerce_stats_dict", core._coerce_stats_dict),
        ("_collect_protected_spell_keys", spell_swaps._collect_protected_spell_keys),
        ("_enforce_deterministic_forge_stats", ai_forge._enforce_deterministic_forge_stats),
        ("_extract_level_up_hp_deltas", level_up_analysis._extract_level_up_hp_deltas),
        ("_extract_resilient_stat", core._extract_resilient_stat),
        ("_generate_dynamic_future_milestones", subclasses._generate_dynamic_future_milestones),
        ("_get_class_stat_priority", core._get_class_stat_priority),
        (
            "_get_fallback_level_up_recommendations",
            recommendations._get_fallback_level_up_recommendations,
        ),
        ("_get_rules_repo", core._get_rules_repo),
        ("_has_asi", subclasses._has_asi),
        ("_is_valid_point_buy", core._is_valid_point_buy),
        ("_lookup_subclass_detail", subclasses._lookup_subclass_detail),
        ("_needs_subclass", subclasses._needs_subclass),
        ("_norm_spell_key", core._norm_spell_key),
        ("_seed_class_saving_throws", core._seed_class_saving_throws),
        ("analyze_level_up", level_up_analysis.analyze_level_up),
        ("apply_level_up_spell_swap", spell_swaps.apply_level_up_spell_swap),
        ("forge_character", ai_forge.forge_character),
        ("forge_character_manual", manual_forge.forge_character_manual),
        ("generate_ai_json", core.generate_ai_json),
        ("generate_ai_response", core.generate_ai_response),
        (
            "generate_level_up_build_recommendations",
            recommendations.generate_level_up_build_recommendations,
        ),
        ("generate_playstyle_guide", manual_forge.generate_playstyle_guide),
        ("get_spell_swap_candidates", spell_swaps.get_spell_swap_candidates),
        ("is_subclass_placeholder_name", subclasses.is_subclass_placeholder_name),
        ("logger", core.logger),
        ("process_character_update", manual_forge.process_character_update),
        ("resolve_level_up_automatic_features", subclasses.resolve_level_up_automatic_features),
        ("resolve_spell_list_class", spell_swaps.resolve_spell_list_class),
        ("supports_level_up_spell_swap", spell_swaps.supports_level_up_spell_swap),
        ("validate_level_up_structured_choices", choices.validate_level_up_structured_choices),
        ("validate_manual_class_choices", choices.validate_manual_class_choices),
    ]
    assert set(forge_service.__all__) == {name for name, _ in expected_pairs}
    for name, canonical_obj in expected_pairs:
        assert getattr(forge_service, name) is canonical_obj


def test_forge_signatures_lru_cache_and_logger_preserved():
    """Preserve exact key signatures, `@lru_cache` on `_get_rules_repo`, and logger name."""
    assert list(inspect.signature(forge_service.analyze_level_up).parameters.keys()) == [
        "char_data",
        "user_choices",
    ]
    assert list(inspect.signature(forge_service.process_character_update).parameters.keys()) == [
        "current_char",
        "stat_updates",
        "equipment_deltas",
        "weapon_deltas",
        "homebrew_content",
    ]
    assert list(inspect.signature(forge_service.forge_character).parameters.keys()) == [
        "target_level",
        "forge_race",
        "forge_class",
        "forge_background",
        "concept",
        "name",
        "gender",
        "stats_mode",
        "alignment",
        "edition",
        "subclass",
        "custom_preferences",
        "auto_spells",
        "auto_feats",
    ]
    assert hasattr(forge_service._get_rules_repo, "cache_info")
    assert forge_service._get_rules_repo.cache_info().maxsize == 1
    assert forge_service.logger.name == "DnDAssistant.ForgeService"


def test_forge_submodules_import_standalone_without_cycles():
    """Package root and every submodule under `backend/services/forge/` import cleanly in isolation."""
    repo_root = pathlib.Path(__file__).resolve().parent.parent
    root = repo_root / "backend" / "services" / "forge"
    module_names = [
        "backend.services.forge",
        *[
            f"backend.services.forge.{p.stem}"
            for p in sorted(root.glob("*.py"))
            if p.stem != "__init__"
        ],
    ]
    for mod in module_names:
        proc = subprocess.run(
            [sys.executable, "-c", f"import {mod}"],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            check=False,
        )
        assert proc.returncode == 0, f"{mod}: {proc.stderr}"


def test_forge_service_modules_respect_line_ceiling():
    """Facade and every module under `backend/services/forge/` must stay <= 800 lines."""
    root = pathlib.Path(__file__).resolve().parent.parent / "backend" / "services"
    targets = [root / "forge_service.py", *sorted((root / "forge").glob("*.py"))]
    assert len(targets) == 11
    for file_path in targets:
        line_count = len(file_path.read_text(encoding="utf-8").splitlines())
        assert line_count <= 800, f"{file_path.name} exceeded 800 lines ({line_count})"


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
@pytest.mark.parametrize(
    "patch_target",
    [
        "backend.services.forge_service.generate_ai_json",
        "backend.services.forge.ai_forge.generate_ai_json",
        "backend.services.forge.core.generate_ai_json",
    ],
)
def test_dual_ai_patch_forwarding_for_forge_character(edition, patch_target):
    """Both facade and submodule `generate_ai_json` patches intercept `forge_character`."""
    with patch(patch_target, return_value=None) as mock_ai:
        hero = forge_service.forge_character(
            target_level=1,
            forge_race="Human",
            forge_class="Fighter",
            forge_background="Soldier",
            concept="Frontline veteran",
            edition=edition,
        )
        mock_ai.assert_called_once()
        assert hero["char_class"] == "Fighter"
        if edition == EDITION_2024:
            assert "2024" in str(hero["dnd_edition"])
        else:
            assert hero["dnd_edition"] == EDITION_2014


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
@pytest.mark.parametrize(
    "patch_target",
    [
        "backend.services.forge_service.generate_ai_response",
        "backend.services.forge.manual_forge.generate_ai_response",
        "backend.services.forge.core.generate_ai_response",
    ],
)
def test_dual_ai_response_patch_forwarding_for_playstyle_guide(edition, patch_target):
    """Both facade and submodule `generate_ai_response` patches intercept `generate_playstyle_guide`."""
    sample_hero = {
        "char_name": "Lyra",
        "char_class": "Wizard",
        "char_level": 3,
        "dnd_edition": edition,
        "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
    }
    with patch(patch_target, return_value="Tactical controller guide") as mock_resp:
        guide = forge_service.generate_playstyle_guide(sample_hero)
        mock_resp.assert_called_once()
        assert guide == "Tactical controller guide"


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
@pytest.mark.parametrize(
    "patch_target",
    [
        "backend.services.forge_service.generate_ai_json",
        "backend.services.forge.manual_forge.generate_ai_json",
    ],
)
def test_dual_ai_patch_forwarding_for_manual_forge(edition, patch_target):
    """Both facade and submodule `generate_ai_json` patches intercept `forge_character_manual`."""
    with patch(patch_target, return_value=None) as mock_ai:
        hero = forge_service.forge_character_manual(
            target_level=1,
            race="Human",
            char_class="Fighter",
            background="Soldier",
            subclass="",
            alignment="Neutral",
            gender="Male",
            name="Aldric",
            base_stats={"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 12, "CHA": 8},
            skill_proficiencies=["Athletics", "Intimidation"],
            saving_throws=["STR", "CON"],
            spell_ability="None",
            concept="Stalwart sentinel",
            edition=edition,
        )
        mock_ai.assert_called_once()
        assert hero["char_name"] == "Aldric"
        assert hero["char_class"] == "Fighter"
        if edition == EDITION_2024:
            assert "2024" in str(hero["dnd_edition"])
        else:
            assert hero["dnd_edition"] == EDITION_2014


def test_submodule_ai_patch_takes_precedence_over_outer_facade_patch():
    """Inner submodule patches override outer `forge_service` facade patches."""
    with (
        patch("backend.services.forge_service.generate_ai_json", return_value=None) as facade_mock,
        patch("backend.services.forge.ai_forge.generate_ai_json", return_value=None) as sub_mock,
    ):
        forge_service.forge_character(
            target_level=1,
            forge_race="Human",
            forge_class="Fighter",
            forge_background="Soldier",
            concept="Sentinel",
            edition=EDITION_2024,
        )
    sub_mock.assert_called_once()
    facade_mock.assert_not_called()

    sample_hero = {
        "char_name": "Lyra",
        "char_class": "Wizard",
        "char_level": 3,
        "dnd_edition": EDITION_2024,
        "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
    }
    with (
        patch(
            "backend.services.forge_service.generate_ai_response", return_value="outer"
        ) as outer_r,
        patch(
            "backend.services.forge.manual_forge.generate_ai_response", return_value="inner"
        ) as inner_r,
    ):
        guide = forge_service.generate_playstyle_guide(sample_hero)
    assert guide == "inner"
    inner_r.assert_called_once()
    outer_r.assert_not_called()


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
@pytest.mark.parametrize(
    "patch_target",
    [
        "backend.services.forge_service.generate_ai_json",
        "backend.services.forge.recommendations.generate_ai_json",
    ],
)
def test_dual_ai_patch_forwarding_for_recommendations(edition, patch_target):
    """Both facade and submodule `generate_ai_json` patches intercept `generate_level_up_build_recommendations`."""
    hero = {
        "char_name": "Lyra",
        "char_class": "Wizard",
        "char_level": 1,
        "dnd_edition": edition,
        "ruleset_version": edition,
        "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
        "classes": [{"class_name": "Wizard", "level": 1}],
        "features_traits": [],
        "spells": {"cantrips": ["Fire Bolt"], "level_1": ["Magic Missile"]},
    }
    with patch(patch_target, return_value=None) as mock_ai:
        recs = forge_service.generate_level_up_build_recommendations(
            hero, target_class="Wizard", target_level=2
        )
        mock_ai.assert_called_once()
        assert isinstance(recs, dict)
        assert len(recs.get("builds", [])) >= 1


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
def test_analyze_level_up_non_caster_and_multiclass_caster_parity(edition):
    """Exercise both non-caster Fighter (`_append_spell_and_skill_choices` init) and multiclass Bard."""
    fighter = {
        "char_name": "Torin",
        "char_class": "Fighter",
        "char_level": 1,
        "dnd_edition": edition,
        "ruleset_version": edition,
        "stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
        "classes": [{"class_name": "Fighter", "level": 1}],
        "hp_max": 12,
        "hp_current": 12,
        "features_traits": [],
        "skill_proficiencies": ["Athletics", "Intimidation"],
    }
    fighter_plan = forge_service.analyze_level_up(fighter, {"level_up_class": "Fighter"})
    assert fighter_plan["replaceable_spells"] == []
    assert fighter_plan["spell_swap_options"] == []

    # Multiclass into Bard (requires CHA >= 13) exercises MC bonus skill + musical instrument + cantrip/spell choices
    multiclass_hero = {
        **fighter,
        "stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 14},
    }
    bard_plan = forge_service.analyze_level_up(multiclass_hero, {"level_up_class": "Bard"})
    choice_types = {c["type"] for c in bard_plan["choices_required"]}
    assert "skill" in choice_types
    assert "tool" in choice_types
    assert "spell" in choice_types
    assert any("Cantrip" in c.get("label", "") for c in bard_plan["choices_required"])

    # Known-caster (Bard L1 -> L2) exercises non-empty replaceable_spells / spell_swap_options
    known_bard = {
        "char_name": "Sera",
        "char_class": "Bard",
        "char_level": 1,
        "dnd_edition": edition,
        "ruleset_version": edition,
        "stats": {"STR": 8, "DEX": 14, "CON": 12, "INT": 10, "WIS": 10, "CHA": 16},
        "classes": [{"class_name": "Bard", "level": 1}],
        "hp_max": 9,
        "hp_current": 9,
        "features_traits": [],
        "spells": {
            "cantrips": ["Vicious Mockery", "Minor Illusion"],
            "level_1": ["Healing Word", "Faerie Fire"],
        },
    }
    bard_l2 = forge_service.analyze_level_up(known_bard, {"level_up_class": "Bard"})
    assert "Healing Word" in bard_l2["replaceable_spells"]
    assert len(bard_l2["spell_swap_options"]) > 0


def test_analyze_level_up_2024_thaumaturge_pending_cantrip_bonus():
    """Verify pending 2024 Cleric Thaumaturge choice plumbs `pending_choice_vals_low` (+1 cantrip)."""
    fighter_mc = {
        "char_name": "Elowen",
        "char_class": "Fighter",
        "char_level": 1,
        "dnd_edition": EDITION_2024,
        "ruleset_version": EDITION_2024,
        "stats": {"STR": 14, "DEX": 12, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
        "classes": [{"class_name": "Fighter", "level": 1}],
        "hp_max": 12,
        "hp_current": 12,
        "features_traits": [],
        "spells": {"cantrips": []},
    }
    base_plan = forge_service.analyze_level_up(fighter_mc, {"level_up_class": "Cleric"})
    thau_plan = forge_service.analyze_level_up(
        fighter_mc,
        {"level_up_class": "Cleric", "divine_order": "Thaumaturge"},
    )
    base_cantrips = [c for c in base_plan["choices_required"] if "Cantrip" in c.get("label", "")]
    thau_cantrips = [c for c in thau_plan["choices_required"] if "Cantrip" in c.get("label", "")]
    assert len(base_cantrips) == 3
    assert len(thau_cantrips) == 4
