"""
Comprehensive regression & integration tests for Ticket #279:
- Scene Prep Mode (offline scene save with zero player WS broadcast, pre-hidden creatures).
- Walls, interactive Doors, Dynamic Lighting flags & Token Vision/Light RBAC.
- Universal VTT (.dd2vtt / .uvtt) import parser + REST endpoint (embedded image magic bytes,
  protected asset persistence, walls/portals/lights/100x100+ grid, DM-only RBAC).
- Strict anti-spoiler redaction (#234): hidden enemies never reach player payloads.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
from unittest.mock import AsyncMock

import mongomock
import pytest
from fastapi.testclient import TestClient

from backend.core.schemas import VTTTokenSchema
from backend.services.uvtt_import_service import ASSETS_DIR, UVTTImportError, parse_uvtt_json
from backend.services.vtt_service import VTTService
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.main import app
from server.rate_limiter import limiter

# Minimal valid 1x1 PNG binary
_TINY_PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
    b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
)


class _AsyncCursor:
    def __init__(self, cursor):
        self._cursor = cursor

    def sort(self, *args, **kwargs):
        self._cursor = self._cursor.sort(*args, **kwargs)
        return self

    async def to_list(self, length=None):
        docs = list(self._cursor)
        return docs[:length] if length is not None else docs

    def __iter__(self):
        return iter(self._cursor)


class _AsyncCol:
    def __init__(self, col):
        self._col = col

    async def find_one(self, *args, **kwargs):
        return self._col.find_one(*args, **kwargs)

    async def find_one_and_update(self, *args, **kwargs):
        return self._col.find_one_and_update(*args, **kwargs)

    async def find_one_and_delete(self, *args, **kwargs):
        return self._col.find_one_and_delete(*args, **kwargs)

    async def update_one(self, *args, **kwargs):
        return self._col.update_one(*args, **kwargs)

    async def insert_one(self, *args, **kwargs):
        return self._col.insert_one(*args, **kwargs)

    async def delete_one(self, *args, **kwargs):
        return self._col.delete_one(*args, **kwargs)

    async def count_documents(self, *args, **kwargs):
        return self._col.count_documents(*args, **kwargs)

    def find(self, *args, **kwargs):
        return _AsyncCursor(self._col.find(*args, **kwargs))


class _AsyncDB:
    def __init__(self):
        self._raw = mongomock.MongoClient()["vtt_lighting_279_test"]

    def __getitem__(self, name: str):
        return _AsyncCol(self._raw[name])


def _seed_campaign(db: _AsyncDB, name: str = "Underdark Crypt") -> tuple[str, str]:
    active_id = "scene-live-1"
    offline_id = "scene-prep-2"
    db._raw["campaigns"].insert_one(
        {
            "campaign_name": name,
            "vtt_state": {"is_active": True, "active_scene_id": active_id},
        }
    )
    db._raw["campaign_members"].insert_many(
        [
            {"campaign_id": name, "user_id": "dm-1", "role": "dm"},
            {"campaign_id": name, "user_id": "pl-1", "role": "player"},
        ]
    )
    db._raw["campaign_scenes"].insert_many(
        [
            {
                "scene_id": active_id,
                "campaign_name": name,
                "name": "Entrance Hall",
                "grid": {"width": 20, "height": 20, "cell_size": 50},
                "tokens": [
                    VTTTokenSchema(
                        id="hero-1",
                        name="Aelar",
                        x=100,
                        y=100,
                        is_enemy=False,
                        is_hidden=False,
                        vision_ft=60,
                        darkvision_ft=60,
                    ).model_dump(),
                    VTTTokenSchema(
                        id="ambush-drow",
                        name="Drow Assassin",
                        x=250,
                        y=100,
                        is_enemy=True,
                        hp=45,
                        max_hp=45,
                        is_hidden=True,
                    ).model_dump(),
                ],
                "fog": {"enabled": False, "revealed": []},
                "walls": [],
                "lights": [],
                "dynamic_lighting_enabled": False,
                "global_darkness": False,
                "order": 0,
            },
            {
                "scene_id": offline_id,
                "campaign_name": name,
                "name": "Vault Ambush (Prep)",
                "grid": {"width": 40, "height": 40, "cell_size": 50},
                "tokens": [],
                "fog": {"enabled": False, "revealed": []},
                "walls": [],
                "lights": [],
                "dynamic_lighting_enabled": False,
                "global_darkness": False,
                "order": 1,
            },
        ]
    )
    return active_id, offline_id


def test_parse_uvtt_json_extracts_grid_walls_doors_lights_and_image():
    uvtt_doc = {
        "format": 0.3,
        "resolution": {
            "map_origin": {"x": 1, "y": 2},
            "map_size": {"x": 100, "y": 80},
            "pixels_per_grid": 140,
        },
        "line_of_sight": [
            [{"x": 1, "y": 2}, {"x": 5, "y": 2}, {"x": 5, "y": 6}],
        ],
        "portals": [
            {"bounds": [{"x": 5, "y": 3}, {"x": 5, "y": 4}], "closed": True},
            {"bounds": [{"x": 2, "y": 2}, {"x": 3, "y": 2}], "closed": False},
        ],
        "lights": [
            {"position": {"x": 3, "y": 4}, "range": 4.0, "color": "ffffcc88"},
        ],
        "image": base64.b64encode(_TINY_PNG).decode("ascii"),
    }
    scene_fields, img = parse_uvtt_json(json.dumps(uvtt_doc).encode("utf-8"), "Dungeon Level 2")
    assert scene_fields["name"] == "Dungeon Level 2"
    assert scene_fields["grid"]["width"] == 100
    assert scene_fields["grid"]["height"] == 80
    assert scene_fields["grid"]["cell_size"] == 50  # 140px clamped to ergonomic 50px
    assert scene_fields["dynamic_lighting_enabled"] is True
    assert scene_fields["global_darkness"] is True

    # 2 wall segments + 2 portals = 4 walls total
    assert len(scene_fields["walls"]) == 4
    doors = [w for w in scene_fields["walls"] if w["is_door"]]
    assert len(doors) == 2
    assert doors[0]["is_open"] is False
    assert doors[1]["is_open"] is True
    # Origin offset (1,2) subtracted before * 50px
    assert scene_fields["walls"][0]["x1"] == 0.0
    assert scene_fields["walls"][0]["y1"] == 0.0

    assert len(scene_fields["lights"]) == 1
    assert scene_fields["lights"][0]["bright_ft"] == 20.0
    assert scene_fields["lights"][0]["dim_ft"] == 40.0
    assert scene_fields["lights"][0]["color"] == "#ffcc88"

    assert img is not None
    assert img[1] == ".png"


def test_parse_uvtt_rejects_bad_magic_bytes_and_malformed_json():
    with pytest.raises(UVTTImportError) as exc_bad_json:
        parse_uvtt_json(b"not-json")
    assert exc_bad_json.value.status_code == 400

    bad_img_doc = {
        "resolution": {"map_size": {"x": 20, "y": 20}, "pixels_per_grid": 50},
        "image": base64.b64encode(b"<html>not an image</html>").decode("ascii"),
    }
    with pytest.raises(UVTTImportError) as exc_bad_sig:
        parse_uvtt_json(json.dumps(bad_img_doc).encode("utf-8"))
    assert exc_bad_sig.value.status_code == 400


def test_vtt_service_walls_doors_lighting_vision_rbac_and_redaction():
    db = _AsyncDB()
    _seed_campaign(db)
    svc = VTTService()

    async def _run():
        # Add wall & closed door
        st = await svc.add_wall(
            db,
            "Underdark Crypt",
            {"x1": 200, "y1": 0, "x2": 200, "y2": 300, "blocks_light": True, "is_door": False},
        )
        assert len(st.walls) == 1
        wall_id = st.walls[0].id

        st2 = await svc.add_wall(
            db,
            "Underdark Crypt",
            {"x1": 200, "y1": 100, "x2": 200, "y2": 150, "is_door": True, "is_open": False},
        )
        door_id = st2.walls[1].id
        assert st2.walls[1].is_open is False

        # Toggle door open -> closed
        st_open = await svc.toggle_door(db, "Underdark Crypt", door_id)
        assert st_open is not None
        assert next(w for w in st_open.walls if w.id == door_id).is_open is True

        # Enable dynamic lighting + darkness
        st_light = await svc.set_lighting_config(
            db, "Underdark Crypt", dynamic_lighting_enabled=True, global_darkness=True
        )
        assert st_light.dynamic_lighting_enabled is True
        assert st_light.global_darkness is True

        # Player redaction MUST still strip hidden ambush-drow (#234 invariant)
        redacted = VTTService.redact_for_player(st_light, player_character_name="Aelar")
        assert [t.id for t in redacted.tokens] == ["hero-1"]
        assert redacted.dynamic_lighting_enabled is True

        # Player can light a torch on own hero, CANNOT alter darkvision_ft or enemy token
        st_torch = await svc.update_token_vision(
            db,
            "Underdark Crypt",
            "hero-1",
            {"light_bright_ft": 20, "light_dim_ft": 40, "darkvision_ft": 300},
            role="player",
            verified_character="Aelar",
        )
        assert st_torch is not None
        hero_tok = next(t for t in st_torch.tokens if t.id == "hero-1")
        assert hero_tok.light_bright_ft == 20
        assert hero_tok.light_dim_ft == 40
        assert hero_tok.darkvision_ft == 60  # unchanged for non-DM!

        blocked_enemy = await svc.update_token_vision(
            db,
            "Underdark Crypt",
            "ambush-drow",
            {"light_bright_ft": 60},
            role="player",
            verified_character="Aelar",
        )
        assert blocked_enemy is None

        # DM reveal all enemies -> hide all enemies
        st_rev = await svc.set_all_enemies_hidden(db, "Underdark Crypt", False)
        assert next(t for t in st_rev.tokens if t.id == "ambush-drow").is_hidden is False
        st_hid = await svc.set_all_enemies_hidden(db, "Underdark Crypt", True)
        assert next(t for t in st_hid.tokens if t.id == "ambush-drow").is_hidden is True

        # Remove single wall and clear all
        st_rem = await svc.remove_wall(db, "Underdark Crypt", wall_id)
        assert len(st_rem.walls) == 1
        st_clr = await svc.clear_walls(db, "Underdark Crypt")
        assert st_clr.walls == []

    asyncio.run(_run())


def test_scene_prep_and_uvtt_import_endpoints_rbac_and_offline_isolation(monkeypatch):
    db = _AsyncDB()
    _, offline_id = _seed_campaign(db)
    current_user_box = {"user": {"id": "dm-1", "username": "DungeonMaster"}}

    orig_overrides = app.dependency_overrides.copy()
    orig_limiter = limiter.enabled
    limiter.enabled = False
    app.dependency_overrides[get_database] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: current_user_box["user"]

    broadcast_spy = AsyncMock()
    from server.routers import vtt_scenes_router

    monkeypatch.setattr(vtt_scenes_router, "_broadcast_active_vtt_sync", broadcast_spy)

    created_asset_file = None
    try:
        client = TestClient(app)

        # 1. DM saves offline Scene Prep with hidden enemy + walls + dynamic lighting -> ZERO broadcast!
        prep_resp = client.put(
            f"/api/v1/campaigns/Underdark%20Crypt/vtt/scenes/{offline_id}/prep",
            json={
                "name": "Vault Ambush Ready",
                "tokens": [
                    {
                        "id": "boss-1",
                        "name": "Beholder",
                        "x": 300,
                        "y": 300,
                        "size": 2,
                        "is_enemy": True,
                        "hp": 180,
                        "max_hp": 180,
                        "is_hidden": True,
                    }
                ],
                "walls": [
                    {
                        "x1": 100,
                        "y1": 100,
                        "x2": 400,
                        "y2": 100,
                        "blocks_light": True,
                        "is_door": False,
                    }
                ],
                "dynamic_lighting_enabled": True,
                "global_darkness": True,
            },
        )
        assert prep_resp.status_code == 200
        body = prep_resp.json()
        assert body["is_active_scene"] is False
        assert body["tokens"][0]["is_hidden"] is True
        assert body["dynamic_lighting_enabled"] is True
        assert broadcast_spy.await_count == 0

        # 2. DM imports .dd2vtt file -> offline scene created with protected map asset
        uvtt_bytes = json.dumps(
            {
                "resolution": {"map_size": {"x": 64, "y": 48}, "pixels_per_grid": 70},
                "line_of_sight": [[{"x": 0, "y": 0}, {"x": 10, "y": 0}]],
                "portals": [{"bounds": [{"x": 4, "y": 0}, {"x": 5, "y": 0}], "closed": True}],
                "lights": [{"position": {"x": 2, "y": 2}, "range": 3}],
                "image": base64.b64encode(_TINY_PNG).decode("ascii"),
            }
        ).encode("utf-8")

        imp_resp = client.post(
            "/api/v1/campaigns/Underdark%20Crypt/vtt/scenes/import-uvtt",
            files={"file": ("crypt_level.dd2vtt", uvtt_bytes, "application/json")},
        )
        assert imp_resp.status_code == 201
        imported = imp_resp.json()
        assert imported["name"] == "crypt level"
        assert imported["grid"]["width"] == 64
        assert imported["grid"]["height"] == 48
        assert imported["grid"]["cell_size"] == 70
        assert "/assets/" in imported["grid"]["background_image_url"]
        created_asset_file = imported["grid"]["background_image_url"].split("/assets/")[-1]
        assert len(imported["walls"]) == 2
        assert len(imported["lights"]) == 1

        # 3. Non-DM player is strictly forbidden (403) from both endpoints
        current_user_box["user"] = {"id": "pl-1", "username": "PlayerOne"}
        forbid_prep = client.put(
            f"/api/v1/campaigns/Underdark%20Crypt/vtt/scenes/{offline_id}/prep",
            json={"name": "Hijacked"},
        )
        assert forbid_prep.status_code == 403

        forbid_imp = client.post(
            "/api/v1/campaigns/Underdark%20Crypt/vtt/scenes/import-uvtt",
            files={"file": ("crypt.dd2vtt", uvtt_bytes, "application/json")},
        )
        assert forbid_imp.status_code == 403

        # 4. Duplicate scene preserves walls, lights, dynamic_lighting_enabled & global_darkness
        current_user_box["user"] = {"id": "dm-1", "username": "DungeonMaster"}
        dup_resp = client.post(
            f"/api/v1/campaigns/Underdark%20Crypt/scenes/{imported['scene_id']}/duplicate",
        )
        assert dup_resp.status_code == 201
        duplicated = dup_resp.json()
        assert len(duplicated["walls"]) == 2
        assert len(duplicated["lights"]) == 1
        assert duplicated["dynamic_lighting_enabled"] is True
        assert duplicated["global_darkness"] is True
    finally:
        app.dependency_overrides = orig_overrides
        limiter.enabled = orig_limiter
        if created_asset_file:
            p = os.path.join(ASSETS_DIR, created_asset_file)
            if os.path.exists(p):
                os.remove(p)


def test_redact_for_player_enforces_server_side_los_and_darkness():
    """Server-side redact_for_player MUST strip enemies behind walls or in darkness (#234 + #279)."""
    from backend.core.schemas import VTTLightSourceSchema, VTTStateSchema, VTTWallSchema

    hero = VTTTokenSchema(
        id="hero-1",
        name="Human",
        x=50,
        y=100,
        is_enemy=False,
        is_hidden=False,
        vision_ft=60,
        darkvision_ft=0,
    )
    near_goblin = VTTTokenSchema(
        id="gob-near", name="Near Goblin", x=100, y=100, is_enemy=True, is_hidden=False
    )
    behind_door_orc = VTTTokenSchema(
        id="orc-door", name="Door Orc", x=250, y=100, is_enemy=True, is_hidden=False
    )
    closed_door = VTTWallSchema(
        id="d-1", x1=200, y1=0, x2=200, y2=400, blocks_light=True, is_door=True, is_open=False
    )

    # 1. Global darkness without light or darkvision -> both enemies stripped
    state_dark = VTTStateSchema(
        is_active=True,
        tokens=[hero, near_goblin, behind_door_orc],
        walls=[closed_door],
        lights=[],
        dynamic_lighting_enabled=True,
        global_darkness=True,
    )
    red_dark = VTTService.redact_for_player(state_dark, player_character_name="Human")
    assert [t.id for t in red_dark.tokens] == ["hero-1"]

    # 2. Add static light near near_goblin -> near_goblin visible, behind_door_orc still blocked by closed door
    state_lit = state_dark.model_copy(
        update={"lights": [VTTLightSourceSchema(id="lt-1", x=125, y=125, bright_ft=20, dim_ft=40)]}
    )
    red_lit = VTTService.redact_for_player(state_lit, player_character_name="Human")
    assert [t.id for t in red_lit.tokens] == ["hero-1", "gob-near"]

    # 3. Open the door + disable global darkness -> both enemies now visible
    open_door = closed_door.model_copy(update={"is_open": True})
    state_open = state_dark.model_copy(update={"walls": [open_door], "global_darkness": False})
    red_open = VTTService.redact_for_player(state_open, player_character_name="Human")
    assert [t.id for t in red_open.tokens] == ["hero-1", "gob-near", "orc-door"]

    # 4. Explicit short vision_ft (e.g. 15ft) hides enemies further away even when lit
    short_sight_hero = hero.model_copy(update={"vision_ft": 15})
    state_short = state_open.model_copy(
        update={"tokens": [short_sight_hero, near_goblin, behind_door_orc]}
    )
    red_short = VTTService.redact_for_player(state_short, player_character_name="Human")
    assert [t.id for t in red_short.tokens] == ["hero-1", "gob-near"]

    # 5. Zero player observers with global darkness or opaque walls -> enemies stay hidden
    state_no_obs = state_dark.model_copy(update={"tokens": [near_goblin, behind_door_orc]})
    assert VTTService.redact_for_player(state_no_obs).tokens == []

    # 6. Daylight spell (60/120ft) reveals enemy 100ft away along unobstructed LOS in global darkness
    far_goblin = VTTTokenSchema(
        id="gob-far", name="Far Goblin", x=1050, y=100, is_enemy=True, is_hidden=False
    )
    daylight_hero = hero.model_copy(update={"light_bright_ft": 60, "light_dim_ft": 120})
    state_daylight = VTTStateSchema(
        is_active=True,
        grid={"width": 40, "height": 20, "cell_size": 50},
        tokens=[daylight_hero, far_goblin],
        walls=[],
        lights=[],
        dynamic_lighting_enabled=True,
        global_darkness=True,
    )
    red_daylight = VTTService.redact_for_player(state_daylight, player_character_name="Human")
    assert [t.id for t in red_daylight.tokens] == ["hero-1", "gob-far"]

    # 7. Fractional static light radius (2.5ft = 25px) preserved without int() truncation
    frac_light = VTTLightSourceSchema(id="lt-frac", x=76, y=125, bright_ft=2.5, dim_ft=2.5)
    # near_goblin center=(125,125); dist from (76,125)=49px <= 25 + 25(half-cell) = 50px (would fail if truncated to 2ft=20px -> 45px)
    state_frac = VTTStateSchema(
        is_active=True,
        tokens=[hero, near_goblin],
        walls=[],
        lights=[frac_light],
        dynamic_lighting_enabled=True,
        global_darkness=True,
    )
    red_frac = VTTService.redact_for_player(state_frac, player_character_name="Human")
    assert [t.id for t in red_frac.tokens] == ["hero-1", "gob-near"]


def test_parse_uvtt_clamps_out_of_range_coordinates_and_service_rejects_bad_vision():
    uvtt_extreme = {
        "resolution": {"map_size": {"x": 20, "y": 20}, "pixels_per_grid": 50},
        "line_of_sight": [[{"x": -1e9, "y": 1e9}, {"x": 1e9, "y": 0}]],
        "lights": [{"position": {"x": 1e8, "y": -1e8}, "range": 9999}],
    }
    scene_fields, _ = parse_uvtt_json(json.dumps(uvtt_extreme).encode("utf-8"), "Extreme Map")
    assert len(scene_fields["walls"]) == 1
    assert scene_fields["walls"][0]["x1"] == -10000.0
    assert scene_fields["walls"][0]["y1"] == 100000.0
    assert scene_fields["walls"][0]["x2"] == 100000.0
    assert len(scene_fields["lights"]) == 1
    assert scene_fields["lights"][0]["x"] == 100000.0
    assert scene_fields["lights"][0]["y"] == -10000.0

    # Non-dict map_size / map_origin degrades cleanly to defaults (no AttributeError 500)
    uvtt_non_dict_res = {
        "resolution": {"map_size": [20, 20], "map_origin": "0,0", "pixels_per_grid": 50},
    }
    safe_fields, _ = parse_uvtt_json(json.dumps(uvtt_non_dict_res).encode("utf-8"), "Fallback Map")
    assert safe_fields["grid"]["width"] == 30
    assert safe_fields["grid"]["height"] == 30

    # Service rejects booleans, NaN, and non-numeric strings cleanly
    db = _AsyncDB()
    _seed_campaign(db)
    svc = VTTService()

    async def _run():
        for bad_payload in (
            {"light_bright_ft": True},
            {"light_bright_ft": "abc"},
            {"light_bright_ft": None},
            {"light_bright_ft": float("nan")},
        ):
            res = await svc.update_token_vision(
                db, "Underdark Crypt", "hero-1", bad_payload, role="dm", verified_character=None
            )
            assert res is None

        # Explicit is_open boolean on toggle_door
        st = await svc.add_wall(
            db,
            "Underdark Crypt",
            {"x1": 100, "y1": 0, "x2": 100, "y2": 50, "is_door": True, "is_open": False},
        )
        door_id = st.walls[0].id
        st_open = await svc.toggle_door(db, "Underdark Crypt", door_id, is_open=True)
        assert st_open is not None and st_open.walls[0].is_open is True
        st_still_open = await svc.toggle_door(db, "Underdark Crypt", door_id, is_open=True)
        assert st_still_open is not None and st_still_open.walls[0].is_open is True

    asyncio.run(_run())


def test_assets_upload_35mb_cap_is_dm_only(monkeypatch):
    from server.routers import assets_router

    db = _AsyncDB()
    _seed_campaign(db)
    current_user_box = {"user": {"id": "pl-1", "username": "PlayerOne"}}

    orig_overrides = app.dependency_overrides.copy()
    orig_limiter = limiter.enabled
    limiter.enabled = False
    app.dependency_overrides[get_database] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: current_user_box["user"]

    # Shrink caps for a fast unit test: non-DM cap = 64 bytes, DM map cap = 256 bytes
    monkeypatch.setattr(assets_router, "MAX_UPLOAD_BYTES", 64)
    monkeypatch.setattr(assets_router, "MAX_MAP_UPLOAD_BYTES", 256)

    created_file = None
    try:
        client = TestClient(app)
        # 128-byte valid PNG header + padding (> 64B non-DM cap, < 256B DM map cap)
        medium_png = _TINY_PNG + (b"\x00" * (128 - len(_TINY_PNG)))

        # Non-DM player uploading kind="map" hits 413 against standard 64B cap
        pl_resp = client.post(
            "/api/v1/campaigns/Underdark%20Crypt/assets",
            data={"kind": "map"},
            files={"file": ("big_map.png", medium_png, "image/png")},
        )
        assert pl_resp.status_code == 413

        # DM uploading kind="map" succeeds under the elevated DM map cap
        current_user_box["user"] = {"id": "dm-1", "username": "DungeonMaster"}
        dm_resp = client.post(
            "/api/v1/campaigns/Underdark%20Crypt/assets",
            data={"kind": "map"},
            files={"file": ("big_map.png", medium_png, "image/png")},
        )
        assert dm_resp.status_code == 200
        created_file = dm_resp.json()["url"].split("/assets/")[-1]
    finally:
        app.dependency_overrides = orig_overrides
        limiter.enabled = orig_limiter
        if created_file:
            p = os.path.join(ASSETS_DIR, created_file)
            if os.path.exists(p):
                os.remove(p)


def test_websocket_router_walls_doors_and_player_light_rbac(monkeypatch):
    from server.routers import websocket_router

    db = _AsyncDB()
    _seed_campaign(db)
    db._raw["characters"].insert_one(
        {
            "char_id": "char-aelar",
            "char_name": "Aelar",
            "owner_id": "pl-1",
            "active_campaign": "Underdark Crypt",
        }
    )

    orig_overrides = app.dependency_overrides.copy()
    app.dependency_overrides[get_database] = lambda: db

    async def _fake_get_db():
        return db

    async def _fake_ws_auth(token: str):
        if token == "dm-token":
            return {"id": "dm-1", "username": "DungeonMaster", "must_change_password": False}
        if token == "pl-token":
            return {"id": "pl-1", "username": "PlayerOne", "must_change_password": False}
        return None

    monkeypatch.setattr(websocket_router, "get_database", _fake_get_db)
    monkeypatch.setattr(websocket_router, "get_current_user_from_token", _fake_ws_auth)

    def _recv_type(ws, expected: str):
        for _ in range(6):
            msg = ws.receive_json()
            if msg.get("type") == expected:
                return msg
        raise AssertionError(f"Expected message type {expected!r} not received")

    try:
        client = TestClient(app)
        with (
            client.websocket_connect("/ws/campaigns/Underdark%20Crypt") as dm_ws,
            client.websocket_connect("/ws/campaigns/Underdark%20Crypt") as pl_ws,
        ):
            dm_ws.send_json({"type": "auth", "token": "dm-token"})
            assert dm_ws.receive_json()["type"] == "presence_sync"
            pl_ws.send_json({"type": "auth", "token": "pl-token", "character": "Aelar"})
            assert pl_ws.receive_json()["type"] == "presence_sync"

            # 1. DM adds a closed door -> both receive vtt_sync
            dm_ws.send_json(
                {
                    "type": "vtt_wall_add",
                    "payload": {
                        "x1": 200,
                        "y1": 0,
                        "x2": 200,
                        "y2": 400,
                        "is_door": True,
                        "is_open": False,
                    },
                }
            )
            dm_sync = _recv_type(dm_ws, "vtt_sync")
            pl_sync = _recv_type(pl_ws, "vtt_sync")
            assert len(dm_sync["payload"]["walls"]) == 1
            door_id = dm_sync["payload"]["walls"][0]["id"]
            assert [t["id"] for t in pl_sync["payload"]["tokens"]] == ["hero-1"]

            # 2. Player attempts to add a wall -> ignored (no state mutation); then lights own torch -> succeeds
            pl_ws.send_json(
                {
                    "type": "vtt_wall_add",
                    "payload": {"x1": 0, "y1": 0, "x2": 100, "y2": 100},
                }
            )
            pl_ws.send_json(
                {
                    "type": "vtt_token_vision",
                    "payload": {"token_id": "hero-1", "light_bright_ft": 20, "light_dim_ft": 40},
                }
            )
            dm_after = _recv_type(dm_ws, "vtt_sync")
            pl_after = _recv_type(pl_ws, "vtt_sync")
            assert len(dm_after["payload"]["walls"]) == 1  # player wall add rejected
            hero_dm = next(t for t in dm_after["payload"]["tokens"] if t["id"] == "hero-1")
            assert hero_dm["light_bright_ft"] == 20
            assert hero_dm["light_dim_ft"] == 40
            assert pl_after["type"] == "vtt_sync"

            # 3. DM toggles door explicitly open
            dm_ws.send_json(
                {"type": "vtt_door_toggle", "payload": {"id": door_id, "is_open": True}}
            )
            dm_door = _recv_type(dm_ws, "vtt_sync")
            _ = _recv_type(pl_ws, "vtt_sync")
            assert dm_door["payload"]["walls"][0]["is_open"] is True
    finally:
        app.dependency_overrides = orig_overrides


def test_campaign_map_library_original_name_and_dm_only_delete_rbac():
    from fastapi.testclient import TestClient

    from server.db_async import get_database
    from server.dependencies.auth import get_current_user
    from server.main import app

    db = _AsyncDB()
    _seed_campaign(db, "Map Library Keep")
    db._raw["campaign_members"].insert_many(
        [
            {"campaign_id": "Map Library Keep", "user_id": "dm-1", "role": "dm"},
            {"campaign_id": "Map Library Keep", "user_id": "pl-1", "role": "player"},
        ]
    )

    current_user_box = {"user": {"id": "dm-1", "username": "DungeonMaster"}}

    async def _override_db():
        return db

    async def _override_user():
        return current_user_box["user"]

    orig_overrides = app.dependency_overrides.copy()
    app.dependency_overrides[get_database] = _override_db
    app.dependency_overrides[get_current_user] = _override_user

    uploaded_filename = None
    try:
        client = TestClient(app)

        # 1. DM uploads map with readable filename -> original_name stored & returned
        up = client.post(
            "/api/v1/campaigns/Map%20Library%20Keep/assets",
            files={"file": ("Goblin Cavern.png", _TINY_PNG, "image/png")},
            data={"kind": "map"},
        )
        assert up.status_code == 200
        up_body = up.json()
        uploaded_filename = up_body["filename"]
        assert up_body["original_name"] == "Goblin Cavern.png"
        assert up_body["kind"] == "map"

        # 2. List maps returns original_name
        listed = client.get("/api/v1/campaigns/Map%20Library%20Keep/assets?kind=map")
        assert listed.status_code == 200
        items = listed.json()
        assert len(items) == 1
        assert items[0]["filename"] == uploaded_filename
        assert items[0]["original_name"] == "Goblin Cavern.png"

        # 3. Non-DM player is strictly forbidden (403) from deleting map asset
        current_user_box["user"] = {"id": "pl-1", "username": "PlayerOne"}
        forbid = client.delete(f"/api/v1/campaigns/Map%20Library%20Keep/assets/{uploaded_filename}")
        assert forbid.status_code == 403

        # 4. DM deletes map asset -> DB row and disk file removed
        current_user_box["user"] = {"id": "dm-1", "username": "DungeonMaster"}
        deleted = client.delete(
            f"/api/v1/campaigns/Map%20Library%20Keep/assets/{uploaded_filename}"
        )
        assert deleted.status_code == 200
        assert deleted.json()["status"] == "deleted"
        assert not os.path.exists(os.path.join(ASSETS_DIR, uploaded_filename))

        after = client.get("/api/v1/campaigns/Map%20Library%20Keep/assets?kind=map")
        assert after.status_code == 200
        assert after.json() == []
        uploaded_filename = None
    finally:
        app.dependency_overrides = orig_overrides
        if uploaded_filename:
            p = os.path.join(ASSETS_DIR, uploaded_filename)
            if os.path.exists(p):
                os.remove(p)
