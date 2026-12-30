"""Integration candidate safety/ordering tests; all writes are throwaway fixtures."""
from pathlib import Path
import importlib.util
import json
import os
import shutil
import subprocess
import tempfile
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from tests.test_whimwren_components import Fixture, write
sys.path.insert(0, str(ROOT / "scripts"))
import whimwren_components as cc

spec = importlib.util.spec_from_file_location("component_version_integration", Path(__file__).with_name("component-version-integration.py"))
integration = importlib.util.module_from_spec(spec)
spec.loader.exec_module(integration)


REAL_POLICY = json.loads((ROOT / "config/whimwren-mechanical-files.json").read_text(encoding="utf-8"))
GENERATOR = "scripts/ci/whimwren-control-source-pins.mjs"  # any fixed generator slot the integrator runs


class CandidateIntegrationTest(unittest.TestCase):
    def setUp(self):
        self.repo = Fixture()
        self.addCleanup(self.repo.close)
        self.repo.git("init", "-q")
        write(self.repo.dir / "scripts/ci/check-pinned-registries.mjs",
              'console.log("fixture pinned verification executed");\n')
        write(self.repo.dir / "config/whimwren-mechanical-files.json", json.dumps(dict(
            REAL_POLICY, mechanical_paths=["control-source-observed.json"],
            marker_paths=["config/whimwren-components.json", "pkg/SKILL.md"])))
        self.commit("base")
        self.base = self.head()
        write(self.repo.dir / "tool.py", "print(2)\n")
        self.commit("unbumped source PR")

    def commit(self, title):
        self.repo.git("add", "-A")
        self.repo.git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", title)

    def head(self):
        return subprocess.run(["git", "rev-parse", "HEAD"], cwd=self.repo.dir,
                              capture_output=True, text=True, check=True).stdout.strip()

    def test_default_does_not_write(self):
        before = (self.repo.dir / cc.MANIFEST).read_bytes()
        report = integration.integrate_candidate(self.repo.dir, self.base, self.head())
        self.assertFalse(report["applied"])
        self.assertEqual((self.repo.dir / cc.MANIFEST).read_bytes(), before)

    def test_source_change_sets_no_version_and_writes_nothing(self):
        before = self.head()
        report = integration.integrate_candidate(self.repo.dir, self.base, before, write=True)
        self.assertTrue(report["applied"])
        self.assertEqual(cc.by_id(cc.load_manifest(self.repo.dir))["tool"]["version"], "2")
        self.assertEqual(cc.check(self.repo.dir, self.base), [])
        self.assertEqual(self.head(), before)
        self.assertEqual(report["output_sha256"], {})

    def test_refuses_dirty_candidate_before_mutation(self):
        write(self.repo.dir / "tool.py", "print(3)\n")
        before = (self.repo.dir / cc.MANIFEST).read_bytes()
        with self.assertRaisesRegex(ValueError, "clean candidate"):
            integration.integrate_candidate(self.repo.dir, self.base, self.head(), write=True)
        self.assertEqual((self.repo.dir / cc.MANIFEST).read_bytes(), before)

    def test_refuses_symbolic_or_stale_head(self):
        with self.assertRaisesRegex(ValueError, "exact base"):
            integration.integrate_candidate(self.repo.dir, "HEAD", self.head(), write=True)
        with self.assertRaisesRegex(ValueError, "head changed"):
            integration.integrate_candidate(self.repo.dir, self.base, "0" * 40, write=True)

    def test_pinned_failure_never_becomes_success(self):
        write(self.repo.dir / "scripts/ci/check-pinned-registries.mjs", 'process.exit(2);\n')
        self.commit("unchecked pin verifier")
        with self.assertRaisesRegex(ValueError, "integration step failed"):
            integration.integrate_candidate(self.repo.dir, self.base, self.head(), write=True)

    def test_control_source_generation_observes_materialized_versions_and_exact_base(self):
        write(self.repo.dir / "scripts/ci/whimwren-control-source-pins.mjs", r'''
import fs from 'node:fs';
const args=process.argv.slice(2), at=args.indexOf('--base');
if(at<0 || !args.includes('--write')) process.exit(3);
const manifest=JSON.parse(fs.readFileSync('config/whimwren-components.json','utf8'));
fs.writeFileSync('control-source-observed.json',JSON.stringify({
  base:args[at+1], version:manifest.components.find(c=>c.id==='tool').version
})+'\n');
''')
        self.commit("control Source generator fixture")
        report = integration.integrate_candidate(self.repo.dir, self.base, self.head(), write=True)
        self.assertTrue(report["applied"])
        observed = json.loads((self.repo.dir / "control-source-observed.json").read_text())
        self.assertEqual(observed, {"base": self.base, "version": "2"})

    def generator(self, body):
        write(self.repo.dir / GENERATOR, "import fs from 'node:fs';\n" + body)
        self.commit("generator fixture")

    def test_unregistered_generated_file_fails_with_the_registration_hint(self):
        self.generator("fs.writeFileSync('scripts/ci/new-registry.json','{}\\n');\n")
        with self.assertRaisesRegex(ValueError, "scripts/ci/new-registry.json 未登记到 config/whimwren-mechanical-files.json"):
            integration.integrate_candidate(self.repo.dir, self.base, self.head(), write=True)

    def test_registered_directory_output_is_accepted(self):
        write(self.repo.dir / "config/whimwren-mechanical-files.json", json.dumps(dict(
            REAL_POLICY, mechanical_paths=["gen/**"], marker_paths=["config/whimwren-components.json", "pkg/SKILL.md"])))
        self.generator("fs.mkdirSync('gen/a',{recursive:true});fs.writeFileSync('gen/a/out.ts','x\\n');\n")
        report = integration.integrate_candidate(self.repo.dir, self.base, self.head(), write=True)
        self.assertIn("gen/a/out.ts", report["output_sha256"])

    def test_generator_body_edit_of_a_version_marker_file_is_not_mechanical(self):
        # pkg/SKILL.md is a declared version-marker file: integration may render
        # its marker line, any other edit belongs in the PR itself.
        self.generator("const t=fs.readFileSync('pkg/SKILL.md','utf8');\n"
                       "if(!t.includes('generated tail'))fs.writeFileSync('pkg/SKILL.md',t+'generated tail\\n');\n")
        with self.assertRaisesRegex(ValueError, "pkg/SKILL.md 未登记"):
            integration.integrate_candidate(self.repo.dir, self.base, self.head(), write=True)

    RENDER_PKG_VERSION = ("const m=JSON.parse(fs.readFileSync('config/whimwren-components.json','utf8'));\n"
                          "m.components.find(c=>c.id==='pkg').version='1.0.1';\n"
                          "fs.writeFileSync('config/whimwren-components.json',JSON.stringify(m,null,2)+'\\n');\n"
                          "const t=fs.readFileSync('pkg/SKILL.md','utf8');\n"
                          "fs.writeFileSync('pkg/SKILL.md',t.replace('version: \"1.0.0\"','version: \"1.0.1\"'));\n")

    def test_registered_marker_file_may_change_only_its_version_line(self):
        self.generator(self.RENDER_PKG_VERSION)
        report = integration.integrate_candidate(self.repo.dir, self.base, self.head(), write=True)
        self.assertIn("pkg/SKILL.md", report["output_sha256"])

    def test_marker_file_missing_from_marker_paths_fails(self):
        write(self.repo.dir / "config/whimwren-mechanical-files.json", json.dumps(dict(
            REAL_POLICY, mechanical_paths=["control-source-observed.json"], marker_paths=["config/whimwren-components.json"])))
        self.generator(self.RENDER_PKG_VERSION)
        with self.assertRaisesRegex(ValueError, "pkg/SKILL.md 未登记"):
            integration.integrate_candidate(self.repo.dir, self.base, self.head(), write=True)

    def test_rewriting_identical_bytes_still_needs_registration(self):
        self.generator("fs.writeFileSync('service.js',fs.readFileSync('service.js'));\n")
        with self.assertRaisesRegex(ValueError, "service.js 未登记"):
            integration.integrate_candidate(self.repo.dir, self.base, self.head(), write=True)

    def test_hand_written_manifest_structure_is_not_generated(self):
        # The manifest's component entries are hand-written: integration may
        # recompute version/content_sha256 only, never drop or add a component.
        self.generator("const m=JSON.parse(fs.readFileSync('config/whimwren-components.json','utf8'));\n"
                       "m.components=m.components.filter(c=>c.id!=='svc');\n"
                       "fs.writeFileSync('config/whimwren-components.json',JSON.stringify(m));\n")
        with self.assertRaises(ValueError):
            integration.integrate_candidate(self.repo.dir, self.base, self.head(), write=True)

    def test_audit_reads_a_linked_store_and_installs_only_into_its_own_worktree(self):
        # The checkout's node_modules may be a link to a shared store: it is only linked, never written.
        store = Path(tempfile.mkdtemp(prefix="shared-store-"))
        self.addCleanup(shutil.rmtree, store, True)
        (store / "yaml").mkdir()
        (store / "yaml" / "package.json").write_text("{}")
        app = self.repo.dir / "apps/whimwren-cloud"
        write(app / "package-lock.json", "{}\n")
        write(self.repo.dir / ".gitignore", "node_modules/\nnode_modules\n")
        self.commit("application lockfile")
        if os.name == "nt":
            subprocess.run(["cmd", "/c", "mklink", "/J", str(app / "node_modules"), str(store)], check=True, capture_output=True)
        else:
            (app / "node_modules").symlink_to(store, target_is_directory=True)
        installed = []
        integration.audit(self.repo.dir, self.base, install=installed.append)
        self.assertEqual(installed, [], "an existing node_modules is linked, not installed over")
        self.assertEqual(sorted(p.name for p in store.iterdir()), ["yaml"], "the shared store is untouched")
        self.assertTrue((store / "yaml" / "package.json").is_file())
        os.rmdir(app / "node_modules") if os.name == "nt" else (app / "node_modules").unlink()
        integration.audit(self.repo.dir, self.base, install=installed.append)
        self.assertEqual(len(installed), 1)
        self.assertIn("mechanical-outputs-", str(installed[0]), "installed into the throwaway worktree only")
        self.assertFalse((app / "node_modules").exists())

    def test_npm_ci_goes_through_the_ci_deps_entry_offline_install(self):
        # The one CI entry: install offline from the runner's store (it prepares the store itself when it lacks packages).
        calls = []
        status = [0]
        real_run, real_which = integration.subprocess.run, integration.shutil.which
        integration.subprocess.run = lambda argv, **kw: (calls.append((argv, kw)) or subprocess.CompletedProcess(argv, status[0]))
        integration.shutil.which = lambda name: "node"
        app = Path("tree") / "apps" / "whimwren-cloud"
        try:
            integration._npm_ci(app)
            self.assertEqual(len(calls), 1)
            argv, kw = calls[0]
            self.assertEqual(argv[1:], [str(Path("tree") / "scripts" / "ci" / "ci-deps.mjs"), "install", str(app)],
                             "the worktree's own entry")
            self.assertIs(kw["stdout"], sys.stderr, "npm's output never mixes into the JSON report on stdout")
            for code, said in ((75, "not a test failure"), (78, "依赖库缺失"), (1, "install failed")):
                status[0] = code
                with self.assertRaisesRegex(ValueError, f"ci-deps install exited {code}: .*{said}"):
                    integration._npm_ci(app)
        finally:
            integration.subprocess.run, integration.shutil.which = real_run, real_which

    def test_audit_integrates_a_throwaway_worktree_without_touching_the_checkout(self):
        self.generator("fs.writeFileSync('scripts/ci/new-registry.json','{}\\n');\n")
        before = self.head()
        with self.assertRaisesRegex(ValueError, "scripts/ci/new-registry.json 未登记"):
            integration.audit(self.repo.dir, self.base)
        self.assertEqual(self.head(), before)
        self.assertFalse((self.repo.dir / "scripts/ci/new-registry.json").exists())

    def test_local_audit_never_installs_even_without_node_modules(self):
        write(self.repo.dir / "apps/whimwren-cloud/package-lock.json", "{}\n")
        self.commit("lockfile without store")
        installed = []

        def forbidden_install(app):
            installed.append(app)
            raise AssertionError("local audit must never install npm packages")

        report = integration.audit(self.repo.dir, self.base, install=forbidden_install, local=True)
        self.assertEqual(installed, [])
        self.assertEqual(report["status"], "ok")
        self.assertTrue(report["local"])
        self.assertFalse((self.repo.dir / "apps/whimwren-cloud/node_modules").exists())

    def test_local_audit_catches_unregistered_output_and_leaves_checkout_untouched(self):
        self.generator("fs.writeFileSync('scripts/ci/new-local-registry.json','{}\\n');\n")
        before = self.head()
        with self.assertRaisesRegex(ValueError, "scripts/ci/new-local-registry.json 未登记到 config/whimwren-mechanical-files.json"):
            integration.audit(self.repo.dir, self.base,
                              install=lambda app: self.fail("local audit must not install"), local=True)
        self.assertEqual(self.head(), before)
        self.assertFalse((self.repo.dir / "scripts/ci/new-local-registry.json").exists())
        worktrees = subprocess.run(["git", "worktree", "list", "--porcelain"], cwd=self.repo.dir,
                                   capture_output=True, text=True, check=True).stdout
        self.assertNotIn("mechanical-local-", worktrees, "throwaway worktree removed on failure")

    def test_local_integrate_skips_only_yaml_reconcile_builder_when_yaml_missing(self):
        write(self.repo.dir / "scripts/ci/whimwren-merge-reconcile-source-build.mjs",
              'import fs from "node:fs"; fs.writeFileSync("unregistered-from-yaml-builder.txt", "x");\n')
        self.commit("yaml-only builder that would fail without yaml")
        original = integration._yaml_available
        integration._yaml_available = lambda root: False
        try:
            report = integration.integrate_candidate(self.repo.dir, self.base, self.head(), write=True, local=True)
        finally:
            integration._yaml_available = original
        self.assertEqual(report["skipped_local_generators"], ["scripts/ci/whimwren-merge-reconcile-source-build.mjs"])
        self.assertFalse((self.repo.dir / "unregistered-from-yaml-builder.txt").exists())
        self.assertEqual(report["qualification"], "local_mechanical_outputs_checked_not_execution_authority")

    def test_local_cli_audit_local_prints_json_without_installing(self):
        import contextlib
        import io

        class Out(io.StringIO):
            def reconfigure(self, **kwargs):
                pass

        buffer = Out()
        with contextlib.redirect_stdout(buffer):
            code = integration.main(["--root", str(self.repo.dir), "--base", self.base, "--audit-local"])
        self.assertEqual(code, 0)
        report = json.loads(buffer.getvalue())
        self.assertTrue(report["local"])
        self.assertEqual(report["status"], "ok")


if __name__ == "__main__":
    unittest.main()
