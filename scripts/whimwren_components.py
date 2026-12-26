#!/usr/bin/env python3
"""Whimwren component versions: one manifest, content-bound, checked in CI.

config/whimwren-components.json lists every self-developed Whimwren component (the
Skill, the Agent contract, the Claude Code hooks, the local scripts, the MCP
service) with its version and the files it covers, and may name a version
marker: a line in one of its files that repeats the version, so a copy
installed elsewhere still says which version it is.

    python3 scripts/whimwren_components.py versions [--json]
    python3 scripts/whimwren_components.py check [--base <git ref>]
    python3 scripts/whimwren_components.py bump <component id> <new version>

A version is a release label someone raises on purpose (`bump`). What a
component's files are is their content digest, computed from the files whenever
it is needed (`versions`, the version-check hook) and never stored: a value
derived from every pull request's content, kept in the repository, makes any two
queued pull requests that touch a component conflict, and every merge of main
needs a builder to recompute it (defect C, 2026-11-15). For the same reason no
pull request is required to raise a version: that per-PR counter made the next
queued PR re-bump after every merge. Main still takes in exactly the tree that
was tested (strict); `source_commit` identifies it. The exception is a component
with `main_release_command`, whose users install it from main: there a merge is
the release, so changed files need a higher version (ComponentVersioning v0.4
section 2.6).

`check` fails when a marker or the generated version module disagrees with the
manifest, when a digest is stored again, and, with --base, when a version went
down, a component was dropped while its files remain, or a component with
`main_release_command` changed under the version main has. A --base that does not
resolve to a commit (not fetched, misspelled, all zeros or empty) is an error
and a non-zero exit, never a skipped comparison (Task 18af3b76).
"""
from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

__version__ = "1.2.0"

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = Path("config/whimwren-components.json")
# 读历史的翻译：改名（Whimwren 改名 PR-2）之前的提交里，登记表和生成文件清单在旧文件名下。
# 只用于读某个提交里的登记表（--base 比较、找发布提交），当前检出只认新名。
MANIFEST_BEFORE_RENAME = Path("config/clued-components.json")
# Whimwren 改名 B5-T1 过渡：云端应用目录 apps/clued-cloud 将整体挪到 apps/whimwren-cloud（与 scripts/ci/cloud-app.mjs 同一规则）。
# 按路径读这个应用时取检出里实际存在的那个（两个都在时取新的）；清单里的路径按旧前缀（规范形）比较。
CLOUD_APP_OLD = "apps/clued-cloud"
CLOUD_APP_NEW = "apps/whimwren-cloud"


def cloud_app_dir(root: Path = ROOT) -> str:
    return next((d for d in (CLOUD_APP_NEW, CLOUD_APP_OLD) if (root / d).exists()), CLOUD_APP_OLD)


def cloud_path_mirror(name: str) -> str | None:
    """The same repository path under the other app directory (old <-> new), or None outside both."""
    for this, other in ((CLOUD_APP_OLD, CLOUD_APP_NEW), (CLOUD_APP_NEW, CLOUD_APP_OLD)):
        if name == this or name.startswith(this + "/"):
            return other + name[len(this):]
    return None


def with_cloud_aliases(names: list[str]) -> list[str]:
    """Each entry under an app directory followed by its mirror, order kept, no duplicates."""
    out: list[str] = []
    for name in names:
        for entry in (name, cloud_path_mirror(name)):
            if entry is not None and entry not in out:
                out.append(entry)
    return out


def cloud_path_in(root: Path, name: str) -> str:
    """A repository path as this checkout has it: an app-directory path moved under cloud_app_dir(root)."""
    mirror = cloud_path_mirror(name)
    if mirror is None:
        return name
    rest = name[len(CLOUD_APP_OLD if name.startswith(CLOUD_APP_OLD) else CLOUD_APP_NEW):]
    return cloud_app_dir(root) + rest


def canonical_cloud_path(name: str) -> str:
    """The new prefix written as the old one (the form the manifest and the lists use)."""
    if name == CLOUD_APP_NEW or name.startswith(CLOUD_APP_NEW + "/"):
        return CLOUD_APP_OLD + name[len(CLOUD_APP_NEW):]
    return name


def cloud_app_dir_at(root: Path, commit: str) -> str | None:
    """The app directory a commit has (new first), or None."""
    for d in (CLOUD_APP_NEW, CLOUD_APP_OLD):
        done = subprocess.run(["git", "ls-tree", "-d", "--name-only", commit, "--", d], cwd=root,
                              capture_output=True, text=True, encoding="utf-8")
        if done.returncode == 0 and d in done.stdout.splitlines():
            return d
    return None


def component_base(root: Path, component: dict) -> Path:
    """Where a component's root is in this checkout: a root under the app directory moves with it."""
    return root / cloud_path_in(root, component.get("root", "."))


# The Worker reports the versions it was built from; this module must match the manifest.
GENERATED = Path("apps/whimwren-cloud/worker/generated/components.ts")
GENERATED_VERSIONS = re.compile(r"WHIMWREN_COMPONENT_VERSIONS[^=]*=\s*(\{.*?\});", re.DOTALL)
MECHANICAL_FILES = Path("config/whimwren-mechanical-files.json")
SCHEMA = "whimwren.components/1"
SKIP_PARTS = {"__pycache__", ".DS_Store"}
VERSION_TEXT = re.compile(r"^\d+(?:\.\d+)*$")


def parse_version(value: str) -> tuple[int, ...]:
    if not isinstance(value, str) or not VERSION_TEXT.match(value):
        raise ValueError(f"version {value!r} is not dot-separated numbers")
    return tuple(int(part) for part in value.split("."))


def compare_versions(left: str, right: str) -> int:
    """-1, 0 or 1. Missing trailing parts count as 0, so 1.0 == 1.0.0."""
    a, b = parse_version(left), parse_version(right)
    width = max(len(a), len(b))
    a, b = a + (0,) * (width - len(a)), b + (0,) * (width - len(b))
    return (a > b) - (a < b)


def load_manifest(root: Path = ROOT) -> dict:
    data = json.loads((root / MANIFEST).read_text(encoding="utf-8"))
    if data.get("schema") != SCHEMA or not isinstance(data.get("components"), list):
        raise ValueError(f"{MANIFEST} is not a {SCHEMA} manifest")
    return data


def write_lf(path: Path, text: str) -> None:
    """Write text with LF only. The repository is eol=lf and the R9 helper refuses CRLF,
    so Windows must not translate. (Path.write_text takes newline= only from Python 3.10.)"""
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)


def save_manifest(data: dict, root: Path = ROOT) -> None:
    write_lf(root / MANIFEST, json.dumps(data, indent=2, ensure_ascii=False) + "\n")


def component_files(base: Path, patterns: list[str]) -> list[Path]:
    """Files under base matched by the patterns, relative to base, sorted."""
    found: set[Path] = set()
    # B5-T1 过渡：清单里写成 apps/clued-cloud/... 的模式，在新位置 apps/whimwren-cloud/... 的同一文件也算。
    for pattern in [entry for p in patterns for entry in (p, cloud_path_mirror(p)) if entry is not None]:
        for path in base.glob(pattern):
            if path.is_file() and not SKIP_PARTS.intersection(path.relative_to(base).parts):
                found.add(path.relative_to(base))
    return sorted(found, key=lambda p: p.as_posix())


def content_digest(base: Path, patterns: list[str]) -> str | None:
    """sha256 over `<file sha256>  <relative path>` lines. Line endings are
    normalised to LF so a Windows checkout hashes the same as Linux."""
    files = component_files(base, patterns)
    if not files:
        return None
    lines = []
    for rel in files:
        data = (base / rel).read_bytes().replace(b"\r\n", b"\n")
        # 摘要里的路径用规范形（旧前缀）：应用目录挪动不改变组件摘要。
        lines.append(f"{hashlib.sha256(data).hexdigest()}  {canonical_cloud_path(rel.as_posix())}\n")
    return hashlib.sha256("".join(lines).encode()).hexdigest()


def marker_regex(pattern: str) -> re.Pattern:
    head, _, tail = pattern.partition("{version}")
    # The lookahead checks the rest of the line without consuming it, so a
    # substitution keeps the line ending and any blank line after the marker.
    return re.compile(r"^" + re.escape(head) + r"([0-9][0-9.]*)" + re.escape(tail) + r"(?=[ \t\r]*$)", re.MULTILINE)


def read_marker(text: str, pattern: str) -> str | None:
    match = marker_regex(pattern).search(text)
    return match.group(1) if match else None


def by_id(data: dict) -> dict[str, dict]:
    return {c["id"]: c for c in data["components"]}


def component_status(component: dict, root: Path = ROOT) -> dict:
    """What the checkout holds for one component, against the manifest."""
    status = {"id": component["id"], "version": component["version"], "problems": []}
    try:
        parse_version(component["version"])
    except ValueError as error:
        status["problems"].append(str(error))
    if "content_sha256" in component:
        status["problems"].append("stores content_sha256: the digest is computed from the files, never stored "
                                  "(a stored digest makes queued pull requests conflict)")
    patterns = component.get("files")
    if patterns:
        digest = content_digest(component_base(root, component), patterns)
        status["content_sha256"] = digest
        if digest is None:
            status["problems"].append(f"no files match {component['root']}/{patterns}")
    marker = component.get("version_marker")
    if marker:
        try:
            text = (component_base(root, component) / marker["file"]).read_text(encoding="utf-8")
        except OSError:
            text = ""
        found = read_marker(text, marker["pattern"])
        if found != component["version"]:
            status["problems"].append(
                f"{component['root']}/{marker['file']} declares {found or 'no version'}, "
                f"the manifest {component['version']}")
    return status


class BaseRefError(Exception):
    """The --base ref cannot be used, so no comparison can be made."""


def git_failure(done: subprocess.CompletedProcess) -> str:
    detail = (done.stderr or "").strip()
    return f" (git: {detail})" if detail else ""


def resolve_base(ref: str, root: Path = ROOT) -> str:
    """The commit a --base ref names; anything else is an error, never a skipped comparison."""
    if not ref.strip():
        raise BaseRefError("base ref is empty; pass a git ref such as origin/main")
    if ref.startswith("-"):
        raise BaseRefError(f"base ref {ref!r} looks like an option, not a git ref")
    try:
        done = subprocess.run(["git", "rev-parse", "--verify", "--quiet", "--end-of-options", f"{ref}^{{commit}}"],
                              cwd=root, capture_output=True, text=True)
    except OSError as error:
        raise BaseRefError(f"cannot run git to resolve base ref {ref!r}: {error}") from error
    commit = done.stdout.strip()
    if done.returncode != 0 or not commit:
        raise BaseRefError(f"base ref {ref!r} does not resolve to a commit "
                           f"(not fetched, misspelled, or all zeros); nothing was compared{git_failure(done)}")
    return commit


def manifest_path_at(commit: str, root: Path = ROOT, ref: str | None = None) -> str | None:
    """Where a commit keeps the manifest: the current name, or the name before the rename (history only); None if neither."""
    for path in (MANIFEST.as_posix(), MANIFEST_BEFORE_RENAME.as_posix()):
        # ls-tree separates "the path is not in that tree" (exit 0, no output) from a git failure.
        listed = subprocess.run(["git", "ls-tree", "--name-only", commit, "--", path], cwd=root,
                                capture_output=True, text=True, encoding="utf-8")
        if listed.returncode != 0:
            raise BaseRefError(f"cannot read the tree of base ref {ref or commit!r}{git_failure(listed)}")
        if listed.stdout.strip():
            return path
    return None


def base_manifest(ref: str, root: Path = ROOT) -> dict | None:
    """The manifest at the base ref; None only when that commit exists and holds no manifest file."""
    commit = resolve_base(ref, root)
    where = f"{MANIFEST.as_posix()} at base ref {ref!r}"
    try:
        path = manifest_path_at(commit, root, ref)
        if path is None:
            return None
        where = f"{path} at base ref {ref!r}"
        shown = subprocess.run(["git", "show", f"{commit}:{path}"], cwd=root, capture_output=True,
                               text=True, encoding="utf-8")
    except OSError as error:
        raise BaseRefError(f"cannot read {where}: {error}") from error
    if shown.returncode != 0:
        raise BaseRefError(f"cannot read {where}{git_failure(shown)}")
    try:
        data = json.loads(shown.stdout)
    except ValueError as error:
        raise BaseRefError(f"{where} is not valid JSON: {error}") from error
    components = data.get("components") if isinstance(data, dict) else None
    if not isinstance(components, list) or not all(isinstance(c, dict) and "id" in c and "version" in c
                                                    for c in components):
        raise BaseRefError(f"{where} is not a component manifest (an object with a components list)")
    return data


def renamed_to(before: dict, data: dict, old: dict) -> str | None:
    """A new id that took over a removed one unchanged in kind, root and files (Whimwren rename, Task 489152fa)."""
    for component in data["components"]:
        if component["id"] in old:
            continue
        if all(component.get(key) == before.get(key) for key in ("kind", "root", "files")):
            try:
                if compare_versions(component["version"], before["version"]) >= 0:
                    return component["id"]
            except ValueError:
                continue
    return None


def against_base(data: dict, base: dict, root: Path | None = None) -> list[str]:
    problems = []
    old = by_id(base)
    for component in data["components"]:
        before = old.get(component["id"])
        if before is None:
            continue
        try:
            order = compare_versions(component["version"], before["version"])
        except ValueError:
            continue  # reported by component_status
        if order < 0:
            problems.append(f"{component['id']}: version went down from {before['version']} to {component['version']}")
    for removed in sorted(set(old) - set(by_id(data))):
        # Retired: allowed only together with every file it covered.
        if root is not None and not component_files(component_base(root, old[removed]), old[removed].get("files", [])):
            continue
        if renamed_to(old[removed], data, old):
            continue
        problems.append(f"{removed}: removed from the manifest")
    return problems


# Printed before a command and searched for by scripts/ci/check-pinned-registries.mjs: the rest of the line is the command.
RUN_THIS = "Run this and commit: "


def host_command(command: str, platform: str = sys.platform) -> str:
    """The command as this machine runs it: a Windows Python has no working `python3`."""
    return re.sub(r"\bpython3(?= )", "python", command) if platform == "win32" else command


def release_step(component: dict, platform: str = sys.platform) -> str:
    """The sentence that tells how to raise a component with `main_release_command`."""
    shell = "In Git Bash or PowerShell 7 (Windows PowerShell 5.1 has no &&). " if platform == "win32" else ""
    return f"{shell}{RUN_THIS}{host_command(component['main_release_command'], platform)}"


def untracked_note(component: dict, root: Path = ROOT) -> str:
    """Names the component's files that git does not track, or "". They count as content here but are in no commit,
    so while they stay no version ever matches."""
    base = component_base(root, component)
    tracked = set(str(_git_output(base, ["ls-files", "-z"])).split("\0"))
    names = [name for name in (path.as_posix() for path in component_files(base, component["files"])) if name not in tracked]
    return f" Not in git: {', '.join(names)}; commit them, or move them away, first." if names else ""


def unraised_on_main(component: dict, base: dict, commit: str, root: Path = ROOT) -> str | None:
    """Why this component may not merge onto `commit` under its version, or None (ComponentVersioning v0.4 section 2.6).

    Only for a component with `main_release_command`: its users install it from main, so a merge publishes it, and an
    installed copy is updated only when the version changes. Other components are never asked for a version here."""
    before = by_id(base).get(component["id"])
    if not component.get("main_release_command") or before is None:
        return None
    try:
        if compare_versions(component["version"], before["version"]) != 0:
            return None  # raised; a lower one is reported by against_base
    except ValueError:
        return None  # reported by component_status
    if committed_digest(commit, component, root) == content_digest(component_base(root, component), component["files"]):
        return None
    return (f"{component['id']}: its files differ from version {component['version']} on main ({commit[:12]}); users install "
            f"it from main and are updated only when the version changes.{untracked_note(component, root)} "
            f"{release_step(component)}")


def generated_versions(root: Path = ROOT) -> dict | None:
    try:
        match = GENERATED_VERSIONS.search((root / cloud_path_in(root, GENERATED.as_posix())).read_text(encoding="utf-8"))
    except OSError:
        return None
    return json.loads(match.group(1)) if match else {}


def check(root: Path = ROOT, base_ref: str | None = None) -> list[str]:
    data = load_manifest(root)
    problems = []
    generated = generated_versions(root)
    if generated is not None and generated != {c["id"]: c["version"] for c in data["components"]}:
        app = cloud_app_dir(root)
        problems.append(f"{cloud_path_in(root, GENERATED.as_posix())} does not match the manifest; run node {app}/scripts/generate-agent-contract.mjs")
    ids = [c.get("id") for c in data["components"]]
    if len(ids) != len(set(ids)):
        problems.append("duplicate component ids")
    for component in data["components"]:
        problems += [f"{component['id']}: {p}" for p in component_status(component, root)["problems"]]
    if base_ref is not None:  # an empty --base is an error too, not "no base"
        try:
            base = base_manifest(base_ref, root)
        except BaseRefError as error:
            problems.append(str(error))
        else:
            if base is None:
                print(f"whimwren-components: base ref {base_ref!r} holds no {MANIFEST.as_posix()}; "
                      "nothing was compared", file=sys.stderr)
            else:
                problems += against_base(data, base, root)
                commit = resolve_base(base_ref, root)
                problems += filter(None, (unraised_on_main(c, base, commit, root) for c in data["components"]))
    return problems


def released_at(component_id: str, root: Path = ROOT) -> str | None:
    """The first commit on HEAD's first-parent line that carries the component's current version.

    That commit's files are what this version means. None when the checkout has no commit with the current
    version (an uncommitted bump). Raises BaseRefError on a shallow checkout: its history may end inside the
    version and name a later commit than the release."""
    if str(_git_output(root, ["rev-parse", "--is-shallow-repository"])).strip() != "false":
        raise BaseRefError("the checkout is shallow; publishing needs the full history to find the release commit")
    version = by_id(load_manifest(root))[component_id]["version"]
    released = None
    history = ["log", "--first-parent", "--format=%H", "HEAD", "--", MANIFEST.as_posix(), MANIFEST_BEFORE_RENAME.as_posix()]
    for commit in str(_git_output(root, history)).split():
        try:
            path = manifest_path_at(commit, root)
            if path is None:
                break
            prior = by_id(json.loads(str(_git_output(root, ["show", f"{commit}:{path}"])))).get(component_id)
        except (BaseRefError, ValueError, KeyError, TypeError):
            break
        if prior is None or prior.get("version") != version:
            break
        released = commit
    return released


def committed_digest(commit: str, component: dict, root: Path = ROOT) -> str | None:
    """content_digest of the component's files as that commit has them (same formula, read from git)."""
    prefix = _safe_component_path(component.get("root", "."))
    # B5-T1 过渡：应用目录下的组件根按那个提交里实际的应用目录取；摘要按规范形（旧前缀）的路径算。
    if cloud_path_mirror(prefix) is not None:
        app = cloud_app_dir_at(root, commit)
        if app is not None:
            prefix = app + prefix[len(CLOUD_APP_OLD if prefix.startswith(CLOUD_APP_OLD) else CLOUD_APP_NEW):]
    listed = str(_git_output(root, ["ls-tree", "-r", "-z", "--name-only", commit, "--", "." if prefix == "." else prefix]))
    lines = []
    for name in sorted((n for n in listed.split("\0") if n), key=canonical_cloud_path):
        rel = canonical_cloud_path(name) if prefix == "." else name[len(prefix) + 1:]
        parts = rel.split("/")
        if SKIP_PARTS.intersection(parts) or not any(_glob_matches(rel, p) for p in component.get("files", [])):
            continue
        data = bytes(_git_output(root, ["show", f"{commit}:{name}"], binary=True)).replace(b"\r\n", b"\n")
        lines.append(f"{hashlib.sha256(data).hexdigest()}  {rel}\n")
    return hashlib.sha256("".join(lines).encode()).hexdigest() if lines else None


def unreleased_change(component_id: str, root: Path = ROOT) -> str | None:
    """Why the component's files may not be published under their version, or None (ComponentVersioning v0.4).

    A host without a checkout (claude.ai, Codex) can only compare version numbers. A version is raised on
    purpose, never per pull request, so a publishing entry refuses files that differ from what the version
    meant when it first reached this line of history: same number, different content would look current."""
    component = by_id(load_manifest(root))[component_id]
    commit = released_at(component_id, root)
    bump_hint = f"bump it first (whimwren_components.py bump {component_id} <version>) and publish from that commit"
    if commit is None:
        return f"{component_id} {component['version']} is in no commit of this checkout; {bump_hint}"
    if committed_digest(commit, component, root) != content_digest(component_base(root, component), component["files"]):
        return (f"{component_id} {component['version']}: its files differ from version {component['version']} as released "
                f"in {commit[:12]}; {bump_hint}.{untracked_note(component, root)}")
    return None


def bump(component_id: str, version: str, root: Path = ROOT) -> None:
    data = load_manifest(root)
    component = by_id(data).get(component_id)
    if component is None:
        raise SystemExit(f"unknown component {component_id}")
    if compare_versions(version, component["version"]) <= 0:
        raise SystemExit(f"{version} is not higher than {component['version']}")
    marker = component.get("version_marker")
    if marker:
        path = component_base(root, component) / marker["file"]
        text = path.read_text(encoding="utf-8")
        regex = marker_regex(marker["pattern"])
        if not regex.search(text):
            raise SystemExit(f"{path} has no version marker {marker['pattern']!r}")
        line = marker["pattern"].replace("{version}", version)
        write_lf(path, regex.sub(lambda _: line, text, count=1))
    component["version"] = version
    save_manifest(data, root)


def _safe_component_path(value: str, *, pattern: bool = False) -> str:
    if not isinstance(value, str) or not value or "\\" in value or value.startswith("/"):
        raise ValueError(f"unsafe component path: {value!r}")
    if value == ".":
        return value
    if any(part in ("", ".", "..") for part in value.split("/")) or ":" in value:
        raise ValueError(f"unsafe component path: {value!r}")
    if not pattern and any(char in value for char in "*?["):
        raise ValueError(f"unsafe component path: {value!r}")
    return value


def _glob_matches(name: str, pattern: str) -> bool:
    """Path.glob-style ** matching without reading an old tree into the checkout."""
    parts, patterns = name.split("/"), pattern.split("/")

    def matches(i: int, j: int) -> bool:
        if j == len(patterns):
            return i == len(parts)
        if patterns[j] == "**":
            return any(matches(k, j + 1) for k in range(i, len(parts) + 1))
        return i < len(parts) and fnmatch.fnmatchcase(parts[i], patterns[j]) and matches(i + 1, j + 1)

    return matches(0, 0)


def mechanical_policy(root: Path = ROOT) -> dict:
    """config/whimwren-mechanical-files.json, the only list of generated files.

    mechanical_paths are wholly generated; marker_paths are hand-written files
    in which only generated lines (declared version markers, digests) may change.
    """
    path = root / MECHANICAL_FILES
    if not path.exists():
        return {"mechanical_paths": [], "marker_paths": []}  # A historical base/fixture may predate the policy.
    policy = json.loads(path.read_text(encoding="utf-8"))
    if (set(policy) - {"marker_paths"} != {"schema", "repository", "context_keys", "mechanical_paths"}
            or policy["schema"] != 1
            or not isinstance(policy["repository"], str)
            or not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", policy["repository"])
            or not isinstance(policy["context_keys"], list) or not policy["context_keys"]
            or any(not isinstance(scope, str) or not re.fullmatch(
                r"global|project:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", scope)
                for scope in policy["context_keys"])):
        raise ValueError("invalid mechanical file policy")
    paths, markers = policy["mechanical_paths"], policy.setdefault("marker_paths", [])
    for group in (paths, markers):
        if not isinstance(group, list) or len(group) != len(set(group)):
            raise ValueError("invalid mechanical file policy paths")
    for name in paths:
        _safe_component_path(name, pattern=True)
        if "*" in name and not (name.endswith("/**") and "*" not in name[:-3]):
            raise ValueError("mechanical file policy permits only a bounded directory /**")
    for name in markers:
        _safe_component_path(name)
        if any(_glob_matches(name, pattern) for pattern in paths):
            raise ValueError(f"{name} is both wholly generated and a marker file")
    # B5-T1 过渡：清单按旧前缀写，云端应用下的条目在新位置也算（只扩读取，不改清单字节）。
    policy["mechanical_paths"], policy["marker_paths"] = with_cloud_aliases(paths), with_cloud_aliases(markers)
    return policy


def mechanical_paths(root: Path = ROOT) -> list[str]:
    return mechanical_policy(root)["mechanical_paths"]


def marker_paths(root: Path = ROOT) -> list[str]:
    return mechanical_policy(root)["marker_paths"]


_DIGEST = re.compile(rb"\b[0-9a-f]{40}(?:[0-9a-f]{24})?\b")


def generated_only(name: str, before: bytes | None, after: bytes | None, markers: dict[str, set[str]]) -> bool:
    """Whether a marker_paths file changed only in its generated lines."""
    if before is None or after is None:
        return False
    if name == MANIFEST.as_posix():
        def hand_written(data: bytes):
            manifest = json.loads(data)
            return {**manifest, "components": [{k: v for k, v in c.items() if k not in ("version", "content_sha256")}
                                               for c in manifest["components"]]}
        try:
            return hand_written(before) == hand_written(after)
        except (ValueError, KeyError, TypeError, AttributeError):
            return False
    def mask(data: bytes) -> bytes:
        return _DIGEST.sub(b"<digest>", _without_versions(name, data, markers))
    return mask(before) == mask(after)


def _component_patterns(component: dict) -> list[str]:
    prefix = _safe_component_path(component.get("root", "."))
    patterns = component.get("files", [])
    if not isinstance(patterns, list):
        raise ValueError("component files must be a list")
    result = []
    for pattern in patterns:
        _safe_component_path(pattern, pattern=True)
        result.append(pattern if prefix == "." else prefix + "/" + pattern)
    marker = component.get("version_marker")
    if marker:
        _safe_component_path(marker["file"])
        if marker["pattern"].count("{version}") != 1:
            raise ValueError("component marker must have one {version}")
    return result


def _git_output(root: Path, args: list[str], *, binary: bool = False) -> str | bytes:
    done = subprocess.run(["git", *args], cwd=root, capture_output=True,
                          text=not binary, encoding=None if binary else "utf-8")
    if done.returncode:
        raise BaseRefError(f"git {' '.join(args[:2])} failed{git_failure(done) if not binary else ''}")
    return done.stdout


def _checked_file(root: Path, relative: str) -> Path:
    _safe_component_path(relative)
    target = root / relative
    cursor = target
    while cursor != root:
        if cursor.is_symlink():
            raise ValueError(f"unsafe component path (symlink): {relative}")
        cursor = cursor.parent
    return target


def _marker_map(*manifests: dict) -> dict[str, set[str]]:
    result: dict[str, set[str]] = {}
    for data in manifests:
        for component in data["components"]:
            _component_patterns(component)
            marker = component.get("version_marker")
            if marker:
                prefix = component.get("root", ".")
                name = marker["file"] if prefix == "." else prefix + "/" + marker["file"]
                result.setdefault(name, set()).add(marker["pattern"])
    return result


def _without_versions(name: str, data: bytes | None, markers: dict[str, set[str]]) -> bytes | None:
    if data is None:
        return None
    data = data.replace(b"\r\n", b"\n")
    name = canonical_cloud_path(name)
    if name not in markers:
        return data
    text = data.decode("utf-8")
    for pattern in sorted(markers[name]):
        text = marker_regex(pattern).sub(lambda _: pattern.replace("{version}", "@VERSION@"), text)
    return text.encode("utf-8")


def integration_plan(base_ref: str, root: Path = ROOT, *, expected_head: str | None = None) -> dict:
    """Read-only exact-base checks for the integration builder; it computes no versions.

    The candidate's manifest must be sound against the base (no duplicate, no
    version going down, no component dropped while its files remain, explicit
    service coverage, safe paths). input_state_sha256 binds the builder's run to
    the exact component bytes it started from.
    """
    root = root.resolve()
    base = resolve_base(base_ref, root)
    head = resolve_base("HEAD", root)
    if expected_head is not None and head != expected_head:
        raise ValueError("head changed before component integration")
    before = base_manifest(base, root)
    if before is None:
        raise ValueError("integration base has no component manifest")
    data = load_manifest(root)
    for component in data["components"]:
        if component.get("kind") != "service":
            continue
        if (not isinstance(component.get("root"), str) or not component["root"]
                or not isinstance(component.get("files"), list) or not component["files"]):
            raise ValueError(f"{component['id']}: service has no explicit source coverage; "
                             "declare root/files before automatic component integration")
        _component_patterns(component)
        if not component_files(component_base(root, component), component["files"]):
            raise ValueError(f"{component['id']}: service source coverage matches no files")
    old, current = by_id(before), by_id(data)
    if len(current) != len(data["components"]):
        raise ValueError("component integration refuses duplicate components")
    # A component retires only together with every file it covered (nothing it shipped is left unversioned).
    # A renamed id (same kind, root and files under a new id) is not a removal (Whimwren rename, Task 489152fa).
    for cid in sorted(set(old) - set(current)):
        if renamed_to(old[cid], data, old):
            continue
        if component_files(component_base(root, old[cid]), old[cid].get("files", [])):
            raise ValueError(f"{cid}: a component is removed only together with all its files")
    rows, snapshot = [], {"manifest": data, "files": []}
    for component in data["components"]:
        _component_patterns(component)
        prior = old.get(component["id"])
        version = component["version"]
        parse_version(version)
        if prior and compare_versions(version, prior["version"]) < 0:
            raise ValueError(f"{component['id']}: version went down")
        for rel in component_files(component_base(root, component), component.get("files", [])):
            prefix = cloud_path_in(root, component.get("root", "."))
            name = rel.as_posix() if prefix == "." else prefix + "/" + rel.as_posix()
            path = _checked_file(root, name)
            snapshot["files"].append([name, hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()])
        rows.append({"id": component["id"], "base_version": prior["version"] if prior else None, "version": version})
    state = hashlib.sha256(json.dumps(snapshot, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()
    return {"schema": "whimwren.component-integration/2", "base_commit": base, "head_commit": head,
            "input_state_sha256": state, "components": rows}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)
    versions = sub.add_parser("versions", help="list component versions and whether the files match")
    versions.add_argument("--json", action="store_true")
    checker = sub.add_parser("check", help="fail on a marker, module or base version that disagrees")
    checker.add_argument("--base", help="git ref of the base manifest, for example origin/main")
    bumper = sub.add_parser("bump", help="raise a component's version and rewrite its marker")
    bumper.add_argument("component")
    bumper.add_argument("version")
    args = parser.parse_args(argv)

    if args.command == "versions":
        rows = [component_status(c) for c in load_manifest()["components"]]
        if args.json:
            print(json.dumps(rows, indent=2, ensure_ascii=False))
        else:
            for row in rows:
                state = "ok" if not row["problems"] else "; ".join(row["problems"])
                print(f"{row['id']:<28} {row['version']:<10} {state}")
        return 0
    if args.command == "check":
        problems = check(base_ref=args.base)
        for problem in problems:
            print(f"whimwren-components: {problem}", file=sys.stderr)
        if not problems:
            print("whimwren-components: every component matches its version")
        return 1 if problems else 0
    if args.command == "bump":
        bump(args.component, args.version)
        print(f"{args.component} -> {args.version}; now run node {cloud_app_dir()}/scripts/generate-agent-contract.mjs")
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main())
