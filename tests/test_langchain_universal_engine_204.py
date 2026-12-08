"""Comprehensive tests for Universal LLM Engine (#204 / Epic #285).

All LLM calls are mocked — zero external network requests execute in CI.
"""

from __future__ import annotations

from typing import List
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import BaseModel

from backend.core.ai_client import generate_ai_json, invoke_ai_json
from backend.core.config_loader import get_ai_settings, set_user_ai_settings
from backend.core.providers.factory import RoutingProvider
from backend.core.providers.langchain_provider import LangChainProvider
from backend.services.module_parser_service import ModuleDocumentStore
from backend.utils.url_safety import validate_ai_base_url
from server.db_async import get_database
from server.dependencies.auth import get_current_user, user_ai_context
from server.main import app
from server.rate_limiter import limiter

client = TestClient(app)


class _DummyStructuredDraft(BaseModel):
    title: str
    cr: int
    tags: List[str]


@pytest.fixture
def settings_users_db():
    users = {
        "u1": {"id": "u1", "username": "dm_universal"},
    }

    def update_one(query, update):
        users[query["id"]].update(update["$set"])
        return MagicMock()

    users_col = MagicMock()
    users_col.update_one.side_effect = update_one

    async def current_user():
        u = users["u1"]
        set_user_ai_settings(user_ai_context(u.get("ai_settings")))
        return u

    orig = app.dependency_overrides.copy()
    app.dependency_overrides[get_database] = lambda: {"users": users_col}
    app.dependency_overrides[get_current_user] = current_user
    yield users
    app.dependency_overrides = orig
    set_user_ai_settings(None)
    limiter.reset()


def test_validate_ai_base_url_allows_local_ollama_and_blocks_imds_and_bad_schemes():
    assert validate_ai_base_url("http://localhost:11434/") == "http://localhost:11434"
    assert validate_ai_base_url("http://127.0.0.1:1234/v1") == "http://127.0.0.1:1234/v1"
    assert validate_ai_base_url("https://openrouter.ai/api/v1") == "https://openrouter.ai/api/v1"

    for bad in (
        "http://169.254.169.254/latest/meta-data",
        "http://metadata.google.internal/computeMetadata/v1",
        "http://100.100.100.200/v1",
        "http://[fd00:ec2::254]/latest/meta-data",
        "http://[::ffff:100.100.100.200]/",
        "http://[::ffff:169.254.169.254]/",
        "http://0.0.0.0:11434",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "http://user:pass@localhost:11434",
        "http://localhost:11434?token=leak",
    ):
        with pytest.raises(ValueError):
            validate_ai_base_url(bad, allow_local=True)


def test_routing_across_openai_groq_ollama_and_custom(mocker):
    router = RoutingProvider()
    mock_openai_cls = mocker.patch("backend.core.providers.langchain_provider.ChatOpenAI")
    mock_ollama_cls = mocker.patch("backend.core.providers.langchain_provider.ChatOllama")

    try:
        # 1. OpenAI (gpt-4o with temperature, o3-mini without temperature)
        set_user_ai_settings(
            {
                "preferred_provider": "openai",
                "preferred_model": "gpt-4o",
                "temperature": 0.3,
                "api_keys": {"openai": "sk-openai-test"},
            }
        )
        mock_openai_cls.return_value.invoke.return_value = MagicMock(content="OpenAI reply")
        assert router.generate_text("hello openai", use_cache=False) == "OpenAI reply"
        assert mock_openai_cls.call_args.kwargs["model"] == "gpt-4o"
        assert mock_openai_cls.call_args.kwargs["temperature"] == 0.3

        set_user_ai_settings(
            {
                "preferred_provider": "openai",
                "preferred_model": "o3-mini",
                "temperature": 0.4,
                "api_keys": {"openai": "sk-openai-test"},
            }
        )
        router.generate_text("hello o3", use_cache=False)
        assert "temperature" not in mock_openai_cls.call_args.kwargs

        # 2. Groq Cloud (routes to Groq OpenAI-compatible base_url)
        set_user_ai_settings(
            {
                "preferred_provider": "groq",
                "preferred_model": "llama-3.3-70b-versatile",
                "temperature": 0.5,
                "api_keys": {"groq": "gsk_test"},
            }
        )
        mock_openai_cls.return_value.invoke.return_value = MagicMock(content="Groq reply")
        assert router.generate_text("hello groq", use_cache=False) == "Groq reply"
        assert mock_openai_cls.call_args.kwargs["base_url"] == "https://api.groq.com/openai/v1"

        # 3. Ollama Local (no API key required; normalizes trailing /v1 cleanly)
        set_user_ai_settings(
            {
                "preferred_provider": "ollama",
                "preferred_model": "llama3.3:latest",
                "custom_base_url": "http://localhost:11434/v1",
                "temperature": 0.6,
            }
        )
        mock_ollama_cls.return_value.invoke.return_value = MagicMock(content="Ollama offline reply")
        assert router.generate_text("hello local", use_cache=False) == "Ollama offline reply"
        assert mock_ollama_cls.call_args.kwargs["base_url"] == "http://localhost:11434"
        assert mock_ollama_cls.call_args.kwargs["model"] == "llama3.3:latest"

        # 4. Custom endpoint without API key defaults key to 'not-needed'
        set_user_ai_settings(
            {
                "preferred_provider": "custom",
                "preferred_model": "deepseek-chat",
                "custom_base_url": "http://127.0.0.1:1234/v1",
                "temperature": 0.2,
            }
        )
        mock_openai_cls.return_value.invoke.return_value = MagicMock(
            content="Custom LM Studio reply"
        )
        assert router.generate_text("hello lmstudio", use_cache=False) == "Custom LM Studio reply"
        assert mock_openai_cls.call_args.kwargs["base_url"] == "http://127.0.0.1:1234/v1"
        assert mock_openai_cls.call_args.kwargs["api_key"] == "not-needed"
    finally:
        set_user_ai_settings(None)


def test_structured_output_with_pydantic_and_ollama_fallback(mocker):
    provider = LangChainProvider()
    mock_ollama_cls = mocker.patch("backend.core.providers.langchain_provider.ChatOllama")
    llm = mock_ollama_cls.return_value

    try:
        set_user_ai_settings(
            {
                "preferred_provider": "ollama",
                "preferred_model": "mistral:latest",
                "custom_base_url": "http://localhost:11434",
                "temperature": 0.2,
            }
        )
        llm.with_structured_output.return_value.invoke.return_value = _DummyStructuredDraft(
            title="Barovian Wight", cr=3, tags=["undead"]
        )
        res = provider.generate_json("Create undead", schema=_DummyStructuredDraft)
        assert res == {"title": "Barovian Wight", "cr": 3, "tags": ["undead"]}
        llm.with_structured_output.assert_called_with(_DummyStructuredDraft)

        # Fallback when local model raises NotImplementedError on tool/schema binding
        llm.with_structured_output.return_value.invoke.side_effect = NotImplementedError("no tools")
        llm.invoke.return_value = MagicMock(
            content='```json\n{"title": "Strahd Zombie", "cr": 1, "tags": ["undead"]}\n```'
        )
        fallback_res = provider.generate_json("Create zombie", schema=_DummyStructuredDraft)
        assert fallback_res == {"title": "Strahd Zombie", "cr": 1, "tags": ["undead"]}
    finally:
        set_user_ai_settings(None)


def test_error_mapping_auth_400_rate_429_and_ollama_503(mocker):
    provider = LangChainProvider()
    mock_openai_cls = mocker.patch("backend.core.providers.langchain_provider.ChatOpenAI")
    mock_ollama_cls = mocker.patch("backend.core.providers.langchain_provider.ChatOllama")
    try:
        set_user_ai_settings(
            {
                "preferred_provider": "openai",
                "preferred_model": "gpt-4o-mini",
                "api_keys": {"openai": "sk-bad"},
            }
        )
        mock_openai_cls.return_value.invoke.side_effect = Exception(
            "Error code: 401 - invalid_api_key"
        )
        with pytest.raises(HTTPException) as exc:
            provider.generate_text("hi", use_cache=False)
        assert exc.value.status_code == 400

        mock_openai_cls.return_value.invoke.side_effect = Exception(
            "Error code: 429 - rate_limit_exceeded"
        )
        with pytest.raises(HTTPException) as exc_rate:
            provider.generate_text("hi2", use_cache=False)
        assert exc_rate.value.status_code == 429

        set_user_ai_settings(
            {
                "preferred_provider": "ollama",
                "preferred_model": "llama3.3:latest",
                "custom_base_url": "http://localhost:11434",
            }
        )
        mock_ollama_cls.return_value.invoke.side_effect = Exception(
            "Connection refused on port 11434"
        )
        with pytest.raises(HTTPException) as exc_conn:
            provider.generate_text("hi3", use_cache=False)
        assert exc_conn.value.status_code == 503
        assert "Ollama" in exc_conn.value.detail
    finally:
        set_user_ai_settings(None)


def test_invoke_ai_json_preserves_legacy_single_arg_mocks():
    seen = []

    def legacy_mock(prompt):
        seen.append(prompt)
        return {"ok": True}

    assert invoke_ai_json(legacy_mock, "hello", schema=_DummyStructuredDraft) == {"ok": True}
    assert seen == ["hello"]

    with patch("backend.core.ai_client.get_llm_provider") as mock_get:
        mock_get.return_value.generate_json.return_value = {"title": "X", "cr": 1, "tags": []}
        out = generate_ai_json("typed prompt", schema=_DummyStructuredDraft)
        assert out["title"] == "X"
        mock_get.return_value.generate_json.assert_called_once_with(
            "typed prompt", schema=_DummyStructuredDraft, system_instruction=None
        )


def test_universal_module_document_store_and_multimodal_photo_blocks(tmp_path, mocker):
    with patch(
        "backend.services.module_parser_service.extract_pdf_text_chunks",
        return_value=[
            "[Page 1]\nIntroduction to Tavern.",
            "[Page 4]\nVampire Lord Strahd waits in Castle Ravenloft crypt.",
        ],
    ):
        store = ModuleDocumentStore("dummy.pdf")
        ctx = store.retrieve_context("Castle Ravenloft Vampire")
        assert "Castle Ravenloft" in ctx
        fake_provider = MagicMock()
        fake_provider.generate_text.return_value = "Prep notes ready"
        assert store.ask("Castle Ravenloft?", provider=fake_provider) == "Prep notes ready"

    # Multimodal vision image block building for OpenAI/Custom
    img_path = "data/uploads/test_sheet_ocr_preview.png"
    with (
        patch(
            "backend.core.providers.langchain_provider.safe_path",
            return_value=str(tmp_path / "sheet.png"),
        ),
        patch("backend.core.providers.langchain_provider.ChatOpenAI") as openai_cls,
    ):
        (tmp_path / "sheet.png").write_bytes(b"\x89PNG\r\n\x1a\nfakeimg")
        set_user_ai_settings(
            {
                "preferred_provider": "openai",
                "preferred_model": "gpt-4o",
                "api_keys": {"openai": "sk-vision"},
            }
        )
        try:
            openai_cls.return_value.invoke.return_value = MagicMock(
                content='{"char_name": "Kaelen"}'
            )
            router = RoutingProvider()
            fid = router.upload_file(img_path)
            assert fid.startswith("localfile://")
            parsed = router.generate_json_from_files([fid], "Read sheet")
            assert parsed == {"char_name": "Kaelen"}
            sent_content = openai_cls.return_value.invoke.call_args.args[0][0].content
            assert sent_content[1]["type"] == "image_url"
            assert sent_content[1]["image_url"]["url"].startswith("data:image/png;base64,")
        finally:
            set_user_ai_settings(None)


def test_settings_endpoints_multi_provider_encryption_ssrf_and_test_ping(settings_users_db, mocker):
    users = settings_users_db

    # 1. Missing required key for OpenAI -> 400
    r_missing = client.put(
        "/api/v1/settings/ai",
        json={
            "preferred_provider": "openai",
            "preferred_model": "gpt-4o-mini",
            "temperature": 0.5,
        },
    )
    assert r_missing.status_code == 400

    # 2. SSRF URL blocked on /settings/ai -> 400
    r_ssrf = client.put(
        "/api/v1/settings/ai",
        json={
            "preferred_provider": "custom",
            "preferred_model": "deepseek-chat",
            "custom_base_url": "http://169.254.169.254/latest/meta-data",
            "temperature": 0.5,
        },
    )
    assert r_ssrf.status_code == 400

    # 3. Ollama local saves cleanly without any API key & returns providers list
    r_ollama = client.put(
        "/api/v1/settings/ai",
        json={
            "preferred_provider": "ollama",
            "preferred_model": "llama3.3:latest",
            "custom_base_url": "http://localhost:11434",
            "temperature": 0.4,
        },
    )
    assert r_ollama.status_code == 200
    body = r_ollama.json()
    assert body["preferred_provider"] == "ollama"
    assert body["preferred_model"] == "llama3.3:latest"
    assert body["custom_base_url"] == "http://localhost:11434"
    assert {p["id"] for p in body["available_providers"]} >= {
        "gemini",
        "anthropic",
        "openai",
        "groq",
        "ollama",
        "custom",
    }

    # 4. Save OpenAI encrypted key — never echoed plaintext in response
    r_openai = client.put(
        "/api/v1/settings/ai",
        json={
            "preferred_provider": "openai",
            "preferred_model": "gpt-4o",
            "temperature": 0.6,
            "api_keys": {"openai": "sk-proj-secret9876"},
        },
    )
    assert r_openai.status_code == 200
    oai = r_openai.json()
    assert oai["has_keys"]["openai"] is True
    assert oai["key_hints"]["openai"] == "9876"
    assert "sk-proj-secret9876" not in str(oai)
    assert "api_keys_enc" in users["u1"]["ai_settings"]
    assert "openai" in users["u1"]["ai_settings"]["api_keys_enc"]
    assert "sk-proj-secret9876" not in str(users["u1"]["ai_settings"])

    # 5. Live connection test endpoint (mocked ChatModel invoke)
    mock_openai = mocker.patch("backend.core.providers.langchain_provider.ChatOpenAI")
    mock_openai.return_value.invoke.return_value = MagicMock(content='{"d20": 20, "status": "ok"}')
    r_ping = client.post(
        "/api/v1/settings/ai/test",
        json={
            "preferred_provider": "openai",
            "preferred_model": "gpt-4o",
            "temperature": 0.2,
        },
    )
    assert r_ping.status_code == 200
    ping_data = r_ping.json()
    assert ping_data["ok"] is True
    assert ping_data["provider"] == "openai"
    assert ping_data["latency_ms"] >= 1
    assert "Connected to OpenAI" in ping_data["detail"]

    # Clean up ctx override verification
    assert get_ai_settings()["preferred_provider"] in ("gemini", "openai", "ollama")


def test_text_cache_hits_on_repeat_prompt_and_isolates_by_scope(mocker):
    provider = LangChainProvider()
    mock_openai_cls = mocker.patch("backend.core.providers.langchain_provider.ChatOpenAI")
    mock_openai_cls.return_value.invoke.side_effect = [
        MagicMock(content="cached answer 1"),
        MagicMock(content="key 2 answer"),
    ]
    try:
        set_user_ai_settings(
            {
                "preferred_provider": "openai",
                "preferred_model": "gpt-4o-mini",
                "temperature": 0.4,
                "api_keys": {"openai": "sk-user-1"},
            }
        )
        assert provider.generate_text("same prompt", use_cache=True) == "cached answer 1"
        assert provider.generate_text("same prompt", use_cache=True) == "cached answer 1"
        assert mock_openai_cls.return_value.invoke.call_count == 1

        # Different API key scope misses cache cleanly
        set_user_ai_settings(
            {
                "preferred_provider": "openai",
                "preferred_model": "gpt-4o-mini",
                "temperature": 0.4,
                "api_keys": {"openai": "sk-user-2"},
            }
        )
        assert provider.generate_text("same prompt", use_cache=True) == "key 2 answer"
        assert mock_openai_cls.return_value.invoke.call_count == 2
    finally:
        set_user_ai_settings(None)


def test_schema_fallback_propagates_provider_http_errors_and_keeps_gemini_hardened(mocker):
    provider = LangChainProvider()
    mock_ollama_cls = mocker.patch("backend.core.providers.langchain_provider.ChatOllama")
    llm = mock_ollama_cls.return_value
    llm.with_structured_output.return_value.invoke.side_effect = NotImplementedError("no tools")
    llm.invoke.side_effect = Exception("Connection refused on 11434")
    try:
        set_user_ai_settings(
            {
                "preferred_provider": "ollama",
                "preferred_model": "llama3.3:latest",
                "custom_base_url": "http://localhost:11434",
            }
        )
        with pytest.raises(HTTPException) as exc:
            provider.generate_json("Create entity", schema=_DummyStructuredDraft)
        assert exc.value.status_code == 503

        # Gemini schema calls stay on hardened GeminiProvider (preserving Flash fallback)
        router = RoutingProvider()
        router._gemini = MagicMock()
        router._langchain = MagicMock()
        set_user_ai_settings({"preferred_model": "gemini-3.5-flash", "temperature": 0.5})
        router.generate_json("Schema prompt", schema=_DummyStructuredDraft)
        router._gemini.generate_json.assert_called_once()
        router._langchain.generate_json.assert_not_called()
    finally:
        set_user_ai_settings(None)


def test_module_parser_extract_npcs_processes_multiple_local_pdf_batches(mocker):
    from backend.services.module_parser_service import ModuleParserService

    fake_provider = MagicMock()
    fake_provider.generate_json.side_effect = [
        {"npcs": [{"name": "Klarg", "cr": 1}]},
        [{"name": "Nezznar", "cr": 2}, {"name": "Klarg", "cr": 1}],
    ]
    with (
        patch(
            "backend.services.module_parser_service.get_llm_provider", return_value=fake_provider
        ),
        patch(
            "backend.services.module_parser_service.extract_pdf_text_chunks",
            return_value=[f"Chunk {i}" for i in range(6)],
        ),
    ):
        svc = ModuleParserService()
        npcs = svc.extract_npcs("localfile://data/uploads/test_module_204.pdf")
        assert [n["name"] for n in npcs] == ["Klarg", "Nezznar"]
        assert fake_provider.generate_json.call_count == 2

        # Traversal localfile paths outside uploads/module_pics must be blocked cleanly
        assert svc.extract_npcs("localfile:///etc/passwd") == []


def test_lore_service_normalizes_stat_entries_and_port_error_boundaries():
    from backend.core.providers.langchain_provider import _map_provider_error
    from backend.services.lore_service import extract_entity_from_text

    mapped = _map_provider_error(
        Exception("Connection refused on 127.0.0.1:14010"), "ollama", "llama3.3:latest"
    )
    assert mapped.status_code == 503

    with patch(
        "backend.services.lore_service.generate_ai_json",
        return_value={
            "name": "Strahd",
            "type": "villain",
            "content": "Lord of Barovia.",
            "tags": ["vampire"],
            "stats": [{"label": "AC", "value": "16"}, {"label": "HP", "value": "144"}],
        },
    ):
        entity = extract_entity_from_text("Strahd statblock", "Barovia")
        assert entity["stats"] == {"AC": "16", "HP": "144"}
