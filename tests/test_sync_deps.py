"""Tests for automated dependency synchronization in scripts/sync_deps.py."""

from __future__ import annotations

import subprocess
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from scripts import sync_deps


def _init_project(tmp_path: Path) -> tuple[Path, Path, Path]:
    """Create a minimal repo layout with fake Poetry venv and client/node_modules."""
    (tmp_path / "pyproject.toml").write_text('[project]\nname = "demo"\n', encoding="utf-8")
    (tmp_path / "poetry.lock").write_text("[[package]]\nname = 'fastapi'\n", encoding="utf-8")

    client_dir = tmp_path / "client"
    client_dir.mkdir()
    (client_dir / "package.json").write_text('{"name":"client"}\n', encoding="utf-8")
    (client_dir / "package-lock.json").write_text('{"lockfileVersion":3}\n', encoding="utf-8")

    venv_dir = tmp_path / ".venv"
    venv_dir.mkdir()
    node_modules = client_dir / "node_modules"
    node_modules.mkdir()
    return tmp_path, venv_dir, node_modules


def test_sync_deps_installs_once_then_skips_and_detects_lock_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project_dir, venv_dir, node_modules = _init_project(tmp_path)
    calls: list[list[str]] = []

    monkeypatch.setattr(
        sync_deps.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in {"poetry", "npm"} else None,
    )

    def fake_run(cmd, cwd=None, capture_output=False, text=False, check=False):
        calls.append(list(cmd))
        res = MagicMock(spec=subprocess.CompletedProcess)
        res.returncode = 0
        if cmd[:3] == ["/usr/bin/poetry", "env", "info"]:
            res.stdout = f"Deprecation warning\n{venv_dir}\n"
        else:
            res.stdout = ""
        return res

    monkeypatch.setattr(sync_deps.subprocess, "run", fake_run)

    # First run: no stamps yet -> must run both poetry install and npm ci
    assert sync_deps.main(["--project-dir", str(project_dir)]) == 0
    assert ["/usr/bin/poetry", "install", "--no-interaction"] in calls
    assert ["/usr/bin/npm", "ci", "--prefer-offline", "--no-audit"] in calls
    assert (venv_dir / sync_deps.STAMP_FILENAME).is_file()
    assert (node_modules / sync_deps.STAMP_FILENAME).is_file()

    # Second run with unchanged manifests -> skips both installers
    calls.clear()
    assert sync_deps.main(["--project-dir", str(project_dir)]) == 0
    assert ["/usr/bin/poetry", "install", "--no-interaction"] not in calls
    assert ["/usr/bin/npm", "ci", "--prefer-offline", "--no-audit"] not in calls

    # Changing poetry.lock triggers only backend reinstall
    calls.clear()
    (project_dir / "poetry.lock").write_text(
        "[[package]]\nname = 'langchain-core'\n", encoding="utf-8"
    )
    assert sync_deps.main(["--project-dir", str(project_dir)]) == 0
    assert ["/usr/bin/poetry", "install", "--no-interaction"] in calls
    assert ["/usr/bin/npm", "ci", "--prefer-offline", "--no-audit"] not in calls

    # Changing client/package.json triggers only frontend reinstall
    calls.clear()
    (project_dir / "client" / "package.json").write_text(
        '{"name":"client","version":"1.0.1"}\n', encoding="utf-8"
    )
    assert sync_deps.main(["--project-dir", str(project_dir)]) == 0
    assert ["/usr/bin/poetry", "install", "--no-interaction"] not in calls
    assert ["/usr/bin/npm", "ci", "--prefer-offline", "--no-audit"] in calls


def test_sync_frontend_falls_back_to_npm_install_and_stamp_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project_dir, venv_dir, node_modules = _init_project(tmp_path)
    calls: list[list[str]] = []

    monkeypatch.setattr(
        sync_deps.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in {"poetry", "npm"} else None,
    )

    def fake_run(cmd, cwd=None, capture_output=False, text=False, check=False):
        calls.append(list(cmd))
        res = MagicMock(spec=subprocess.CompletedProcess)
        if cmd[:3] == ["/usr/bin/poetry", "env", "info"]:
            res.returncode = 0
            res.stdout = str(venv_dir)
        elif cmd[:2] == ["/usr/bin/npm", "ci"]:
            res.returncode = 1  # simulate lockfile drift so npm install runs
            res.stdout = ""
        else:
            res.returncode = 0
            res.stdout = ""
        return res

    monkeypatch.setattr(sync_deps.subprocess, "run", fake_run)

    # `--stamp-only` records hashes without calling install commands
    assert sync_deps.main(["--project-dir", str(project_dir), "--stamp-only"]) == 0
    assert ["/usr/bin/poetry", "install", "--no-interaction"] not in calls
    assert ["/usr/bin/npm", "install", "--no-audit"] not in calls
    assert (venv_dir / sync_deps.STAMP_FILENAME).is_file()
    assert (node_modules / sync_deps.STAMP_FILENAME).is_file()

    # Remove frontend stamp to verify `npm ci` -> `npm install` fallback
    (node_modules / sync_deps.STAMP_FILENAME).unlink()
    calls.clear()
    assert sync_deps.main(["--project-dir", str(project_dir)]) == 0
    assert ["/usr/bin/npm", "ci", "--prefer-offline", "--no-audit"] in calls
    assert ["/usr/bin/npm", "install", "--no-audit"] in calls


def test_sync_returns_nonzero_when_install_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project_dir, venv_dir, _ = _init_project(tmp_path)
    monkeypatch.setattr(
        sync_deps.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in {"poetry", "npm"} else None,
    )

    def failing_run(cmd, cwd=None, capture_output=False, text=False, check=False):
        res = MagicMock(spec=subprocess.CompletedProcess)
        res.stdout = str(venv_dir) if "env" in cmd else ""
        res.returncode = 0 if "env" in cmd else 1
        return res

    monkeypatch.setattr(sync_deps.subprocess, "run", failing_run)
    assert sync_deps.main(["--project-dir", str(project_dir)]) == 1
