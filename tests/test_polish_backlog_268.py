"""
Regression tests for Ticket #268 — Code Review Polish Backlog & Stale Docs Cleanup:
- 2024 Tiefling lineages (abyssal, chthonic, infernal) all include Thaumaturgy at Level 1.
- Layering fix: backend/core/schemas.py no longer imports from backend.services.*;
  sanitize_story_image_url lives in backend.utils.url_safety and is re-exported by story_scene_service.
- Stale docs/BACKEND_COMBAT_RULES_TODO.md removed.
"""

from __future__ import annotations

import json
import os

from backend.services.story_scene_service import sanitize_story_image_url as svc_sanitize
from backend.utils.url_safety import sanitize_story_image_url as util_sanitize


def test_2024_tiefling_lineages_include_thaumaturgy():
    with open(os.path.join("data", "rules", "races_2024.json"), encoding="utf-8") as fh:
        races = json.load(fh)
    tiefling = next((r for r in races if r.get("name") == "Tiefling"), None)
    assert tiefling is not None
    lineages = tiefling["lineage_spells"]
    for key in ("abyssal", "chthonic", "infernal"):
        lvl1 = lineages[key]["by_level"]["1"]
        assert "Thaumaturgy" in lvl1, f"Missing Thaumaturgy in 2024 Tiefling {key} lineage"


def test_schemas_has_no_service_layer_import_and_url_safety_reexported():
    assert svc_sanitize is util_sanitize
    assert (
        util_sanitize("/api/v1/campaigns/Test/assets/map.png")
        == "/api/v1/campaigns/Test/assets/map.png"
    )
    with open(os.path.join("backend", "core", "schemas.py"), encoding="utf-8") as fh:
        source = fh.read()
    assert "from backend.services.story_scene_service" not in source


def test_stale_combat_rules_todo_removed():
    assert not os.path.exists(os.path.join("docs", "BACKEND_COMBAT_RULES_TODO.md"))


def test_e2e_browser_smoke_character_seed_schema_and_list_extraction():
    from backend.core.schemas import CharacterSchema
    from scripts.qa.e2e_browser_smoke import (
        SMOKE_CHARACTER_EDITION,
        _build_smoke_character_payload,
        _extract_character_list,
    )

    payload = _build_smoke_character_payload()
    char = CharacterSchema(**payload)
    assert char.char_class == "Fighter"
    assert char.char_level == 1
    assert char.dnd_edition == SMOKE_CHARACTER_EDITION
    assert char.classes[0].class_name == "Fighter"

    assert len(_extract_character_list({"characters": [{"char_id": "1"}], "unreadable": []})) == 1
    assert _extract_character_list({"characters": [], "unreadable": []}) == []
    assert len(_extract_character_list([{"char_id": "2"}])) == 1
