"""
Tests for Ticket #278 — Paper Character Sheet Photo Import:
- Multi-image upload (1-4 PNG/JPG/WEBP), magic-byte validation, file count & empty guards.
- Mocked multimodal LLM OCR extraction across BOTH 2014 Edition and 2024 Revision (5.5e).
- Deterministic RulesRepository + sync_character_stats() safety pass & handwritten AC discrepancy warning.
- Guaranteed cleanup of temporary uploaded photo files in data/uploads/.
"""

from __future__ import annotations

import os
from unittest.mock import MagicMock, patch

import mongomock
import pytest
from fastapi.testclient import TestClient

from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.main import app
from server.rate_limiter import limiter

VALID_PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
VALID_JPG = b"\xff\xd8\xff\xe0" + b"\x00" * 64


class _AsyncCursor:
    def __init__(self, cursor):
        self._cursor = cursor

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

    async def update_one(self, *args, **kwargs):
        return self._coll.update_one(*args, **kwargs)


class _AsyncDatabase:
    def __init__(self):
        self._db = mongomock.MongoClient()["test_photo_import_278"]

    def __getitem__(self, name):
        return _AsyncCollection(self._db[name])

    def __getattr__(self, name):
        return _AsyncCollection(self._db[name])


USER = {"id": "player-photo-1", "username": "PaperHero", "is_admin": False}


@pytest.fixture
def client_env():
    mock_db = _AsyncDatabase()
    orig = app.dependency_overrides.copy()
    app.dependency_overrides[get_database] = lambda: mock_db
    app.dependency_overrides[get_current_user] = lambda: USER
    yield TestClient(app), mock_db
    app.dependency_overrides = orig
    limiter.reset()


@pytest.mark.parametrize("edition", ["2014 Edition", "2024 Revision (5.5e)"])
def test_import_photo_multi_page_success_and_deterministic_ac_warning(client_env, edition):
    client, mock_db = client_env

    mock_provider = MagicMock()
    mock_provider.upload_file.side_effect = ["files/page-1", "files/page-2"]
    mock_provider.generate_json_from_files.return_value = {
        "char_name": "Thorin Ironfoot",
        "dnd_edition": edition,
        "race": "Dwarf",
        "char_class": "Fighter",
        "char_level": 3,
        "background": "Soldier",
        "stats": {"STR": 16, "DEX": 12, "CON": 15, "INT": 10, "WIS": 12, "CHA": 8},
        "hp_max": 30,
        "hp_current": 28,
        "armor_class": 19,  # Handwritten mistake (Chain Mail = 16, no shield)
        "speed": 25,
        "saving_throws": ["STR", "CON"],
        "skills": ["Athletics", "Intimidation"],
        "expertise_skills": ["Athletics"],
        "weapons": [{"name": "Longsword", "damage": "1d8", "damage_type": "Slashing"}],
        "equipment": [{"name": "Chain Mail", "quantity": 1, "equipped": True}],
        "extraction_warnings": ["Speed box was slightly smudged"],
    }

    with patch(
        "backend.services.photo_import_service.get_llm_provider", return_value=mock_provider
    ):
        res = client.post(
            "/api/v1/characters/import-photo",
            data={"edition": edition},
            files=[
                ("files", ("front.png", VALID_PNG, "image/png")),
                ("files", ("back.jpg", VALID_JPG, "image/jpeg")),
            ],
        )

    assert res.status_code == 200, res.text
    body = res.json()
    assert body["char_name"] == "Thorin Ironfoot"
    assert body["dnd_edition"] == edition
    assert body["char_class"] == "Fighter"
    assert body["char_level"] == 3
    assert body["armor_class"] == 16  # Deterministically recalculated from Chain Mail
    assert "Athletics" in body["skill_proficiencies"]
    assert "Intimidation" in body["skill_proficiencies"]
    assert "Athletics" in body["skill_expertise"]
    # STR 16 (+3) + Expertise (2 * PB 2 = +4) = +7
    assert body["skills"]["Athletics"] == 7
    assert any("Speed box was slightly smudged" in w for w in body["warnings"])
    assert any(
        "Recalculated Armor Class from 19 (handwritten) to 16" in w for w in body["warnings"]
    )
    assert mock_provider.upload_file.call_count == 2

    # Saved to MongoDB as new owned character
    saved = mock_db["characters"]._coll.find_one({"char_id": body["char_id"]})
    assert saved is not None
    assert saved["owner_id"] == USER["id"]

    # Both uploaded temp files were cleaned up deterministically
    uploaded_paths = [call.args[0] for call in mock_provider.upload_file.call_args_list]
    assert len(uploaded_paths) == 2
    assert all(not os.path.exists(p) for p in uploaded_paths)


def test_import_photo_validation_guards(client_env):
    client, _ = client_env

    # > 4 photos rejected
    too_many = [("files", (f"p{i}.png", VALID_PNG, "image/png")) for i in range(5)]
    assert client.post("/api/v1/characters/import-photo", files=too_many).status_code == 400

    # Invalid magic bytes (fake PNG containing plain text) rejected
    spoofed = [("files", ("fake.png", b"NOT A REAL PNG HEADER", "image/png"))]
    res_spoof = client.post("/api/v1/characters/import-photo", files=spoofed)
    assert res_spoof.status_code == 400
    assert "Invalid image signature" in res_spoof.json()["detail"]

    # Unsupported extension rejected
    bad_ext = [("files", ("sheet.txt", b"hello", "text/plain"))]
    assert client.post("/api/v1/characters/import-photo", files=bad_ext).status_code == 400

    # Empty image rejected
    empty = [("files", ("empty.png", b"", "image/png"))]
    assert client.post("/api/v1/characters/import-photo", files=empty).status_code == 400


def test_import_photo_unparseable_ai_returns_422_and_cleans_temp_file(client_env):
    client, _ = client_env
    mock_provider = MagicMock()
    mock_provider.upload_file.return_value = "files/bad"
    mock_provider.generate_json_from_files.return_value = None

    with patch(
        "backend.services.photo_import_service.get_llm_provider", return_value=mock_provider
    ):
        res = client.post(
            "/api/v1/characters/import-photo",
            files=[("files", ("blurry.png", VALID_PNG, "image/png"))],
        )

    assert res.status_code == 422
    uploaded_paths = [call.args[0] for call in mock_provider.upload_file.call_args_list]
    assert len(uploaded_paths) == 1
    assert not os.path.exists(uploaded_paths[0])


def test_import_photo_extensionless_png_blob_succeeds(client_env):
    client, _ = client_env
    mock_provider = MagicMock()
    mock_provider.upload_file.return_value = "files/blob-png"
    mock_provider.generate_json_from_files.return_value = {
        "char_name": "Blob Hero",
        "dnd_edition": "2024 Revision (5.5e)",
        "race": "Human",
        "char_class": "Rogue",
        "char_level": 5,
        "stats": {"STR": 10, "DEX": 18, "CON": 12, "INT": 12, "WIS": 14, "CHA": 10},
        "hp_max": 33,
        "skills": ["Stealth", "Perception"],
        "expertise_skills": ["Stealth"],
    }

    with patch(
        "backend.services.photo_import_service.get_llm_provider", return_value=mock_provider
    ):
        res = client.post(
            "/api/v1/characters/import-photo",
            files=[("files", ("blob", VALID_PNG, "image/png"))],
        )

    assert res.status_code == 200, res.text
    body = res.json()
    assert body["skill_expertise"] == ["Stealth"]
    # DEX 18 (+4) + Expertise (2 * PB 3 = +6) = +10
    assert body["skills"]["Stealth"] == 10


def test_normalize_photo_extraction_caps_oversized_lists_and_text():
    from backend.services.photo_import_service import normalize_photo_extraction

    raw = {
        "char_name": "Capped",
        "dnd_edition": "2024 Revision (5.5e)",
        "classes": [{"class_name": "Fighter", "level": 1}],
        "spells": [f"Spell {i}" for i in range(500)],
        "languages": ["Common"] * 300,
        "backstory": "x" * 50000,
        "ideals": "y" * 10000,
    }
    char_dict, warnings, _ = normalize_photo_extraction(raw)
    assert len(char_dict["spells"]) == 100
    assert len(char_dict["languages"]) == 100
    assert len(char_dict["backstory"]) == 8000
    assert len(char_dict["ideals"]) == 2000
    assert any("Too many spells" in w for w in warnings)
