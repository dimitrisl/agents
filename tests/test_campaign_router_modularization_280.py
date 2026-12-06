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
    roll_helpers,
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
        ("_sheet_modifier", roll_helpers._sheet_modifier),
        ("_roll_in_secret", roll_helpers._roll_in_secret),
        ("_authorize_roll_request_target", roll_helpers._authorize_roll_request_target),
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
    # Also ensure all 9 roll_helpers re-exports stay identical on `rolls`
    for helper_name in (
        "_ATTACK_TYPES",
        "_SAVE_TYPES",
        "_SKILL_TYPES",
        "_authorize_roll_request_target",
        "_broadcast_roll_event",
        "_find_campaign_character",
        "_roll_in_secret",
        "_sheet_modifier",
        "roll_dice",
    ):
        assert helper_name in rolls.__all__
        assert getattr(rolls, helper_name) is getattr(roll_helpers, helper_name)
    # Verify every single entry declared in `campaign_router.__all__` resolves cleanly
    assert len(campaign_router.__all__) >= 80
    for sym in campaign_router.__all__:
        assert hasattr(campaign_router, sym), f"Missing __all__ export: {sym}"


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
    [
        "server.routers.campaign_router.roll_dice",
        "server.routers.campaign.rolls.roll_dice",
        "server.routers.campaign.roll_helpers.roll_dice",
    ],
)
def test_patch_facade_and_submodule_roll_dice_intercepts_secret_roll(edition, patch_target):
    """Patching facade, `rolls`, or `roll_helpers` `roll_dice` intercepts 2014 & 2024 secret rolls."""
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


@pytest.mark.parametrize(
    "patch_target",
    [
        "server.routers.campaign_router.session_service",
        "server.routers.campaign.chronicle_entities.session_service",
    ],
)
def test_patch_facade_and_submodule_session_service_intercepts_generate_outlines(patch_target):
    """Patching either facade or submodule `session_service` intercepts `generate_campaign_outlines`."""
    orig_overrides = app.dependency_overrides.copy()
    prev_enabled = limiter.enabled
    limiter.enabled = False
    limiter.reset()

    class _SkeletonCol:
        async def find_one(self, *args, **kwargs):
            return {
                "_id": "sk_1",
                "campaign_name": "TestCamp",
                "concept": "Shadows over Waterdeep",
                "tone": "Dark Fantasy",
                "max_sessions": 6,
                "generated_outlines": [],
            }

        async def update_one(self, *args, **kwargs):
            return MagicMock(modified_count=1)

    class _MembersCol:
        async def find_one(self, *args, **kwargs):
            return {"campaign_id": "TestCamp", "user_id": "dm_1", "role": "dm"}

    mock_db = MagicMock()
    mock_db.campaign_skeletons = _SkeletonCol()
    mock_db.__getitem__.side_effect = lambda key: (
        _MembersCol() if key == "campaign_members" else _SkeletonCol()
    )

    app.dependency_overrides[get_database] = lambda: mock_db
    app.dependency_overrides[get_current_user] = lambda: {"id": "dm_1", "username": "dm"}

    fake_service = MagicMock()
    fake_service.generate_campaign_outlines.return_value = []

    try:
        with patch(patch_target, fake_service):
            client = TestClient(app)
            resp = client.post("/api/v1/campaigns/TestCamp/skeleton/generate-outlines")
            assert resp.status_code == 200, resp.text
            fake_service.generate_campaign_outlines.assert_called_once()
    finally:
        app.dependency_overrides = orig_overrides
        limiter.reset()
        limiter.enabled = prev_enabled


def test_custom_find_route_handler_logs_unexpected_match_error(caplog):
    """Unexpected errors inside nested `_match` wrappers must be logged, not silently swallowed."""
    from starlette.routing import Match

    class _BrokenRoute:
        def _match(self, scope):
            raise RuntimeError("boom-match")

        def matches(self, scope):
            return Match.NONE, {}

    with caplog.at_level("WARNING", logger="PhyrexianForge.RateLimiter"):
        res = custom_find_route_handler([_BrokenRoute()], {"type": "http", "path": "/x"})
    assert res is None
    assert "boom-match" in caplog.text


def test_custom_find_route_handler_resolves_mounts_and_guards_cycles():
    """Verify `child_scope` merging for direct & nested `Mount` routes plus cycle guard."""
    from fastapi import APIRouter, FastAPI
    from starlette.routing import Match, Mount

    sub_app = FastAPI()

    @sub_app.get("/ping")
    def mounted_ping():
        return {"ok": True}

    # 1. Direct Mount on FastAPI app
    direct_app = FastAPI()
    direct_app.mount("/mounted", sub_app)
    direct_scope = {
        "type": "http",
        "method": "GET",
        "path": "/mounted/ping",
        "root_path": "",
        "headers": [],
    }
    assert custom_find_route_handler(direct_app.routes, direct_scope) is mounted_ping

    # 2. Doubly-nested APIRouter -> APIRouter -> Mount
    inner = APIRouter()
    inner.routes.append(Mount("/sub", app=sub_app))
    outer = APIRouter(prefix="/v1")
    outer.include_router(inner)
    nested_app = FastAPI()
    nested_app.include_router(outer, prefix="/api")
    nested_scope = {
        "type": "http",
        "method": "GET",
        "path": "/api/v1/sub/ping",
        "root_path": "",
        "headers": [],
    }
    assert custom_find_route_handler(nested_app.routes, nested_scope) is mounted_ping

    # 3. Self-returning `_match` wrapper must terminate cleanly without hanging
    class _CycleRoute:
        def _match(self, scope):
            return Match.FULL, {}, self

        def matches(self, scope):
            return Match.NONE, {}

    assert custom_find_route_handler([_CycleRoute()], {"type": "http", "path": "/loop"}) is None

    # 4. Cyclic Mount whose `.routes` points back to itself must terminate without RecursionError
    class _CyclicMount:
        def __init__(self):
            self.routes = [self]
            self.match_calls = 0

        def _match(self, scope):
            self.match_calls += 1
            return Match.FULL, {"root_path": "/cyc"}, self

        def matches(self, scope):
            self.match_calls += 1
            return Match.FULL, {"root_path": "/cyc"}

    cyc_mount = _CyclicMount()
    assert custom_find_route_handler([cyc_mount], {"type": "http", "path": "/cyc/x"}) is None
    # Checked once via `_match`, skipped on `matches` fallback (no double traversal)
    assert cyc_mount.match_calls == 1

    # 5. Nested `_match` wrapper chain merges `child_scope` cleanly across hops
    class _ScopeHop:
        def __init__(self, target, extra_scope):
            self._target = target
            self._extra = extra_scope

        def _match(self, scope):
            return Match.FULL, self._extra, self._target

        def matches(self, scope):
            return Match.NONE, {}

    hop_mount = Mount("/sub", app=sub_app)
    chained = _ScopeHop(_ScopeHop(hop_mount, {"path": "/api/sub/ping"}), {"root_path": "/api"})
    assert (
        custom_find_route_handler([chained], {"type": "http", "method": "GET", "path": "/ignored"})
        is mounted_ping
    )

    # 6. Already-matched Mount whose `_match` already stripped `root_path` still resolves
    already_matched = _ScopeHop(Mount("/sub", app=sub_app), {"root_path": "/api/sub"})
    assert (
        custom_find_route_handler(
            [already_matched],
            {"type": "http", "method": "GET", "path": "/api/sub/ping", "root_path": "/api"},
        )
        is mounted_ping
    )

    # 7. Mismatched Mount returned from `_match` must NOT descend into its child routes
    mismatched_mount = Mount("/other", app=sub_app)
    mismatched_hop_same_scope = _ScopeHop(mismatched_mount, {})
    assert (
        custom_find_route_handler(
            [mismatched_hop_same_scope],
            {"type": "http", "method": "GET", "path": "/ping", "root_path": ""},
        )
        is None
    )
    mismatched_hop_new_root = _ScopeHop(mismatched_mount, {"root_path": "/api"})
    assert (
        custom_find_route_handler(
            [mismatched_hop_new_root],
            {"type": "http", "method": "GET", "path": "/api/ping", "root_path": ""},
        )
        is None
    )

    # 8. Intermediate `_match` hop in `seen` cannot be re-entered when `matched.routes` loops back
    class _LoopingHop:
        def __init__(self):
            self.target = None
            self.calls = 0

        def _match(self, scope):
            self.calls += 1
            return Match.FULL, {}, self.target

        def matches(self, scope):
            return Match.NONE, {}

    class _BackEdgeMount:
        def __init__(self, routes):
            self.routes = routes

        def matches(self, scope):
            return Match.FULL, {}

    hop_mid = _LoopingHop()
    hop_outer = _LoopingHop()
    back_mount = _BackEdgeMount([hop_mid])
    hop_outer.target = hop_mid
    hop_mid.target = back_mount
    assert (
        custom_find_route_handler([hop_outer], {"type": "http", "method": "GET", "path": "/loop"})
        is None
    )
    assert hop_mid.calls == 1


def test_session_service_direct_chronicle_patch_overrides_outer_facade_patch():
    """Specific patch on `chronicle_entities.session_service` takes precedence over outer facade patch."""
    facade_mock = MagicMock(name="facade_session_service")
    direct_mock = MagicMock(name="direct_session_service")
    with (
        patch("server.routers.campaign_router.session_service", facade_mock),
        patch("server.routers.campaign.chronicle_entities.session_service", direct_mock),
    ):
        assert chronicle_entities._get_session_service() is direct_mock


def test_roll_dice_direct_roll_helpers_patch_overrides_outer_facade_patch():
    """Specific patch on `roll_helpers.roll_dice` takes precedence over outer facade patch."""
    facade_mock = MagicMock(return_value={"total": 1, "raw_result": 1, "rolls": [1]})
    direct_mock = MagicMock(return_value={"total": 20, "raw_result": 20, "rolls": [20]})
    with (
        patch("server.routers.campaign_router.roll_dice", facade_mock),
        patch("server.routers.campaign.roll_helpers.roll_dice", direct_mock),
    ):
        res = roll_helpers._roll_in_secret(None, "skill", "Stealth")
    assert res["raw"] == 20
    direct_mock.assert_called_once()
    facade_mock.assert_not_called()


def test_load_campaign_homebrew_logs_warning_on_failure(caplog):
    """DB errors in `_load_campaign_homebrew` must log a warning and return `[]`."""
    import asyncio

    class _FailingDb:
        def __getitem__(self, key):
            raise RuntimeError("mongo-unavailable")

    with caplog.at_level("WARNING", logger="server.routers.campaign.shared"):
        result = asyncio.run(shared._load_campaign_homebrew(_FailingDb(), "BrokenCamp"))
    assert result == []
    assert "BrokenCamp" in caplog.text
    assert "mongo-unavailable" in caplog.text


def test_distribute_loot_loads_campaign_homebrew_once_for_multiple_recipients():
    """Hoisted homebrew/catalog lookup executes once per request instead of N+1 per hero."""
    from unittest.mock import AsyncMock

    orig_overrides = app.dependency_overrides.copy()
    prev_enabled = limiter.enabled
    limiter.enabled = False
    limiter.reset()

    heroes = [
        {
            "char_id": "c1",
            "char_name": "Aria",
            "owner_id": "p1",
            "active_campaign": "HoistCamp",
            "currency": {"pp": 0, "gp": 0, "ep": 0, "sp": 0, "cp": 0},
            "equipment": [],
            "weapons": [],
            "stats": {"STR": 12, "DEX": 14, "CON": 12, "INT": 10, "WIS": 10, "CHA": 10},
        },
        {
            "char_id": "c2",
            "char_name": "Bram",
            "owner_id": "p2",
            "active_campaign": "HoistCamp",
            "currency": {"pp": 0, "gp": 0, "ep": 0, "sp": 0, "cp": 0},
            "equipment": [],
            "weapons": [],
            "stats": {"STR": 14, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
        },
    ]

    class _ListCursor:
        def __init__(self, docs):
            self._docs = docs

        async def to_list(self, length=None):
            return list(self._docs)

    homebrew_col = MagicMock()
    homebrew_col.find.return_value = _ListCursor([])

    hero_by_id = {h["char_id"]: h for h in heroes}
    chars_col = MagicMock()
    chars_col.find.return_value = _ListCursor(heroes)
    chars_col.find_one = AsyncMock(side_effect=lambda q: hero_by_id.get(q.get("char_id")))
    chars_col.update_one = AsyncMock(return_value=MagicMock(modified_count=1))

    camps_col = MagicMock()
    camps_col.find_one = AsyncMock(
        return_value={"campaign_name": "HoistCamp", "owner_id": "dm1", "party": []}
    )

    members_col = MagicMock()
    members_col.find_one = AsyncMock(
        return_value={"campaign_id": "HoistCamp", "user_id": "dm1", "role": "dm"}
    )

    col_map = {
        "campaigns": camps_col,
        "campaign_members": members_col,
        "characters": chars_col,
        "homebrew_content": homebrew_col,
    }
    mock_db = MagicMock()
    mock_db.__getitem__.side_effect = lambda key: col_map[key]

    app.dependency_overrides[get_database] = lambda: mock_db
    app.dependency_overrides[get_current_user] = lambda: {"id": "dm1", "username": "dm"}

    try:
        with patch("server.routers.websocket_router.manager.broadcast", new=AsyncMock()):
            client = TestClient(app)
            resp = client.post(
                "/api/v1/campaigns/HoistCamp/loot/distribute",
                json={
                    "character_ids": ["c1", "c2"],
                    "currency": {"gp": 10},
                    "items": [],
                },
            )
            assert resp.status_code == 200, resp.text
            assert homebrew_col.find.call_count == 1
    finally:
        app.dependency_overrides = orig_overrides
        limiter.reset()
        limiter.enabled = prev_enabled


def test_campaign_router_modules_respect_line_ceiling():
    """Every file in the modularized campaign router package must stay <= 800 lines."""
    root = pathlib.Path(__file__).resolve().parent.parent / "server" / "routers"
    targets = [root / "campaign_router.py", *sorted((root / "campaign").glob("*.py"))]
    assert len(targets) == 12
    for file_path in targets:
        line_count = len(file_path.read_text(encoding="utf-8").splitlines())
        assert line_count <= 800, f"{file_path.name} exceeded 800 lines ({line_count})"
