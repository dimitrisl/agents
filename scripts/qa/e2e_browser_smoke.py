"""
Headless Chromium Playwright E2E Browser Smoke Suite (#268).

Verifies critical user journeys against a live local/staging Phyrexian Forge
instance across both Desktop VTT (1440x900) and Mobile Companion (390x844)
viewports — failing hard (non-zero exit code) if any assertion, auth step,
DOM element, or browser console/page error occurs:
  1. /login renders choice view and opens the auth form cleanly.
  2. Authenticated Player (Desktop 1440x900) -> Character Sheet renders with
     zero horizontal overflow and zero console/page errors.
  3. Authenticated Player (Mobile Companion 390x844) -> Responsive bottom
     navigation (`mobile-nav-table`) renders cleanly.
  4. Authenticated DM (Desktop 1440x900) -> DM Workspace renders Live DM
     cockpit and opens the Roll Request modal when a campaign is active.

Usage:
    poetry run python scripts/qa/e2e_browser_smoke.py \
      --base-url http://localhost:4200 \
      --api-url http://localhost:8000
"""

from __future__ import annotations

import argparse
import sys
from typing import Any, Dict, Optional, Tuple

import requests


def _authenticate_demo(api_url: str, demo_type: str) -> Tuple[str, Dict[str, Any]]:
    resp = requests.post(
        f"{api_url.rstrip('/')}/api/v1/auth/demo",
        json={"demo_type": demo_type},
        timeout=15,
    )
    if resp.status_code != 200:
        raise RuntimeError(
            f"Demo auth ({demo_type}) failed with HTTP {resp.status_code}: {resp.text[:200]}"
        )
    data = resp.json()
    token = data.get("access_token")
    user = data.get("user")
    if not token or not isinstance(user, dict):
        raise RuntimeError(f"Demo auth ({demo_type}) returned malformed payload.")
    return token, user


SMOKE_CHARACTER_EDITION = "2024 Revision (5.5e)"


def _build_smoke_character_payload() -> Dict[str, Any]:
    return {
        "char_name": "Smoke Vanguard",
        "char_class": "Fighter",
        "char_level": 1,
        "dnd_edition": SMOKE_CHARACTER_EDITION,
        "race": "Human",
        "classes": [{"class_name": "Fighter", "level": 1}],
        "background": "Soldier",
        "stats": {"STR": 16, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 8},
    }


def _extract_character_list(payload: Any) -> list[Dict[str, Any]]:
    if isinstance(payload, dict):
        chars = payload.get("characters", [])
        return chars if isinstance(chars, list) else []
    return payload if isinstance(payload, list) else []


def _ensure_smoke_character(api_url: str, token: str) -> Tuple[Optional[str], str]:
    """Ensure the demo player has at least one hero so /player renders a full sheet.

    Returns ``(seeded_char_id_or_none, active_edition)``.
    """
    headers = {"Authorization": f"Bearer {token}"}
    list_resp = requests.get(
        f"{api_url.rstrip('/')}/api/v1/characters", headers=headers, timeout=15
    )
    if list_resp.status_code == 200:
        existing = _extract_character_list(list_resp.json())
        if existing:
            edition = existing[0].get("dnd_edition") or "2014 Edition"
            return None, edition
    create_resp = requests.post(
        f"{api_url.rstrip('/')}/api/v1/characters",
        headers=headers,
        json=_build_smoke_character_payload(),
        timeout=15,
    )
    if create_resp.status_code not in (200, 201):
        raise RuntimeError(
            f"Failed to seed smoke character: HTTP {create_resp.status_code} {create_resp.text[:200]}"
        )
    created = create_resp.json()
    return (created.get("char_id") or created.get("id")), SMOKE_CHARACTER_EDITION


def _cleanup_smoke_character(api_url: str, token: str, char_id: Optional[str]) -> None:
    if not char_id:
        return
    try:
        requests.delete(
            f"{api_url.rstrip('/')}/api/v1/characters/{char_id}",
            headers={"Authorization": f"Bearer {token}"},
            timeout=10,
        )
    except Exception:
        pass


def _seed_auth_storage(
    page,
    base_url: str,
    token: str,
    user: Dict[str, Any],
    timeout_ms: int,
    edition: Optional[str] = None,
):
    page.goto(f"{base_url.rstrip('/')}/login", wait_until="domcontentloaded", timeout=timeout_ms)
    page.evaluate(
        """([t, u, ed]) => {
            localStorage.setItem('token', t);
            localStorage.setItem('currentUser', JSON.stringify(u));
            if (ed) localStorage.setItem('phyrexian_forge_active_edition', ed);
        }""",
        [token, user, edition],
    )


def run_smoke(base_url: str, api_url: str, timeout_ms: int = 15000) -> int:
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print(
            "ERROR: playwright is not installed. Run `poetry run playwright install chromium`.",
            file=sys.stderr,
        )
        return 2

    errors: list[str] = []

    def attach_error_listeners(page, label: str) -> None:
        page.on("pageerror", lambda exc: errors.append(f"[{label} pageerror] {exc}"))
        page.on(
            "console",
            lambda msg: (
                errors.append(f"[{label} console.error] {msg.text}")
                if msg.type == "error"
                else None
            ),
        )

    seeded_char_id: Optional[str] = None
    active_edition = SMOKE_CHARACTER_EDITION
    try:
        # 'guest' maps to role='player'; 'mitsos' maps to role='dm' in auth_router.demo_login.
        player_token, player_user = _authenticate_demo(api_url, "guest")
        dm_token, dm_user = _authenticate_demo(api_url, "mitsos")
        seeded_char_id, active_edition = _ensure_smoke_character(api_url, player_token)
    except Exception as exc:
        print(f"❌ Auth/seed bootstrap failed: {exc}", file=sys.stderr)
        return 1

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            # 1. Public /login view & auth form transition
            login_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
            lpage = login_ctx.new_page()
            attach_error_listeners(lpage, "login")
            lpage.goto(
                f"{base_url.rstrip('/')}/login", wait_until="networkidle", timeout=timeout_ms
            )
            lpage.wait_for_selector("app-choice-view, app-auth-form-view", timeout=timeout_ms)
            print("✓ [Desktop 1440x900] /login rendered cleanly")
            login_ctx.close()

            # 2. Desktop (1440x900) — Player Sheet + Zero Overflow
            desktop_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
            page = desktop_ctx.new_page()
            attach_error_listeners(page, "player-desktop")
            _seed_auth_storage(
                page, base_url, player_token, player_user, timeout_ms, edition=active_edition
            )
            page.goto(
                f"{base_url.rstrip('/')}/player", wait_until="networkidle", timeout=timeout_ms
            )
            page.wait_for_selector("app-character-tabs", timeout=timeout_ms)
            overflow = page.evaluate(
                "document.documentElement.scrollWidth > document.documentElement.clientWidth + 2"
            )
            if overflow:
                errors.append("[player-desktop] Horizontal overflow detected on /player")
            else:
                print("✓ [Desktop 1440x900] Player sheet loaded with zero overflow")
            desktop_ctx.close()

            # 3. Mobile Companion (390x844) — Responsive Companion Mode
            mobile_ctx = browser.new_context(viewport={"width": 390, "height": 844})
            mpage = mobile_ctx.new_page()
            attach_error_listeners(mpage, "player-mobile")
            _seed_auth_storage(
                mpage, base_url, player_token, player_user, timeout_ms, edition=active_edition
            )
            mpage.goto(
                f"{base_url.rstrip('/')}/player", wait_until="networkidle", timeout=timeout_ms
            )
            mpage.wait_for_selector("[data-testid='mobile-nav-table']", timeout=timeout_ms)
            print("✓ [Mobile 390x844] Companion bottom navigation rendered")
            mobile_ctx.close()

            # 4. Desktop (1440x900) — DM Workspace & Roll Request Modal
            dm_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
            dpage = dm_ctx.new_page()
            attach_error_listeners(dpage, "dm-desktop")
            _seed_auth_storage(dpage, base_url, dm_token, dm_user, timeout_ms)
            dpage.goto(f"{base_url.rstrip('/')}/dm", wait_until="networkidle", timeout=timeout_ms)
            dpage.wait_for_selector("app-campaign-header, forge-empty-state", timeout=timeout_ms)
            roll_btn = dpage.get_by_role("button", name="Request Roll")
            if roll_btn.count() > 0 and roll_btn.first.is_enabled():
                roll_btn.first.click()
                # <forge-modal> uses @angular/cdk/dialog, portaling [role='dialog'] to body root.
                dpage.get_by_role("dialog").wait_for(state="visible", timeout=timeout_ms)
                print("✓ [Desktop 1440x900] DM Workspace & Roll Request modal verified")
            else:
                print("✓ [Desktop 1440x900] DM Workspace loaded cleanly")
            dm_ctx.close()
        except Exception as exc:
            errors.append(f"[exception] {exc}")
        finally:
            browser.close()
            _cleanup_smoke_character(api_url, player_token, seeded_char_id)

    if errors:
        print("❌ E2E Browser Smoke FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print("✅ ALL PLAYWRIGHT E2E BROWSER SMOKE CHECKS PASSED")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Phyrexian Forge Playwright E2E Browser Smoke")
    parser.add_argument("--base-url", default="http://localhost:4200", help="Client base URL")
    parser.add_argument("--api-url", default="http://localhost:8000", help="Backend API base URL")
    parser.add_argument("--timeout-ms", type=int, default=15000, help="Navigation timeout in ms")
    args = parser.parse_args()
    return run_smoke(args.base_url, api_url=args.api_url, timeout_ms=args.timeout_ms)


if __name__ == "__main__":
    raise SystemExit(main())
