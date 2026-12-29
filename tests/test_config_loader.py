import os
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException

import backend.core.config_loader as config_loader
from backend.core.config_loader import (
    DEFAULT_CONFIG,
    load_config,
    resolve_gemini_model_id,
    save_config,
)
from backend.core.providers.gemini_provider import (
    _FALLBACK_FLASH_CANDIDATES,
    GeminiProvider,
)


@pytest.fixture
def clean_config(tmp_path, monkeypatch):
    """Isolate config.json per test so parallel xdist workers never collide."""
    isolated_cfg = str(tmp_path / "config.json")
    monkeypatch.setattr(config_loader, "CONFIG_FILE", isolated_cfg)
    yield isolated_cfg
    if os.path.exists(isolated_cfg):
        os.remove(isolated_cfg)


def test_load_config_defaults(clean_config):
    config = load_config()
    assert config == DEFAULT_CONFIG
    assert os.path.exists(clean_config)


def test_save_and_load_config(clean_config):
    custom_config = {"ai_settings": {"temperature": 1.0}}
    save_config(custom_config)

    loaded = load_config()
    assert loaded["ai_settings"]["temperature"] == 1.0
    # Verify merge with defaults
    assert loaded["ai_settings"]["preferred_model"] == "gemini-3.5-flash"


def test_load_corrupted_config(clean_config):
    with open(clean_config, "w") as f:
        f.write("{ invalid json }")

    config = load_config()
    assert config == DEFAULT_CONFIG


def test_retired_gemini_3_flash_preview_aliases_to_supported_flash():
    assert resolve_gemini_model_id("gemini-3-flash-preview") == "gemini-3.5-flash"
    assert resolve_gemini_model_id("gemini-3.1-pro-preview") == "gemini-4-helium"
    assert resolve_gemini_model_id("gemini-2.5-pro") == "gemini-4-helium"
    assert resolve_gemini_model_id("gemini-4-argon") == "gemini-4-helium"
    assert "gemini-3-flash-preview" not in _FALLBACK_FLASH_CANDIDATES
    assert "gemini-3.8-flash" in _FALLBACK_FLASH_CANDIDATES
    assert "gemini-3.5-flash-lite" in _FALLBACK_FLASH_CANDIDATES


def test_gemini_fallback_preserves_transient_503_over_trailing_404(clean_config, monkeypatch):
    provider = GeminiProvider.__new__(GeminiProvider)
    provider.api_key = "test-key"
    provider.client = MagicMock()
    monkeypatch.setattr(provider, "_get_model", lambda use_pro=False: "gemini-3.5-flash")

    attempted: list[str] = []

    def fake_generate_content(model, contents, config=None):
        attempted.append(model)
        if model == "gemini-3.5-flash-lite":
            raise RuntimeError("404 NOT_FOUND: model retired")
        raise RuntimeError("503 UNAVAILABLE: high demand")

    provider.client.models.generate_content.side_effect = fake_generate_content

    with pytest.raises(HTTPException) as exc_info:
        provider.generate_text("test prompt", use_cache=False)

    assert exc_info.value.status_code == 503
    assert attempted == [
        "gemini-3.5-flash",
        "gemini-3.8-flash",
        "gemini-3.6-flash",
        "gemini-3.5-flash-lite",
    ]


def test_gemini_flash_429_and_504_fall_back_to_next_flash_candidate(clean_config, monkeypatch):
    provider = GeminiProvider.__new__(GeminiProvider)
    provider.api_key = "test-key"
    provider.client = MagicMock()
    monkeypatch.setattr(provider, "_get_model", lambda use_pro=False: "gemini-3.5-flash")

    attempted: list[str] = []

    def fake_generate_content(model, contents, config=None):
        attempted.append(model)
        if model == "gemini-3.5-flash":
            raise RuntimeError("429 RESOURCE_EXHAUSTED: per-model free quota reached")
        if model == "gemini-3.8-flash":
            raise RuntimeError("504 DEADLINE_EXCEEDED: Deadline expired")
        resp = MagicMock()
        resp.text = "Recovered on fallback Flash model"
        return resp

    provider.client.models.generate_content.side_effect = fake_generate_content

    result = provider.generate_text("test prompt", use_cache=False)
    assert result == "Recovered on fallback Flash model"
    assert attempted == ["gemini-3.5-flash", "gemini-3.8-flash", "gemini-3.6-flash"]


def test_provider_504_and_unavailable_map_to_503():
    from backend.core.providers.gemini_provider import _raise_for_quota
    from backend.core.providers.langchain_provider import _map_provider_error

    with pytest.raises(HTTPException) as g_exc:
        _raise_for_quota("UNAVAILABLE: backend temporarily unavailable")
    assert g_exc.value.status_code == 503

    with pytest.raises(HTTPException) as g_to:
        _raise_for_quota("httpx.ReadTimeout: Request timeout")
    assert g_to.value.status_code == 503

    # Numeric 503 inside an unrelated ID or permanent 404 message must not trigger 503 overload
    _raise_for_quota("Request ID 95031 failed with generic client error")
    _raise_for_quota("404 NOT_FOUND: model is unavailable to new users")
    _raise_for_quota("Model not found: unavailable: deprecated")

    with pytest.raises(HTTPException) as g_429_lower:
        _raise_for_quota("resource_exhausted: per-minute quota exceeded")
    assert g_429_lower.value.status_code == 429

    lc_exc = _map_provider_error(
        RuntimeError("504 DEADLINE_EXCEEDED: Deadline expired"), "gemini", "gemini-4-helium"
    )
    assert lc_exc.status_code == 503

    lc_unavail = _map_provider_error(
        RuntimeError("UNAVAILABLE: backend overloaded"), "gemini", "gemini-4-helium"
    )
    assert lc_unavail.status_code == 503

    # 404 containing 'unavailable:' must NOT be masked as transient 503
    lc_404 = _map_provider_error(
        RuntimeError("404 NOT_FOUND: model unavailable: deprecated"), "gemini", "gemini-4-helium"
    )
    assert lc_404.status_code == 502
