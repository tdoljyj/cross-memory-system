"""Repo-hosted hook projection: emit hooks/consumer/<endpoint>.md to endpoint targets.

Direction is one-way (repo -> endpoint). Endpoint hook files are projections,
not authoritative copies; drift is repaired by re-emitting from the repo source
or by fixing the source through a PR. Doctor treats a non-PASS check as a
blocking state. See hooks/README.md for the mechanism contract.
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import time
from pathlib import Path

CONFIG_NAME = "hook-projection.json"
META_PREFIX = ".hook-projection-"
CONTENT_SENTINELS = ("版本真值核对", "触发式", "禁自动化")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def config_path(repo: Path) -> Path:
    return repo / CONFIG_NAME


def load_config(repo: Path) -> dict:
    path = config_path(repo)
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def source_path(repo: Path, endpoint: str) -> Path:
    return repo / "hooks" / "consumer" / f"{endpoint}.md"


def meta_path(repo: Path, endpoint: str) -> Path:
    return repo / f"{META_PREFIX}{endpoint}.json"


def resolve_target(target: str) -> Path:
    return Path(os.path.expanduser(os.path.expandvars(target)))


def _endpoints(config: dict) -> dict:
    endpoints = config.get("endpoints")
    return endpoints if isinstance(endpoints, dict) else {}


def local_endpoints(repo: Path) -> list[str]:
    return sorted(
        name
        for name, entry in _endpoints(load_config(repo)).items()
        if isinstance(entry, dict) and entry.get("local") is True
    )


def configured_endpoints(repo: Path) -> list[str]:
    return sorted(_endpoints(load_config(repo)))


def available_sources(repo: Path) -> list[str]:
    directory = repo / "hooks" / "consumer"
    if not directory.is_dir():
        return []
    return sorted(path.stem for path in directory.glob("*.md"))


def _git_head(repo: Path) -> str:
    result = subprocess.run(
        ["git", "-C", str(repo), "rev-parse", "HEAD"],
        capture_output=True, text=True, check=False,
    )
    return result.stdout.strip().lower() if result.returncode == 0 else ""


def _is_ancestor(repo: Path, commit: str, ref: str = "HEAD") -> bool:
    if not commit:
        return False
    result = subprocess.run(
        ["git", "-C", str(repo), "merge-base", "--is-ancestor", commit, ref],
        capture_output=True, check=False,
    )
    return result.returncode == 0


def emit(repo: Path, endpoint: str) -> dict:
    """Write the endpoint source bytes to every configured target and record meta."""
    source = source_path(repo, endpoint)
    if not source.exists():
        raise FileNotFoundError(f"no hook source for endpoint {endpoint!r}: {source}")
    entry = _endpoints(load_config(repo)).get(endpoint)
    if not isinstance(entry, dict):
        raise KeyError(f"endpoint {endpoint!r} not configured in {CONFIG_NAME}")
    targets = entry.get("targets") or []
    if not targets:
        raise KeyError(f"endpoint {endpoint!r} has no projection targets")
    data = source.read_bytes()
    digest = sha256_bytes(data)
    head = _git_head(repo)
    written = []
    for target in targets:
        path = resolve_target(str(target))
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        written.append(str(path))
    meta = {
        "endpoint": endpoint,
        "source": f"hooks/consumer/{endpoint}.md",
        "source_commit": head,
        "source_sha256": digest,
        "emitted_at": int(time.time()),
        "targets": written,
    }
    meta_path(repo, endpoint).write_text(
        json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return meta


def check(repo: Path, endpoint: str) -> tuple[str, list[str]]:
    """Return (status, reasons); status is PASS, FAIL or NOT_EMITTED."""
    reasons: list[str] = []
    source = source_path(repo, endpoint)
    if not source.exists():
        return "FAIL", [f"source missing: {source.name}"]
    data = source.read_bytes()
    expected = sha256_bytes(data)
    text = data.decode("utf-8", errors="replace")
    for sentinel in CONTENT_SENTINELS:
        if sentinel not in text:
            reasons.append(f"content sentinel {sentinel!r} missing from source")
    meta_file = meta_path(repo, endpoint)
    if not meta_file.exists():
        reasons.append(
            f"projection not emitted (missing {meta_file.name}; run emit-hooks {endpoint})"
        )
        return "FAIL", reasons
    try:
        meta = json.loads(meta_file.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return "FAIL", [f"projection meta unreadable: {exc}"]
    if meta.get("source_sha256") != expected:
        reasons.append("source changed since emit; projection stale")
    commit = str(meta.get("source_commit") or "")
    if commit and not _is_ancestor(repo, commit):
        reasons.append(
            f"source_commit {commit[:8]} is not an ancestor of HEAD (history rewritten?)"
        )
    entry = _endpoints(load_config(repo)).get(endpoint) or {}
    targets = entry.get("targets") or meta.get("targets") or []
    for target in targets:
        path = resolve_target(str(target))
        if not path.exists():
            reasons.append(f"target missing: {path}")
        elif sha256_bytes(path.read_bytes()) != expected:
            reasons.append(f"target drift: {path}")
    if reasons:
        return "FAIL", reasons
    return "PASS", []