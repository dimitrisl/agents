import json
import logging
import os
import re
import threading
from collections import OrderedDict
from typing import Any, Dict, Optional, Type

from fastapi import HTTPException
from google import genai
from pydantic import BaseModel

from backend.core.config_loader import (
    DEFAULT_GEMINI_MODEL,
    get_ai_settings,
    is_free_tier_model,
    load_config,
    provider_for_model,
    resolve_gemini_model_id,
)
from backend.core.providers.llm_provider import LLMProvider

logger = logging.getLogger("DnDAssistant.GeminiProvider")


_TRANSIENT_OVERLOAD_TOKENS = (
    "high demand",
    "deadline_exceeded",
    "timed out",
    "timeout",
    "status.unavailable",
    "unavailable:",
)

_PERMANENT_NOT_FOUND_TOKENS = ("not_found", "not found", "no longer available")


def _is_not_found_error(error_msg: str) -> bool:
    low = error_msg.lower()
    return bool(re.search(r"\b404\b", error_msg)) or any(
        tok in low for tok in _PERMANENT_NOT_FOUND_TOKENS
    )


def _is_transient_overload_error(error_msg: str) -> bool:
    if _is_not_found_error(error_msg):
        return False
    low = error_msg.lower()
    return bool(re.search(r"\b50[34]\b", error_msg)) or any(
        tok in low for tok in _TRANSIENT_OVERLOAD_TOKENS
    )


def _raise_for_quota(error_msg: str) -> None:
    """Free-tier keys hit per-minute/per-day limits or transient 503/504 overload; surface them cleanly."""
    if _is_transient_overload_error(error_msg):
        raise HTTPException(
            status_code=503,
            detail="The AI is currently experiencing high demand. Please wait a few seconds and try again.",
        )
    if re.search(r"\b429\b", error_msg) or "resource_exhausted" in error_msg.lower():
        raise HTTPException(
            status_code=429,
            detail="AI quota reached (free tier limit). Please wait a minute and try again.",
        )


_FALLBACK_FLASH_CANDIDATES = (
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash",
    "gemini-3.5-flash-lite",
)


def _should_retry_with_fallback(model_name: str, error_msg: str) -> bool:
    """Return True when a retired/overloaded/rate-limited model error warrants trying a Flash fallback."""
    low = error_msg.lower()
    if _is_not_found_error(error_msg):
        return True
    if _is_transient_overload_error(error_msg):
        return True
    if re.search(r"\b429\b", error_msg) or "resource_exhausted" in low:
        return True
    return False


class GeminiProvider(LLMProvider):
    _MAX_TEXT_CACHE = 100

    def __init__(self, api_key: str = None):
        self.api_key = api_key or os.getenv("GEMINI_API_KEY")
        self._text_cache: OrderedDict[tuple[str, Optional[float], str], str] = OrderedDict()
        self._cache_lock = threading.Lock()
        if not self.api_key:
            config = load_config()
            self.api_key = config.get("server", {}).get("GEMINI_API_KEY")

        if not self.api_key:
            logger.error("GEMINI_API_KEY is missing. GeminiProvider will fail to generate content.")
            self.client = None
        else:
            self.client = genai.Client(api_key=self.api_key)

    def _get_model(self, use_pro: bool = False) -> str:
        ai_settings = get_ai_settings()

        preferred = ai_settings.get("preferred_model", DEFAULT_GEMINI_MODEL)
        if provider_for_model(preferred) != "gemini":
            # User picked a Claude model; Gemini still serves file/audio work.
            global_model = load_config().get("ai_settings", {}).get("preferred_model")
            preferred = (
                global_model
                if provider_for_model(global_model) == "gemini"
                else DEFAULT_GEMINI_MODEL
            )
        preferred = resolve_gemini_model_id(preferred)

        if use_pro and not is_free_tier_model(preferred):
            return resolve_gemini_model_id(ai_settings.get("pro_model", "gemini-4-helium"))

        # Free-tier models are used as-is: the model list lookup below would
        # spend an extra request of the free quota on every call.
        if is_free_tier_model(preferred):
            return preferred
        fallback = resolve_gemini_model_id(ai_settings.get("fallback_model", DEFAULT_GEMINI_MODEL))

        try:
            if not self.client:
                return fallback

            model_info = self.client.models.list()
            model_names = [m.name for m in model_info]

            for name in model_names:
                if name == preferred or name == f"models/{preferred}":
                    return preferred

            for name in model_names:
                if preferred.lower() in name:
                    return name[7:] if name.startswith("models/") else name

            stable_default = DEFAULT_GEMINI_MODEL
            for name in model_names:
                if stable_default in name:
                    return name[7:] if name.startswith("models/") else name

            return fallback[7:] if fallback.startswith("models/") else fallback
        except Exception as e:
            logger.warning(f"Failed to fetch model list, defaulting to {fallback}. Error: {e}")
            return fallback[7:] if fallback.startswith("models/") else fallback

    def _candidate_models(self, primary: str) -> list[str]:
        """Ordered, deduplicated Gemini model chain starting with the resolved primary."""
        ai_settings = get_ai_settings()
        cfg_fallback = resolve_gemini_model_id(ai_settings.get("fallback_model"))
        raw = [resolve_gemini_model_id(primary), cfg_fallback, *_FALLBACK_FLASH_CANDIDATES]
        candidates: list[str] = []
        for m in raw:
            if m and provider_for_model(m) == "gemini" and m not in candidates:
                candidates.append(m)
        return candidates

    def _call_with_model_fallback(self, primary: str, call_fn):
        """Invoke call_fn(model_name), falling back to healthy Gemini Flash models on 404/503/Pro-429."""
        candidates = self._candidate_models(primary)
        last_exc: Optional[Exception] = None
        transient_exc: Optional[Exception] = None
        for idx, candidate in enumerate(candidates):
            try:
                return call_fn(candidate)
            except Exception as e:
                last_exc = e
                err_str = str(e)
                err_low = err_str.lower()
                if (
                    _is_transient_overload_error(err_str)
                    or bool(re.search(r"\b429\b", err_str))
                    or "resource_exhausted" in err_low
                ):
                    transient_exc = transient_exc or e
                has_next = idx + 1 < len(candidates)
                if has_next and _should_retry_with_fallback(candidate, err_str):
                    logger.warning(
                        f"Gemini model '{candidate}' failed ({e}); retrying with fallback '{candidates[idx + 1]}'."
                    )
                    continue
                if transient_exc is not None and _is_not_found_error(err_str):
                    raise transient_exc
                raise
        if transient_exc is not None:
            raise transient_exc
        if last_exc is not None:
            raise last_exc
        raise RuntimeError("No Gemini candidate models available.")

    def generate_text(
        self, prompt: str, temperature: Optional[float] = None, use_cache: bool = True
    ) -> str:
        if not self.client:
            raise HTTPException(
                status_code=500, detail="GEMINI_API_KEY is missing in your .env file."
            )

        if temperature is None:
            temperature = get_ai_settings().get("temperature")
        model = self._get_model()
        if not use_cache:
            return self._generate_text_uncached(prompt, model, temperature)
        # Model is part of the cache key: users can pick different models.
        return self._generate_text_cached(prompt, model, temperature)

    def _generate_text_uncached(self, prompt: str, model: str, temperature: Optional[float]) -> str:
        try:
            response = self._call_with_model_fallback(
                model,
                lambda candidate: self.client.models.generate_content(
                    model=candidate,
                    contents=prompt,
                    config=genai.types.GenerateContentConfig(
                        temperature=temperature,
                    ),
                ),
            )
            return response.text or ""
        except Exception as e:
            _raise_for_quota(str(e))
            logger.error(f"Failed to generate response: {e}", exc_info=True)
            raise HTTPException(status_code=500, detail="Failed to generate AI response.")

    def clear_text_cache(self) -> None:
        with self._cache_lock:
            self._text_cache.clear()

    def _generate_text_cached(self, prompt: str, model: str, temperature: Optional[float]) -> str:
        key = (model, temperature, prompt)
        with self._cache_lock:
            cached = self._text_cache.get(key)
            if cached is not None:
                self._text_cache.move_to_end(key)
                return cached
        text = self._generate_text_uncached(prompt, model, temperature)
        with self._cache_lock:
            self._text_cache[key] = text
            self._text_cache.move_to_end(key)
            if len(self._text_cache) > self._MAX_TEXT_CACHE:
                self._text_cache.popitem(last=False)
        return text

    def generate_json(
        self,
        prompt: str,
        schema: Optional[Type[BaseModel]] = None,
        system_instruction: Optional[str] = None,
        temperature: Optional[float] = None,
    ) -> Optional[Dict[str, Any]]:
        if not self.client:
            return None

        cleaned_text = ""
        try:
            if temperature is None:
                temperature = get_ai_settings().get("temperature")

            full_prompt = (
                prompt
                + "\n\nIMPORTANT: Return ONLY a valid JSON object. Do not include markdown blocks or any other text."
            )
            model = self._get_model()

            if system_instruction:
                full_prompt = f"{system_instruction}\n\n{full_prompt}"

            config_kwargs = {
                "response_mime_type": "application/json",
                "temperature": temperature,
            }
            if schema:
                config_kwargs["response_schema"] = schema

            response = self._call_with_model_fallback(
                model,
                lambda candidate: self.client.models.generate_content(
                    model=candidate,
                    contents=full_prompt,
                    config=genai.types.GenerateContentConfig(**config_kwargs),
                ),
            )

            if not response or not response.text:
                return None

            cleaned_text = response.text.strip()
            if "```json" in cleaned_text:
                cleaned_text = cleaned_text.split("```json")[1].split("```")[0].strip()
            elif "```" in cleaned_text:
                cleaned_text = cleaned_text.split("```")[1].split("```")[0].strip()

            return json.loads(cleaned_text)
        except json.JSONDecodeError as e:
            logger.error(f"JSONDecodeError parsing Gemini output: {e}\nRaw Text: {cleaned_text}")
            return None
        except Exception as e:
            _raise_for_quota(str(e))
            logger.error(f"Failed to generate JSON from Gemini: {e}")
            return None

    def generate_from_files(
        self, file_ids: list[str], prompt: str, temperature: Optional[float] = None
    ) -> str:
        if not self.client:
            raise HTTPException(status_code=500, detail="AI Client not initialized.")

        try:
            contents = []
            for file_id in file_ids:
                try:
                    file_obj = self.client.files.get(name=file_id)
                except Exception as e:
                    logger.error(f"Could not retrieve file {file_id}: {e}")
                    raise HTTPException(
                        status_code=502,
                        detail=f"Failed to retrieve uploaded AI file '{file_id}'.",
                    ) from e
                contents.append(file_obj)

            contents.append(prompt)
            model = self._get_model(use_pro=True)
            cfg = (
                genai.types.GenerateContentConfig(temperature=temperature)
                if temperature is not None
                else None
            )

            response = self._call_with_model_fallback(
                model,
                lambda candidate: self.client.models.generate_content(
                    model=candidate,
                    contents=contents,
                    **({"config": cfg} if cfg is not None else {}),
                ),
            )
            return response.text
        except HTTPException:
            raise
        except Exception as e:
            _raise_for_quota(str(e))
            logger.error("Failed to generate response from files: %s", e, exc_info=True)
            raise HTTPException(
                status_code=500, detail="Failed to generate AI response from files."
            )

    def upload_file(self, file_path: str) -> str:
        if not self.client:
            raise ValueError("Gemini Client not initialized.")

        from backend.utils.path_safety import safe_path

        # Try validating as uploads, if it fails, try module_pics, else error.
        try:
            target_path = safe_path(file_path, scope="uploads")
        except ValueError:
            target_path = safe_path(file_path, scope="module_pics")

        try:
            logger.info(f"Uploading {target_path} to Gemini...")
            gemini_file = self.client.files.upload(file=target_path)
            logger.info(f"Successfully uploaded: {gemini_file.name}")
            return gemini_file.name
        except Exception as e:
            logger.error(f"Failed to upload file to Gemini: {e}")
            raise

    def generate_json_from_files(
        self, file_ids: list[str], prompt: str, temperature: Optional[float] = None
    ) -> Optional[Dict[str, Any]]:
        if not self.client:
            return None

        cleaned_text = ""
        try:
            if temperature is None:
                temperature = get_ai_settings().get("temperature")

            contents = []
            for file_id in file_ids:
                try:
                    file_obj = self.client.files.get(name=file_id)
                    contents.append(file_obj)
                except Exception as e:
                    logger.error(f"Could not retrieve file {file_id}: {e}")

            full_prompt = (
                prompt
                + "\n\nIMPORTANT: Return ONLY a valid JSON object or array. Do not include markdown blocks or any other text."
            )
            contents.append(full_prompt)

            model = self._get_model(use_pro=True)

            response = self._call_with_model_fallback(
                model,
                lambda candidate: self.client.models.generate_content(
                    model=candidate,
                    contents=contents,
                    config=genai.types.GenerateContentConfig(
                        response_mime_type="application/json",
                        temperature=temperature,
                    ),
                ),
            )

            if not response or not response.text:
                return None

            cleaned_text = response.text.strip()
            if "```json" in cleaned_text:
                cleaned_text = cleaned_text.split("```json")[1].split("```")[0].strip()
            elif "```" in cleaned_text:
                cleaned_text = cleaned_text.split("```")[1].split("```")[0].strip()

            return json.loads(cleaned_text)
        except json.JSONDecodeError as e:
            logger.error(f"JSONDecodeError parsing Gemini output: {e}\nRaw Text: {cleaned_text}")
            return None
        except Exception as e:
            _raise_for_quota(str(e))
            logger.error(f"Failed to generate JSON from files: {str(e)}")
            return None
