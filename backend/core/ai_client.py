import inspect
import logging
from typing import Optional, Type

from pydantic import BaseModel

from backend.core.providers.factory import get_llm_provider

logger = logging.getLogger("DnDAssistant.AIClient")


def generate_ai_response(prompt: str, use_cache: bool = True) -> str:
    """Helper function to call the configured LLM and return standard text."""
    logger.info("Generating standard AI text response...")
    logger.debug(f"Prompt sent: {prompt[:100]}...")
    provider = get_llm_provider()
    if not use_cache:
        sig = inspect.signature(provider.generate_text)
        if "use_cache" in sig.parameters:
            return provider.generate_text(prompt, use_cache=False)
    return provider.generate_text(prompt)


def generate_ai_json(
    prompt: str,
    schema: Optional[Type[BaseModel]] = None,
    system_instruction: Optional[str] = None,
) -> dict:
    """Helper function to force the configured LLM to return structured JSON data."""
    logger.info("Generating structured AI JSON response...")
    logger.debug(f"JSON Prompt sent: {prompt[:100]}...")
    provider = get_llm_provider()
    if schema is None and system_instruction is None:
        return provider.generate_json(prompt)
    return provider.generate_json(prompt, schema=schema, system_instruction=system_instruction)


def invoke_ai_json(
    fn,
    prompt: str,
    *,
    schema: Optional[Type[BaseModel]] = None,
    system_instruction: Optional[str] = None,
) -> dict:
    """Invoke `generate_ai_json` (or a test mock) passing `schema` only when accepted."""
    if schema is None and system_instruction is None:
        return fn(prompt)
    try:
        sig = inspect.signature(fn)
        params = sig.parameters
        accepts_kwargs = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
        if accepts_kwargs or ("schema" in params and "system_instruction" in params):
            return fn(prompt, schema=schema, system_instruction=system_instruction)
    except (ValueError, TypeError):
        pass
    return fn(prompt)
