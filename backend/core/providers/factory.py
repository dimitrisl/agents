import hashlib
import os
import threading
from typing import Any, Dict, Optional, Type

from fastapi import HTTPException
from pydantic import BaseModel

from backend.core.config_loader import get_ai_settings, get_user_api_key, provider_for_model
from backend.core.providers.anthropic_provider import AnthropicProvider
from backend.core.providers.gemini_provider import GeminiProvider
from backend.core.providers.langchain_provider import (
    AUDIO_EXTENSIONS,
    LOCAL_FILE_PREFIX,
    LangChainProvider,
)
from backend.core.providers.llm_provider import LLMProvider

_provider_instance = None
_provider_lock = threading.Lock()


class RoutingProvider(LLMProvider):
    """
    Picks the provider per call from the current user's AI preferences.

    - Gemini uses GeminiProvider (preserving free-tier quota guard, Flash fallback,
      and Gemini Files API / audio transcription), supporting optional personal BYOK keys.
    - Anthropic uses AnthropicProvider (preserving server-side refusal fallbacks, effort,
      and JSON-schema prompt formatting), while file/audio calls stay on Gemini.
    - OpenAI, Groq, Ollama (local offline), and Custom OpenAI-compatible endpoints run
      through LangChainProvider (including `.with_structured_output()` Pydantic schemas,
      PDF chunking, and multimodal Vision image support).
    """

    def __init__(self):
        self._gemini: Optional[GeminiProvider] = None
        self._gemini_byok: Dict[str, GeminiProvider] = {}
        self._anthropic: Dict[str, AnthropicProvider] = {}
        self._langchain: Optional[LangChainProvider] = None
        self._lock = threading.Lock()

    @property
    def gemini(self) -> GeminiProvider:
        if self._gemini is None:
            with self._lock:
                if self._gemini is None:
                    self._gemini = GeminiProvider()
        return self._gemini

    @property
    def langchain(self) -> LangChainProvider:
        if self._langchain is None:
            with self._lock:
                if self._langchain is None:
                    self._langchain = LangChainProvider()
        return self._langchain

    def _gemini_for(self, api_key: Optional[str]) -> GeminiProvider:
        if not api_key:
            return self.gemini
        cache_key = hashlib.sha256(api_key.encode("utf-8")).hexdigest()
        with self._lock:
            if cache_key not in self._gemini_byok:
                self._gemini_byok[cache_key] = GeminiProvider(api_key=api_key)
            return self._gemini_byok[cache_key]

    def _anthropic_for(self, api_key: str) -> AnthropicProvider:
        cache_key = hashlib.sha256(api_key.encode("utf-8")).hexdigest()
        with self._lock:
            if cache_key not in self._anthropic:
                self._anthropic[cache_key] = AnthropicProvider(api_key)
            return self._anthropic[cache_key]

    def _active_provider_name(self) -> str:
        settings = get_ai_settings()
        return settings.get("preferred_provider") or provider_for_model(
            settings.get("preferred_model")
        )

    def _text_provider(self) -> LLMProvider:
        prov = self._active_provider_name()
        if prov == "anthropic":
            api_key = get_user_api_key("anthropic")
            if not api_key:
                raise HTTPException(
                    status_code=400,
                    detail="Add your Anthropic API key in Settings to use Claude models.",
                )
            return self._anthropic_for(api_key)
        if prov in ("openai", "groq", "ollama", "custom"):
            return self.langchain
        return self._gemini_for(get_user_api_key("gemini"))

    @property
    def client(self) -> Any:
        """Truthy when the provider serving text calls is configured (used as a readiness check)."""
        try:
            prov = self._active_provider_name()
            if prov in ("openai", "groq", "ollama", "custom"):
                return self.langchain.client
            return self._text_provider().client
        except HTTPException:
            return None

    def generate_text(
        self, prompt: str, temperature: Optional[float] = None, use_cache: bool = True
    ) -> str:
        return self._text_provider().generate_text(prompt, temperature, use_cache=use_cache)

    def generate_json(
        self,
        prompt: str,
        schema: Optional[Type[BaseModel]] = None,
        system_instruction: Optional[str] = None,
        temperature: Optional[float] = None,
    ) -> Optional[Dict[str, Any]]:
        return self._text_provider().generate_json(
            prompt, schema=schema, system_instruction=system_instruction, temperature=temperature
        )

    def _uses_universal_files(self, path_or_ids: list[str] | str) -> bool:
        prov = self._active_provider_name()
        if prov in ("gemini", "anthropic"):
            return False
        items = [path_or_ids] if isinstance(path_or_ids, str) else list(path_or_ids)
        # Session audio recordings still transcribe via Gemini Files API
        for item in items:
            clean = item[len(LOCAL_FILE_PREFIX) :] if item.startswith(LOCAL_FILE_PREFIX) else item
            if os.path.splitext(clean)[1].lower() in AUDIO_EXTENSIONS:
                return False
        return True

    def generate_from_files(
        self, file_ids: list[str], prompt: str, temperature: Optional[float] = None
    ) -> str:
        if self._uses_universal_files(file_ids):
            return self.langchain.generate_from_files(file_ids, prompt, temperature)
        return self._gemini_for(get_user_api_key("gemini")).generate_from_files(
            file_ids, prompt, temperature
        )

    def upload_file(self, file_path: str) -> str:
        if self._uses_universal_files(file_path):
            return self.langchain.upload_file(file_path)
        return self._gemini_for(get_user_api_key("gemini")).upload_file(file_path)

    def generate_json_from_files(
        self, file_ids: list[str], prompt: str, temperature: Optional[float] = None
    ) -> Optional[Dict[str, Any]]:
        if self._uses_universal_files(file_ids):
            return self.langchain.generate_json_from_files(file_ids, prompt, temperature)
        return self._gemini_for(get_user_api_key("gemini")).generate_json_from_files(
            file_ids, prompt, temperature
        )


def get_llm_provider() -> LLMProvider:
    """Factory function to get the shared, per-call routing LLM provider."""
    global _provider_instance
    if _provider_instance is None:
        with _provider_lock:
            if _provider_instance is None:
                _provider_instance = RoutingProvider()

    return _provider_instance
