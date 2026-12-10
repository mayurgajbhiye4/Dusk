"""Antigravity PostToolUse hook: auto-format and lint Python files under backend/ with ruff."""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path


def _find_ruff(repo_root: Path) -> str | None:
    candidates = [
        repo_root / "backend" / "myenv" / "Scripts" / "ruff.exe",
        repo_root / "backend" / "myenv" / "bin" / "ruff",
        repo_root / "backend" / ".venv" / "Scripts" / "ruff.exe",
        repo_root / "backend" / ".venv" / "bin" / "ruff",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return shutil.which("ruff")


def main() -> None:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        print("{}")
        return

    if payload.get("error"):
        print("{}")
        return

    args = (payload.get("toolCall") or {}).get("args") or {}
    raw_path = args.get("Path") or args.get("TargetFile") or args.get("path") or ""
    if not isinstance(raw_path, str) or not raw_path.lower().endswith(".py"):
        print("{}")
        return

    repo_root = Path(__file__).resolve().parents[2]
    backend_dir = (repo_root / "backend").resolve()

    target = Path(raw_path)
    if not target.is_absolute():
        base = Path(payload.get("cwd") or repo_root)
        target = base / target
    target = target.resolve()

    if not target.is_file() or not target.is_relative_to(backend_dir):
        print("{}")
        return

    ruff = _find_ruff(repo_root)
    if not ruff:
        print("{}")
        return

    # 1. Auto-format to match `ruff format --check backend/` in CI.
    subprocess.run(
        [ruff, "format", str(target)],
        cwd=str(repo_root),
        capture_output=True,
        text=True,
        check=False,
    )

    # 2. Auto-fix safe lint issues and check for any remaining CI violations.
    lint = subprocess.run(
        [ruff, "check", "--fix", str(target)],
        cwd=str(repo_root),
        capture_output=True,
        text=True,
        check=False,
    )

    if lint.returncode != 0:
        details = (lint.stdout or lint.stderr or "").strip()
        msg = (
            f"Saved {raw_path} and ran ruff format, "
            f"but `ruff check` still reported lint issues:\n{details}"
        )
        print(json.dumps({"overwriteResult": msg}))
        return

    print("{}")


if __name__ == "__main__":
    main()
