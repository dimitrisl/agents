from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi.testclient import TestClient


@pytest.fixture
def mock_db():
    db = MagicMock()

    mock_members = MagicMock()
    mock_members.find_one = AsyncMock(return_value={"role": "dm", "user_id": "123"})
    db.__getitem__.side_effect = lambda key: (
        mock_members if key == "campaign_members" else MagicMock()
    )

    # Setup mock to_list for find
    mock_cursor = MagicMock()
    mock_cursor.sort.return_value = mock_cursor
    mock_cursor.limit.return_value = mock_cursor
    mock_cursor.to_list = AsyncMock(return_value=[])
    db.session_logs.find.return_value = mock_cursor
    db.campaign_entities.find.return_value = mock_cursor

    db.session_logs.insert_one = AsyncMock(return_value=MagicMock(inserted_id="mock_session_id"))
    db.campaign_entities.insert_one = AsyncMock(
        return_value=MagicMock(inserted_id="mock_entity_id")
    )
    db.campaign_entities.insert_many = AsyncMock(
        return_value=MagicMock(inserted_ids=["mock_entity_id_1"])
    )
    return db


@pytest.fixture
def client(mock_db):
    from server.db_async import get_database
    from server.dependencies.auth import get_current_user
    from server.main import app
    from server.rate_limiter import limiter

    orig_overrides = app.dependency_overrides.copy()
    app.dependency_overrides[get_database] = lambda: mock_db
    app.dependency_overrides[get_current_user] = lambda: {"username": "testdm", "id": "123"}

    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides = orig_overrides
        limiter.reset()


def test_generate_prep(client, mock_db):
    # This requires campaign role
    from server.dependencies.campaign import require_campaign_role

    def override_role():
        def _require(campaign_member: dict = None):
            return {"role": "dm"}

        return _require

    client.app.dependency_overrides[require_campaign_role] = override_role()
    client.app.dependency_overrides[require_campaign_role(["dm"])] = override_role()

    # Mock AI directly on the service instance
    from server.routers.session_router import session_service

    original_provider = session_service.ai_provider
    mock_provider_instance = MagicMock()
    mock_provider_instance.client = True
    mock_provider_instance.generate_json.return_value = {
        "strong_start": "Goblins attack!",
        "secrets_clues": ["The mayor is a vampire"],
        "encounters": ["3x Goblins"],
        "key_npcs": ["Mayor Bob"],
    }
    session_service.ai_provider = mock_provider_instance

    try:
        response = client.post(
            "/api/v1/campaigns/TestCamp/sessions/prep", json={"dm_ideas": "I want a dragon"}
        )
        assert response.status_code == 200
        data = response.json()
        assert data["strong_start"] == "Goblins attack!"
    finally:
        session_service.ai_provider = original_provider


def test_process_audio_session(client, mock_db):
    from server.dependencies.campaign import require_campaign_role

    def override_role():
        def _require(campaign_member: dict = None):
            return {"role": "dm"}

        return _require

    client.app.dependency_overrides[require_campaign_role] = override_role()

    from server.routers.session_router import session_service

    original_provider = session_service.ai_provider
    mock_provider_instance = MagicMock()
    mock_provider_instance.client = True
    mock_provider_instance.upload_file.return_value = "file_id_123"
    mock_provider_instance.generate_json_from_files.return_value = {
        "title": "The Goblin Cave",
        "summary": "They fought goblins.",
        "extracted_entities": [
            {"name": "Glarg", "type": "npc", "content": "Goblin boss", "tags": []}
        ],
    }
    session_service.ai_provider = mock_provider_instance

    try:
        # Provide a valid MP3 file payload (ID3 header) matching the audio validator requirements
        mp3_dummy_content = b"ID3\x04\x00\x00\x00\x00\x00\x23" + b"\x00" * 64
        with open("test_audio.mp3", "wb") as f:
            f.write(mp3_dummy_content)

        with open("test_audio.mp3", "rb") as f:
            response = client.post(
                "/api/v1/campaigns/TestCamp/sessions/audio",
                data={"session_number": 1},
                files={"audio_file": ("test_audio.mp3", f, "audio/mpeg")},
            )

        import os

        os.remove("test_audio.mp3")

        print("RESPONSE CONTENT:", response.text)
        assert response.status_code == 200
        data = response.json()
        assert data["title"] == "The Goblin Cave"
        assert len(data["extracted_entities"]) == 1
    finally:
        session_service.ai_provider = original_provider


def test_process_text_session_deduplicates_existing_and_duplicate_entities(client, mock_db):
    from server.routers.session_router import session_service

    # Seed existing Waterdeep location so extraction must reuse it without inserting a duplicate
    existing_cursor = MagicMock()
    existing_cursor.to_list = AsyncMock(
        return_value=[
            {
                "_id": "existing_waterdeep_id",
                "name": "Waterdeep",
                "type": "location",
                "content": "DM hand-written lore for Waterdeep.",
                "tags": ["city"],
                "is_revealed": True,
                "current_location_id": "sword_coast",
            }
        ]
    )
    mock_db.campaign_entities.find.return_value = existing_cursor
    mock_db.campaign_entities.insert_many = AsyncMock(
        return_value=MagicMock(inserted_ids=["new_npc_id"])
    )

    original_provider = session_service.ai_provider
    mock_provider_instance = MagicMock()
    mock_provider_instance.client = True
    mock_provider_instance.generate_json.return_value = {
        "title": "Return to Waterdeep",
        "summary": "The heroes returned to Waterdeep and met Volo.",
        "extracted_entities": [
            "malformed-non-dict-item",
            {"name": "waterdeep", "type": "Location", "content": None, "tags": None},
            {"name": "Volo", "type": "npc", "content": None, "tags": None},
            {"name": "Volo", "type": "npc", "content": "Duplicate in same batch", "tags": []},
        ],
    }
    session_service.ai_provider = mock_provider_instance

    try:
        response = client.post(
            "/api/v1/campaigns/TestCamp/sessions/text",
            json={"session_number": 2, "notes": "The party returned to Waterdeep and met Volo."},
        )
        assert response.status_code == 200
        data = response.json()
        assert len(data["extracted_entities"]) == 2
        by_name = {e["name"]: e for e in data["extracted_entities"]}
        assert by_name["Waterdeep"]["id"] == "existing_waterdeep_id"
        assert by_name["Waterdeep"]["content"] == "DM hand-written lore for Waterdeep."
        assert by_name["Waterdeep"]["current_location_id"] == "sword_coast"
        assert by_name["Volo"]["id"] == "new_npc_id"
        assert by_name["Volo"]["content"] == ""
        assert by_name["Volo"]["tags"] == []

        # Only Volo should have been inserted (never Waterdeep or duplicate Volo)
        mock_db.campaign_entities.insert_many.assert_awaited_once()
        inserted_docs = mock_db.campaign_entities.insert_many.call_args[0][0]
        assert len(inserted_docs) == 1
        assert inserted_docs[0]["name"] == "Volo"
    finally:
        session_service.ai_provider = original_provider


def test_process_text_session_skips_insert_when_all_entities_already_exist(client, mock_db):
    from server.routers.session_router import session_service

    existing_cursor = MagicMock()
    existing_cursor.to_list = AsyncMock(
        return_value=[
            {
                "_id": "existing_waterdeep_id",
                "name": "Waterdeep",
                "type": "location",
                "content": "Existing lore",
                "tags": [],
                "is_revealed": False,
            }
        ]
    )
    mock_db.campaign_entities.find.return_value = existing_cursor
    mock_db.campaign_entities.insert_many = AsyncMock()

    original_provider = session_service.ai_provider
    mock_provider_instance = MagicMock()
    mock_provider_instance.client = True
    mock_provider_instance.generate_json.return_value = {
        "title": "Still in Waterdeep",
        "summary": "Quiet tavern night.",
        "extracted_entities": [
            {"name": "Waterdeep", "type": "location", "content": "Ignored", "tags": []}
        ],
    }
    session_service.ai_provider = mock_provider_instance

    try:
        response = client.post(
            "/api/v1/campaigns/TestCamp/sessions/text",
            json={"session_number": 3, "notes": "Tavern night in Waterdeep."},
        )
        assert response.status_code == 200
        mock_db.campaign_entities.insert_many.assert_not_awaited()
    finally:
        session_service.ai_provider = original_provider
