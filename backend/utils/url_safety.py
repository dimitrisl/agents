"""
URL validation & sanitization utilities shared across schemas and services.

Lives in `backend/utils/` so `backend/core/schemas.py` can validate URLs without
introducing layer-inverted imports from `backend/services/`.
"""

from __future__ import annotations

import ipaddress
import re
import socket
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


_BLOCKED_METADATA_HOSTS = frozenset(
    {
        "metadata.google.internal",
        "metadata.goog",
        "metadata",
        "instance-data",
    }
)
_ALIBABA_METADATA_IP = ipaddress.ip_address("100.100.100.200")
_AWS_IPV6_METADATA_IP = ipaddress.ip_address("fd00:ec2::254")


def _is_forbidden_ai_ip(
    ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address, *, allow_private: bool
) -> bool:
    """Block cloud IMDS/link-local/unspecified/multicast IPs unconditionally (including IPv4-mapped IPv6)."""
    if isinstance(ip_obj, ipaddress.IPv6Address):
        if ip_obj == _AWS_IPV6_METADATA_IP or str(ip_obj).startswith("fd00:ec2:"):
            return True
        if ip_obj.ipv4_mapped is not None:
            ip_obj = ip_obj.ipv4_mapped
    if (
        ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_unspecified
        or ip_obj == _ALIBABA_METADATA_IP
    ):
        return True
    if not allow_private and (ip_obj.is_private or ip_obj.is_loopback or ip_obj.is_reserved):
        return True
    return False


def is_public_routable_ip(
    ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address,
) -> bool:
    """Return True only when ip_obj is a globally routable public unicast IP (blocks private/loopback/CGNAT/IMDS)."""
    if isinstance(ip_obj, ipaddress.IPv6Address):
        if ip_obj == _AWS_IPV6_METADATA_IP or str(ip_obj).startswith("fd00:ec2:"):
            return False
        if ip_obj.ipv4_mapped is not None:
            ip_obj = ip_obj.ipv4_mapped
    if _is_forbidden_ai_ip(ip_obj, allow_private=False):
        return False
    return bool(ip_obj.is_global)


def resolve_public_image_url(raw_url: Optional[str]) -> tuple[str, list[str]]:
    """Strictly validate an external HTTP(S) image URL and return (cleaned_url, public_ips).

    Fail-closed DNS resolution ensures every resolved IP is globally routable public
    unicast so callers can pin TCP connections directly to a validated IP without a
    second TOCTOU DNS lookup.
    """
    cleaned = str(raw_url or "").strip()
    if not cleaned:
        raise ValueError("Image URL is empty.")
    if len(cleaned) > 2048:
        raise ValueError("Image URL exceeds maximum length (2048 characters).")
    if "\\" in cleaned or re.search(r"[\x00-\x1f\x7f\s]", cleaned):
        raise ValueError("Invalid characters in image URL.")

    parsed = urlparse(cleaned)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise ValueError("Image URL must use http:// or https://.")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("Image URL must not embed credentials.")
    if not parsed.netloc or not parsed.hostname:
        raise ValueError("Image URL must include a valid hostname.")

    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError("Image URL has an invalid port.") from exc
    if port not in (None, 80, 443):
        raise ValueError("Image URL must use standard HTTP/HTTPS ports (80 or 443).")

    host = parsed.hostname.strip().lower().rstrip(".")
    if (
        host in _BLOCKED_METADATA_HOSTS
        or host in ("localhost", "localhost.localdomain")
        or host.endswith((".internal", ".local", ".localhost"))
    ):
        raise ValueError("Image URL host is blocked for security reasons.")

    try:
        ip_obj = ipaddress.ip_address(host)
    except ValueError:
        ip_obj = None

    if ip_obj is not None:
        if not is_public_routable_ip(ip_obj):
            raise ValueError("Image URL IP address is not publicly routable.")
        return cleaned, [str(ip_obj)]

    try:
        infos = socket.getaddrinfo(
            host, port or (443 if scheme == "https" else 80), type=socket.SOCK_STREAM
        )
    except (socket.gaierror, UnicodeError, OSError) as exc:
        raise ValueError("Image URL host could not be resolved.") from exc

    resolved_ips: list[str] = []
    seen_ips: set[str] = set()
    for info in infos:
        resolved_ip_raw = info[4][0].split("%", 1)[0]
        try:
            resolved_ip = ipaddress.ip_address(resolved_ip_raw)
        except ValueError:
            continue
        if not is_public_routable_ip(resolved_ip):
            raise ValueError("Image URL resolves to a non-public IP address.")
        ip_str = str(resolved_ip)
        if ip_str not in seen_ips:
            seen_ips.add(ip_str)
            resolved_ips.append(ip_str)

    if not resolved_ips:
        raise ValueError("Image URL host resolved to no valid IP addresses.")

    return cleaned, resolved_ips


def validate_public_image_url(raw_url: Optional[str]) -> str:
    """Strictly validate an external HTTP(S) image URL against SSRF (fail-closed DNS + public IP enforcement)."""
    cleaned, _ = resolve_public_image_url(raw_url)
    return cleaned


def validate_ai_base_url(raw_url: Optional[str], *, allow_local: bool = True) -> str:
    """Validate a user-configured AI provider Base URL against SSRF and unsafe schemes.

    Permits http/https endpoints (including localhost/LAN when ``allow_local=True`` for
    local Ollama/vLLM/LM Studio tabletop setups) while unconditionally rejecting non-http(s)
    schemes, embedded credentials, query/fragment components, and cloud metadata endpoints
    such as ``169.254.169.254`` or ``metadata.google.internal``.
    """
    cleaned = str(raw_url or "").strip()
    if not cleaned:
        return ""
    if len(cleaned) > 2048:
        raise ValueError("Base URL exceeds maximum length (2048 characters).")
    if "\\" in cleaned or re.search(r"[\x00-\x1f\x7f\s]", cleaned):
        raise ValueError("Invalid characters in Base URL.")

    parsed = urlparse(cleaned)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise ValueError("Base URL must use http:// or https://.")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("Base URL must not embed credentials.")
    if parsed.query or parsed.fragment:
        raise ValueError("Base URL must not include query parameters or fragments.")
    if not parsed.netloc or not parsed.hostname:
        raise ValueError("Base URL must include a valid hostname.")

    host = parsed.hostname.strip().lower().rstrip(".")
    if host in _BLOCKED_METADATA_HOSTS or host.endswith(".internal"):
        raise ValueError("Base URL host is blocked for security reasons.")
    if not allow_local and host in ("localhost", "localhost.localdomain"):
        raise ValueError("Localhost URLs are not allowed for this provider.")

    try:
        ip_obj = ipaddress.ip_address(host)
    except ValueError:
        ip_obj = None

    if ip_obj is not None:
        if _is_forbidden_ai_ip(ip_obj, allow_private=allow_local):
            raise ValueError("Base URL IP address is blocked for security reasons.")
    else:
        try:
            infos = socket.getaddrinfo(
                host, parsed.port or (443 if scheme == "https" else 80), type=socket.SOCK_STREAM
            )
            for info in infos:
                resolved_ip_raw = info[4][0].split("%", 1)[0]
                try:
                    resolved_ip = ipaddress.ip_address(resolved_ip_raw)
                except ValueError:
                    continue
                if _is_forbidden_ai_ip(resolved_ip, allow_private=allow_local):
                    raise ValueError("Base URL resolves to a blocked IP address.")
        except socket.gaierror:
            # Offline/unresolvable hostnames should not fail validation when offline DM prep is configured.
            pass

    return cleaned.rstrip("/")
