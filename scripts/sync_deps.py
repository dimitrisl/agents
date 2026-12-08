#!/usr/bin/env python3
"""Synchronize backend (Poetry) and frontend (npm) dependencies automatically.

Used by start.sh, start.ps1, and start.bat before booting the servers so
pulling updates or switching branches with modified pyproject.toml /
poetry.lock / package.json / package-lock.json installs new packages
without manual intervention, while skipping sluggish installs when unchanged.
"""

from __future__ import annotations

import argparse
import hashlib
import shutil
import subprocess
import sys
from pathlib import Path

STAMP_FILENAME = ".forge-deps.sha256"
BACKEND_MANIFESTS = ("pyproject.toml", "poetry.lock")
FRONTEND_MANIFESTS = ("package.json", "package-lock.json")


def compute_manifest_hash(base_dir: Path, filenames: tuple[str, ...]) -> str:
    """Return a deterministic SHA-256 digest over existing manifest/lock files."""
    digest = hashlib.sha256()
    for name in filenames:
        path = base_dir / name
        if path.is_file():
            digest.update(name.encode("utf-8"))
            digest.update(b"\0")
            digest.update(path.read_bytes())
            digest.update(b"\0")
    return digest.hexdigest()


def _read_stamp(stamp_path: Path) -> str:
    try:
        return stamp_path.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def _write_stamp(stamp_path: Path, value: str) -> None:
    stamp_path.parent.mkdir(parents=True, exist_ok=True)
    stamp_path.write_text(f"{value}\n", encoding="utf-8")


def get_poetry_venv(project_dir: Path, poetry_bin: str) -> Path | None:
    """Return the active Poetry virtualenv path if it exists on disk."""
    result = subprocess.run(
        [poetry_bin, "env", "info", "--path"],
        cwd=project_dir,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        return None
    raw = result.stdout.strip()
    if not raw:
        return None
    # Take last non-empty line in case Poetry prints a deprecation warning first.
    last_line = [line.strip() for line in raw.splitlines() if line.strip()][-1]
    venv_path = Path(last_line)
    return venv_path if venv_path.is_dir() else None


def sync_backend(project_dir: Path, stamp_only: bool = False) -> bool:
    """Ensure Poetry backend dependencies match pyproject.toml / poetry.lock."""
    if not (project_dir / "pyproject.toml").is_file():
        return True

    poetry_bin = shutil.which("poetry")
    if not poetry_bin:
        print("ℹ️  Poetry not in PATH — skipping automatic Python dependency check.")
        return True

    expected_hash = compute_manifest_hash(project_dir, BACKEND_MANIFESTS)
    venv_path = get_poetry_venv(project_dir, poetry_bin)

    if stamp_only:
        if venv_path:
            _write_stamp(venv_path / STAMP_FILENAME, expected_hash)
        return True

    if venv_path and _read_stamp(venv_path / STAMP_FILENAME) == expected_hash:
        print("✓ Backend dependencies (Poetry) are up to date.")
        return True

    print("🔄 Backend dependencies changed or virtualenv missing — running 'poetry install'...")
    install_res = subprocess.run(
        [poetry_bin, "install", "--no-interaction"],
        cwd=project_dir,
        check=False,
    )
    if install_res.returncode != 0:
        print("❌ Failed to install backend dependencies via Poetry.", file=sys.stderr)
        return False

    refreshed_venv = get_poetry_venv(project_dir, poetry_bin)
    if refreshed_venv:
        _write_stamp(refreshed_venv / STAMP_FILENAME, expected_hash)
    print("✓ Backend dependencies synced.")
    return True


def sync_frontend(project_dir: Path, stamp_only: bool = False) -> bool:
    """Ensure Angular client dependencies match client/package*.json."""
    client_dir = project_dir / "client"
    if not (client_dir / "package.json").is_file():
        return True

    expected_hash = compute_manifest_hash(client_dir, FRONTEND_MANIFESTS)
    node_modules_dir = client_dir / "node_modules"
    stamp_path = node_modules_dir / STAMP_FILENAME

    if stamp_only:
        if node_modules_dir.is_dir():
            _write_stamp(stamp_path, expected_hash)
        return True

    if node_modules_dir.is_dir() and _read_stamp(stamp_path) == expected_hash:
        print("✓ Frontend dependencies (npm) are up to date.")
        return True

    npm_bin = shutil.which("npm")
    if not npm_bin:
        print("❌ Error: npm was not found in PATH.", file=sys.stderr)
        return False

    print("🔄 Frontend dependencies changed or missing — installing npm packages...")
    if (client_dir / "package-lock.json").is_file():
        # Prefer `npm ci` when lockfile exists; fall back to `npm install` if package.json drifted.
        ci_res = subprocess.run(
            [npm_bin, "ci", "--prefer-offline", "--no-audit"],
            cwd=client_dir,
            check=False,
        )
        ok = ci_res.returncode == 0
        if not ok:
            print(
                "⚠️  'npm ci' failed (lockfile mismatch or locked files) — trying 'npm install'..."
            )
            inst_res = subprocess.run(
                [npm_bin, "install", "--no-audit"],
                cwd=client_dir,
                check=False,
            )
            ok = inst_res.returncode == 0
    else:
        inst_res = subprocess.run(
            [npm_bin, "install", "--no-audit"],
            cwd=client_dir,
            check=False,
        )
        ok = inst_res.returncode == 0

    if not ok:
        print("❌ Failed to install frontend dependencies via npm.", file=sys.stderr)
        return False

    if node_modules_dir.is_dir():
        _write_stamp(stamp_path, expected_hash)
    print("✓ Frontend dependencies synced.")
    return True


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Automatically check and install changed backend/frontend dependencies."
    )
    parser.add_argument(
        "--project-dir",
        type=Path,
        default=Path(__file__).resolve().parent.parent,
        help="Repository root directory (defaults to parent of scripts/).",
    )
    parser.add_argument(
        "--stamp-only",
        action="store_true",
        help="Record dependency hashes without running package managers.",
    )
    args = parser.parse_args(argv)
    project_dir = args.project_dir.resolve()

    if not sync_backend(project_dir, stamp_only=args.stamp_only):
        return 1
    if not sync_frontend(project_dir, stamp_only=args.stamp_only):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
