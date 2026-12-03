"""
Tests for Ticket #277 — Party Adventure Chronicle & Quest Log:
- DM Session Recap manual creation, editing, reveal toggle, delete & anti-spoiler redaction
  (unrevealed extracted_entities and audio_file_id stripped for players).
- DM Entity reveal toggle (`PATCH /chronicle/entities/{id}/reveal`) & WS dm_only isolation.
- Campaign Quests CRUD, player redaction (hidden quests omitted, dm_notes stripped), DM RBAC.
- Shared Party Notes CRUD, author-scoped edit/delete, DM moderation/pinning, char_id IDOR guard.
- Campaign cascade delete cleanup for `campaign_quests` and `campaign_chronicle_notes`.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from unittest.mock import AsyncMock, patch

import mongomock
import pytest
from bson.objectid import ObjectId
from fastapi.testclient import TestClient

from backend.services.campaign_service import delete_campaign_cascade
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.main import app
from server.rate_limiter import limiter


class _AsyncCursor:
    def __init__(self, cursor):
        self._cursor = cursor

    def sort(self, *args, **kwargs):
        self._cursor = self._cursor.sort(*args, **kwargs)
        return self

    def limit(self, n):
        self._cursor = self._cursor.limit(n)
        return self

    async def to_list(self, length=None):
        docs = list(self._cursor)
        return docs if length is None else docs[:length]


class _AsyncCollection:
    def __init__(self, coll):
        self._coll = coll

    async def find_one(self, *args, **kwargs):
        return self._coll.find_one(*args, **kwargs)

    def find(self, *args, **kwargs):
        return _AsyncCursor(self._coll.find(*args, **kwargs))

    async def insert_one(self, doc, *args, **kwargs):
        return self._coll.insert_one(doc, *args, **kwargs)

    async def insert_many(self, docs, *args, **kwargs):
        return self._coll.insert_many(docs, *args, **kwargs)

    async def update_one(self, *args, **kwargs):
        return self._coll.update_one(*args, **kwargs)

    async def update_many(self, *args, **kwargs):
        return self._coll.update_many(*args, **kwargs)

    async def find_one_and_update(self, *args, **kwargs):
        return self._coll.find_one_and_update(*args, **kwargs)

    async def find_one_and_delete(self, *args, **kwargs):
        return self._coll.find_one_and_delete(*args, **kwargs)

    async def delete_one(self, *args, **kwargs):
        return self._coll.delete_one(*args, **kwargs)

    async def delete_many(self, *args, **kwargs):
        return self._coll.delete_many(*args, **kwargs)

    async def count_documents(self, *args, **kwargs):
        return self._coll.count_documents(*args, **kwargs)


class _AsyncDatabase:
    def __init__(self):
        self._db = mongomock.MongoClient()["test_chronicle_277"]

    def __getitem__(self, name):
        return _AsyncCollection(self._db[name])

    def __getattr__(self, name):
        return _AsyncCollection(self._db[name])


DM_USER = {"id": "dm-1", "username": "DungeonMaster", "is_admin": False}
PLAYER_A = {"id": "player-a", "username": "Alice", "is_admin": False}
PLAYER_B = {"id": "player-b", "username": "Bob", "is_admin": False}
OUTSIDER = {"id": "outsider-1", "username": "Eve", "is_admin": False}

CAMPAIGN = "Curse of Strahd"


@pytest.fixture
def env():
    mock_db = _AsyncDatabase()
    current_user = {"user": DM_USER}

    mock_db["campaigns"]._coll.insert_one(
        {
            "campaign_name": CAMPAIGN,
            "owner_id": DM_USER["id"],
            "edition": "2024 Revision (5.5e)",
            "party": [],
        }
    )
    mock_db["campaign_members"]._coll.insert_many(
        [
            {"campaign_id": CAMPAIGN, "user_id": DM_USER["id"], "role": "dm"},
            {
                "campaign_id": CAMPAIGN,
                "user_id": PLAYER_A["id"],
                "role": "player",
                "character_id": "char-a",
                "character_ids": ["char-a"],
            },
            {
                "campaign_id": CAMPAIGN,
                "user_id": PLAYER_B["id"],
                "role": "player",
                "character_id": "char-b",
                "character_ids": ["char-b"],
            },
        ]
    )
    mock_db["characters"]._coll.insert_many(
        [
            {
                "char_id": "char-a",
                "owner_id": PLAYER_A["id"],
                "char_name": "Kaelen",
                "active_campaign": CAMPAIGN,
            },
            {
                "char_id": "char-b",
                "owner_id": PLAYER_B["id"],
                "char_name": "Lyra",
                "active_campaign": CAMPAIGN,
            },
            {
                "char_id": "char-other-camp",
                "owner_id": PLAYER_A["id"],
                "char_name": "Nomad",
                "active_campaign": "Other Campaign",
            },
        ]
    )

    orig = app.dependency_overrides.copy()
    app.dependency_overrides[get_database] = lambda: mock_db
    app.dependency_overrides[get_current_user] = lambda: current_user["user"]
    client = TestClient(app)

    def set_user(u):
        current_user["user"] = u

    yield client, mock_db, set_user
    app.dependency_overrides = orig
    limiter.reset()


def test_session_manual_crud_reveal_and_extracted_entity_redaction(env):
    client, mock_db, set_user = env

    # Seed one revealed entity and one secret villain entity
    rev_id = (
        mock_db["campaign_entities"]
        ._coll.insert_one(
            {
                "campaign_name": CAMPAIGN,
                "name": "Ireena Kolyana",
                "type": "npc",
                "content": "Burgomaster's daughter",
                "is_revealed": True,
                "stats": {"secret_ac": 12},
            }
        )
        .inserted_id
    )
    secret_id = (
        mock_db["campaign_entities"]
        ._coll.insert_one(
            {
                "campaign_name": CAMPAIGN,
                "name": "Strahd's Spy",
                "type": "villain",
                "content": "Secret traitor in the tavern",
                "is_revealed": False,
                "stats": {"hp": 144},
            }
        )
        .inserted_id
    )

    # Seed a session with BOTH entities embedded + audio_file_id
    sess_id = (
        mock_db["session_logs"]
        ._coll.insert_one(
            {
                "campaign_name": CAMPAIGN,
                "session_number": 1,
                "title": "Into the Mists",
                "session_type": "audio",
                "summary": "The party entered Barovia.",
                "highlights": ["Crossed the gates"],
                "audio_file_id": "secret-audio-123",
                "is_revealed": False,
                "extracted_entities": [
                    {
                        "id": str(rev_id),
                        "campaign_name": CAMPAIGN,
                        "name": "Ireena Kolyana",
                        "type": "npc",
                        "content": "Burgomaster's daughter",
                        "stats": {"secret_ac": 12},
                        "is_revealed": False,
                    },
                    {
                        "id": str(secret_id),
                        "campaign_name": CAMPAIGN,
                        "name": "Strahd's Spy",
                        "type": "villain",
                        "content": "Secret traitor in the tavern",
                        "stats": {"hp": 144},
                        "is_revealed": False,
                    },
                ],
                "created_at": datetime.now(timezone.utc),
            }
        )
        .inserted_id
    )

    # Player cannot see hidden session
    set_user(PLAYER_A)
    res = client.get(f"/api/v1/campaigns/{CAMPAIGN}/sessions")
    assert res.status_code == 200
    assert res.json() == []

    # Player cannot PATCH or POST session
    assert (
        client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/sessions/{sess_id}",
            json={"is_revealed": True},
        ).status_code
        == 403
    )

    # DM reveals & updates session
    set_user(DM_USER)
    with patch("server.routers.websocket_router.manager.broadcast", new=AsyncMock()) as mock_bc:
        patch_res = client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/sessions/{sess_id}",
            json={
                "is_revealed": True,
                "in_game_date": "3 Barov, 735 BC",
                "highlights": ["Crossed the gates", "Met Ireena"],
            },
        )
        assert patch_res.status_code == 200
        body = patch_res.json()
        assert body["is_revealed"] is True
        assert body["in_game_date"] == "3 Barov, 735 BC"
        assert len(body["highlights"]) == 2
        assert mock_bc.await_count == 1
        assert mock_bc.await_args.kwargs.get("dm_only") is False

    # Player now sees revealed session, WITHOUT audio_file_id, WITHOUT unrevealed entity, and WITHOUT stats
    set_user(PLAYER_A)
    res = client.get(f"/api/v1/campaigns/{CAMPAIGN}/sessions")
    assert res.status_code == 200
    sessions = res.json()
    assert len(sessions) == 1
    s = sessions[0]
    assert s["audio_file_id"] is None
    assert len(s["extracted_entities"]) == 1
    assert s["extracted_entities"][0]["name"] == "Ireena Kolyana"
    assert s["extracted_entities"][0]["stats"] is None

    # DM creates manual recap (hidden) -> dm_only broadcast
    set_user(DM_USER)
    with patch("server.routers.websocket_router.manager.broadcast", new=AsyncMock()) as mock_bc:
        create_res = client.post(
            f"/api/v1/campaigns/{CAMPAIGN}/sessions",
            json={
                "session_number": 2,
                "title": "Death House",
                "summary": "Explored the haunted manor.",
                "is_revealed": False,
            },
        )
        assert create_res.status_code == 201
        created_id = create_res.json()["id"]
        assert mock_bc.await_args.kwargs.get("dm_only") is True

    # DM deletes manual recap
    del_res = client.delete(f"/api/v1/campaigns/{CAMPAIGN}/sessions/{created_id}")
    assert del_res.status_code == 200
    assert del_res.json()["success"] is True


def test_entity_reveal_toggle_and_rbac(env):
    client, mock_db, set_user = env
    ent_id = (
        mock_db["campaign_entities"]
        ._coll.insert_one(
            {
                "campaign_name": CAMPAIGN,
                "name": "Castle Ravenloft",
                "type": "location",
                "content": "Perched atop the Pillarstone.",
                "stats": {"ac": 18, "hp": 144, "secret_trap_dc": 20},
                "is_revealed": False,
            }
        )
        .inserted_id
    )

    # Player cannot toggle reveal
    set_user(PLAYER_A)
    assert (
        client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/chronicle/entities/{ent_id}/reveal",
            json={"is_revealed": True},
        ).status_code
        == 403
    )

    # DM reveals entity -> campaign-wide WS broadcast
    set_user(DM_USER)
    with patch("server.routers.websocket_router.manager.broadcast", new=AsyncMock()) as mock_bc:
        res = client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/chronicle/entities/{ent_id}/reveal",
            json={"is_revealed": True},
        )
        assert res.status_code == 200
        assert res.json()["is_revealed"] is True
        assert mock_bc.await_args.kwargs.get("dm_only") is False

    # DM still sees raw statblock on GET /entities
    dm_ents = client.get(f"/api/v1/campaigns/{CAMPAIGN}/entities").json()
    assert len(dm_ents) == 1
    assert dm_ents[0]["stats"] == {"ac": 18, "hp": 144, "secret_trap_dc": 20}

    # Player sees revealed entity in GET /entities with DM stats stripped
    set_user(PLAYER_A)
    ents = client.get(f"/api/v1/campaigns/{CAMPAIGN}/entities").json()
    assert len(ents) == 1
    assert ents[0]["name"] == "Castle Ravenloft"
    assert ents[0]["stats"] is None


def test_quests_crud_redaction_and_rbac(env):
    client, _, set_user = env

    # DM creates a hidden quest and a revealed quest with dm_notes
    set_user(DM_USER)
    with patch("server.routers.websocket_router.manager.broadcast", new=AsyncMock()) as mock_bc:
        q_hidden = client.post(
            f"/api/v1/campaigns/{CAMPAIGN}/chronicle/quests",
            json={
                "title": "Secret Vampire Plot",
                "summary": "Hidden until Act 2",
                "is_revealed": False,
                "dm_notes": "DC 18 Investigation",
            },
        )
        assert q_hidden.status_code == 201
        assert mock_bc.await_args.kwargs.get("dm_only") is True

    q_public = client.post(
        f"/api/v1/campaigns/{CAMPAIGN}/chronicle/quests",
        json={
            "title": "Escort Ireena to Vallaki",
            "summary": "Keep her safe from Strahd's minions.",
            "giver": "Ismark",
            "location": "Vallaki",
            "objectives": [{"id": "o1", "text": "Reach the gates of Vallaki", "completed": False}],
            "is_revealed": True,
            "dm_notes": "Ambush at Old Bonegrinder",
        },
    )
    assert q_public.status_code == 201
    pub_id = q_public.json()["quest_id"]

    # DM sees both quests and dm_notes
    dm_list = client.get(f"/api/v1/campaigns/{CAMPAIGN}/chronicle/quests").json()
    assert len(dm_list) == 2
    assert any(q["dm_notes"] == "Ambush at Old Bonegrinder" for q in dm_list)

    # Player sees ONLY revealed quest with dm_notes stripped
    set_user(PLAYER_A)
    pl_list = client.get(f"/api/v1/campaigns/{CAMPAIGN}/chronicle/quests").json()
    assert len(pl_list) == 1
    assert pl_list[0]["quest_id"] == pub_id
    assert pl_list[0]["dm_notes"] is None

    # Player cannot create, update, or delete quests
    assert (
        client.post(
            f"/api/v1/campaigns/{CAMPAIGN}/chronicle/quests",
            json={"title": "Hacked Quest"},
        ).status_code
        == 403
    )
    assert (
        client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/chronicle/quests/{pub_id}",
            json={"status": "completed"},
        ).status_code
        == 403
    )
    assert (
        client.delete(f"/api/v1/campaigns/{CAMPAIGN}/chronicle/quests/{pub_id}").status_code == 403
    )

    # DM updates & deletes quest
    set_user(DM_USER)
    upd = client.patch(
        f"/api/v1/campaigns/{CAMPAIGN}/chronicle/quests/{pub_id}",
        json={"status": "completed"},
    )
    assert upd.status_code == 200
    assert upd.json()["status"] == "completed"

    assert (
        client.delete(f"/api/v1/campaigns/{CAMPAIGN}/chronicle/quests/{pub_id}").status_code == 200
    )


def test_shared_party_notes_rbac_idor_and_dm_moderation(env):
    client, _, set_user = env

    # Player A cannot pin a note
    set_user(PLAYER_A)
    assert (
        client.post(
            f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes",
            json={"title": "Try Pin", "content": "Nope", "pinned": True},
        ).status_code
        == 403
    )

    # Player A cannot spoof Player B's character or an out-of-campaign character
    assert (
        client.post(
            f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes",
            json={"title": "Spoof", "content": "Fake", "author_char_id": "char-b"},
        ).status_code
        == 403
    )
    assert (
        client.post(
            f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes",
            json={"title": "Wrong Camp", "content": "Fake", "author_char_id": "char-other-camp"},
        ).status_code
        == 403
    )

    # Player A creates a valid shared note attributed to Kaelen
    res = client.post(
        f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes",
        json={
            "title": "Madam Eva's Reading",
            "content": "Look for the Tome at the crossroads.",
            "category": "lead",
            "author_char_id": "char-a",
        },
    )
    assert res.status_code == 201
    note = res.json()
    note_id = note["note_id"]
    assert note["author_char_name"] == "Kaelen"
    assert note["author_user_id"] == PLAYER_A["id"]
    assert note["pinned"] is False

    # Outsider cannot read notes
    set_user(OUTSIDER)
    assert client.get(f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes").status_code == 403

    # Player B can read, but CANNOT edit or delete Player A's note
    set_user(PLAYER_B)
    notes = client.get(f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes").json()
    assert len(notes) == 1
    assert (
        client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes/{note_id}",
            json={"title": "Hijacked"},
        ).status_code
        == 403
    )
    assert (
        client.delete(f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes/{note_id}").status_code == 403
    )

    # Player A can edit own note (but still cannot pin)
    set_user(PLAYER_A)
    assert (
        client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes/{note_id}",
            json={"pinned": True},
        ).status_code
        == 403
    )
    edit_res = client.patch(
        f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes/{note_id}",
        json={"content": "Updated clue from Tser Pool."},
    )
    assert edit_res.status_code == 200
    assert edit_res.json()["content"] == "Updated clue from Tser Pool."

    # DM can pin & delete any player's note
    set_user(DM_USER)
    pin_res = client.patch(
        f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes/{note_id}",
        json={"pinned": True},
    )
    assert pin_res.status_code == 200
    assert pin_res.json()["pinned"] is True

    del_res = client.delete(f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes/{note_id}")
    assert del_res.status_code == 200


def test_delete_campaign_cascade_removes_chronicle_collections(env):
    _, mock_db, _ = env
    mock_db["campaign_quests"]._coll.insert_one(
        {"quest_id": "q-1", "campaign_name": CAMPAIGN, "title": "Find Relic"}
    )
    mock_db["campaign_chronicle_notes"]._coll.insert_one(
        {"note_id": "n-1", "campaign_name": CAMPAIGN, "title": "Party Reminder"}
    )
    mock_db["campaign_quests"]._coll.insert_one(
        {"quest_id": "q-other", "campaign_name": "Other Campaign", "title": "Keep Me"}
    )

    asyncio.run(delete_campaign_cascade(mock_db, CAMPAIGN, broadcast=False))

    assert mock_db["campaign_quests"]._coll.count_documents({"campaign_name": CAMPAIGN}) == 0
    assert (
        mock_db["campaign_chronicle_notes"]._coll.count_documents({"campaign_name": CAMPAIGN}) == 0
    )
    assert (
        mock_db["campaign_quests"]._coll.count_documents({"campaign_name": "Other Campaign"}) == 1
    )


def test_invalid_object_id_returns_400(env):
    client, _, set_user = env
    set_user(DM_USER)
    assert (
        client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/sessions/not-an-objectid",
            json={"is_revealed": True},
        ).status_code
        == 400
    )
    assert (
        client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/chronicle/entities/bad-id/reveal",
            json={"is_revealed": True},
        ).status_code
        == 400
    )
    # Non-existent valid ObjectId -> 404
    missing = str(ObjectId())
    assert (
        client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/sessions/{missing}",
            json={"is_revealed": True},
        ).status_code
        == 404
    )


def test_patch_explicit_null_on_non_nullable_fields_returns_422_and_preserves_docs(env):
    client, _, set_user = env

    # Create a note as Player A, then attempt PATCH with explicit null title/content
    set_user(PLAYER_A)
    note_id = client.post(
        f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes",
        json={"title": "Valid Note", "content": "Real body"},
    ).json()["note_id"]

    assert (
        client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes/{note_id}",
            json={"title": None},
        ).status_code
        == 422
    )
    assert (
        client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes/{note_id}",
            json={"content": None, "pinned": None},
        ).status_code
        == 422
    )
    # GET /notes must still succeed with intact data
    notes = client.get(f"/api/v1/campaigns/{CAMPAIGN}/chronicle/notes")
    assert notes.status_code == 200
    assert notes.json()[0]["title"] == "Valid Note"

    # Quest & Session PATCH reject explicit null on non-nullable fields while allowing nullable fields
    set_user(DM_USER)
    quest_id = client.post(
        f"/api/v1/campaigns/{CAMPAIGN}/chronicle/quests",
        json={"title": "Valid Quest", "giver": "Ismark"},
    ).json()["quest_id"]
    assert (
        client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/chronicle/quests/{quest_id}",
            json={"status": None},
        ).status_code
        == 422
    )
    # Nullable field `giver: null` is still allowed
    assert (
        client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/chronicle/quests/{quest_id}",
            json={"giver": None},
        ).status_code
        == 200
    )

    sess_id = client.post(
        f"/api/v1/campaigns/{CAMPAIGN}/sessions",
        json={"session_number": 4, "title": "Valid Session", "in_game_date": "1 Mirtul"},
    ).json()["id"]
    assert (
        client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/sessions/{sess_id}",
            json={"title": None},
        ).status_code
        == 422
    )
    assert (
        client.patch(
            f"/api/v1/campaigns/{CAMPAIGN}/sessions/{sess_id}",
            json={"in_game_date": None},
        ).status_code
        == 200
    )
