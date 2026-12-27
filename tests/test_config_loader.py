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
    assert "gemini-3-flash-preview" not in _FALLBACK_FLASH_CANDIDATES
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
    assert attempted == ["gemini-3.5-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"]


def test_gemini_flash_429_falls_back_to_next_flash_candidate(clean_config, monkeypatch):
    provider = GeminiProvider.__new__(GeminiProvider)
    provider.api_key = "test-key"
    provider.client = MagicMock()
    monkeypatch.setattr(provider, "_get_model", lambda use_pro=False: "gemini-3.5-flash")

    attempted: list[str] = []

    def fake_generate_content(model, contents, config=None):
        attempted.append(model)
        if model == "gemini-3.5-flash":
            raise RuntimeError("429 RESOURCE_EXHAUSTED: per-model free quota reached")
        resp = MagicMock()
        resp.text = "Recovered on fallback Flash model"
        return resp

    provider.client.models.generate_content.side_effect = fake_generate_content

    result = provider.generate_text("test prompt", use_cache=False)
    assert result == "Recovered on fallback Flash model"
    assert attempted == ["gemini-3.5-flash", "gemini-3.6-flash"]
