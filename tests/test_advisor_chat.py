"""Tests for Party-Aware Character Advisor Chat (POST /api/v1/rules/advisor-chat)."""

from __future__ import annotations

import mongomock
import pytest
from fastapi.testclient import TestClient

from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.main import app
from server.rate_limiter import limiter


class _AsyncCursor:
    def __init__(self, docs):
        self._docs = list(docs)

    async def to_list(self, length=None):
        return self._docs[:length] if length is not None else list(self._docs)


class _AsyncCollection:
    def __init__(self, coll):
        self._coll = coll

    async def find_one(self, query, *args, **kwargs):
        return self._coll.find_one(query, *args, **kwargs)

    def find(self, query=None, *args, **kwargs):
        return _AsyncCursor(self._coll.find(query or {}, *args, **kwargs))


class _AsyncDB:
    def __init__(self):
        self._client = mongomock.MongoClient()
        self._db = self._client["advisor_chat_test_db"]

    def __getitem__(self, name: str):
        return _AsyncCollection(self._db[name])


@pytest.mark.parametrize("edition", ["2014 Edition", "2024 Revision (5.5e)"])
def test_advisor_chat_party_toggle_cross_user_rbac_and_idor(edition, monkeypatch):
    """Verify POST /api/v1/rules/advisor-chat across both 2014 & 2024:
    - include_party=True loads other users' non-NPC PCs when campaign membership is verified (never NPCs or dm_notes).
    - include_party=False omits party context even when in a campaign.
    - Non-member user never receives cross-user party allies.
    - IDOR: requesting another user's char_id returns 404.
    - General chat (char_id=None) works cleanly.
    """
    mock_db = _AsyncDB()
    chars_coll = mock_db["characters"]._coll
    camps_coll = mock_db["campaigns"]._coll
    members_coll = mock_db["campaign_members"]._coll

    camps_coll.insert_one(
        {
            "campaign_name": "Obsidian Spire",
            "owner_id": "dm-user-99",
            "dm_notes": "SECRET_DM_PLOT_TWIST_DO_NOT_LEAK",
        }
    )
    members_coll.insert_one(
        {"campaign_id": "Obsidian Spire", "user_id": "player-1", "role": "player"}
    )

    # Player 1's hero (Ulad Bhor)
    chars_coll.insert_one(
        {
            "char_id": "ulad-1",
            "owner_id": "player-1",
            "char_name": "Ulad Bhor",
            "dnd_edition": edition,
            "char_class": "Fighter",
            "subclass": "Battle Master",
            "char_level": 10,
            "race": "Dwarf",
            "background": "Soldier",
            "active_campaign": "Obsidian Spire",
            "stats": {"STR": 18, "DEX": 14, "CON": 16, "INT": 10, "WIS": 12, "CHA": 10},
            "weapons": [{"name": "Greatsword", "damage_dice": "2d6 slashing"}],
            "equipment": [{"name": "Plate Armor", "equipped": True}],
        }
    )
    # Another player's PC in the same campaign
    chars_coll.insert_one(
        {
            "char_id": "lyra-2",
            "owner_id": "player-2-secret-id",
            "char_name": "Lyra",
            "dnd_edition": edition,
            "char_class": "Cleric",
            "subclass": "Life Domain",
            "char_level": 10,
            "race": "Elf",
            "background": "Acolyte",
            "active_campaign": "Obsidian Spire",
            "armor_class": 19,
            "hp_max": 83,
            "stats": {"STR": 14, "DEX": 10, "CON": 14, "INT": 10, "WIS": 20, "CHA": 12},
            "spells": {"level_3": ["Spirit Guardians", "Revivify"]},
            "dm_notes": "SECRET_ALLY_DM_NOTE",
        }
    )
    # Hidden NPC in the same campaign (must NEVER be included)
    chars_coll.insert_one(
        {
            "char_id": "npc-boss",
            "owner_id": "dm-user-99",
            "char_name": "Secret Lich",
            "is_npc": True,
            "char_class": "Wizard",
            "char_level": 20,
            "active_campaign": "Obsidian Spire",
            "stats": {"STR": 10, "DEX": 14, "CON": 16, "INT": 20, "WIS": 14, "CHA": 14},
        }
    )
    # Player 1 hero pointing at a campaign they are NOT a member of
    chars_coll.insert_one(
        {
            "char_id": "unverified-hero",
            "owner_id": "player-1",
            "char_name": "Lone Wolf",
            "dnd_edition": edition,
            "char_class": "Rogue",
            "char_level": 5,
            "race": "Human",
            "background": "Criminal",
            "active_campaign": "Secret Guild",
            "stats": {"STR": 10, "DEX": 18, "CON": 14, "INT": 12, "WIS": 12, "CHA": 10},
        }
    )
    chars_coll.insert_one(
        {
            "char_id": "secret-guild-pc",
            "owner_id": "other-user-7",
            "char_name": "Hidden Rogue",
            "char_class": "Rogue",
            "char_level": 9,
            "active_campaign": "Secret Guild",
            "stats": {"STR": 10, "DEX": 18, "CON": 14, "INT": 12, "WIS": 12, "CHA": 10},
        }
    )

    captured_prompts: list[str] = []

    def _fake_ai(prompt: str) -> str:
        captured_prompts.append(prompt)
        return f"**Verdict:** Great pick for {edition}!"

    monkeypatch.setattr("backend.services.rules_service.generate_ai_response", _fake_ai)

    orig = app.dependency_overrides.copy()
    app.dependency_overrides[get_database] = lambda: mock_db
    app.dependency_overrides[get_current_user] = lambda: {"id": "player-1", "username": "mitsos"}
    try:
        client = TestClient(app)

        # 1. include_party=True includes other player's PC (Lyra), excludes self & NPC, leaks no secrets
        r_party = client.post(
            "/api/v1/rules/advisor-chat",
            json={
                "char_id": "ulad-1",
                "include_party": True,
                "edition": "2014 Edition",
                "messages": [{"role": "user", "content": "Αξίζει να πάρω Great Weapon Master;"}],
            },
        )
        assert r_party.status_code == 200
        body = r_party.json()
        assert body["character_used"] == "Ulad Bhor"
        assert body["edition_used"] == edition
        assert body["party_included"] is True
        assert body["party_allies"] == ["Lyra"]
        assert "Ulad Bhor" in captured_prompts[-1]
        assert "Lyra" in captured_prompts[-1]
        assert "Spirit Guardians" in captured_prompts[-1]
        assert "Secret Lich" not in captured_prompts[-1]
        assert "SECRET_DM_PLOT_TWIST_DO_NOT_LEAK" not in captured_prompts[-1]
        assert "SECRET_ALLY_DM_NOTE" not in captured_prompts[-1]
        assert "player-2-secret-id" not in captured_prompts[-1]

        # 2. include_party=False excludes party allies even when in an active campaign
        r_solo = client.post(
            "/api/v1/rules/advisor-chat",
            json={
                "char_id": "ulad-1",
                "include_party": False,
                "edition": edition,
                "messages": [{"role": "user", "content": "Should I take Sentinel?"}],
            },
        )
        assert r_solo.status_code == 200
        solo_body = r_solo.json()
        assert solo_body["party_included"] is False
        assert solo_body["party_allies"] == []
        assert "Lyra" not in captured_prompts[-1]

        # 3. Unverified campaign membership never leaks other users' PCs
        r_unverified = client.post(
            "/api/v1/rules/advisor-chat",
            json={
                "char_id": "unverified-hero",
                "include_party": True,
                "edition": edition,
                "messages": [{"role": "user", "content": "Party check?"}],
            },
        )
        assert r_unverified.status_code == 200
        assert r_unverified.json()["party_included"] is False
        assert r_unverified.json()["party_allies"] == []
        assert "Hidden Rogue" not in captured_prompts[-1]

        # 4. IDOR protection: cannot inspect another user's character directly
        r_idor = client.post(
            "/api/v1/rules/advisor-chat",
            json={
                "char_id": "lyra-2",
                "include_party": False,
                "edition": edition,
                "messages": [{"role": "user", "content": "Inspect Lyra"}],
            },
        )
        assert r_idor.status_code == 404

        # 5. General D&D chat without a character selected
        r_gen = client.post(
            "/api/v1/rules/advisor-chat",
            json={
                "char_id": None,
                "include_party": True,
                "edition": edition,
                "messages": [{"role": "user", "content": "Is Alert worth taking?"}],
            },
        )
        assert r_gen.status_code == 200
        assert r_gen.json()["character_used"] is None
        assert r_gen.json()["party_included"] is False
        assert r_gen.json()["edition_used"] == edition
    finally:
        app.dependency_overrides = orig
        limiter.reset()
