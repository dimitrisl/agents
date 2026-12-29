"""Comprehensive tests for standalone Map Studio (`/api/v1/maps`)."""

from __future__ import annotations

import base64
import json
import os
from unittest.mock import patch

import mongomock
from fastapi.testclient import TestClient

from backend.services.map_studio_service import generate_map_blueprint, generate_procedural_map
from backend.services.uvtt_import_service import ASSETS_DIR
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.main import app
from server.rate_limiter import limiter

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

    def __aiter__(self):
        self._iter = iter(self._cursor)
        return self

    async def __anext__(self):
        try:
            return next(self._iter)
        except StopIteration as exc:
            raise StopAsyncIteration from exc


class _AsyncCol:
    def __init__(self, col):
        self._col = col

    async def find_one(self, *args, **kwargs):
        return self._col.find_one(*args, **kwargs)

    async def insert_one(self, *args, **kwargs):
        return self._col.insert_one(*args, **kwargs)

    async def update_one(self, *args, **kwargs):
        return self._col.update_one(*args, **kwargs)

    async def find_one_and_update(self, *args, **kwargs):
        return self._col.find_one_and_update(*args, **kwargs)

    async def find_one_and_delete(self, *args, **kwargs):
        return self._col.find_one_and_delete(*args, **kwargs)

    async def delete_one(self, *args, **kwargs):
        return self._col.delete_one(*args, **kwargs)

    async def delete_many(self, *args, **kwargs):
        return self._col.delete_many(*args, **kwargs)

    async def count_documents(self, *args, **kwargs):
        return self._col.count_documents(*args, **kwargs)

    def find(self, *args, **kwargs):
        return _AsyncCursor(self._col.find(*args, **kwargs))


class _AsyncDB:
    def __init__(self):
        self._raw = mongomock.MongoClient()["test_map_studio"]

    def __getitem__(self, name):
        return _AsyncCol(self._raw[name])


def test_procedural_map_generator_indoor_and_outdoor():
    dungeon = generate_procedural_map("Goblin sanctum", "dungeon", 24, 18, seed=42)
    assert dungeon.source == "procedural"
    assert len(dungeon.tiles) > 0
    assert len(dungeon.walls) > 0
    assert any(w.is_door for w in dungeon.walls)
    assert len(dungeon.lights) > 0
    assert len(dungeon.props) > 0

    forest = generate_procedural_map("Ambush clearing", "forest", 20, 16, seed=7)
    assert forest.source == "procedural"
    assert len(forest.tiles) == 20 * 16
    assert any(p.type == "campfire" for p in forest.props)
    assert len(forest.lights) >= 1


def test_ai_map_blueprint_falls_back_gracefully_without_key():
    with patch(
        "backend.services.map_studio_service.generate_ai_json", side_effect=RuntimeError("no key")
    ):
        bp = generate_map_blueprint("Haunted tavern", "tavern", 22, 16, seed=99)
    assert bp.source == "procedural"
    assert bp.theme == "tavern"
    assert len(bp.tiles) > 0
    assert len(bp.walls) > 0


def test_user_maps_crud_isolation_ai_uvtt_and_send_to_campaign():
    db = _AsyncDB()
    db._raw["campaigns"].insert_one(
        {
            "campaign_name": "Studio Campaign",
            "owner_id": "u1",
            "dnd_edition": "2024 Revision (5.5e)",
        }
    )
    db._raw["campaign_members"].insert_many(
        [
            {"campaign_id": "Studio Campaign", "user_id": "u1", "role": "dm"},
            {"campaign_id": "Studio Campaign", "user_id": "u2", "role": "player"},
        ]
    )

    user_box = {"user": {"id": "u1", "username": "cartographer"}}

    async def _get_db():
        return db

    async def _get_user():
        return user_box["user"]

    orig_overrides = app.dependency_overrides.copy()
    orig_limiter = limiter.enabled
    app.dependency_overrides[get_database] = _get_db
    app.dependency_overrides[get_current_user] = _get_user
    limiter.enabled = False

    created_files: list[str] = []
    try:
        client = TestClient(app)

        # 1. User 1 creates a personal map with tiles, walls, lights, props
        r_create = client.post(
            "/api/v1/maps",
            json={
                "name": "Crypt Entrance",
                "width": 20,
                "height": 16,
                "theme": "dungeon",
                "tiles": {"2,2": "stone", "999,999": "stone", "3,2": "bad_terrain"},
                "walls": [
                    {
                        "id": "w1",
                        "x1": 100,
                        "y1": 100,
                        "x2": 200,
                        "y2": 100,
                        "blocks_light": True,
                        "is_door": False,
                        "is_open": False,
                    }
                ],
                "lights": [{"id": "l1", "x": 150, "y": 150, "bright_ft": 20, "dim_ft": 40}],
                "props": [{"id": "p1", "type": "altar", "x": 150, "y": 150, "scale": 1.0}],
            },
        )
        assert r_create.status_code == 201
        m = r_create.json()
        map_id = m["map_id"]
        # Out-of-bounds & invalid terrains stripped cleanly
        assert m["tiles"] == {"2,2": "stone"}

        # 2. User 2 CANNOT list, read, update, delete, or send User 1's map
        user_box["user"] = {"id": "u2", "username": "intruder"}
        assert client.get("/api/v1/maps").json() == []
        assert client.get(f"/api/v1/maps/{map_id}").status_code == 404
        assert client.put(f"/api/v1/maps/{map_id}", json={"name": "Hijacked"}).status_code == 404
        assert client.delete(f"/api/v1/maps/{map_id}").status_code == 404

        # 3. User 1 updates & sends map with PNG snapshot to DM campaign
        user_box["user"] = {"id": "u1", "username": "cartographer"}
        r_upd = client.put(
            f"/api/v1/maps/{map_id}",
            json={"name": "Crypt Entrance v2", "tiles": {"2,2": "stone", "3,2": "marble"}},
        )
        assert r_upd.status_code == 200
        assert r_upd.json()["name"] == "Crypt Entrance v2"

        b64_png = "data:image/png;base64," + base64.b64encode(_TINY_PNG).decode("ascii")
        r_send = client.post(
            f"/api/v1/maps/{map_id}/send-to-campaign",
            json={
                "campaign_name": "Studio Campaign",
                "scene_name": "Crypt Scene",
                "image_data_url": b64_png,
            },
        )
        assert r_send.status_code == 201
        scene = r_send.json()
        assert scene["name"] == "Crypt Scene"
        assert scene["is_active_scene"] is False
        assert scene["dynamic_lighting_enabled"] is True
        assert len(scene["walls"]) == 1
        assert len(scene["lights"]) == 1
        assert "/assets/" in scene["grid"]["background_image_url"]
        asset_fname = scene["grid"]["background_image_url"].split("/assets/")[-1]
        created_files.append(asset_fname)

        # 3b. User 1 sends WebP snapshot (preferred compact format) & invalid magic is rejected
        fake_webp = b"RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00\x30\x01\x00\x9d\x01\x2a\x01\x00\x01\x00\x00\x00"
        b64_webp = "data:image/webp;base64," + base64.b64encode(fake_webp).decode("ascii")
        r_send_webp = client.post(
            f"/api/v1/maps/{map_id}/send-to-campaign",
            json={
                "campaign_name": "Studio Campaign",
                "scene_name": "Crypt WebP",
                "image_data_url": b64_webp,
            },
        )
        assert r_send_webp.status_code == 201
        webp_url = r_send_webp.json()["grid"]["background_image_url"]
        assert webp_url.endswith(".webp")
        created_files.append(webp_url.split("/assets/")[-1])

        bad_webp = "data:image/webp;base64," + base64.b64encode(b"not-a-webp-file").decode("ascii")
        r_bad = client.post(
            f"/api/v1/maps/{map_id}/send-to-campaign",
            json={"campaign_name": "Studio Campaign", "image_data_url": bad_webp},
        )
        assert r_bad.status_code == 400

        # 4. Non-DM player cannot send their own map to someone else's campaign (403)
        user_box["user"] = {"id": "u2", "username": "player"}
        p_map = client.post("/api/v1/maps", json={"name": "Player Map"}).json()
        forbid = client.post(
            f"/api/v1/maps/{p_map['map_id']}/send-to-campaign",
            json={"campaign_name": "Studio Campaign"},
        )
        assert forbid.status_code == 403

        # 5. User 1 imports .dd2vtt directly into personal Map Studio library
        user_box["user"] = {"id": "u1", "username": "cartographer"}
        uvtt_bytes = json.dumps(
            {
                "resolution": {"map_size": {"x": 20, "y": 15}, "pixels_per_grid": 50},
                "line_of_sight": [[{"x": 0, "y": 0}, {"x": 5, "y": 0}]],
                "portals": [],
                "lights": [{"position": {"x": 4, "y": 4}, "range": 3}],
                "image": base64.b64encode(_TINY_PNG).decode("ascii"),
            }
        ).encode("utf-8")
        r_imp = client.post(
            "/api/v1/maps/import-uvtt",
            files={"file": ("cavern.dd2vtt", uvtt_bytes, "application/json")},
        )
        assert r_imp.status_code == 201
        imp = r_imp.json()
        assert len(imp["walls"]) == 1
        assert len(imp["lights"]) == 1
        imp_doc = db._raw["user_maps"].find_one({"map_id": imp["map_id"]})
        if imp_doc and imp_doc.get("base_image_filename"):
            created_files.append(imp_doc["base_image_filename"])

        # 6. Duplicate personal map creates an isolated copy (including base image on disk)
        r_dup = client.post(f"/api/v1/maps/{imp['map_id']}/duplicate")
        assert r_dup.status_code == 201
        dup = r_dup.json()
        assert dup["map_id"] != imp["map_id"]
        assert dup["name"].endswith("(Copy)")
        assert len(dup["walls"]) == 1
        assert len(dup["lights"]) == 1
        dup_doc = db._raw["user_maps"].find_one({"map_id": dup["map_id"]})
        if dup_doc and dup_doc.get("base_image_filename"):
            assert dup_doc["base_image_filename"] != imp_doc["base_image_filename"]
            created_files.append(dup_doc["base_image_filename"])

        # User 2 CANNOT duplicate User 1's map
        user_box["user"] = {"id": "u2", "username": "intruder"}
        assert client.post(f"/api/v1/maps/{imp['map_id']}/duplicate").status_code == 404
        user_box["user"] = {"id": "u1", "username": "cartographer"}

        # Rename duplicate cleanly without affecting original
        r_ren = client.put(f"/api/v1/maps/{dup['map_id']}", json={"name": "Cavern Variant B"})
        assert r_ren.status_code == 200
        assert r_ren.json()["name"] == "Cavern Variant B"
        assert client.get(f"/api/v1/maps/{imp['map_id']}").json()["name"] != "Cavern Variant B"

        # 7. Delete personal map cleans up DB doc and disk image (leaving duplicate image intact)
        assert client.delete(f"/api/v1/maps/{imp['map_id']}").status_code == 200
        assert client.get(f"/api/v1/maps/{imp['map_id']}").status_code == 404
        if dup_doc and dup_doc.get("base_image_filename"):
            assert os.path.exists(os.path.join(ASSETS_DIR, dup_doc["base_image_filename"]))

        # 7. AI generate endpoint works cleanly with mocked AI response
        with patch(
            "backend.services.map_studio_service.generate_ai_json",
            side_effect=RuntimeError("offline"),
        ):
            r_ai = client.post(
                "/api/v1/maps/ai-generate",
                json={
                    "prompt": "Bandit camp",
                    "theme": "forest",
                    "width": 20,
                    "height": 14,
                    "seed": 5,
                },
            )
        assert r_ai.status_code == 200
        assert r_ai.json()["theme"] == "forest"
        assert len(r_ai.json()["tiles"]) > 0

        # 8. Upload background image, verify owner-only GET /image, clear_base_image & shrink pruning
        r_up = client.post(
            f"/api/v1/maps/{map_id}/upload-image",
            files={"file": ("bg.png", _TINY_PNG, "image/png")},
        )
        assert r_up.status_code == 200
        assert r_up.json()["base_image_url"] == f"/api/v1/maps/{map_id}/image"
        up_doc = db._raw["user_maps"].find_one({"map_id": map_id})
        up_fname = up_doc["base_image_filename"]
        created_files.append(up_fname)

        assert client.get(f"/api/v1/maps/{map_id}/image").status_code == 200
        user_box["user"] = {"id": "u2", "username": "intruder"}
        assert client.get(f"/api/v1/maps/{map_id}/image").status_code == 404
        user_box["user"] = {"id": "u1", "username": "cartographer"}

        # Clear background image removes DB reference and disk file
        r_clr = client.put(f"/api/v1/maps/{map_id}", json={"clear_base_image": True})
        assert r_clr.status_code == 200
        assert r_clr.json()["base_image_url"] == ""
        assert not os.path.exists(os.path.join(ASSETS_DIR, up_fname))

        # Shrinking width/height without explicit tiles prunes out-of-bounds keys
        r_big = client.put(
            f"/api/v1/maps/{map_id}",
            json={"width": 12, "height": 12, "tiles": {"2,2": "stone", "11,11": "marble"}},
        )
        assert r_big.status_code == 200
        assert "11,11" in r_big.json()["tiles"]
        r_shrink = client.put(f"/api/v1/maps/{map_id}", json={"width": 8, "height": 8})
        assert r_shrink.status_code == 200
        assert r_shrink.json()["tiles"] == {"2,2": "stone"}
    finally:
        app.dependency_overrides = orig_overrides
        limiter.enabled = orig_limiter
        for fname in created_files:
            path = os.path.join(ASSETS_DIR, fname)
            if os.path.exists(path):
                os.remove(path)


def test_ai_map_blueprint_success_clamps_dim_light_and_schema_bounds():
    import pytest
    from pydantic import ValidationError

    from backend.core.map_studio_schemas import MapPropSchema

    with pytest.raises(ValidationError):
        MapPropSchema(id="p1", type="rock", x=float("inf"), y=10.0)

    mock_bp = {
        "name": "Ember Sanctum",
        "description": "Volcanic ritual hall",
        "rooms": [{"x": 2, "y": 2, "w": 8, "h": 6, "terrain": "stone"}],
        "props": [{"type": "altar", "col": 5, "row": 4, "scale": 1.0}],
        "lights": [{"col": 5, "row": 4, "bright_ft": 40, "dim_ft": 15, "color": "#ff9933"}],
    }
    with patch("backend.services.map_studio_service.generate_ai_json", return_value=mock_bp):
        bp = generate_map_blueprint("Volcanic ritual hall", "dungeon", 20, 14, seed=1)
    assert bp.source == "ai"
    assert bp.name == "Ember Sanctum"
    assert bp.lights[0].dim_ft >= bp.lights[0].bright_ft


def test_delete_user_cascade_cleans_user_maps_and_images():
    import asyncio

    from backend.services.user_admin_service import build_deletion_preview, delete_user_cascade

    db = _AsyncDB()
    db._raw["users"].insert_one({"id": "del_u1", "username": "map_maker", "is_admin": False})
    db._raw["users"].insert_one({"id": "adm_1", "username": "admin", "is_admin": True})

    os.makedirs(ASSETS_DIR, exist_ok=True)
    test_fname = "test_cascade_map_img_001.png"
    full_path = os.path.join(ASSETS_DIR, test_fname)
    with open(full_path, "wb") as f:
        f.write(_TINY_PNG)

    db._raw["user_maps"].insert_one(
        {
            "map_id": "map_del_1",
            "owner_id": "del_u1",
            "name": "Temp Map",
            "base_image_filename": test_fname,
        }
    )

    try:
        preview = asyncio.run(build_deletion_preview(db, "del_u1"))
        assert preview.user_maps_to_delete == 1
        assert preview.map_images_to_delete == 1

        report = asyncio.run(
            delete_user_cascade(db, "del_u1", {"id": "adm_1", "username": "admin"})
        )
        assert report.deleted is True
        assert db._raw["user_maps"].count_documents({"owner_id": "del_u1"}) == 0
        assert not os.path.exists(full_path)
    finally:
        if os.path.exists(full_path):
            os.remove(full_path)
