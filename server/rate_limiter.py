import ipaddress
import logging
from typing import Callable, Iterable, List, Optional, Tuple

import jwt
from fastapi import Request, Response
from fastapi.responses import JSONResponse
from slowapi import Limiter
from slowapi.errors import RateLimitExceeded
from slowapi.middleware import SlowAPIMiddleware
from slowapi.util import get_remote_address
from starlette.middleware.base import RequestResponseEndpoint
from starlette.routing import BaseRoute, Match

from server.config import settings

logger = logging.getLogger("PhyrexianForge.RateLimiter")


def is_trusted_proxy(ip: str) -> bool:
    """Check if the given IP address is in the list of trusted reverse proxies."""
    if not ip:
        return False
    trusted = set(settings.trusted_proxy_list)
    if ip in trusted:
        return True
    try:
        addr = ipaddress.ip_address(ip)
        for t in trusted:
            try:
                if "/" in t:
                    if addr in ipaddress.ip_network(t, strict=False):
                        return True
                elif addr == ipaddress.ip_address(t):
                    return True
            except ValueError:
                pass
    except ValueError:
        pass
    return False


def get_real_ip(request: Request) -> str:
    """
    Extract real client IP from X-Real-IP or X-Forwarded-For header only if request comes
    from a trusted reverse proxy, otherwise fallback to request client host or 127.0.0.1.
    """
    remote_ip = get_remote_address(request)
    if is_trusted_proxy(remote_ip):
        real_ip = request.headers.get("x-real-ip")
        if real_ip:
            candidate = real_ip.strip()
            if candidate:
                try:
                    ipaddress.ip_address(candidate)
                    return candidate
                except ValueError:
                    pass

        forwarded = request.headers.get("x-forwarded-for")
        if forwarded:
            # Walk right-to-left skipping trusted proxies: clients control leftmost values,
            # while reverse proxies append peer IPs on the right.
            candidates = [part.strip() for part in forwarded.split(",") if part.strip()]
            first_valid_ip = None
            for candidate in reversed(candidates):
                try:
                    ipaddress.ip_address(candidate)
                except ValueError:
                    continue
                if first_valid_ip is None:
                    first_valid_ip = candidate
                if not is_trusted_proxy(candidate):
                    return candidate
            if first_valid_ip is not None:
                return first_valid_ip
    return remote_ip


def get_auth_key(request: Request) -> str:
    """
    Key function for auth endpoints (login, register, demo):
    Rate limits strictly per client IP address to prevent brute-force attacks.
    """
    return f"ip:{get_real_ip(request)}"


def get_user_or_ip_key(request: Request) -> str:
    """
    Key function for authenticated/AI endpoints:
    If Authorization Bearer token is provided, uses user ID/sub from the token.
    Otherwise falls back to client IP.
    """
    auth = request.headers.get("authorization", "")
    if auth.lower().startswith("bearer "):
        token = auth[7:].strip()
        try:
            payload = jwt.decode(
                token,
                settings.SECRET_KEY,
                algorithms=[settings.ALGORITHM],
                options={"verify_exp": True, "require": ["exp"]},
            )
            sub = payload.get("sub") or payload.get("username")
            if sub:
                return f"user:{sub}"
        except Exception:
            pass
    return f"ip:{get_real_ip(request)}"


class SafeLimiter(Limiter):
    """
    A Limiter subclass that safely handles header injection even if an endpoint
    returns a dict or Pydantic model without a declared `response: Response` parameter.
    """

    def _inject_headers(
        self, response: Response, current_limit: Tuple[object, List[str]]
    ) -> Response:
        if response is None or not isinstance(response, Response):
            return response
        return super()._inject_headers(response, current_limit)


# Initialize shared application limiter
default_limits = [settings.GLOBAL_RATE_LIMIT] if settings.GLOBAL_RATE_LIMIT else []
limiter = SafeLimiter(
    key_func=get_user_or_ip_key,
    default_limits=default_limits,
    headers_enabled=True,
    enabled=settings.RATE_LIMIT_ENABLED,
)


def rate_limit_exceeded_handler(request: Request, exc: RateLimitExceeded) -> Response:
    """
    Custom 429 response handler returning standard detail/error fields and Retry-After / RateLimit headers.
    """
    response = JSONResponse(
        status_code=429,
        content={
            "detail": f"Rate limit exceeded: {exc.detail}",
            "error": f"Rate limit exceeded: {exc.detail}",
        },
    )
    view_rate_limit = getattr(request.state, "view_rate_limit", None)
    if limiter._headers_enabled and view_rate_limit:
        response = limiter._inject_headers(response, view_rate_limit)
    return response


def custom_find_route_handler(
    routes: Iterable[BaseRoute],
    scope: dict,
    _visited: Optional[frozenset[int]] = None,
) -> Optional[Callable]:
    """
    Route handler lookup that supports Starlette routes, Mounts, and arbitrarily nested
    FastAPI _IncludedRouter wrappers.
    """
    visited = _visited if _visited is not None else frozenset()
    for route in routes:
        route_id = id(route)
        if route_id in visited:
            continue
        checked_nested_routes = False
        if hasattr(route, "_match"):
            try:
                res = route._match(scope)
                if res and res[0] == Match.FULL:
                    prev_scope = scope
                    cur_scope = {**scope, **(res[1] or {})} if res[1] else scope
                    matched = res[2]
                    seen = {route_id}
                    while (
                        matched is not None
                        and id(matched) not in seen
                        and id(matched) not in visited
                        and not hasattr(matched, "endpoint")
                        and hasattr(matched, "_match")
                    ):
                        seen.add(id(matched))
                        sub_res = matched._match(cur_scope)
                        if not sub_res or sub_res[0] != Match.FULL:
                            matched = None
                            break
                        prev_scope = cur_scope
                        if sub_res[1]:
                            cur_scope = {**cur_scope, **sub_res[1]}
                        matched = sub_res[2]
                    if matched is not None and hasattr(matched, "endpoint"):
                        return matched.endpoint
                    if matched is not None and hasattr(matched, "routes"):
                        matched_id = id(matched)
                        checked_nested_routes = matched is route
                        if matched_id not in visited:
                            nested_scope = cur_scope
                            should_descend = True
                            if matched is not route and hasattr(matched, "matches"):
                                m_status, m_child = matched.matches(cur_scope)
                                if m_status == Match.FULL:
                                    if m_child:
                                        nested_scope = {**cur_scope, **m_child}
                                elif (
                                    cur_scope is prev_scope
                                    or matched.matches(prev_scope)[0] != Match.FULL
                                ):
                                    should_descend = False
                            if should_descend:
                                handler = custom_find_route_handler(
                                    matched.routes,
                                    nested_scope,
                                    _visited=visited | seen | {matched_id},
                                )
                                if handler:
                                    return handler
            except Exception as exc:
                logger.warning("Rate-limiter nested route lookup failed: %s", exc)
        if checked_nested_routes:
            continue
        match, child_scope = route.matches(scope)
        if match == Match.FULL:
            if hasattr(route, "endpoint"):
                return route.endpoint
            if hasattr(route, "routes"):
                nested_scope = {**scope, **(child_scope or {})} if child_scope else scope
                handler = custom_find_route_handler(
                    route.routes,
                    nested_scope,
                    _visited=visited | {route_id},
                )
                if handler:
                    return handler
    return None


class PhyrexianSlowAPIMiddleware(SlowAPIMiddleware):
    """
    Extended SlowAPIMiddleware that supports nested routers and ensures rate limit headers
    (X-RateLimit-*, Retry-After) are injected on responses.
    """

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        response = await super().dispatch(request, call_next)
        view_rate_limit = getattr(request.state, "view_rate_limit", None)
        if view_rate_limit and limiter._headers_enabled:
            if "x-ratelimit-limit" not in response.headers:
                response = limiter._inject_headers(response, view_rate_limit)
        return response
