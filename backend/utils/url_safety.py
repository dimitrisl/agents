"""
URL validation & sanitization utilities shared across schemas and services.

Lives in `backend/utils/` so `backend/core/schemas.py` can validate URLs without
introducing layer-inverted imports from `backend/services/`.
"""

from __future__ import annotations

import re
from typing import Optional
from urllib.parse import urlparse


def sanitize_story_image_url(raw_url: Optional[str]) -> str:
    """Validate and normalize an image URL for story cards.

    Permits safe app-relative paths (`/api/v1/...`, avoiding `//` protocol-relative
    URLs, backslashes, whitespace/control chars, or `..` traversal) and `http://` /
    `https://` URLs with a valid hostname. Blocks dangerous schemes (`javascript:`,
    `data:`, `file:`, empty-host `http://?a=1`, etc.).
    """
    cleaned = str(raw_url or "").strip()
    if not cleaned:
        return ""
    if len(cleaned) > 2048:
        raise ValueError("Image URL exceeds maximum length (2048 characters).")
    if "\\" in cleaned or re.search(r"[\x00-\x1f\x7f\s]", cleaned):
        raise ValueError("Invalid characters in image URL.")

    if cleaned.startswith("/"):
        if cleaned.startswith("//") or ".." in cleaned.split("?", 1)[0]:
            raise ValueError("Invalid relative image path.")
        return cleaned

    parsed = urlparse(cleaned)
    if parsed.scheme.lower() in ("http", "https") and parsed.netloc and parsed.hostname:
        return cleaned

    raise ValueError("Image URL must be an http(s) URL or an internal campaign asset path.")
