"""Regression tests for Issue #280 PR 1 (`campaign_router.py` modularization)."""

import pathlib
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from backend.core.constants import EDITION_2014, EDITION_2024
from backend.services.stats_service import sync_character_stats
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.main import app
from server.rate_limiter import custom_find_route_handler, limiter
from server.routers import campaign_router
from server.routers.campaign import (
    chronicle_entities,
    crud,
    encounters_loot,
    party_state,
    rolls,
    schemas,
    shared,
    vtt_scenes,
    whispers,
)

EXPECTED_CAMPAIGN_OPERATIONS = [
    ("DELETE", "/api/v1/campaigns/{name}", "delete_campaign_api_v1_campaigns__name__delete"),
    (
        "DELETE",
        "/api/v1/campaigns/{name}/encounter",
        "clear_encounter_state_api_v1_campaigns__name__encounter_delete",
    ),
    (
        "DELETE",
        "/api/v1/campaigns/{name}/entities/{entity_id}",
        "delete_campaign_entity_api_v1_campaigns__name__entities__entity_id__delete",
    ),
    (
        "DELETE",
        "/api/v1/campaigns/{name}/party/{char_id}",
        "remove_party_member_api_v1_campaigns__name__party__char_id__delete",
    ),
    (
        "DELETE",
        "/api/v1/campaigns/{name}/scenes/{scene_id}",
        "delete_campaign_scene_api_v1_campaigns__name__scenes__scene_id__delete",
    ),
    ("GET", "/api/v1/campaigns/", "list_campaigns_api_v1_campaigns__get"),
    (
        "GET",
        "/api/v1/campaigns/{name}/encounter",
        "get_encounter_state_api_v1_campaigns__name__encounter_get",
    ),
    (
        "GET",
        "/api/v1/campaigns/{name}/entities",
        "get_campaign_entities_api_v1_campaigns__name__entities_get",
    ),
    (
        "GET",
        "/api/v1/campaigns/{name}/messages",
        "get_campaign_messages_api_v1_campaigns__name__messages_get",
    ),
    (
        "GET",
        "/api/v1/campaigns/{name}/party",
        "get_campaign_party_api_v1_campaigns__name__party_get",
    ),
    (
        "GET",
        "/api/v1/campaigns/{name}/scenes",
        "list_campaign_scenes_api_v1_campaigns__name__scenes_get",
    ),
    (
        "GET",
        "/api/v1/campaigns/{name}/scenes/history",
        "get_campaign_scenes_history_api_v1_campaigns__name__scenes_history_get",
    ),
    (
        "GET",
        "/api/v1/campaigns/{name}/skeleton",
        "get_campaign_skeleton_api_v1_campaigns__name__skeleton_get",
    ),
    (
        "PATCH",
        "/api/v1/campaigns/{name}/party/{char_id}/state",
        "update_party_member_state_api_v1_campaigns__name__party__char_id__state_patch",
    ),
    ("POST", "/api/v1/campaigns/", "save_campaign_api_v1_campaigns__post"),
    ("POST", "/api/v1/campaigns/join", "join_campaign_by_code_api_v1_campaigns_join_post"),
    (
        "POST",
        "/api/v1/campaigns/{name}/encounter",
        "update_encounter_state_api_v1_campaigns__name__encounter_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/entities",
        "create_campaign_entity_api_v1_campaigns__name__entities_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/entities/extract",
        "extract_campaign_entity_api_v1_campaigns__name__entities_extract_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/invite-code",
        "generate_invite_code_api_v1_campaigns__name__invite_code_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/invite-code/rotate",
        "rotate_invite_code_api_v1_campaigns__name__invite_code_rotate_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/loot/distribute",
        "distribute_loot_api_v1_campaigns__name__loot_distribute_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/notes",
        "save_campaign_notes_api_v1_campaigns__name__notes_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/party/action-unlock",
        "unlock_party_action_api_v1_campaigns__name__party_action_unlock_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/party/long-rest",
        "long_rest_party_api_v1_campaigns__name__party_long_rest_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/party/members",
        "add_party_member_api_v1_campaigns__name__party_members_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/roll-request",
        "add_roll_request_api_v1_campaigns__name__roll_request_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/roll-request/{request_id}/miss",
        "miss_roll_request_api_v1_campaigns__name__roll_request__request_id__miss_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/roll-request/{request_id}/result",
        "resolve_roll_request_api_v1_campaigns__name__roll_request__request_id__result_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/rolls",
        "publish_sheet_roll_api_v1_campaigns__name__rolls_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/scenes",
        "create_campaign_scene_api_v1_campaigns__name__scenes_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/scenes/{scene_id}/activate",
        "activate_campaign_scene_api_v1_campaigns__name__scenes__scene_id__activate_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/scenes/{scene_id}/duplicate",
        "duplicate_campaign_scene_api_v1_campaigns__name__scenes__scene_id__duplicate_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/skeleton",
        "update_campaign_skeleton_api_v1_campaigns__name__skeleton_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/skeleton/generate-outlines",
        "generate_campaign_outlines_api_v1_campaigns__name__skeleton_generate_outlines_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/whisper",
        "send_whisper_api_v1_campaigns__name__whisper_post",
    ),
    (
        "POST",
        "/api/v1/campaigns/{name}/whispers/{whisper_id}/report",
        "report_whisper_api_v1_campaigns__name__whispers__whisper_id__report_post",
    ),
    (
        "PUT",
        "/api/v1/campaigns/{name}/entities/{entity_id}",
        "update_campaign_entity_api_v1_campaigns__name__entities__entity_id__put",
    ),
    (
        "PUT",
        "/api/v1/campaigns/{name}/scenes/{scene_id}",
        "update_campaign_scene_api_v1_campaigns__name__scenes__scene_id__put",
    ),
]


def test_campaign_openapi_contract_exact_match():
    """All 39 Campaigns operations must retain exact HTTP method, path, tag, and operationId."""
    schema = app.openapi()
    actual = sorted(
        (method.upper(), path, meta.get("operationId"))
        for path, methods in schema["paths"].items()
        if "/campaigns" in path
        for method, meta in methods.items()
        if "Campaigns" in meta.get("tags", [])
    )
    assert actual == EXPECTED_CAMPAIGN_OPERATIONS


def test_campaign_facade_reexports_match_canonical_symbols():
    """Historical imports from `server.routers.campaign_router` stay valid and identical."""
    expected_pairs = [
        ("CampaignSchema", schemas.CampaignSchema),
        ("RollRequestSchema", schemas.RollRequestSchema),
        ("PartyMemberStateRequest", schemas.PartyMemberStateRequest),
        ("_member_character_ids", shared._member_character_ids),
        ("_visible_roll_requests", shared._visible_roll_requests),
        ("_load_campaign_homebrew", shared._load_campaign_homebrew),
        ("list_campaigns", crud.list_campaigns),
        ("save_campaign", crud.save_campaign),
        ("join_campaign_by_code", crud.join_campaign_by_code),
        ("get_campaign_party", party_state.get_campaign_party),
        ("update_party_member_state", party_state.update_party_member_state),
        ("_sheet_modifier", rolls._sheet_modifier),
        ("_roll_in_secret", rolls._roll_in_secret),
        ("_authorize_roll_request_target", rolls._authorize_roll_request_target),
        ("get_campaign_messages", whispers.get_campaign_messages),
        ("send_whisper", whispers.send_whisper),
        ("_compute_health_status", encounters_loot._compute_health_status),
        ("_redact_encounter_for_player", encounters_loot._redact_encounter_for_player),
        ("distribute_loot", encounters_loot.distribute_loot),
        ("session_service", chronicle_entities.session_service),
        ("generate_campaign_outlines", chronicle_entities.generate_campaign_outlines),
        ("activate_campaign_scene", vtt_scenes.activate_campaign_scene),
        ("_broadcast_vtt_sync", vtt_scenes._broadcast_vtt_sync),
    ]
    for name, canonical_obj in expected_pairs:
        assert getattr(campaign_router, name) is canonical_obj


def test_nested_included_router_rate_limit_handler_lookup():
    """Doubly nested campaign sub-routers must still resolve endpoints for SlowAPI."""
    cases = [
        ("GET", "/api/v1/campaigns/", crud.list_campaigns),
        ("POST", "/api/v1/campaigns/join", crud.join_campaign_by_code),
        ("GET", "/api/v1/campaigns/TestCamp/party", party_state.get_campaign_party),
        ("POST", "/api/v1/campaigns/TestCamp/rolls", rolls.publish_sheet_roll),
        ("GET", "/api/v1/campaigns/TestCamp/messages", whispers.get_campaign_messages),
        ("GET", "/api/v1/campaigns/TestCamp/encounter", encounters_loot.get_encounter_state),
        ("POST", "/api/v1/campaigns/TestCamp/notes", chronicle_entities.save_campaign_notes),
        (
            "GET",
            "/api/v1/campaigns/TestCamp/scenes/history",
            vtt_scenes.get_campaign_scenes_history,
        ),
    ]
    for method, path, expected_endpoint in cases:
        scope = {"type": "http", "method": method, "path": path, "root_path": "", "headers": []}
        resolved = custom_find_route_handler(app.routes, scope)
        assert resolved is expected_endpoint, f"{method} {path} resolved to {resolved!r}"


def test_nested_campaign_route_injects_global_rate_limit_headers():
    """Global SlowAPI middleware must still enforce & inject headers on nested sub-router routes."""
    prev_enabled = limiter.enabled
    orig_overrides = app.dependency_overrides.copy()
    limiter.enabled = True
    limiter.reset()

    class _EmptyCursor:
        def __aiter__(self):
            return self

        async def __anext__(self):
            raise StopAsyncIteration

        async def to_list(self, length=None):
            return []

    class _EmptyCol:
        def find(self, *args, **kwargs):
            return _EmptyCursor()

        async def find_one(self, *args, **kwargs):
            return None

    mock_db = MagicMock()
    mock_db.__getitem__.return_value = _EmptyCol()

    app.dependency_overrides[get_database] = lambda: mock_db
    app.dependency_overrides[get_current_user] = lambda: {"id": "u_rate", "username": "tester"}

    try:
        client = TestClient(app)
        resp = client.get("/api/v1/campaigns/")
        assert resp.status_code == 200
        assert resp.headers.get("x-ratelimit-limit") == "100"

        # Decorated nested sub-router endpoint (`@limiter.limit("5/minute")`)
        join_resp = client.post(
            "/api/v1/campaigns/join",
            json={"invite_code": "MISSING_CODE", "char_filename": "hero.json"},
        )
        assert join_resp.status_code == 404
        assert join_resp.headers.get("x-ratelimit-limit") == "5"
    finally:
        app.dependency_overrides = orig_overrides
        limiter.reset()
        limiter.enabled = prev_enabled


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
@pytest.mark.parametrize(
    "patch_target",
    ["server.routers.campaign_router.roll_dice", "server.routers.campaign.rolls.roll_dice"],
)
def test_patch_facade_and_submodule_roll_dice_intercepts_secret_roll(edition, patch_target):
    """Patching either facade or submodule `roll_dice` intercepts 2014 & 2024 secret rolls."""
    char = sync_character_stats(
        {
            "char_id": "hero_1",
            "char_name": "Kael",
            "class_name": "Fighter",
            "dnd_edition": edition,
            "ruleset_version": edition,
            "level": 5,
            "proficiency_bonus": 3,
            "stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 12, "CHA": 8},
            "saving_throws": ["STR"],
            "skill_proficiencies": ["Athletics"],
            "exhaustion_level": 2,
        }
    )
    with patch(patch_target) as mock_roll:
        mock_roll.return_value = {"total": 15, "raw_result": 12, "rolls": [12, 17]}
        result = campaign_router._roll_in_secret(char, "skill", "Athletics")
        mock_roll.assert_called_once()
        # 2014 L2 exhaustion gives Disadvantage on skill checks; 2024 does not apply automatic Disadvantage.
        expected_disadvantage = edition == EDITION_2014
        assert mock_roll.call_args.kwargs["disadvantage"] is expected_disadvantage
        assert result["total"] == 15


def test_campaign_router_modules_respect_line_ceiling():
    """Every file in the modularized campaign router package must stay <= 800 lines."""
    root = pathlib.Path(__file__).resolve().parent.parent / "server" / "routers"
    targets = [root / "campaign_router.py", *sorted((root / "campaign").glob("*.py"))]
    assert len(targets) == 11
    for file_path in targets:
        line_count = len(file_path.read_text(encoding="utf-8").splitlines())
        assert line_count <= 800, f"{file_path.name} exceeded 800 lines ({line_count})"
