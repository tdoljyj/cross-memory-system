#!/usr/bin/env python3
"""Regenerate the mechanical outputs of a pull request's own change before its head is tested.

It runs the fixed generators (registries, Source pins, the generated version
module, the plugin copy) and verifies them. It sets no component version: a
version is a release label raised on purpose (scripts/whimwren_components.py bump),
and no derived digest is stored, so taking main into a queued pull request is a
plain merge with nothing to regenerate (defect C, 2026-11-15). Never run this
after the merge to main: this command writes files only, never commits, pushes,
updates a ref or grants Source/host qualification. Default is a read-only plan.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import whimwren_components as components


def _command(root: Path, argv: list[str]) -> None:
    env = dict(os.environ)
    # The pinned checker must fail on UNCHECKED even when invoked from CI.
    env["GITHUB_ACTIONS"] = "false"
    done = subprocess.run(argv, cwd=root, capture_output=True, text=True, env=env)
    if done.returncode:
        raise ValueError(f"integration step failed ({done.returncode}): {' '.join(argv)}\n"
                         + done.stdout[-4000:] + done.stderr[-4000:])


def _state(root: Path) -> str:
    # Includes the diff's filenames, modes and bytes, not timestamps.
    diff = components._git_output(root, ["diff", "--binary", "HEAD", "--"], binary=True)
    extra = []
    for name in str(components._git_output(root, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0"):
        if name:
            extra.append([name, hashlib.sha256(components._checked_file(root, name).read_bytes()).hexdigest()])
    return hashlib.sha256(diff + json.dumps(extra, sort_keys=True).encode()).hexdigest()


REGISTER_HINT = ("新生成文件 {name} 未登记到 config/whimwren-mechanical-files.json "
                 "(generated file not registered): add it to mechanical_paths if wholly generated, "
                 "to marker_paths if only its generated lines change; otherwise commit the change in the PR itself")


def unregistered_outputs(root: Path, names, old_bytes) -> list[str]:
    """Integration may write only what config/whimwren-mechanical-files.json declares.

    names are the files integration wrote (or may write). A mechanical_paths file
    may change freely, a marker_paths file only in its generated lines.
    """
    policy = components.mechanical_policy(root)
    markers = components._marker_map(components.load_manifest(root))
    marked = set(policy["marker_paths"])
    bad = []
    for name in sorted(set(names)):
        if any(components._glob_matches(name, pattern) for pattern in policy["mechanical_paths"]):
            continue
        if name in marked:
            path = components._checked_file(root, name)
            now = path.read_bytes() if path.is_file() else None
            before = old_bytes(name)
            if now == before or components.generated_only(name, before, now, markers):
                continue
        bad.append(name)
    return bad


def _mtimes(root: Path) -> dict[str, int]:
    names = str(components._git_output(root, ["ls-files", "-z"])).split("\0")
    return {name: (root / name).stat().st_mtime_ns for name in names if name and (root / name).is_file()}


def _yaml_available(root: Path) -> bool:
    """Whether the npm package `yaml` resolves from the cloud app directory (no install, no network)."""
    app = components.cloud_app_dir(root)
    app_dir = root / app
    if (app_dir / "node_modules" / "yaml" / "package.json").is_file():
        return True
    node = shutil.which("node")
    if not node or not app_dir.is_dir():
        return False
    done = subprocess.run([node, "-e", "require.resolve('yaml')"], cwd=app_dir, capture_output=True, text=True)
    return done.returncode == 0


def integrate_candidate(root: Path, base: str, head: str, *, write: bool = False, local: bool = False) -> dict:
    root = root.resolve()
    if not re.fullmatch(r"[a-f0-9]{40}", base) or not re.fullmatch(r"[a-f0-9]{40}", head):
        raise ValueError("integration requires exact base and candidate commit SHAs")
    actual_root = Path(str(components._git_output(root, ["rev-parse", "--show-toplevel"])).strip()).resolve()
    if actual_root != root:
        raise ValueError("integration root must be the candidate checkout root")
    plan = components.integration_plan(base, root, expected_head=head)
    if not write:
        return {**plan, "applied": False, "qualification": "not_run"}
    if str(components._git_output(root, ["status", "--porcelain", "--untracked-files=all"])).strip():
        raise ValueError("integration requires a clean candidate checkout")
    components._git_output(root, ["merge-base", "--is-ancestor", base, head])
    if not (root / "scripts/ci/check-pinned-registries.mjs").is_file():
        raise ValueError("candidate lacks pinned-registry verification")
    # Whimwren 改名 B5-T1 过渡：云端应用的生成器按检出里实际存在的应用目录（apps/whimwren-cloud 或 apps/clued-cloud）找。
    app = components.cloud_app_dir(root)
    generators = [
        ["node", f"{app}/scripts/generate-agent-contract.mjs"],
        [sys.executable, "scripts/build_claude_code_plugin.py"],
        ["node", "scripts/ci/whimwren-control-source-pins.mjs", "--base", base, "--write"],
        ["node", "scripts/ci/whimwren-merge-reconcile-source-build.mjs"],
    ]
    # Only fixed, existing deterministic generators are permitted. Their own
    # acceptance/Source/host checks are neither regenerated nor bypassed here.
    # Every file a generator writes counts, even when it rewrites identical
    # bytes, so a new output is caught on its first run, not its first change.
    skipped_local_generators = []
    if local and not _yaml_available(root):
        # Local prepush never installs npm packages. The reconcile-source builder alone imports
        # `yaml`; its only write target is the fixed literal path scripts/ci/whimwren-merge-reconcile-source.json,
        # already declared in mechanical_paths, so without `yaml` it cannot produce an unregistered path.
        kept = []
        for gen in generators:
            if gen[1].endswith("whimwren-merge-reconcile-source-build.mjs"):
                skipped_local_generators.append(gen[1])
            else:
                kept.append(gen)
        generators = kept
    before = _mtimes(root)
    for _ in range(3):
        previous = _state(root)
        for command in generators:
            if (root / command[1]).is_file():
                _command(root, command)
        agent_generator = root / app / "scripts/generate-agent-contract.mjs"
        if agent_generator.is_file():
            _command(root, ["node", agent_generator.relative_to(root).as_posix()])
        if _state(root) == previous:
            break
    else:
        raise ValueError("mechanical outputs did not converge in three passes")
    written = set(str(components._git_output(root, ["diff", "--no-renames", "--name-only", "-z", "HEAD", "--"])).split("\0"))
    written.update(str(components._git_output(root, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0"))
    written.update(name for name, mtime in _mtimes(root).items() if before.get(name) != mtime)
    written.discard("")
    tracked = set(str(components._git_output(root, ["ls-tree", "-r", "--name-only", "-z", "HEAD"])).split("\0"))
    bad = unregistered_outputs(root, written, lambda name: components._git_output(
        root, ["show", f"HEAD:{name}"], binary=True) if name in tracked else None)
    if bad:
        raise ValueError("; ".join(REGISTER_HINT.format(name=name) for name in bad))
    problems = components.check(root, base)
    if problems:
        raise ValueError("integrated component verification failed: " + "; ".join(problems))
    if not local:
        # check-pinned-registries checks pdf-cmaps and imprint-rules through npm-dependent generators and reports
        # exit 2 (not run) without the application store; local prepush has none and never installs. CI --audit keeps it.
        _command(root, ["node", "scripts/ci/check-pinned-registries.mjs", "--base", base, "--root", str(root)])
    after = components.integration_plan(base, root, expected_head=head)
    paths = set(str(components._git_output(root, ["diff", "--name-only", "HEAD", "--"])).splitlines())
    paths.update(name for name in str(components._git_output(root, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0") if name)
    outputs = {name: hashlib.sha256(components._checked_file(root, name).read_bytes()).hexdigest()
               for name in sorted(paths) if (root / name).is_file()}
    result = {**after, "applied": True,
              "qualification": "local_mechanical_outputs_checked_not_execution_authority" if local
              else "pinned_registries_checked_not_execution_authority",
              "output_sha256": outputs}
    if local:
        result["local"] = True
        result["skipped_local_generators"] = skipped_local_generators
    return result


def _npm_ci(app: Path) -> None:
    """Install through scripts/ci/ci-deps.mjs, the one CI entry: offline from the runner's ~/.npm dependency
    store, which it prepares (the only networked step) only when the store lacks this lockfile's packages.
    apps/whimwren-cloud/.npmrc names a relative cache, empty in this throwaway worktree: downloading every package
    here failed ci-suites on an ECONNRESET (#1078, 2026-11-12). Its output goes to stderr as it comes."""
    node = shutil.which("node")
    if not node:
        raise ValueError("mechanical-outputs: node is not installed; cannot verify")
    entry = app.parents[1] / "scripts" / "ci" / "ci-deps.mjs"
    done = subprocess.run([node, str(entry), "install", str(app)], stdout=sys.stderr, stderr=sys.stderr)
    if done.returncode:
        what = {75: "dependency store could not be prepared (network), not a test failure",
                78: "依赖库缺失 (dependency store incomplete)"}.get(done.returncode, "install failed")
        raise ValueError(f"mechanical-outputs: ci-deps install exited {done.returncode}: {what}; cannot verify")


def _is_link(path: Path) -> bool:
    return path.is_symlink() or bool(getattr(path, "is_junction", lambda: False)())


def audit(root: Path, base: str, *, install=_npm_ci, local: bool = False) -> dict:
    """CI check mechanical-outputs: integrate a throwaway worktree of HEAD and
    fail on any generator output that config/whimwren-mechanical-files.json lacks.

    Installed packages are only ever read: the candidate's node_modules (which
    may be a link to a shared store) is linked into the throwaway worktree, or,
    when there is none, packages are installed into that worktree alone. With
    local=True (--audit-local, push prepush) it NEVER installs packages: it links
    an existing store from the candidate or the main checkout when one exists,
    and integrate_candidate skips only the fixed-output npm-yaml builder."""
    root = root.resolve()
    head = str(components._git_output(root, ["rev-parse", "HEAD"])).strip()
    with tempfile.TemporaryDirectory(prefix="mechanical-local-" if local else "mechanical-outputs-") as temp:
        tree = Path(temp) / "candidate"
        components._git_output(root, ["worktree", "add", "--detach", "--quiet", str(tree), head])
        # B5-T1 过渡：候选与一次性工作树都按各自实际存在的应用目录（同一个提交，两边相同）。
        app = components.cloud_app_dir(tree)
        modules, target = root / components.cloud_app_dir(root) / "node_modules", tree / app / "node_modules"
        if not modules.is_dir() and local:
            common = Path(str(components._git_output(root, ["rev-parse", "--git-common-dir"])).strip())
            common_dir = common if common.is_absolute() else (root / common).resolve()
            for donor in (common_dir.parent / components.cloud_app_dir(root) / "node_modules", common_dir.parent / app / "node_modules"):
                if donor.is_dir():
                    modules = donor
                    break
        try:
            if modules.is_dir():
                target.parent.mkdir(parents=True, exist_ok=True)
                if os.name == "nt":
                    subprocess.run(["cmd", "/c", "mklink", "/J", str(target), str(modules)], check=True, capture_output=True)
                else:
                    target.symlink_to(modules, target_is_directory=True)
            elif not local and (tree / app / "package-lock.json").is_file():
                install(tree / app)
            report = integrate_candidate(tree, base, head, write=True, local=local)
            return {"check": "mechanical-outputs", "status": "ok", "base_commit": base, "head_commit": head,
                    "local": local, "skipped_local_generators": report.get("skipped_local_generators", []),
                    "outputs": sorted(report["output_sha256"])}
        finally:
            if _is_link(target):
                os.rmdir(target) if os.name == "nt" else target.unlink()
            # Never delete through a link that is still there: that would empty the store it points to.
            if not _is_link(target):
                subprocess.run(["git", "worktree", "remove", "--force", str(tree)], cwd=root, capture_output=True)


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):  # the registration hint is Chinese on every host
        stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=components.ROOT)
    parser.add_argument("--base", required=True)
    parser.add_argument("--expect-head")
    parser.add_argument("--write", action="store_true")
    parser.add_argument("--audit", action="store_true", help="integrate a throwaway worktree of HEAD (CI)")
    parser.add_argument("--audit-local", action="store_true",
                        help="push-prepush audit in a throwaway worktree without installing npm dependencies")
    args = parser.parse_args(argv)
    try:
        if args.audit_local:
            print(json.dumps(audit(args.root, args.base, local=True), indent=2, ensure_ascii=False))
            return 0
        if args.audit:
            print(json.dumps(audit(args.root, args.base), indent=2, ensure_ascii=False))
            return 0
        if not args.expect_head:
            parser.error("--expect-head is required unless --audit")
        print(json.dumps(integrate_candidate(args.root, args.base, args.expect_head, write=args.write),
                         indent=2, ensure_ascii=False))
        return 0
    except (ValueError, components.BaseRefError, OSError) as error:
        print(f"component-version-integration: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
