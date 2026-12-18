"""Universal LangChain-backed LLM provider for multi-provider BYOK, Local Ollama & Custom endpoints."""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import mimetypes
import os
import re
import threading
from collections import OrderedDict
from typing import Any, Dict, List, Optional, Type

import httpx
from fastapi import HTTPException
from langchain_anthropic import ChatAnthropic
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import HumanMessage, SystemMessage
from langchain_google_genai import ChatGoogleGenerativeAI
from langchain_ollama import ChatOllama
from langchain_openai import ChatOpenAI
from pydantic import BaseModel

from backend.core.config_loader import (
    DEFAULT_GEMINI_MODEL,
    SUPPORTED_AI_PROVIDERS,
    get_ai_settings,
    get_user_api_key,
    load_config,
    provider_for_model,
    resolve_gemini_model_id,
)
from backend.core.providers.llm_provider import LLMProvider
from backend.utils.path_safety import safe_path
from backend.utils.url_safety import validate_ai_base_url

logger = logging.getLogger("DnDAssistant.LangChainProvider")

IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif"})
PDF_EXTENSIONS = frozenset({".pdf"})
AUDIO_EXTENSIONS = frozenset({".mp3", ".wav", ".m4a", ".ogg", ".webm", ".flac", ".aac"})
LOCAL_FILE_PREFIX = "localfile://"
DEFAULT_ANTHROPIC_MAX_TOKENS = 16000


def _normalize_ollama_base_url(raw_url: Optional[str]) -> str:
    """Validate and normalize an Ollama base URL (ChatOllama appends its own /api path)."""
    cleaned = validate_ai_base_url(
        raw_url or SUPPORTED_AI_PROVIDERS["ollama"]["default_base_url"], allow_local=True
    )
    if cleaned.endswith("/v1"):
        cleaned = cleaned[:-3]
    return cleaned or "http://localhost:11434"


def _server_gemini_api_key() -> Optional[str]:
    env_key = os.getenv("GEMINI_API_KEY")
    if env_key:
        return env_key
    return load_config().get("server", {}).get("GEMINI_API_KEY") or None


def _extract_message_text(response: Any) -> str:
    """Extract plain text cleanly from a LangChain BaseMessage or raw response."""
    if response is None:
        return ""
    if isinstance(response, str):
        return response
    content = getattr(response, "content", response)
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: List[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict) and item.get("type") == "text":
                parts.append(str(item.get("text") or ""))
        return "".join(parts)
    return str(content)


def parse_json_payload(raw_text: str) -> Any:
    """Parse JSON from a raw or markdown-fenced model output string."""
    cleaned = (raw_text or "").strip()
    if "```json" in cleaned:
        cleaned = cleaned.split("```json", 1)[1].split("```", 1)[0].strip()
    elif "```" in cleaned:
        cleaned = cleaned.split("```", 1)[1].split("```", 1)[0].strip()

    try:
        return json.loads(cleaned)
    except json.JSONDecodeError:
        # Attempt recovery from trailing/leading prose around JSON object or array
        for start_ch, end_ch in (("{", "}"), ("[", "]")):
            s_idx = cleaned.find(start_ch)
            e_idx = cleaned.rfind(end_ch)
            if s_idx != -1 and e_idx > s_idx:
                try:
                    return json.loads(cleaned[s_idx : e_idx + 1])
                except json.JSONDecodeError:
                    pass
        raise


def chunk_document_text(text: str, *, chunk_size: int = 6000, overlap: int = 400) -> List[str]:
    """Split large extracted PDF/module text into bounded overlapping chunks."""
    clean = (text or "").strip()
    if not clean:
        return []
    if len(clean) <= chunk_size:
        return [clean]

    chunks: List[str] = []
    start = 0
    total_len = len(clean)
    step_overlap = min(overlap, max(0, chunk_size // 4))
    while start < total_len:
        end = min(total_len, start + chunk_size)
        if end < total_len:
            split_at = clean.rfind("\n\n", start + chunk_size // 2, end)
            if split_at == -1:
                split_at = clean.rfind("\n", start + chunk_size // 2, end)
            if split_at != -1 and split_at > start:
                end = split_at
        piece = clean[start:end].strip()
        if piece:
            chunks.append(piece)
        if end >= total_len:
            break
        start = max(start + 1, end - step_overlap)
    return chunks


def extract_pdf_text_chunks(file_path: str, *, max_pages: int = 80) -> List[str]:
    """Extract paginated text chunks from a PDF for universal non-Gemini module analysis."""
    pages_text: List[str] = []
    try:
        from pypdf import PdfReader

        reader = PdfReader(file_path)
        for idx, page in enumerate(reader.pages[:max_pages], start=1):
            txt = (page.extract_text() or "").strip()
            if txt:
                pages_text.append(f"[Page {idx}]\n{txt}")
    except Exception as exc:
        logger.warning("pypdf extraction failed for %s: %s", file_path, exc)

    if not pages_text:
        try:
            import pdfplumber

            with pdfplumber.open(file_path) as pdf:
                for idx, page in enumerate(pdf.pages[:max_pages], start=1):
                    txt = (page.extract_text() or "").strip()
                    if txt:
                        pages_text.append(f"[Page {idx}]\n{txt}")
        except Exception as exc:
            logger.warning("pdfplumber extraction failed for %s: %s", file_path, exc)

    combined = "\n\n".join(pages_text)
    return chunk_document_text(combined)


def _map_provider_error(exc: Exception, provider: str, model: str) -> HTTPException:
    """Translate SDK/LangChain exceptions into safe, consistent FastAPI HTTP errors."""
    if isinstance(exc, HTTPException):
        return exc

    status_code = getattr(exc, "status_code", None)
    if not isinstance(status_code, int):
        code_attr = getattr(exc, "code", None)
        status_code = code_attr if isinstance(code_attr, int) else None

    msg = str(exc) or exc.__class__.__name__
    low = msg.lower()

    if (
        status_code == 401
        or re.search(r"\b401\b", msg)
        or "authentication" in low
        or "invalid_api_key" in low
        or "invalid api key" in low
        or "api key not valid" in low
    ):
        return HTTPException(
            status_code=400,
            detail=f"Your {provider.title()} API key was rejected. Check it in Settings.",
        )
    if status_code == 403 or re.search(r"\b403\b", msg) or "permission" in low:
        return HTTPException(
            status_code=400,
            detail=f"Your {provider.title()} credentials lack access to model '{model}'.",
        )
    if (
        status_code == 429
        or re.search(r"\b429\b", msg)
        or "rate_limit" in low
        or "rate limit" in low
        or "resource_exhausted" in low
    ):
        return HTTPException(
            status_code=429,
            detail=f"{provider.title()} rate limit reached. Please wait a moment and try again.",
        )
    if (
        status_code == 503
        or "connection" in low
        or "connect" in low
        or "timeout" in low
        or "timed out" in low
        or "unreachable" in low
        or re.search(r"\b503\b", msg)
    ):
        hint = " Is Ollama running locally?" if provider == "ollama" else ""
        return HTTPException(
            status_code=503,
            detail=f"Could not reach {provider.title()} endpoint ({model}).{hint}",
        )
    if status_code == 422 or "refusal" in low or "content_policy" in low or "safety" in low:
        return HTTPException(status_code=422, detail=f"{provider.title()} declined this request.")
    return HTTPException(
        status_code=502,
        detail=f"{provider.title()} request failed for model '{model}'.",
    )


class LangChainProvider(LLMProvider):
    """Unified multi-provider LLM client backed by LangChain chat models."""

    def __init__(self) -> None:
        self._cache: Dict[tuple, BaseChatModel] = {}
        self._text_cache: OrderedDict[tuple[str, str], str] = OrderedDict()
        self._no_redirect_clients: Dict[float, httpx.Client] = {}
        self._lock = threading.Lock()

    def _get_no_redirect_http_client(self, timeout: float) -> httpx.Client:
        with self._lock:
            if timeout not in self._no_redirect_clients:
                self._no_redirect_clients[timeout] = httpx.Client(
                    follow_redirects=False, timeout=timeout
                )
            return self._no_redirect_clients[timeout]

    def build_chat_model(
        self,
        *,
        provider: str,
        model_name: str,
        temperature: float = 0.7,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        timeout: float = 60.0,
        use_cache: bool = True,
    ) -> BaseChatModel:
        """Instantiate (or retrieve cached) LangChain BaseChatModel for any supported provider."""
        prov = (provider or "gemini").strip().lower()
        model = (model_name or "").strip()

        if prov == "openai":
            if not api_key:
                raise HTTPException(
                    status_code=400,
                    detail="Add your OpenAI API key in Settings to use OpenAI models.",
                )
            temp_val: Optional[float] = (
                None if model.lower().startswith(("o1", "o3", "o4")) else float(temperature)
            )
            cache_key = (
                prov,
                model,
                temp_val,
                "",
                hashlib.sha256(api_key.encode()).hexdigest(),
                timeout,
            )
            if use_cache:
                with self._lock:
                    if cache_key in self._cache:
                        return self._cache[cache_key]
            kwargs: Dict[str, Any] = {
                "model": model,
                "api_key": api_key,
                "timeout": timeout,
                "max_retries": 1,
            }
            if temp_val is not None:
                kwargs["temperature"] = temp_val
            instance: BaseChatModel = ChatOpenAI(**kwargs)

        elif prov == "groq":
            if not api_key:
                raise HTTPException(
                    status_code=400,
                    detail="Add your Groq API key in Settings to use Groq models.",
                )
            groq_url = SUPPORTED_AI_PROVIDERS["groq"]["default_base_url"]
            cache_key = (
                prov,
                model,
                float(temperature),
                groq_url,
                hashlib.sha256(api_key.encode()).hexdigest(),
                timeout,
            )
            if use_cache:
                with self._lock:
                    if cache_key in self._cache:
                        return self._cache[cache_key]
            instance = ChatOpenAI(
                model=model,
                api_key=api_key,
                base_url=groq_url,
                temperature=float(temperature),
                timeout=timeout,
                max_retries=1,
            )

        elif prov == "anthropic":
            if not api_key:
                raise HTTPException(
                    status_code=400,
                    detail="Add your Anthropic API key in Settings to use Claude models.",
                )
            cache_key = (
                prov,
                model,
                None,
                "",
                hashlib.sha256(api_key.encode()).hexdigest(),
                timeout,
            )
            if use_cache:
                with self._lock:
                    if cache_key in self._cache:
                        return self._cache[cache_key]
            instance = ChatAnthropic(
                model=model,
                api_key=api_key,
                max_tokens=DEFAULT_ANTHROPIC_MAX_TOKENS,
                timeout=timeout,
                max_retries=1,
            )

        elif prov == "ollama":
            try:
                ollama_url = _normalize_ollama_base_url(base_url)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            cache_key = (prov, model, float(temperature), ollama_url, "", timeout)
            if use_cache:
                with self._lock:
                    if cache_key in self._cache:
                        return self._cache[cache_key]
            instance = ChatOllama(
                model=model,
                base_url=ollama_url,
                temperature=float(temperature),
                client_kwargs={"follow_redirects": False, "timeout": timeout},
            )

        elif prov == "custom":
            if not base_url:
                raise HTTPException(
                    status_code=400,
                    detail="Enter a Base URL in Settings for custom OpenAI-compatible endpoints.",
                )
            try:
                clean_url = validate_ai_base_url(base_url, allow_local=True)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            effective_key = api_key or "not-needed"
            cache_key = (
                prov,
                model,
                float(temperature),
                clean_url,
                hashlib.sha256(effective_key.encode()).hexdigest(),
                timeout,
            )
            if use_cache:
                with self._lock:
                    if cache_key in self._cache:
                        return self._cache[cache_key]
            instance = ChatOpenAI(
                model=model,
                api_key=effective_key,
                base_url=clean_url,
                temperature=float(temperature),
                timeout=timeout,
                max_retries=1,
                http_client=self._get_no_redirect_http_client(timeout),
            )

        else:
            resolved_gemini = resolve_gemini_model_id(model or DEFAULT_GEMINI_MODEL)
            effective_key = api_key or _server_gemini_api_key()
            if not effective_key:
                raise HTTPException(
                    status_code=500,
                    detail="GEMINI_API_KEY is missing in your .env file and no personal Gemini key is set.",
                )
            cache_key = (
                "gemini",
                resolved_gemini,
                float(temperature),
                "",
                hashlib.sha256(effective_key.encode()).hexdigest(),
                timeout,
            )
            if use_cache:
                with self._lock:
                    if cache_key in self._cache:
                        return self._cache[cache_key]
            instance = ChatGoogleGenerativeAI(
                model=resolved_gemini,
                google_api_key=effective_key,
                temperature=float(temperature),
                timeout=timeout,
                max_retries=1,
            )

        if use_cache:
            with self._lock:
                if len(self._cache) >= 32:
                    self._cache.clear()
                self._cache[cache_key] = instance
        return instance

    def _active_config(
        self, temperature: Optional[float] = None
    ) -> tuple[str, str, float, Optional[str], Optional[str]]:
        settings = get_ai_settings()
        model_name = settings.get("preferred_model") or DEFAULT_GEMINI_MODEL
        provider = settings.get("preferred_provider") or provider_for_model(model_name)
        temp = float(temperature if temperature is not None else settings.get("temperature", 0.7))
        api_key = get_user_api_key(provider)
        base_url = settings.get("custom_base_url")
        return provider, model_name, temp, api_key, base_url

    def _get_chat_model(self, temperature: Optional[float] = None) -> BaseChatModel:
        provider, model_name, temp, api_key, base_url = self._active_config(temperature)
        return self.build_chat_model(
            provider=provider,
            model_name=model_name,
            temperature=temp,
            api_key=api_key,
            base_url=base_url,
        )

    @property
    def client(self) -> Any:
        try:
            provider, model_name, _, api_key, base_url = self._active_config()
            if provider in ("openai", "groq", "anthropic"):
                return bool(api_key)
            if provider == "custom":
                return bool(base_url)
            if provider == "ollama":
                return True
            return bool(api_key or _server_gemini_api_key())
        except Exception:
            return None

    def generate_text(
        self, prompt: str, temperature: Optional[float] = None, use_cache: bool = True
    ) -> str:
        provider, model_name, temp, api_key, base_url = self._active_config(temperature)
        cache_scope = hashlib.sha256(
            f"{provider}:{model_name}:{temp}:{base_url or ''}:{api_key or ''}".encode("utf-8")
        ).hexdigest()
        cache_entry_key = (cache_scope, prompt)

        if use_cache:
            with self._lock:
                cached = self._text_cache.get(cache_entry_key)
                if cached is not None:
                    self._text_cache.move_to_end(cache_entry_key)
                    return cached

        llm = self.build_chat_model(
            provider=provider,
            model_name=model_name,
            temperature=temp,
            api_key=api_key,
            base_url=base_url,
        )
        try:
            res = llm.invoke([HumanMessage(content=prompt)])
            text = _extract_message_text(res)
        except Exception as exc:
            mapped = _map_provider_error(exc, provider, model_name)
            logger.error("LangChain text failure (%s/%s): %s", provider, model_name, exc)
            raise mapped from exc

        if use_cache:
            with self._lock:
                if len(self._text_cache) >= 100:
                    self._text_cache.popitem(last=False)
                self._text_cache[cache_entry_key] = text
        return text

    def generate_json(
        self,
        prompt: str,
        schema: Optional[Type[BaseModel]] = None,
        system_instruction: Optional[str] = None,
        temperature: Optional[float] = None,
    ) -> Optional[Dict[str, Any]]:
        provider, model_name, temp, api_key, base_url = self._active_config(temperature)
        llm = self.build_chat_model(
            provider=provider,
            model_name=model_name,
            temperature=temp,
            api_key=api_key,
            base_url=base_url,
        )

        messages: List[Any] = []
        if system_instruction:
            messages.append(SystemMessage(content=system_instruction))

        if schema is not None:
            messages.append(HumanMessage(content=prompt))
            try:
                structured = llm.with_structured_output(schema)
                result = structured.invoke(messages)
                if isinstance(result, BaseModel):
                    return result.model_dump()
                if isinstance(result, dict):
                    return schema.model_validate(result).model_dump()
            except Exception as exc:
                mapped = _map_provider_error(exc, provider, model_name)
                if mapped.status_code in (400, 422, 429, 503):
                    raise mapped from exc
                logger.warning(
                    "with_structured_output(schema) fell back to JSON parsing for %s/%s: %s",
                    provider,
                    model_name,
                    exc,
                )

            schema_prompt = (
                f"{prompt}\n\nIMPORTANT: Return ONLY valid JSON matching this schema (no markdown):\n"
                + json.dumps(schema.model_json_schema())
            )
            fallback_msgs = (
                [SystemMessage(content=system_instruction)] if system_instruction else []
            ) + [HumanMessage(content=schema_prompt)]
            try:
                raw_text = _extract_message_text(llm.invoke(fallback_msgs))
                parsed = parse_json_payload(raw_text)
                if not isinstance(parsed, dict):
                    raise ValueError(
                        f"Expected JSON object matching {schema.__name__}, got {type(parsed).__name__}."
                    )
                return schema.model_validate(parsed).model_dump()
            except json.JSONDecodeError as exc:
                logger.error(
                    "Structured JSON fallback decode error (%s/%s): %s", provider, model_name, exc
                )
                return None
            except Exception as exc:
                mapped = _map_provider_error(exc, provider, model_name)
                logger.error(
                    "Structured JSON fallback failed (%s/%s): %s", provider, model_name, exc
                )
                if mapped.status_code in (400, 422, 429, 503):
                    raise mapped from exc
                return None

        # Untyped JSON dictionary request (optional json_mode with clean fenced JSON fallback)
        json_prompt = (
            prompt
            + "\n\nIMPORTANT: Return ONLY a valid JSON object or array. Do not include markdown fences or extra text."
        )
        json_msgs = ([SystemMessage(content=system_instruction)] if system_instruction else []) + [
            HumanMessage(content=json_prompt)
        ]

        if provider in ("openai", "groq") and "json array" not in prompt.lower():
            try:
                json_llm = llm.with_structured_output(method="json_mode")
                parsed = json_llm.invoke(json_msgs)
                if isinstance(parsed, BaseModel):
                    return parsed.model_dump()
                if isinstance(parsed, (dict, list)):
                    return parsed  # type: ignore[return-value]
            except Exception as exc:
                mapped = _map_provider_error(exc, provider, model_name)
                if mapped.status_code in (400, 422, 429, 503):
                    raise mapped from exc
                logger.debug(
                    "json_mode fell back to standard invoke for %s/%s: %s",
                    provider,
                    model_name,
                    exc,
                )

        try:
            raw_text = _extract_message_text(llm.invoke(json_msgs))
            return parse_json_payload(raw_text)
        except json.JSONDecodeError as exc:
            logger.error("JSONDecodeError from %s/%s: %s", provider, model_name, exc)
            return None
        except Exception as exc:
            mapped = _map_provider_error(exc, provider, model_name)
            logger.error("LangChain JSON invoke failed (%s/%s): %s", provider, model_name, exc)
            if mapped.status_code in (400, 422, 429, 503):
                raise mapped from exc
            return None

    def _resolve_local_file(self, file_id: str) -> str:
        raw = (
            file_id[len(LOCAL_FILE_PREFIX) :] if file_id.startswith(LOCAL_FILE_PREFIX) else file_id
        )
        try:
            return safe_path(raw, scope="uploads")
        except ValueError:
            return safe_path(raw, scope="module_pics")

    def upload_file(self, file_path: str) -> str:
        resolved = self._resolve_local_file(file_path)
        ext = os.path.splitext(resolved)[1].lower()
        if ext in AUDIO_EXTENSIONS:
            raise HTTPException(
                status_code=400,
                detail="Audio session transcription requires a Gemini model or server GEMINI_API_KEY.",
            )
        return f"{LOCAL_FILE_PREFIX}{resolved}"

    def _build_file_messages(self, file_ids: List[str], prompt: str) -> List[Any]:
        image_blocks: List[Dict[str, Any]] = []
        pdf_sections: List[str] = []

        for fid in file_ids:
            path = self._resolve_local_file(fid)
            ext = os.path.splitext(path)[1].lower()
            if ext in AUDIO_EXTENSIONS:
                raise HTTPException(
                    status_code=400,
                    detail="Audio session transcription requires Gemini.",
                )
            if ext in IMAGE_EXTENSIONS:
                mime, _ = mimetypes.guess_type(path)
                mime = mime or "image/png"
                with open(path, "rb") as f:
                    b64 = base64.b64encode(f.read()).decode("ascii")
                image_blocks.append(
                    {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}}
                )
            elif ext in PDF_EXTENSIONS:
                chunks = extract_pdf_text_chunks(path)
                # Bound module context cleanly to preserve latency across 128k/local context windows
                joined = "\n\n".join(chunks[:4])[:24000]
                if joined:
                    pdf_sections.append(joined)

        combined_prompt = prompt
        if pdf_sections:
            combined_prompt = (
                f"<module_context>\n{chr(10).join(pdf_sections)}\n</module_context>\n\n{prompt}"
            )

        if image_blocks:
            return [
                HumanMessage(content=[{"type": "text", "text": combined_prompt}, *image_blocks])
            ]
        return [HumanMessage(content=combined_prompt)]

    def generate_from_files(
        self, file_ids: list[str], prompt: str, temperature: Optional[float] = None
    ) -> str:
        provider, model_name, temp, api_key, base_url = self._active_config(temperature)
        llm = self.build_chat_model(
            provider=provider,
            model_name=model_name,
            temperature=temp,
            api_key=api_key,
            base_url=base_url,
        )
        messages = self._build_file_messages(file_ids, prompt)
        try:
            return _extract_message_text(llm.invoke(messages))
        except Exception as exc:
            raise _map_provider_error(exc, provider, model_name) from exc

    def generate_json_from_files(
        self, file_ids: list[str], prompt: str, temperature: Optional[float] = None
    ) -> Optional[Dict[str, Any]]:
        provider, model_name, temp, api_key, base_url = self._active_config(temperature)
        llm = self.build_chat_model(
            provider=provider,
            model_name=model_name,
            temperature=temp,
            api_key=api_key,
            base_url=base_url,
        )
        json_prompt = (
            prompt
            + "\n\nIMPORTANT: Return ONLY a valid JSON object or array. Do not include markdown blocks or other text."
        )
        messages = self._build_file_messages(file_ids, json_prompt)
        try:
            raw_text = _extract_message_text(llm.invoke(messages))
            return parse_json_payload(raw_text)
        except json.JSONDecodeError as exc:
            logger.error("JSONDecodeError from file prompt (%s/%s): %s", provider, model_name, exc)
            return None
        except Exception as exc:
            mapped = _map_provider_error(exc, provider, model_name)
            if mapped.status_code in (400, 422, 429, 503):
                raise mapped from exc
            return None
