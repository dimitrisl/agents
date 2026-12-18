import logging
import time
from typing import Dict, List, Optional

import anthropic
from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from langchain_core.messages import HumanMessage
from motor.motor_asyncio import AsyncIOMotorDatabase
from pydantic import BaseModel, Field

from backend.core.config_loader import (
    AVAILABLE_MODELS,
    DEFAULT_GEMINI_MODEL,
    SUPPORTED_AI_PROVIDERS,
    _is_safe_custom_model,
    get_ai_settings,
    get_user_api_key,
    provider_for_model,
    resolve_gemini_model_id,
    set_user_ai_settings,
)
from backend.core.providers.factory import get_llm_provider
from backend.core.providers.langchain_provider import (
    _extract_message_text,
    _map_provider_error,
    _server_gemini_api_key,
)
from backend.services.campaign_service import _maybe_await
from backend.utils.url_safety import validate_ai_base_url
from server.config import settings
from server.db_async import get_database
from server.dependencies.auth import get_current_user, user_ai_context
from server.rate_limiter import limiter
from server.secret_box import encrypt_secret

logger = logging.getLogger("PhyrexianForge.SettingsRouter")

router = APIRouter(prefix="/settings", tags=["Settings"])

_PROVIDER_KEYS = tuple(SUPPORTED_AI_PROVIDERS.keys())


class AIModelOption(BaseModel):
    id: str
    label: str
    provider: str
    free_tier: bool


class AIProviderOption(BaseModel):
    id: str
    label: str
    requires_api_key: bool
    supports_custom_url: bool
    supports_custom_model: bool
    default_model: str
    default_base_url: str = ""


class AISettingsResponse(BaseModel):
    preferred_provider: str = "gemini"
    preferred_model: str
    temperature: float
    custom_base_url: str = ""
    available_models: List[AIModelOption]
    available_providers: List[AIProviderOption]
    has_anthropic_key: bool
    # Last 4 characters only; raw keys never leave the server.
    anthropic_key_hint: Optional[str] = None
    has_keys: Dict[str, bool] = Field(default_factory=dict)
    key_hints: Dict[str, Optional[str]] = Field(default_factory=dict)


class AISettingsUpdate(BaseModel):
    preferred_model: str
    temperature: float = Field(ge=0.0, le=1.0)
    preferred_provider: Optional[str] = None
    custom_base_url: Optional[str] = None
    # Legacy Anthropic field + generalized per-provider map:
    # None/omitted = keep stored key, "" = remove it, non-empty = replace encrypted key.
    anthropic_api_key: Optional[str] = None
    api_keys: Optional[Dict[str, str]] = None


class AIConnectionTestRequest(BaseModel):
    preferred_provider: str
    preferred_model: str
    temperature: float = Field(default=0.2, ge=0.0, le=1.0)
    custom_base_url: Optional[str] = None
    api_key: Optional[str] = None


class AIConnectionTestResponse(BaseModel):
    ok: bool
    provider: str
    model: str
    latency_ms: int
    detail: str


def _build_response(ai_settings: dict) -> AISettingsResponse:
    anthropic_key = get_user_api_key("anthropic")
    pref = ai_settings.get("preferred_model", DEFAULT_GEMINI_MODEL)
    prov = ai_settings.get("preferred_provider") or provider_for_model(pref)
    if prov == "gemini":
        pref = resolve_gemini_model_id(pref)

    has_keys: Dict[str, bool] = {}
    key_hints: Dict[str, Optional[str]] = {}
    for pid in _PROVIDER_KEYS:
        val = get_user_api_key(pid)
        has_keys[pid] = bool(val)
        key_hints[pid] = val[-4:] if val else None

    return AISettingsResponse(
        preferred_provider=prov,
        preferred_model=pref,
        temperature=ai_settings.get("temperature", 0.7),
        custom_base_url=str(ai_settings.get("custom_base_url") or ""),
        available_models=[
            AIModelOption(
                id=model_id,
                label=meta["label"],
                provider=meta["provider"],
                free_tier=meta["free_tier"],
            )
            for model_id, meta in AVAILABLE_MODELS.items()
        ],
        available_providers=[AIProviderOption(**meta) for meta in SUPPORTED_AI_PROVIDERS.values()],
        has_anthropic_key=bool(anthropic_key),
        anthropic_key_hint=anthropic_key[-4:] if anthropic_key else None,
        has_keys=has_keys,
        key_hints=key_hints,
    )


def _verify_anthropic_key(api_key: str) -> None:
    """Rejects keys Anthropic does not accept; listing models costs no tokens."""
    try:
        anthropic.Anthropic(api_key=api_key, max_retries=0).models.list(limit=1)
    except anthropic.AuthenticationError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Anthropic rejected this API key. Check it and try again.",
        )
    except (anthropic.APIStatusError, anthropic.APIConnectionError) as e:
        # Don't block saving on a transient outage; a bad key still surfaces on first use.
        logger.warning(f"Could not verify Anthropic API key, saving anyway: {e}")


def _validate_provider_and_model(
    preferred_provider: Optional[str], preferred_model: str
) -> tuple[str, str]:
    clean_model = (preferred_model or "").strip()
    if preferred_provider is None:
        if clean_model not in AVAILABLE_MODELS:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Unknown model '{preferred_model}'.",
            )
        return AVAILABLE_MODELS[clean_model]["provider"], clean_model

    prov = preferred_provider.strip().lower()
    if prov not in SUPPORTED_AI_PROVIDERS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Unknown provider '{preferred_provider}'.",
        )
    if prov in ("gemini", "anthropic", "openai"):
        if clean_model not in AVAILABLE_MODELS or AVAILABLE_MODELS[clean_model]["provider"] != prov:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Unknown {prov} model '{preferred_model}'.",
            )
        return prov, clean_model

    if not _is_safe_custom_model(clean_model):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Model name must be 1–128 printable ASCII characters without spaces.",
        )
    return prov, clean_model


def _resolve_validated_base_url(prov: str, raw_url: Optional[str]) -> str:
    allow_local = bool(settings.ALLOW_LOCAL_AI_ENDPOINTS)
    if prov == "ollama":
        candidate = (raw_url or "").strip() or SUPPORTED_AI_PROVIDERS["ollama"]["default_base_url"]
        try:
            return validate_ai_base_url(candidate, allow_local=allow_local)
        except ValueError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    if prov == "groq":
        return SUPPORTED_AI_PROVIDERS["groq"]["default_base_url"]
    if prov == "custom":
        candidate = (raw_url or "").strip()
        if not candidate:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Base URL is required for Custom OpenAI-compatible endpoints.",
            )
        try:
            return validate_ai_base_url(candidate, allow_local=allow_local)
        except ValueError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    return ""


@router.get("/ai", response_model=AISettingsResponse)
async def read_ai_settings(current_user: dict = Depends(get_current_user)):
    # Auth dependency already loaded this user's overrides into the context.
    return _build_response(get_ai_settings())


@router.put("/ai", response_model=AISettingsResponse)
async def update_ai_settings(
    payload: AISettingsUpdate,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    """Saves the AI provider, model, custom endpoint, temperature and encrypted API keys for the calling user."""
    prov, clean_model = _validate_provider_and_model(
        payload.preferred_provider, payload.preferred_model
    )

    stored = dict(current_user.get("ai_settings") or {})
    stored["preferred_model"] = clean_model
    stored["temperature"] = payload.temperature

    if payload.preferred_provider is not None:
        stored["preferred_provider"] = prov
    else:
        stored.pop("preferred_provider", None)

    if payload.custom_base_url is not None or prov in ("ollama", "custom", "groq"):
        validated_url = await run_in_threadpool(
            _resolve_validated_base_url, prov, payload.custom_base_url
        )
        if validated_url and prov in ("ollama", "custom", "groq"):
            stored["custom_base_url"] = validated_url
        else:
            stored.pop("custom_base_url", None)
    else:
        stored.pop("custom_base_url", None)

    incoming_keys: Dict[str, str] = {}
    if isinstance(payload.api_keys, dict):
        for k, v in payload.api_keys.items():
            clean_k = str(k or "").strip().lower()
            if clean_k in _PROVIDER_KEYS and isinstance(v, str):
                incoming_keys[clean_k] = v
    if payload.anthropic_api_key is not None:
        incoming_keys["anthropic"] = payload.anthropic_api_key

    enc_map = (
        dict(stored.get("api_keys_enc")) if isinstance(stored.get("api_keys_enc"), dict) else {}
    )
    for key_prov, raw_val in incoming_keys.items():
        clean_key = raw_val.strip()
        if clean_key:
            if key_prov == "anthropic":
                await run_in_threadpool(_verify_anthropic_key, clean_key)
                stored["anthropic_api_key_enc"] = encrypt_secret(clean_key)
            if payload.api_keys is not None or key_prov != "anthropic":
                enc_map[key_prov] = encrypt_secret(clean_key)
            elif "api_keys_enc" in stored:
                enc_map[key_prov] = stored["anthropic_api_key_enc"]
        else:
            if key_prov == "anthropic":
                stored.pop("anthropic_api_key_enc", None)
            enc_map.pop(key_prov, None)

    if enc_map:
        stored["api_keys_enc"] = enc_map
    else:
        stored.pop("api_keys_enc", None)

    context = user_ai_context(stored)
    if SUPPORTED_AI_PROVIDERS[prov]["requires_api_key"] and not context["api_keys"].get(prov):
        key_name = (
            "Anthropic API key"
            if prov == "anthropic"
            else f"{SUPPORTED_AI_PROVIDERS[prov]['label']} API key"
        )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Add your {key_name} to use {prov.title()} models.",
        )

    res = await _maybe_await(
        db["users"].update_one({"id": current_user["id"]}, {"$set": {"ai_settings": stored}})
    )
    if getattr(res, "matched_count", 1) == 0 and current_user.get("username"):
        await _maybe_await(
            db["users"].update_one(
                {"username": current_user["username"]}, {"$set": {"ai_settings": stored}}
            )
        )
    set_user_ai_settings(context)

    logger.info(
        "AI settings updated for %s: provider=%s model=%s temperature=%s",
        current_user.get("username"),
        prov,
        clean_model,
        payload.temperature,
    )
    return _build_response(get_ai_settings())


def _execute_connection_probe(
    *,
    provider: str,
    model_name: str,
    temperature: float,
    api_key: Optional[str],
    base_url: Optional[str],
) -> str:
    router = get_llm_provider()
    langchain = getattr(router, "langchain", None)
    if langchain is None:
        from backend.core.providers.langchain_provider import LangChainProvider

        langchain = LangChainProvider()

    llm = langchain.build_chat_model(
        provider=provider,
        model_name=model_name,
        temperature=temperature,
        api_key=api_key,
        base_url=base_url,
        timeout=15.0,
        use_cache=False,
    )
    try:
        resp = llm.invoke(
            [HumanMessage(content='Reply ONLY with valid JSON: {"d20": 20, "status": "ok"}')]
        )
        return _extract_message_text(resp).strip()
    except Exception as exc:
        raise _map_provider_error(exc, provider, model_name) from exc


@router.post("/ai/test", response_model=AIConnectionTestResponse)
@limiter.limit("15/minute")
async def test_ai_connection(
    request: Request,
    payload: AIConnectionTestRequest,
    current_user: dict = Depends(get_current_user),
):
    """Performs a live dry-run connection check for a candidate or saved provider configuration."""
    prov, clean_model = _validate_provider_and_model(
        payload.preferred_provider, payload.preferred_model
    )
    validated_url = await run_in_threadpool(
        _resolve_validated_base_url, prov, payload.custom_base_url
    )

    candidate_key = (payload.api_key or "").strip() or get_user_api_key(prov)
    if SUPPORTED_AI_PROVIDERS[prov]["requires_api_key"] and not candidate_key:
        key_name = (
            "Anthropic API key"
            if prov == "anthropic"
            else f"{SUPPORTED_AI_PROVIDERS[prov]['label']} API key"
        )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Enter or save your {key_name} first.",
        )
    if prov == "gemini" and not candidate_key and not _server_gemini_api_key():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No Gemini API key configured on the server or your profile.",
        )

    started = time.perf_counter()
    reply_text = await run_in_threadpool(
        _execute_connection_probe,
        provider=prov,
        model_name=clean_model,
        temperature=payload.temperature,
        api_key=candidate_key,
        base_url=validated_url,
    )
    latency_ms = max(1, int((time.perf_counter() - started) * 1000))
    if not reply_text:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"{SUPPORTED_AI_PROVIDERS[prov]['label']} returned an empty response.",
        )

    return AIConnectionTestResponse(
        ok=True,
        provider=prov,
        model=clean_model,
        latency_ms=latency_ms,
        detail=f"Connected to {SUPPORTED_AI_PROVIDERS[prov]['label']} ({clean_model}) in {latency_ms}ms.",
    )
