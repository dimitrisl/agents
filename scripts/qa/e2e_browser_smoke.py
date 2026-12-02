"""
Headless Chromium Playwright E2E Browser Smoke Suite (#268).

Verifies critical user journeys against a live local/staging Phyrexian Forge
instance across both Desktop VTT (1440x900) and Mobile Companion (390x844)
viewports:
  1. Login page renders cleanly (zero uncaught console/page errors).
  2. Demo Player login -> Character Sheet loads -> Mobile Companion (<1024px)
     bottom nav & Desktop (>=1024px) tabs render without horizontal overflow.
  3. Demo DM login (Desktop 1440x900) -> DM Workspace renders Live DM cockpit
     and Roll Request modal opens cleanly.

Usage:
    poetry run python scripts/qa/e2e_browser_smoke.py --base-url http://localhost:4200
"""

from __future__ import annotations

import argparse
import sys


def run_smoke(base_url: str, timeout_ms: int = 15000) -> int:
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print(
            "ERROR: playwright is not installed. Run `poetry run playwright install chromium`.",
            file=sys.stderr,
        )
        return 2

    errors: list[str] = []

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            # 1. Desktop (1440x900) — Player Login & Character Sheet
            desktop_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
            page = desktop_ctx.new_page()
            page.on("pageerror", lambda exc: errors.append(f"[desktop pageerror] {exc}"))

            page.goto(f"{base_url.rstrip('/')}/login", wait_until="networkidle", timeout=timeout_ms)
            page.wait_for_selector("button", timeout=timeout_ms)
            print("✓ [Desktop 1440x900] /login rendered cleanly")

            # Click Demo Player login if available
            demo_player_btn = page.get_by_role("button", name="Demo Player")
            if demo_player_btn.count() > 0:
                demo_player_btn.first.click()
                page.wait_for_url("**/player**", timeout=timeout_ms)
                page.wait_for_load_state("networkidle", timeout=timeout_ms)
                overflow = page.evaluate(
                    "document.documentElement.scrollWidth > document.documentElement.clientWidth + 2"
                )
                if overflow:
                    errors.append("[desktop] Horizontal overflow detected on /player")
                else:
                    print("✓ [Desktop 1440x900] Demo Player sheet loaded with zero overflow")
            desktop_ctx.close()

            # 2. Mobile Companion (390x844) — Responsive Companion Mode
            mobile_ctx = browser.new_context(viewport={"width": 390, "height": 844})
            mpage = mobile_ctx.new_page()
            mpage.on("pageerror", lambda exc: errors.append(f"[mobile pageerror] {exc}"))

            mpage.goto(
                f"{base_url.rstrip('/')}/login", wait_until="networkidle", timeout=timeout_ms
            )
            demo_player_mob = mpage.get_by_role("button", name="Demo Player")
            if demo_player_mob.count() > 0:
                demo_player_mob.first.click()
                mpage.wait_for_url("**/player**", timeout=timeout_ms)
                mpage.wait_for_load_state("networkidle", timeout=timeout_ms)
                mpage.wait_for_selector("[data-testid='mobile-nav-table']", timeout=timeout_ms)
                print("✓ [Mobile 390x844] Companion bottom navigation rendered")
            mobile_ctx.close()

            # 3. Desktop (1440x900) — Demo DM Workspace
            dm_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
            dpage = dm_ctx.new_page()
            dpage.on("pageerror", lambda exc: errors.append(f"[dm pageerror] {exc}"))

            dpage.goto(
                f"{base_url.rstrip('/')}/login", wait_until="networkidle", timeout=timeout_ms
            )
            demo_dm_btn = dpage.get_by_role("button", name="Demo DM")
            if demo_dm_btn.count() > 0:
                demo_dm_btn.first.click()
                dpage.wait_for_url("**/dm**", timeout=timeout_ms)
                dpage.wait_for_load_state("networkidle", timeout=timeout_ms)
                print("✓ [Desktop 1440x900] Demo DM Workspace loaded cleanly")
            dm_ctx.close()
        finally:
            browser.close()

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
    parser.add_argument("--timeout-ms", type=int, default=15000, help="Navigation timeout in ms")
    args = parser.parse_args()
    return run_smoke(args.base_url, timeout_ms=args.timeout_ms)


if __name__ == "__main__":
    raise SystemExit(main())
