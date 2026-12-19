"""
Regression & integration tests for Ticket #265 — VTT Tactical Upgrades:
- AoE Spell Templates (sphere, cone, cube, line) CRUD, cap (20), server-generated IDs, and RBAC.
- Freehand Tactical Annotations CRUD, point/stroke caps, and ownership Undo/Clear RBAC.
- Non-finite float (NaN/Infinity) rejection on AoE & Annotation Pydantic schemas.
- Ephemeral Map Pings validation, color sanitization, server-stamped sender, and 400ms rate limit.
- Ambient Vibe Shift DM-only persistence & WebSocket broadcast.
- Anti-spoiler redaction: hidden enemy tokens never leak alongside active AoE/annotations.
"""

from __future__ import annotations

import asyncio

import mongomock
import pytest
from pydantic import ValidationError

from backend.core.schemas import (
    VTTAnnotationPointSchema,
    VTTAoeTemplateSchema,
    VTTTokenSchema,
)
from backend.services.vtt_service import (
    MAX_ANNOTATIONS,
    MAX_AOE_TEMPLATES,
    VTTService,
)


class _AsyncCol:
    def __init__(self, col):
        self._col = col

    async def find_one(self, *args, **kwargs):
        return self._col.find_one(*args, **kwargs)

    async def find_one_and_update(self, *args, **kwargs):
        return self._col.find_one_and_update(*args, **kwargs)

    async def update_one(self, *args, **kwargs):
        return self._col.update_one(*args, **kwargs)

    async def insert_one(self, *args, **kwargs):
        return self._col.insert_one(*args, **kwargs)

    async def count_documents(self, *args, **kwargs):
        return self._col.count_documents(*args, **kwargs)

    def find(self, *args, **kwargs):
        return self._col.find(*args, **kwargs)


class _AsyncDB:
    def __init__(self):
        self._raw = mongomock.MongoClient()["vtt_tactical_265_test"]

    def __getitem__(self, name: str):
        return _AsyncCol(self._raw[name])


def _seed_campaign(db: _AsyncDB, name: str = "Tactical Arena") -> str:
    scene_id = "scene-265-1"
    db._raw["campaigns"].insert_one(
        {
            "campaign_name": name,
            "vtt_state": {"is_active": True, "active_scene_id": scene_id},
        }
    )
    db._raw["campaign_scenes"].insert_one(
        {
            "scene_id": scene_id,
            "campaign_name": name,
            "name": "Boss Chamber",
            "grid": {"width": 20, "height": 20, "cell_size": 50},
            "tokens": [
                VTTTokenSchema(
                    id="hero-1",
                    name="Aelar",
                    x=100,
                    y=100,
                    size=1,
                    is_enemy=False,
                    is_hidden=False,
                ).model_dump(),
                VTTTokenSchema(
                    id="hidden-assassin",
                    name="Shadow Assassin",
                    x=150,
                    y=100,
                    size=1,
                    is_enemy=True,
                    hp=55,
                    max_hp=55,
                    is_hidden=True,
                ).model_dump(),
            ],
            "fog": {"enabled": False, "revealed": []},
            "aoe_templates": [],
            "annotations": [],
        }
    )
    return scene_id


def test_aoe_templates_crud_ownership_cap_and_redaction():
    db = _AsyncDB()
    _seed_campaign(db)
    svc = VTTService()

    async def _run():
        # Player 1 places a 20ft Fireball sphere (client-supplied id must be replaced server-side)
        st = await svc.add_aoe_template(
            db,
            "Tactical Arena",
            {
                "id": "spoofed-client-id",
                "shape": "sphere",
                "size_ft": 20,
                "origin_x": 125.0,
                "origin_y": 125.0,
                "angle_deg": 0.0,
                "color": "#f97316",
                "label": "Fireball",
            },
            user_id="player-1",
        )
        assert len(st.aoe_templates) == 1
        p1_id = st.aoe_templates[0].id
        assert p1_id != "spoofed-client-id"
        assert st.aoe_templates[0].owner_id == "player-1"

        # Player redaction preserves AoE but MUST strip hidden enemy token
        redacted = VTTService.redact_for_player(st, player_character_name="Aelar")
        assert len(redacted.aoe_templates) == 1
        assert [t.id for t in redacted.tokens] == ["hero-1"]

        # Player 2 cannot delete Player 1's AoE
        st_after_p2 = await svc.remove_aoe_template(
            db, "Tactical Arena", p1_id, role="player", user_id="player-2"
        )
        assert len(st_after_p2.aoe_templates) == 1

        # DM places a Cone and sanitizes invalid color
        st_dm_add = await svc.add_aoe_template(
            db,
            "Tactical Arena",
            {
                "shape": "cone",
                "size_ft": 30,
                "origin_x": 200.0,
                "origin_y": 200.0,
                "angle_deg": 45.0,
                "color": "javascript:alert(1)",
            },
            user_id="dm-1",
        )
        assert len(st_dm_add.aoe_templates) == 2
        dm_id = st_dm_add.aoe_templates[1].id
        assert st_dm_add.aoe_templates[1].color == "#f97316"

        # Player 1 clear only removes Player 1's templates, leaving DM's intact
        st_p1_clear = await svc.clear_aoe_templates(
            db, "Tactical Arena", role="player", user_id="player-1"
        )
        assert [a.id for a in st_p1_clear.aoe_templates] == [dm_id]

        # Cap enforcement: pushing beyond MAX_AOE_TEMPLATES keeps latest MAX_AOE_TEMPLATES
        for _ in range(MAX_AOE_TEMPLATES + 5):
            st_cap = await svc.add_aoe_template(
                db,
                "Tactical Arena",
                {"shape": "cube", "size_ft": 15, "origin_x": 50, "origin_y": 50},
                user_id="dm-1",
            )
        assert len(st_cap.aoe_templates) == MAX_AOE_TEMPLATES

        # DM clear removes all
        st_cleared = await svc.clear_aoe_templates(db, "Tactical Arena", role="dm", user_id="dm-1")
        assert st_cleared.aoe_templates == []

    asyncio.run(_run())


def test_annotations_crud_caps_and_ownership_undo_clear():
    db = _AsyncDB()
    _seed_campaign(db)
    svc = VTTService()

    async def _run():
        # Single-point stroke is rejected
        ignored = await svc.add_annotation(
            db, "Tactical Arena", {"points": [{"x": 10, "y": 10}]}, "p1", "Aelar"
        )
        assert ignored is None

        # Valid strokes from DM and Player 1 (with >120 pts truncated to 120)
        long_pts = [{"x": float(i), "y": float(i)} for i in range(150)]
        st1 = await svc.add_annotation(
            db,
            "Tactical Arena",
            {"points": long_pts, "color": "#ef4444"},
            user_id="dm-1",
            author_name="DM",
        )
        assert st1 is not None
        assert len(st1.annotations) == 1
        dm_ann_id = st1.annotations[0].id
        assert len(st1.annotations[0].points) == 120

        st2 = await svc.add_annotation(
            db,
            "Tactical Arena",
            {"points": [{"x": 10, "y": 20}, {"x": 80, "y": 90}], "color": "#22c55e"},
            user_id="p1",
            author_name="Aelar",
        )
        assert len(st2.annotations) == 2

        # Player 2 undo does nothing (owns no strokes)
        st_p2_undo = await svc.undo_annotation(db, "Tactical Arena", role="player", user_id="p2")
        assert len(st_p2_undo.annotations) == 2

        # Player 1 undo removes only their own stroke
        st_p1_undo = await svc.undo_annotation(db, "Tactical Arena", role="player", user_id="p1")
        assert [a.id for a in st_p1_undo.annotations] == [dm_ann_id]

        # Cap check: pushing beyond MAX_ANNOTATIONS slices cleanly
        for _ in range(MAX_ANNOTATIONS + 4):
            st_cap = await svc.add_annotation(
                db,
                "Tactical Arena",
                {"points": [{"x": 0, "y": 0}, {"x": 10, "y": 10}]},
                user_id="dm-1",
                author_name="DM",
            )
        assert len(st_cap.annotations) == MAX_ANNOTATIONS

        # DM clear wipes all
        st_empty = await svc.clear_annotations(db, "Tactical Arena", role="dm", user_id="dm-1")
        assert st_empty.annotations == []

    asyncio.run(_run())


def test_remove_annotation_by_id_and_ownership_rbac():
    db = _AsyncDB()
    _seed_campaign(db)
    svc = VTTService()

    async def _run():
        s1 = await svc.add_annotation(
            db,
            "Tactical Arena",
            {"points": [{"x": 0, "y": 0}, {"x": 40, "y": 40}], "color": "#ef4444"},
            user_id="dm-1",
            author_name="DM",
        )
        dm_id = s1.annotations[0].id

        s2 = await svc.add_annotation(
            db,
            "Tactical Arena",
            {"points": [{"x": 100, "y": 100}, {"x": 140, "y": 140}], "color": "#38bdf8"},
            user_id="p1",
            author_name="Aelar",
        )
        p1_id = s2.annotations[-1].id

        s3 = await svc.add_annotation(
            db,
            "Tactical Arena",
            {"points": [{"x": 200, "y": 200}, {"x": 240, "y": 240}], "color": "#22c55e"},
            user_id="p2",
            author_name="Thorin",
        )
        p2_id = s3.annotations[-1].id

        # Player 1 CANNOT erase DM's or Player 2's stroke
        st_blocked = await svc.remove_annotation(
            db, "Tactical Arena", dm_id, role="player", user_id="p1"
        )
        assert [a.id for a in st_blocked.annotations] == [dm_id, p1_id, p2_id]

        # Player 1 CAN erase their own specific middle stroke (leaving DM & P2 intact)
        st_p1_removed = await svc.remove_annotation(
            db, "Tactical Arena", p1_id, role="player", user_id="p1"
        )
        assert [a.id for a in st_p1_removed.annotations] == [dm_id, p2_id]

        # Empty ID is a safe no-op
        st_noop = await svc.remove_annotation(db, "Tactical Arena", "", role="dm", user_id="dm-1")
        assert [a.id for a in st_noop.annotations] == [dm_id, p2_id]

        # DM CAN erase any player's stroke directly by ID
        st_dm_removed = await svc.remove_annotation(
            db, "Tactical Arena", p2_id, role="dm", user_id="dm-1"
        )
        assert [a.id for a in st_dm_removed.annotations] == [dm_id]

    asyncio.run(_run())


def test_vibe_shift_persistence_and_ping_validation():
    db = _AsyncDB()
    _seed_campaign(db)
    svc = VTTService()

    async def _run():
        preset = await svc.set_vibe_preset(db, "Tactical Arena", "boss_lair")
        assert preset == "boss_lair"

        # Hydrated VTTState includes vibe_preset even after subsequent fog/sync reads
        st = await svc.get_vtt_state(db, "Tactical Arena")
        assert st.vibe_preset == "boss_lair"
        st_fog = await svc.toggle_fog(db, "Tactical Arena", True)
        assert st_fog.vibe_preset == "boss_lair"

        # Invalid preset raises ValueError
        with pytest.raises(ValueError):
            await svc.set_vibe_preset(db, "Tactical Arena", "invalid_mood")

        # Clearing returns None
        cleared = await svc.set_vibe_preset(db, "Tactical Arena", None)
        assert cleared is None
        st_cleared = await svc.get_vtt_state(db, "Tactical Arena")
        assert st_cleared.vibe_preset is None

    asyncio.run(_run())

    # Ping validation: in-bounds + sanitized color + server-stamped sender
    valid_ping = VTTService.build_ping_payload(
        {"x": 250, "y": 300, "color": "not-a-color", "sender": "SpoofedDM"},
        width=20,
        height=20,
        cell_size=50,
        sender_name="Aelar",
    )
    assert valid_ping is not None
    assert valid_ping["sender"] == "Aelar"
    assert valid_ping["color"] == "#f59e0b"

    # Out-of-bounds ping is dropped
    assert (
        VTTService.build_ping_payload(
            {"x": 99999, "y": 10}, width=20, height=20, cell_size=50, sender_name="Aelar"
        )
        is None
    )


def test_non_finite_floats_rejected_by_aoe_and_annotation_schemas():
    with pytest.raises(ValidationError):
        VTTAoeTemplateSchema(shape="sphere", size_ft=20, origin_x=float("nan"), origin_y=10.0)
    with pytest.raises(ValidationError):
        VTTAoeTemplateSchema(shape="cone", size_ft=15, origin_x=10.0, origin_y=float("inf"))
    with pytest.raises(ValidationError):
        VTTAnnotationPointSchema(x=float("nan"), y=5.0)
    with pytest.raises(ValidationError):
        VTTAnnotationPointSchema(x=5.0, y=float("-inf"))


def test_websocket_vibe_shift_dm_only_and_ping_rate_limit(monkeypatch):
    from fastapi.testclient import TestClient

    from server.main import app
    from server.routers import websocket_router

    db = _AsyncDB()
    _seed_campaign(db, "WS Arena")
    db._raw["campaign_members"].insert_many(
        [
            {"campaign_id": "WS Arena", "user_id": "dm-u1", "role": "dm"},
            {"campaign_id": "WS Arena", "user_id": "pl-u2", "role": "player"},
        ]
    )

    async def _fake_get_db():
        return db

    async def _fake_user(token: str):
        if token == "dm-tok":
            return {"id": "dm-u1", "username": "DungeonMaster", "must_change_password": False}
        return {"id": "pl-u2", "username": "PlayerTwo", "must_change_password": False}

    monkeypatch.setattr(websocket_router, "get_database", _fake_get_db)
    monkeypatch.setattr(websocket_router, "get_current_user_from_token", _fake_user)

    client = TestClient(app)
    with (
        client.websocket_connect("/ws/campaigns/WS%20Arena") as dm_ws,
        client.websocket_connect("/ws/campaigns/WS%20Arena") as pl_ws,
    ):
        dm_ws.send_json({"type": "auth", "token": "dm-tok"})
        assert dm_ws.receive_json()["type"] == "presence_sync"
        pl_ws.send_json({"type": "auth", "token": "pl-tok"})
        assert pl_ws.receive_json()["type"] == "presence_sync"

        # Player vibe_shift must be ignored (no broadcast, DB stays None)
        pl_ws.send_json({"type": "vibe_shift", "payload": {"preset": "boss_lair"}})
        # Immediate player ping #1 succeeds and stamps verified username; rapid ping #2 is rate-limited
        pl_ws.send_json(
            {"type": "vtt_ping", "payload": {"x": 100, "y": 100, "sender": "SpoofedDM"}}
        )
        pl_ws.send_json({"type": "vtt_ping", "payload": {"x": 200, "y": 200}})

        msg_dm = dm_ws.receive_json()
        assert msg_dm["type"] == "vtt_ping"
        assert msg_dm["payload"]["sender"] == "PlayerTwo"
        assert msg_dm["payload"]["x"] == 100.0
        _ = pl_ws.receive_json()

        # DM vibe_shift succeeds and broadcasts to player
        dm_ws.send_json({"type": "vibe_shift", "payload": {"preset": "tavern"}})
        vibe_dm = dm_ws.receive_json()
        vibe_pl = pl_ws.receive_json()
        assert vibe_dm == {"type": "vibe_shift", "payload": {"preset": "tavern"}}
        assert vibe_pl == {"type": "vibe_shift", "payload": {"preset": "tavern"}}


def test_move_tokens_batch_dm_atomic_and_player_rbac_blocked():
    db = _AsyncDB()
    _seed_campaign(db)
    svc = VTTService()

    async def _run():
        await svc.add_token(
            db,
            "Tactical Arena",
            {
                "id": "p1",
                "name": "Seraphina",
                "x": 50,
                "y": 50,
                "size": 1,
                "is_enemy": False,
                "hp": 20,
                "max_hp": 25,
                "light_bright_ft": 20,
                "light_dim_ft": 40,
            },
        )
        await svc.add_token(
            db,
            "Tactical Arena",
            {"id": "p2", "name": "Kaelen", "x": 100, "y": 50, "size": 1, "is_enemy": False},
        )
        await svc.add_token(
            db,
            "Tactical Arena",
            {"id": "e1", "name": "Goblin", "x": 300, "y": 300, "size": 1, "is_enemy": True},
        )

        # Player role MUST NOT be able to batch-move tokens
        st_blocked = await svc.move_tokens_batch(
            db,
            "Tactical Arena",
            [{"token_id": "p1", "x": 400, "y": 400}, {"token_id": "p2", "x": 450, "y": 400}],
            role="player",
        )
        by_id = {t.id: t for t in st_blocked.tokens}
        assert (by_id["p1"].x, by_id["p1"].y) == (50, 50)
        assert (by_id["p2"].x, by_id["p2"].y) == (100, 50)

        # DM batch move updates all valid tokens, clamps bounds, ignores invalid items, preserves fields
        st_moved = await svc.move_tokens_batch(
            db,
            "Tactical Arena",
            [
                {"token_id": "p1", "x": 200, "y": 250},
                {
                    "token_id": "p2",
                    "x": 99999,
                    "y": -50,
                },  # clamped to board bounds (20*50 - 50 = 950, 0)
                {"token_id": "unknown", "x": 100, "y": 100},
                {"token_id": "e1", "x": True, "y": 100},  # bool rejected
                {"token_id": "e1", "x": float("nan"), "y": 100},  # NaN rejected
            ],
            role="dm",
        )
        moved_by_id = {t.id: t for t in st_moved.tokens}
        assert (moved_by_id["p1"].x, moved_by_id["p1"].y) == (200, 250)
        assert moved_by_id["p1"].hp == 20
        assert moved_by_id["p1"].light_bright_ft == 20
        assert (moved_by_id["p2"].x, moved_by_id["p2"].y) == (950, 0)
        assert (moved_by_id["e1"].x, moved_by_id["e1"].y) == (300, 300)

    asyncio.run(_run())


def test_ws_tokens_move_batch_dm_only_broadcast(monkeypatch):
    from fastapi.testclient import TestClient

    from server.main import app
    from server.routers import websocket_router

    db = _AsyncDB()
    _seed_campaign(db, "Batch WS Arena")
    db._raw["campaign_members"].insert_many(
        [
            {"campaign_id": "Batch WS Arena", "user_id": "dm-u1", "role": "dm"},
            {"campaign_id": "Batch WS Arena", "user_id": "pl-u2", "role": "player"},
        ]
    )
    db._raw["campaign_scenes"].update_one(
        {"campaign_name": "Batch WS Arena"},
        {
            "$push": {
                "tokens": {
                    "$each": [
                        {
                            "id": "h1",
                            "name": "HeroOne",
                            "x": 50,
                            "y": 50,
                            "size": 1,
                            "is_enemy": False,
                        },
                        {
                            "id": "h2",
                            "name": "HeroTwo",
                            "x": 100,
                            "y": 50,
                            "size": 1,
                            "is_enemy": False,
                        },
                    ]
                }
            }
        },
    )

    async def _fake_get_db():
        return db

    async def _fake_user(token: str):
        if token == "dm-tok":
            return {"id": "dm-u1", "username": "DungeonMaster", "must_change_password": False}
        return {"id": "pl-u2", "username": "PlayerTwo", "must_change_password": False}

    monkeypatch.setattr(websocket_router, "get_database", _fake_get_db)
    monkeypatch.setattr(websocket_router, "get_current_user_from_token", _fake_user)

    client = TestClient(app)
    with (
        client.websocket_connect("/ws/campaigns/Batch%20WS%20Arena") as dm_ws,
        client.websocket_connect("/ws/campaigns/Batch%20WS%20Arena") as pl_ws,
    ):
        dm_ws.send_json({"type": "auth", "token": "dm-tok"})
        assert dm_ws.receive_json()["type"] == "presence_sync"
        pl_ws.send_json({"type": "auth", "token": "pl-tok"})
        assert pl_ws.receive_json()["type"] == "presence_sync"

        # Player batch move is ignored (DM-only)
        pl_ws.send_json(
            {
                "type": "vtt_tokens_move_batch",
                "payload": {"moves": [{"token_id": "h1", "x": 500, "y": 500}]},
            }
        )

        # DM batch move succeeds and emits ONE vtt_sync with both updated coordinates
        dm_ws.send_json(
            {
                "type": "vtt_tokens_move_batch",
                "payload": {
                    "moves": [
                        {"token_id": "h1", "x": 250, "y": 300},
                        {"token_id": "h2", "x": 300, "y": 300},
                    ]
                },
            }
        )
        sync_dm = dm_ws.receive_json()
        sync_pl = pl_ws.receive_json()
        assert sync_dm["type"] == "vtt_sync"
        assert sync_pl["type"] == "vtt_sync"
        coords_pl = {t["id"]: (t["x"], t["y"]) for t in sync_pl["payload"]["tokens"]}
        assert coords_pl == {"hero-1": (100, 100), "h1": (250, 300), "h2": (300, 300)}
