from __future__ import annotations

import contextlib
import copy
import hashlib
import importlib.util
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "runner_budget_policy", Path(__file__).with_name("validate_runner_budget_policy.py")
)
policy = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(policy)

SELF_HOSTED = "[self-hosted, Linux, X64, clued, pool-general, trust-internal]"
# Whimwren 改名 B7: the gated workflows below route their self-hosted jobs to the whimwren label.
WHIMWREN_SELF_HOSTED = "[self-hosted, Linux, X64, whimwren, pool-general, trust-internal]"
PREFIX = """name: fixture
on:
  pull_request:
permissions:
  contents: read
concurrency:
  group: fixture
  cancel-in-progress: true
jobs:
"""


# The final step of each hosted executor (design 4.3): only after every step
# before it succeeded, a GitHub OIDC identity for the App 5368905 relay.
RELAY_STEP = """      - name: Emit relay identity
        run: |
          set -eu
          jwt="$(curl -fsS --max-time 30 -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \\
            "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=clued-hosted-relay-v1" \\
            | python3 -I -B -c 'import json,sys; print(json.load(sys.stdin)["value"])')"
          echo "::notice title=clued-hosted-relay-v1::$jwt"
"""
HOSTED_EXECUTOR_ROUTE = "    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n      id-token: write\n    steps:"
SCAN_START_EXECUTOR_ROUTE = "    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n      actions: read\n      checks: read\n      pull-requests: read\n      id-token: write\n    steps:"
HEX_RELAY_STEP = RELAY_STEP.replace(
    "        run: |\n",
    "        # Hex, not the JWT text: GitHub masks JWT-shaped text in logs and annotations (Task 169fd456).\n        run: |\n",
    1,
).replace('jwt="$', 'tokenhex="$').replace(
    'print(json.load(sys.stdin)["value"])', 'print(json.load(sys.stdin)["value"].encode("ascii").hex())'
).replace('::$jwt', '::$tokenhex')


def job(name="check", runner=SELF_HOSTED):
    return f"""  {name}:
    runs-on: {runner}
    timeout-minutes: 3
    steps:
      - run: echo bounded
"""


def frozen(text, name="legacy.yml"):
    control, jobs, _ = policy.split_workflow(text)
    return {name: {"control_sha256": policy.source_hash(control),
                   "jobs": {key: policy.source_hash(value) for key, value in jobs.items()
                            if policy.classify_route(name, key, policy.job_fields(value))[0] != "self-hosted"}}}


class RunnerBudgetPolicyTests(unittest.TestCase):
    def evaluate(self, texts, baseline=None, owner_hosted=None):
        return policy.evaluate_workflows(texts, {} if baseline is None else baseline,
                                         {} if owner_hosted is None else owner_hosted, {}, {}, {}, {})

    def assert_pass(self, report):
        self.assertEqual(report["violations"], [], report["violations"])
        self.assertEqual(report["status"], "PASS")

    def assert_rejected(self, report, reason):
        self.assertEqual(report["status"], "FAIL")
        self.assertTrue(any(reason in row["reason"] for row in report["violations"]),
                        report["violations"])

    def test_new_hosted_is_rejected_including_old_documentation_names(self):
        for name in ["unapproved.yml", "whimwren-ci-health.yml"]:
            for runner in ["ubuntu-slim", "'ubuntu-slim'", '"ubuntu-latest"',
                           "ubuntu-24.04", "windows-2025", "macos-15"]:
                with self.subTest(name=name, runner=runner):
                    self.assert_rejected(self.evaluate({name: PREFIX + job(runner=runner)}),
                                         "new GitHub-hosted")
        self.assertIn("whimwren-ci-health.yml", policy.HOSTED_ONLY_ALLOWLIST)

    def test_new_hosted_cannot_hide_in_a_mixed_workflow(self):
        text = PREFIX + job("local") + job("paid", "ubuntu-latest")
        report = self.evaluate({"mixed.yml": text})
        self.assert_rejected(report, "new GitHub-hosted")
        self.assertEqual(report["violations"][0]["job"], "paid")

    def test_new_unknown_dynamic_and_fallback_routes_are_rejected(self):
        expression = "$" + "{{ vars.RUNNER }}"
        routes = [expression, "$" + "{{ matrix.runner }}",
                  "$" + "{{ vars.LOCAL && 'self-hosted' || 'ubuntu-latest' }}",
                  "[self-hosted, Linux, trust-internal, ubuntu-latest]",
                  "[self-hosted, Linux, trust-internal, '" + expression + "']",
                  "{group: trusted, labels: [self-hosted, trust-internal]}",
                  "custom-unknown-runner", "[]"]
        for runner in routes:
            with self.subTest(runner=runner):
                self.assert_rejected(self.evaluate({"dynamic.yml": PREFIX + job(runner=runner)}),
                                     "unknown, dynamic")

    def test_reusable_and_missing_routes_refuse(self):
        for text in [PREFIX + "  hidden:\n    uses: owner/repo/.github/workflows/ci.yml@main\n",
                     PREFIX + "  hidden:\n    steps:\n      - run: echo hidden\n"]:
            self.assert_rejected(self.evaluate({"hidden.yml": text}), "unknown, dynamic")

    def test_literal_self_hosted_new_job_and_multiline_labels_pass(self):
        self.assert_pass(self.evaluate({"new.yml": PREFIX + job()}))
        text = PREFIX + job(runner="\n      - self-hosted\n      - Linux\n      - trust-internal")
        self.assert_pass(self.evaluate({"new.yml": text}))

    def test_each_self_hosted_job_needs_its_own_trust_boundary(self):
        text = PREFIX + job("safe") + job("unsafe", "[self-hosted, Linux]")
        report = self.evaluate({"local.yml": text})
        self.assert_rejected(report, "literal trust-internal")
        self.assertEqual(report["violations"][0]["job"], "unsafe")

    def test_self_hosted_pr_requires_concurrency_and_cancel(self):
        for before, after, reason in [
            ("concurrency:\n  group: fixture\n  cancel-in-progress: true\n", "", "top-level concurrency"),
            ("  cancel-in-progress: true\n", "", "cancel-in-progress"),
        ]:
            text = (PREFIX + job()).replace(before, after)
            self.assert_rejected(self.evaluate({"new.yml": text}), reason)
        text = PREFIX.replace("on:\n  pull_request:", "on: [pull_request]") + job()
        self.assert_pass(self.evaluate({"new.yml": text}))
        self.assert_rejected(self.evaluate({"new.yml": text.replace("  cancel-in-progress: true\n", "")}),
                             "cancel-in-progress")

    def test_legacy_job_is_exact_debt_and_crlf_is_equivalent(self):
        text = PREFIX + job(runner="ubuntu-slim")
        debt = frozen(text)
        for version in [text, text.replace("\n", "\r\n")]:
            self.assert_pass(self.evaluate({"legacy.yml": version}, debt))

    def test_new_job_cannot_borrow_an_old_legacy_workflow_entry(self):
        text = PREFIX + job(runner="ubuntu-slim")
        debt = frozen(text)
        self.assert_rejected(self.evaluate({"legacy.yml": text + job("extra", "ubuntu-latest")}, debt),
                             "new GitHub-hosted")
        self.assert_pass(self.evaluate({"legacy.yml": text + job("extra")}, debt))

    def test_only_exact_legacy_state_change_expression_survives(self):
        text = PREFIX + job(runner=policy.STATE_CHANGE_RUNNER)
        debt = frozen(text)
        self.assert_pass(self.evaluate({"legacy.yml": text}, debt))
        self.assert_rejected(self.evaluate({"new.yml": text}), "new GitHub-hosted")
        changed = text.replace("'state_change'", "'any_reason'")
        self.assert_rejected(self.evaluate({"legacy.yml": changed}, debt), "unknown, dynamic")

    def test_legacy_job_work_timeout_route_or_matrix_cannot_expand(self):
        text = PREFIX + job(runner="ubuntu-slim")
        debt = frozen(text)
        changes = [
            text.replace("echo bounded", "while true; do echo paid; done"),
            text.replace("timeout-minutes: 3", "timeout-minutes: 30"),
            text.replace("ubuntu-slim", "ubuntu-latest"),
            text.replace("    timeout-minutes: 3", "    strategy:\n      matrix:\n        shard: [1, 2, 3]\n    timeout-minutes: 3"),
        ]
        for changed in changes:
            with self.subTest(changed=changed):
                self.assert_rejected(self.evaluate({"legacy.yml": changed}, debt),
                                     "legacy hosted job changed")

    def test_legacy_trigger_permissions_concurrency_and_env_are_frozen(self):
        text = PREFIX + job(runner="ubuntu-slim")
        debt = frozen(text)
        changes = [
            text.replace("  pull_request:", "  pull_request:\n  schedule:\n    - cron: '* * * * *'"),
            text.replace("contents: read", "contents: write"),
            text.replace("group: fixture", "group: unique-per-run"),
            text.replace("permissions:", "env:\n  MORE_WORK: true\npermissions:"),
        ]
        for changed in changes:
            with self.subTest(changed=changed):
                self.assert_rejected(self.evaluate({"legacy.yml": changed}, debt),
                                     "legacy hosted workflow controls changed")

    def test_migration_must_remove_debt_in_same_change(self):
        text = PREFIX + job(runner="ubuntu-slim")
        debt = frozen(text)
        migrated = text.replace("ubuntu-slim", SELF_HOSTED)
        self.assert_rejected(self.evaluate({"legacy.yml": migrated}, debt),
                             "migrated hosted debt entry must be deleted")
        self.assert_pass(self.evaluate({"legacy.yml": migrated}, {}))
        self.assert_rejected(self.evaluate({"legacy.yml": text}, {}), "new GitHub-hosted")

    def test_deletion_must_remove_debt_and_restoration_is_not_grandfathered(self):
        text = PREFIX + job(runner="ubuntu-slim")
        debt = frozen(text)
        self.assert_rejected(self.evaluate({}, debt), "removed hosted debt entry must be deleted")
        self.assert_pass(self.evaluate({}, {}))
        self.assert_rejected(self.evaluate({"legacy.yml": text}), "new GitHub-hosted")

    def test_malformed_or_empty_workflow_debt_fails_closed(self):
        text = PREFIX + job(runner="ubuntu-slim")
        debt = frozen(text)
        for invalid in [[], {"legacy.yml": {"control_sha256": "0" * 64, "jobs": {}}},
                        {"legacy.yml": {"control_sha256": "bad", "jobs": {"check": "0" * 64}}},
                        {"legacy.yml": {**debt["legacy.yml"], "extra": True}}]:
            with self.subTest(invalid=invalid):
                self.assert_rejected(self.evaluate({"legacy.yml": text}, invalid), "legacy")

    def test_ambiguous_yaml_cannot_hide_execution(self):
        variants = [
            PREFIX.replace("jobs:", '"jobs":') + job(),
            PREFIX + job() + job(),
            PREFIX + job().replace("    runs-on:", '    "runs-on":'),
            PREFIX + job().replace("    timeout-minutes: 3", "    runs-on: ubuntu-latest"),
            PREFIX + job() + "on:\n  schedule:\n    - cron: '* * * * *'\n",
            PREFIX + job().replace("    timeout-minutes: 3", "    <<: *hidden"),
            PREFIX + job().replace("    timeout-minutes: 3", "\t timeout-minutes: 3"),
            PREFIX + job().replace("    timeout-minutes: 3", "\u2028    runs-on: ubuntu-latest"),
            PREFIX.replace("name: fixture", "name: fixture\npermissions:\n  contents: write") + job(),
        ]
        for text in variants:
            with self.subTest(text=text):
                self.assertEqual(self.evaluate({"hidden.yml": text})["status"], "FAIL")

    def test_existing_matrix_route_does_not_authorize_a_new_dynamic_job(self):
        filename = "whimwren-ci-runner-heartbeat.yml"
        text = (policy.WORKFLOW_DIR / filename).read_text(encoding="utf-8")
        self.assert_pass(self.evaluate({filename: text}))
        changed = text.replace("matrix.site_label", "vars.NEW_ROUTE")
        self.assert_rejected(self.evaluate({filename: changed}), "unknown, dynamic")
        renamed = text.replace("  windows-route:", "  newly-dynamic-route:")
        self.assert_rejected(self.evaluate({filename: renamed}), "unknown, dynamic")

    def test_current_repository_workflows_and_embedded_schema_pass(self):
        self.assertEqual(policy.baseline_findings(policy.LEGACY_HOSTED_DEBT), [])
        texts = {p.name: p.read_text(encoding="utf-8")
                 for p in policy.WORKFLOW_DIR.glob("*.yml")}
        self.assertTrue(texts)
        report = policy.evaluate_workflows(texts)
        self.assert_pass(report)
        actual_debt = sum(row["legacy_migration_debt"]
                          for workflow in report["workflows"] for row in workflow["jobs"])
        self.assertEqual(actual_debt, report["legacy_debt_jobs"])
        actual_owner = sum(row["owner_decision_hosted"]
                           for workflow in report["workflows"] for row in workflow["jobs"])
        self.assertEqual(actual_owner, report["owner_decision_hosted_jobs"])

    def test_owner_decision_325717a6_names_exactly_the_hosted_executor_jobs(self):
        self.assertEqual(policy.OWNER_DECISION_HOSTED_SOURCE, "325717a6")
        self.assertEqual(policy.HOSTED_SCAN_START_SUCCESSOR["frozen_commit"], "956078fcec98844ab9be05e857fe4f53b3372fc4")
        self.assertEqual(policy.owner_decision_findings(policy.OWNER_DECISION_HOSTED_JOBS,
                                                        policy.LEGACY_HOSTED_DEBT), [])
        pairs = {(file, job) for file, entry in policy.OWNER_DECISION_HOSTED_JOBS.items()
                 for job in entry["jobs"]}
        self.assertEqual(pairs, {
            ("gitleaks.yml", "admission-gate"), ("gitleaks.yml", "gitleaks-trusted-self-hosted"),
            ("trivy.yml", "admission-gate"), ("trivy.yml", "trivy-trusted-self-hosted"),
            ("contract-placement.yml", "admission-gate"), ("contract-placement.yml", "contract-placement"),
        })
        # The jobs it replaced left the debt baseline in the same change.
        for file, job in [("gitleaks.yml", "gitleaks-untrusted-hosted"), ("trivy.yml", "trivy-untrusted-hosted"),
                          ("contract-placement.yml", "contract-placement")]:
            self.assertNotIn(job, policy.LEGACY_HOSTED_DEBT.get(file, {}).get("jobs", {}))
        texts = {p.name: p.read_text(encoding="utf-8") for p in policy.WORKFLOW_DIR.glob("*.yml")}
        report = policy.evaluate_workflows(texts)
        self.assert_pass(report)
        routes = {(w["workflow"], row["job"]): row for w in report["workflows"] for row in w["jobs"]}
        for pair in pairs:
            self.assertEqual(routes[pair]["kind"], "hosted", pair)
            self.assertTrue(routes[pair]["owner_decision_hosted"], pair)
            self.assertFalse(routes[pair]["legacy_migration_debt"], pair)
        self.assertEqual(sum(row["owner_decision_hosted"] for row in routes.values()), 6)

    def test_exact_candidate_successors_keep_original_debt_and_fail_unknown(self):
        # Task f44b11aa: the merge executor, slot report, admission dispatch and reverify workflows are deleted (was 33).
        # Task a42e0150: the clued-work-adopt job is deleted (was 29).
        # 方案甲（PLAN-9ed84866-release-pins-20261214）：发布工作流的债务行删除，改由发布源注册表运行时供钉（was 28）。
        self.assertEqual(sum(len(row["jobs"]) for row in policy.LEGACY_HOSTED_DEBT.values()), 27)
        self.assertEqual(sum(len(row["jobs"]) for row in policy.OWNER_DECISION_HOSTED_JOBS.values()), 6)
        self.assertEqual(policy.OWNER_DECISION_HOSTED_JOBS["gitleaks.yml"]["jobs"]["gitleaks-trusted-self-hosted"],
                         "b8dac89af1f63b0528c7b2209e071e4f88919f82fb33562591eaf6b50c0186ea")
        # Task 73ec65dd: the admission workflow gains id-token: write; its two jobs are unchanged (exact successor).
        # 方案甲：whimwren-cloud-production-release.yml 整体移出本表（发布源注册表运行时供钉）。
        self.assertEqual(set(policy.EXACT_SOURCE_CANDIDATE_SUCCESSORS), {
            "gitleaks.yml", "whimwren-work-admission.yml",
            # Task ae9796a9: currentness gains a pinned-deb step; its job set is unchanged (exact successor).
            "whimwren-currentness-post-deploy-attestation.yml",
            # Whimwren 改名 B7 第 3 步：trivy 的 scan-start 钉住值换新版（owner 后继，前驱是 Owner 表原字节）。
            "trivy.yml",
        })
        for filename, successor in policy.EXACT_SOURCE_CANDIDATE_SUCCESSORS.items():
            text = (policy.WORKFLOW_DIR / filename).read_text(encoding="utf-8")
            debt = ({filename: policy.LEGACY_HOSTED_DEBT[filename]} if successor["kind"] == "legacy" else {})
            owner = ({filename: policy.OWNER_DECISION_HOSTED_JOBS[filename]} if successor["kind"] == "owner" else {})
            long_term = ({filename: policy.LONG_TERM_HOSTED_JOBS[filename]} if filename in policy.LONG_TERM_HOSTED_JOBS else {})
            self.assert_pass(policy.evaluate_workflows({filename: text}, debt, owner, {}, {}, long_term, {}))
            # Full workflow identity and exact previous-map identity are both
            # mandatory. A candidate hash is never a generic hosted permit.
            changed = text.replace("    runs-on: ubuntu", "    timeout-minutes: 360\n    runs-on: ubuntu", 1)
            self.assertNotEqual(changed, text)
            self.assertEqual(policy.evaluate_workflows({filename: changed}, debt, owner, {}, {}, {}, {})["status"], "FAIL")
            changed = text.replace("jobs:\n", "jobs:\n  extra-paid-job:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo extra\n", 1)
            self.assertEqual(policy.evaluate_workflows({filename: changed}, debt, owner, {}, {}, {}, {})["status"], "FAIL")
            altered_debt, altered_owner = copy.deepcopy(debt), copy.deepcopy(owner)
            target = altered_debt if debt else altered_owner
            target[filename]["control_sha256"] = "a" * 64
            self.assertEqual(policy.evaluate_workflows({filename: text}, altered_debt, altered_owner, {}, {}, {}, {})["status"], "FAIL")

    def test_release_workflow_pins_come_from_the_publisher_registry(self):
        # 方案甲（PLAN-9ed84866-release-pins-20261214）：本工作流的三组硬编码钉值全部删除，校验器运行时读发布源
        # 注册表末位 source（字节一致门 + 由 source_yaml 派生的控制/作业哈希），重钉只经 clued-publisher-source-pins.mjs。
        filename = "whimwren-cloud-production-release.yml"
        self.assertNotIn(filename, policy.EXACT_SOURCE_CANDIDATE_SUCCESSORS)
        self.assertNotIn(filename, policy.LEGACY_HOSTED_DEBT)
        self.assertNotIn(filename, policy.LONG_TERM_HOSTED_JOBS)
        text = (policy.WORKFLOW_DIR / filename).read_text(encoding="utf-8")
        _, jobs, _ = policy.split_workflow(text)
        self.assertEqual(set(jobs), {"previous-interfaces", "release", "rollback"})
        self.assertEqual(policy.LONG_TERM_HOSTED_JOB_RUNNERS[(filename, "previous-interfaces")], "windows-2025")
        self.assertEqual(policy.classify_route(filename, "previous-interfaces",
                                               policy.job_fields(jobs["previous-interfaces"]))[0], "hosted")
        # 注册表与当前字节一致：放行，且 previous-interfaces/rollback 记长期托管、release 记遗留债务。
        # 单文件评估按既有惯例把其余表置空（表里的钉值对本文件都是“过期许可”）。
        self.assert_pass(policy.evaluate_workflows({filename: text}, {}, {}, {}, {}, {}, {}))
        # 文件已改、注册表未重钉：fail-closed，错误文案点名重钉命令。
        changed = text + "# registry-pin drift\n"
        report = policy.evaluate_workflows({filename: changed})
        self.assertEqual(report["status"], "FAIL")
        self.assertTrue(any("node scripts/ci/clued-publisher-source-pins.mjs --write" in row["reason"]
                            for row in report["violations"]), report["violations"])

    def test_hosted_executors_never_carry_a_required_check_name(self):
        # Owner Decision bc6fdad1: a same-name hosted check run counts as the
        # required check even though the ruleset pins App 5368905.
        self.assertEqual(policy.REQUIRED_CHECK_NAMES, {
            "gitleaks", "trivy", "kooyumi-work-admission", "kooyumi-admission-verified",
            "kooyumi-merge-slot", "contract-placement",
            # Whimwren rename B7: a hosted job may not carry the coming names either.
            "whimwren-work-admission", "whimwren-admission-verified", "whimwren-merge-slot"})
        expected = {
            ("gitleaks.yml", "gitleaks-trusted-self-hosted"): {"gitleaks-hosted-executor", "gitleaks-hosted-executor-skipped"},
            ("trivy.yml", "trivy-trusted-self-hosted"): {"trivy-hosted-executor", "trivy-hosted-executor-skipped"},
            ("contract-placement.yml", "contract-placement"): {"contract-placement-hosted-executor"},
        }
        for file, entry in policy.OWNER_DECISION_HOSTED_JOBS.items():
            _, jobs, _ = policy.split_workflow((policy.WORKFLOW_DIR / file).read_text(encoding="utf-8"))
            self.assertEqual(set(jobs), set(entry["jobs"]), file)
            for job_id, block in jobs.items():
                names = policy.job_check_names(job_id, policy.job_fields(block))
                with self.subTest(file=file, job=job_id):
                    self.assertFalse(names & policy.REQUIRED_CHECK_NAMES, names)
                    if (file, job_id) in expected:
                        self.assertTrue(expected[(file, job_id)] <= names, names)
                        fields = policy.job_fields(block)
                        expected_permissions = ["contents:", "read", "id-token:", "write"] if file == "contract-placement.yml" else [
                            "contents:", "read", "actions:", "read", "checks:", "read", "pull-requests:", "read", "id-token:", "write"]
                        self.assertEqual(fields["permissions"].split(), expected_permissions)
                        expected_step = RELAY_STEP if file == "contract-placement.yml" else HEX_RELAY_STEP
                        self.assertTrue(block.endswith(expected_step), file)
                        self.assertEqual(block.count("id-token"), 1)
                        # A PR-provided module can never shadow the stdlib of a step that holds id-token.
                        self.assertIn("python3 -I -B ", block)
                        self.assertNotRegex(block, r"python3? (?!-I -B )")
                        if file == "gitleaks.yml":
                            # The local role's input only: the trusted base checkout, a fresh history
                            # directory, the pinned config; never the PR working tree or .gitleaksignore.
                            self.assertIn("          ref: ${{ github.event.pull_request.base.sha || github.sha }}\n", block)
                            self.assertIn('--mount "type=bind,src=$scan/repo,dst=/repo,readonly,bind-propagation=rprivate"', block)
                            self.assertIn("git init --quiet --template=", block)
                            code = "\n".join(line for line in block.splitlines() if not line.lstrip().startswith("#"))
                            self.assertNotIn("$PWD", code)
                            self.assertNotIn(".gitleaksignore", code)
                            self.assertNotIn("fetch-depth", code)
                        if file == "trivy.yml":
                            self.assertIn("      - name: Refuse symlinks, submodules and other non-regular tree entries\n", block)
                            # The installed checks generation by digest; the mutable tag never downloads.
                            self.assertIn("CHECKS_DIGEST: sha256:b0e12d009b01dcc8ca2ebbc199b9caf3922491978d21c17b61c1d7f6dc75220b\n", block)
                            self.assertIn('--checks-bundle-repository "ghcr.io/aquasecurity/trivy-checks@$CHECKS_DIGEST"', block)
                            self.assertIn("grep -qziE '\\.(jar|war|ear|par)$'", block)
                            # Every scan mirrors the local role's container: offline, read-only, uid
                            # 65532, cwd /scratch, a read-only snapshot, prepared DB and checks only.
                            steps = {chunk.split("\n", 1)[0]: chunk for chunk in block.split("      - name: ")[1:]}
                            code = "\n".join(line for line in block.splitlines() if not line.lstrip().startswith("#"))
                            self.assertNotIn("$PWD", code)
                            self.assertNotIn("TRIVY_CACHE_DIR", code)
                            for scan, args in [
                                ("Vulnerabilities (HIGH/CRITICAL)", "fs --skip-db-update --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1"),
                                ("Secrets", "fs --scanners secret --exit-code 1"),
                                ("Misconfiguration (HIGH/CRITICAL)", "fs --checks-bundle-repository ghcr.io/aquasecurity/trivy-checks:2 --scanners misconfig --severity HIGH,CRITICAL --exit-code 1"),
                            ]:
                                step = " ".join(steps[scan].replace("\\\n", " ").split())
                                with self.subTest(scan=scan):
                                    for flag in ["--network=none", "--read-only", "--user=65532:65532", "--workdir=/scratch",
                                                 "dst=/repo,readonly", "dst=/scratch/db,readonly", "dst=/scratch/policy,readonly",
                                                 args + " --cache-dir /scratch --skip-check-update --skip-version-check --disable-telemetry /repo"]:
                                        self.assertIn(flag, step)
                            prepare = steps["Prepare the vulnerability DB and the pinned checks bundle"]
                            self.assertIn("for repository in ghcr.io/aquasecurity/trivy-db:2 mirror.gcr.io/aquasec/trivy-db:2; do", prepare)
                            self.assertNotIn("$GITHUB_WORKSPACE", prepare)
                    else:
                        self.assertEqual(names, {"admission-gate"})
                        self.assertNotIn("id-token", block)
                        # The hosted gate admits on App 5368905's own admission check, bounded wait.
                        self.assertIn("          CLUED_ADMISSION_GATE_SOURCE: independent-ci-native-work-admission\n", block)
                        self.assertIn('          CLUED_ADMISSION_GATE_WAIT_SECONDS: "600"\n', block)
                        self.assertIn("    timeout-minutes: 15\n", block)
                        self.assertIn("      checks: read\n", block)
        texts = {p.name: p.read_text(encoding="utf-8") for p in policy.WORKFLOW_DIR.glob("*.yml")}
        # Every branch of a dynamic name counts, and so does a job ID without a name.
        for file, old, new in [
            ("gitleaks.yml", "'gitleaks-hosted-executor' ||", "'gitleaks' ||"),
            ("trivy.yml", "|| 'trivy-hosted-executor-skipped' }}", "|| 'trivy' }}"),
            ("contract-placement.yml", "    name: contract-placement-hosted-executor\n", "    name: contract-placement\n"),
            ("contract-placement.yml", "    name: contract-placement-hosted-executor\n", ""),
        ]:
            with self.subTest(file=file, new=new):
                changed = texts[file].replace(old, new, 1)
                self.assertNotEqual(changed, texts[file])
                _, jobs, _ = policy.split_workflow(changed)
                # Re-pinned exact bytes still refuse the hazardous name.
                pinned = copy.deepcopy(policy.OWNER_DECISION_HOSTED_JOBS)
                pinned[file]["jobs"] = {job_id: policy.source_hash(block) for job_id, block in jobs.items()}
                report = policy.evaluate_workflows({**texts, file: changed}, None, pinned)
                self.assert_rejected(report, "carries a required check name")
                self.assertEqual({row["workflow"] for row in report["violations"]}, {file})
                self.assert_rejected(policy.evaluate_workflows({**texts, file: changed}), "Owner-decision hosted job changed")

    def test_owner_decision_exception_cannot_extend_change_or_outlive_its_jobs(self):
        texts = {p.name: p.read_text(encoding="utf-8") for p in policy.WORKFLOW_DIR.glob("*.yml")}
        gitleaks = texts["gitleaks.yml"]
        # Another hosted job, even in an excepted workflow, is new hosted execution.
        self.assert_rejected(policy.evaluate_workflows({**texts, "gitleaks.yml": gitleaks + job("extra", "ubuntu-latest")}),
                             "new GitHub-hosted")
        # The exact admission-gate bytes in any other workflow are not admitted.
        _, jobs, _ = policy.split_workflow(gitleaks)
        copied = PREFIX + jobs["admission-gate"]
        report = policy.evaluate_workflows({**texts, "copied-gate.yml": copied})
        self.assert_rejected(report, "new GitHub-hosted")
        self.assertEqual({row["workflow"] for row in report["violations"]}, {"copied-gate.yml"})
        # Work, timeout, trigger and permission changes of an excepted workflow refuse.
        for changed, reason in [
            (gitleaks.replace("    timeout-minutes: 25\n", "    timeout-minutes: 60\n", 1), "Owner-decision hosted job changed"),
            (gitleaks.replace("--redact --exit-code 1", "--redact --exit-code 0"), "Owner-decision hosted job changed"),
            (gitleaks.replace("  push:\n", "  schedule:\n    - cron: '0 * * * *'\n  push:\n"), "Owner-decision hosted workflow controls changed"),
            (gitleaks.replace("permissions:\n  contents: read\n", "permissions:\n  contents: write\n", 1), "Owner-decision hosted workflow controls changed"),
            (gitleaks.replace(SCAN_START_EXECUTOR_ROUTE, SCAN_START_EXECUTOR_ROUTE.replace("ubuntu-latest", "ubuntu-24.04")), "Owner-decision hosted job changed"),
            # The relay identity: its permission, audience, condition and position are exact.
            (gitleaks.replace("      id-token: write\n", "      id-token: write\n      checks: write\n", 1), "Owner-decision hosted job changed"),
            (gitleaks.replace("      id-token: write\n", "", 1), "Owner-decision hosted job changed"),
            (gitleaks.replace("audience=clued-hosted-relay-v1", "audience=sts.amazonaws.com"), "Owner-decision hosted job changed"),
            (gitleaks.replace("      - name: Emit relay identity\n", "      - name: Emit relay identity\n        if: always()\n"), "Owner-decision hosted job changed"),
            (gitleaks.replace(HEX_RELAY_STEP, ""), "Owner-decision hosted job changed"),
            (gitleaks.replace('.encode("ascii").hex()', ''), "Owner-decision hosted job changed"),
        ]:
            with self.subTest(reason=reason, changed=changed[-300:]):
                self.assertNotEqual(changed, gitleaks)
                self.assert_rejected(policy.evaluate_workflows({**texts, "gitleaks.yml": changed}), reason)
        # A job moved back to self-hosted or removed must drop its exception.
        back = gitleaks.replace(SCAN_START_EXECUTOR_ROUTE, SCAN_START_EXECUTOR_ROUTE.replace(
            "ubuntu-latest", "[self-hosted, Linux, X64, clued, pool-general, trust-internal, cap-docker-linux]"))
        self.assertNotEqual(back, gitleaks)
        self.assert_rejected(policy.evaluate_workflows({**texts, "gitleaks.yml": back}),
                             "hosted exception must be deleted once its job leaves")
        removed = {name: text for name, text in texts.items() if name != "trivy.yml"}
        self.assert_rejected(policy.evaluate_workflows(removed), "removed Owner-decision hosted job must be deleted")

    def test_owner_decision_exception_schema_fails_closed(self):
        text = PREFIX + job(runner="ubuntu-latest")
        exact = frozen(text)
        self.assert_pass(self.evaluate({"legacy.yml": text}, owner_hosted=exact))
        for invalid in [[], {"legacy.yml": {"control_sha256": "0" * 64, "jobs": {}}},
                        {"legacy.yml": {"control_sha256": "bad", "jobs": {"check": "0" * 64}}},
                        {"legacy.yml": {**exact["legacy.yml"], "extra": True}},
                        {"*.yml": exact["legacy.yml"]}, {"legacy.yml": {**exact["legacy.yml"], "jobs": {"*": "0" * 64}}}]:
            with self.subTest(invalid=invalid):
                self.assert_rejected(self.evaluate({"legacy.yml": text}, owner_hosted=invalid), "Owner-decision")
        self.assert_rejected(self.evaluate({"legacy.yml": text}, exact, exact), "never both")

    def test_real_push_reuse_migrations_require_debt_retirement(self):
        texts = {p.name: p.read_text(encoding="utf-8")
                 for p in policy.WORKFLOW_DIR.glob("*.yml")}
        debt = copy.deepcopy(policy.LEGACY_HOSTED_DEBT)
        names = ["whimwren-g4-database.yml", "information-flow-e2e.yml"]
        for filename in names:
            _, jobs, _ = policy.split_workflow(texts[filename])
            block = jobs["push-reuse"]
            fields = policy.job_fields(block)
            kind, _ = policy.classify_route(filename, "push-reuse", fields)
            if kind == "hosted":
                migrated = block.replace("    runs-on: ubuntu-slim",
                                         "    runs-on: " + WHIMWREN_SELF_HOSTED)
                texts[filename] = texts[filename].replace(block, migrated)
                del debt[filename]["jobs"]["push-reuse"]
                if not debt[filename]["jobs"]:
                    del debt[filename]
            else:
                self.assertEqual(kind, "self-hosted")
                self.assertNotIn("push-reuse", debt.get(filename, {}).get("jobs", {}))
        self.assert_pass(policy.evaluate_workflows(texts, debt))
        for filename in names:
            _, jobs, _ = policy.split_workflow(texts[filename])
            block = jobs["push-reuse"]
            restored = block.replace("    runs-on: " + WHIMWREN_SELF_HOSTED,
                                     "    runs-on: ubuntu-slim")
            reverted = {**texts, filename: texts[filename].replace(block, restored)}
            self.assert_rejected(policy.evaluate_workflows(reverted, debt),
                                 "new GitHub-hosted")

    def test_main_empty_directory_fails_closed(self):
        with patch.object(policy, "WORKFLOW_DIR", Path(__file__).with_name("absent-workflows")):
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = policy.main()
            self.assertEqual(code, 1)
            self.assertEqual(json.loads(output.getvalue())["status"], "FAIL")


class HostedScaffoldTests(unittest.TestCase):
    """Owner Decisions 61b65d61 and 494326b5: the hosted- copies of the required checks, pinned exactly."""

    def real(self):
        return {p.name: p.read_text(encoding="utf-8") for p in policy.WORKFLOW_DIR.glob("*.yml")}

    def test_real_scaffold_is_exact_and_hosted_named(self):
        texts = self.real()
        report = policy.evaluate_workflows(texts)
        self.assertEqual(report["status"], "PASS", report["violations"])
        # Task 7ed7aa16: the migrate-on-main plan job is the sixteenth. Block F (task 1c677eab): the scaffold workflow's nine heavy
        # suite jobs are gone, seven left. Task f44b11aa: clued-front-main-merge-hosted.yml's two jobs are deleted, five left.
        # Task 1a84f92a (PLAN-cicd-endstate-v3-20261130 §4.3): the scaffold workflow and its three light jobs are deleted, two left.
        # Task 57445713 (PLAN-57445713-3c-open §B3): migrate-on-main's release halt job (hosted-release-halt) is the third.
        self.assertEqual(report["hosted_scaffold_jobs"], 3)
        self.assertEqual(set(policy.HOSTED_SCAFFOLD_JOBS), {"whimwren-targeted-tests.yml", "whimwren-migrate-on-main.yml"})
        names = set()
        for filename in policy.HOSTED_SCAFFOLD_JOBS:
            _, jobs, _ = policy.split_workflow(texts[filename])
            for job_id, block in jobs.items():
                if job_id in policy.LOCAL_CALL_JOBS.get(filename, {}).get("jobs", {}):
                    continue  # Task 7ed7aa16: a local call runs nothing itself (LocalCallJobTests).
                self.assertEqual(policy.classify_route(filename, job_id, policy.job_fields(block))[0], "hosted", (filename, job_id))
                names |= policy.job_check_names(job_id, policy.job_fields(block))
        self.assertEqual(names, {"hosted-targeted-tests", "hosted-migrate-plan", "hosted-release-halt"})
        self.assertFalse(names & policy.REQUIRED_CHECK_NAMES)

    def test_targeted_tests_have_no_self_hosted_route(self):
        # Task 0365176c review: the runner hook admits any workflow_dispatch on main, so a self-hosted targeted job would
        # run any commit on a node without admission (framework V7). It comes back with its own admission (plan steps 8, 9).
        self.assertEqual(set(policy.EXISTING_SELF_HOSTED_MATRIX_ROUTES),
                         {"whimwren-ci-runner-heartbeat.yml/windows-route", "whimwren-ci-runner-heartbeat.yml/linux-route"})
        _, jobs, _ = policy.split_workflow(self.real()["whimwren-targeted-tests.yml"])
        self.assertEqual(set(jobs), {"hosted"})

    def test_changed_renamed_moved_or_removed_scaffold_fails(self):
        texts = self.real()
        text = texts["whimwren-targeted-tests.yml"]
        cases = {
            "hosted scaffold job changed": text.replace("    timeout-minutes: 90\n", "    timeout-minutes: 91\n", 1),
            "hosted scaffold workflow controls changed": text.replace("  contents: read\n\njobs:", "  contents: write\n\njobs:", 1),
            "check name only": text.replace("    name: hosted-targeted-tests\n", "    name: targeted-tests\n", 1),
            "must be deleted once its job leaves": text.replace("    runs-on: windows-2025\n", "    runs-on: " + SELF_HOSTED + "\n", 1),
            "new GitHub-hosted execution is prohibited": text + job("extra", "ubuntu-24.04"),
        }
        for reason, changed in cases.items():
            with self.subTest(reason=reason):
                self.assertNotEqual(changed, text)
                report = policy.evaluate_workflows({**texts, "whimwren-targeted-tests.yml": changed})
                self.assertEqual(report["status"], "FAIL")
                self.assertTrue(any(reason in row["reason"] for row in report["violations"]), report["violations"])
        removed = {name: body for name, body in texts.items() if name != "whimwren-targeted-tests.yml"}
        report = policy.evaluate_workflows(removed)
        self.assertTrue(any("removed hosted scaffold job must be deleted" in row["reason"] for row in report["violations"]))

    def test_scaffold_table_schema_fails_closed(self):
        text = PREFIX + job("check", "ubuntu-24.04").replace("  check:\n", "  check:\n    name: hosted-check\n", 1)
        exact = frozen(text)
        self.assertEqual(policy.evaluate_workflows({"legacy.yml": text}, {}, {}, exact, {}, {}, {})["status"], "PASS")
        for invalid in [[], {"legacy.yml": {"control_sha256": "0" * 64, "jobs": {}}},
                        {"legacy.yml": {**exact["legacy.yml"], "extra": True}}]:
            with self.subTest(invalid=invalid):
                report = policy.evaluate_workflows({"legacy.yml": text}, {}, {}, invalid, {}, {}, {})
                self.assertTrue(any("hosted scaffold" in row["reason"] for row in report["violations"]), report)
        self.assertTrue(any("never both" in row["reason"]
                            for row in policy.evaluate_workflows({"legacy.yml": text}, {}, exact, exact, {}, {}, {})["violations"]))
        unnamed = PREFIX + job("check", "ubuntu-24.04")
        report = policy.evaluate_workflows({"legacy.yml": unnamed}, {}, {}, frozen(unnamed), {}, {}, {})
        self.assertTrue(any("check name only" in row["reason"] for row in report["violations"]), report)
        # Block F (task 1c677eab): no real scaffold job carries a format() name any more; the expression branch is pinned here.
        shard = PREFIX + job("check", "ubuntu-24.04").replace(
            "  check:\n", "  check:\n    name: ${{ format('hosted-check-shard-{0}', matrix.shard) }}\n", 1)
        self.assertEqual(policy.evaluate_workflows({"legacy.yml": shard}, {}, {}, frozen(shard), {}, {}, {})["status"], "PASS")
        bare = shard.replace("format('hosted-check-shard-{0}'", "format('check-shard-{0}'", 1)
        report = policy.evaluate_workflows({"legacy.yml": bare}, {}, {}, frozen(bare), {}, {}, {})
        self.assertTrue(any("hosted- check name only" in row["reason"] for row in report["violations"]), report)


class LongTermHostedTests(unittest.TestCase):
    """Owner Decision 3ba39ac0 (PLAN-cicd-endstate-v3 §1.2, §3): the train tick stays on a hosted ubuntu-slim for good; it is
    pinned exactly like the other hosted tables, is not scaffold and is not one of the six 325717a6 executors."""

    FILE = "whimwren-train-hosted.yml"

    def real(self):
        return {p.name: p.read_text(encoding="utf-8") for p in policy.WORKFLOW_DIR.glob("*.yml")}

    def test_real_train_tick_passes_as_the_one_long_term_hosted_job(self):
        report = policy.evaluate_workflows(self.real())
        self.assertEqual(report["status"], "PASS", report["violations"])
        self.assertEqual(policy.LONG_TERM_HOSTED_SOURCE, "3ba39ac0")
        # 戊′: and the boarding gate's three light checks, on the docker-capable hosted label. E1 (PLAN-pr-to-merge-latency-
        # 20261202 §2): and the daily clued-vuln-scan registration of main's known dependency vulnerabilities. K7b (§2 A1):
        # and the affected tests' four boarding jobs, their Windows group pinned to windows-2025.
        # 方案甲（PLAN-9ed84866-release-pins-20261214）：whimwren-cloud-production-release.yml 的两个长期托管作业不再登记在
        # 本表，改由发布源注册表末位 source 在运行时派生（其 runner 结构仍在 LONG_TERM_HOSTED_JOB_RUNNERS）。
        self.assertEqual({(file, job) for file, entry in policy.LONG_TERM_HOSTED_JOBS.items() for job in entry["jobs"]},
                         {(self.FILE, "tick"), ("whimwren-boarding.yml", "gitleaks"), ("whimwren-boarding.yml", "trivy"),
                          ("whimwren-boarding.yml", "contract-placement"), ("whimwren-boarding.yml", "affected-plan"),
                          ("whimwren-boarding.yml", "affected-part"), ("whimwren-boarding.yml", "affected-part-windows"),
                          ("whimwren-boarding.yml", "affected-tests"), ("whimwren-vuln-scan.yml", "scan"),
                          # Task 6794b63f: the recovery after a cut-off release, on the release job's hosted image.
                          ("whimwren-cloud-release-recover.yml", "decide"), ("whimwren-cloud-release-recover.yml", "recover"),
                          ("whimwren-cloud-release-recover.yml", "halt"),
                          # Task 51776de0: the fleet publish called workflow.
                          ("whimwren-fleet-publish.yml", "plan"), ("whimwren-fleet-publish.yml", "previous-interfaces"),
                          ("whimwren-fleet-publish.yml", "fleet-publish")})
        # 报告计数含发布工作流由注册表派生的两个长期托管作业（表里 15 + 派生 2；任务 f6c8dcd7 删 revoke，22→21；B4-2 删抄值 4 个，21→17；任务 489152fa 加一次性 bootstrap 1 个，17→18；B5 收尾删 bootstrap，18→17）。
        self.assertEqual(report["long_term_hosted_jobs"], 17)
        self.assertEqual(policy.LONG_TERM_HOSTED_RUNNERS,
                         {"whimwren-boarding.yml": "ubuntu-24.04", "whimwren-vuln-scan.yml": "ubuntu-24.04",
                          "whimwren-cloud-release-recover.yml": "ubuntu-24.04", "whimwren-fleet-publish.yml": "ubuntu-24.04"})
        self.assertEqual(policy.LONG_TERM_HOSTED_JOB_RUNNERS,
                         {("whimwren-boarding.yml", "affected-part-windows"): "windows-2025",
                          ("whimwren-cloud-production-release.yml", "previous-interfaces"): "windows-2025",
                          ("whimwren-cloud-production-release.yml", "rollback"): "ubuntu-24.04",
                          ("whimwren-fleet-publish.yml", "previous-interfaces"): "windows-2025"})
        self.assertEqual({(row["job"], row["runs_on"], row["legacy_migration_debt"], row["long_term_hosted"])
                          for row in next(w for w in report["workflows"]
                                          if w["workflow"] == "whimwren-cloud-production-release.yml")["jobs"]},
                         {("previous-interfaces", "windows-2025", False, True), ("release", "ubuntu-24.04", True, False),
                          ("rollback", "ubuntu-24.04", False, True)})
        self.assertEqual({(row["job"], row["runs_on"], row["long_term_hosted"])
                          for row in next(w for w in report["workflows"] if w["workflow"] == "whimwren-boarding.yml")["jobs"]},
                         {("gitleaks", "ubuntu-24.04", True), ("trivy", "ubuntu-24.04", True),
                          ("contract-placement", "ubuntu-24.04", True), ("affected-plan", "ubuntu-24.04", True),
                          ("affected-part", "ubuntu-24.04", True), ("affected-part-windows", "windows-2025", True),
                          ("affected-tests", "ubuntu-24.04", True)})
        for row in next(w for w in report["workflows"] if w["workflow"] == "whimwren-vuln-scan.yml")["jobs"]:
            self.assertEqual((row["runs_on"], row["long_term_hosted"]), ("ubuntu-24.04", True), row)
        self.assertNotIn(self.FILE, policy.OWNER_DECISION_HOSTED_JOBS)
        self.assertNotIn(self.FILE, policy.HOSTED_SCAFFOLD_JOBS)
        tick = next(row for workflow in report["workflows"] if workflow["workflow"] == self.FILE for row in workflow["jobs"])
        self.assertEqual((tick["job"], tick["runs_on"], tick["long_term_hosted"]), ("tick", "ubuntu-slim", True))

    def test_long_term_pins_follow_the_workflow_bytes(self):
        # The pins name the exact reviewed bytes of every long-term hosted workflow (controls and each job); compared here
        # so a mismatch names both values instead of only "job changed".
        mismatches = []
        for file, entry in policy.LONG_TERM_HOSTED_JOBS.items():
            text = (policy.WORKFLOW_DIR / file).read_text(encoding="utf-8")
            control, jobs, _ = policy.split_workflow(text)
            if entry["control_sha256"] != policy.source_hash(control):
                mismatches.append(f"{file} controls: pinned {entry['control_sha256']} actual {policy.source_hash(control)}")
            # Task 976a131c PR-2: a file's other jobs may be legacy debt (the production release job); together the two
            # tables name every job, and no job is in both.
            debt = set(policy.LEGACY_HOSTED_DEBT.get(file, {}).get("jobs", {}))
            successor = policy.EXACT_SOURCE_CANDIDATE_SUCCESSORS.get(file)
            if successor and successor["kind"] == "legacy":
                debt = set(successor["successor"]["jobs"])
            if set(entry["jobs"]) | debt != set(jobs) or set(entry["jobs"]) & debt:
                mismatches.append(f"{file}: pinned jobs {sorted(entry['jobs'])} + debt {sorted(debt)} actual {sorted(jobs)}")
            for job_id, digest in entry["jobs"].items():
                if job_id in jobs and digest != policy.source_hash(jobs[job_id]):
                    mismatches.append(f"{file} {job_id}: pinned {digest} actual {policy.source_hash(jobs[job_id])}")
        self.assertEqual(mismatches, [], "\n" + "\n".join(mismatches))

    def test_tick_on_another_hosted_label_fails(self):
        texts = self.real()
        for label in ["ubuntu-latest", "ubuntu-24.04", "windows-2025"]:
            with self.subTest(label=label):
                changed = texts[self.FILE].replace("    runs-on: ubuntu-slim\n", "    runs-on: " + label + "\n", 1)
                self.assertNotEqual(changed, texts[self.FILE])
                report = policy.evaluate_workflows({**texts, self.FILE: changed})
                self.assertEqual(report["status"], "FAIL")
                reasons = [row["reason"] for row in report["violations"] if row["workflow"] == self.FILE]
                self.assertTrue(any("must run on ubuntu-slim" in reason for reason in reasons), reasons)
                self.assertTrue(any("long-term hosted job changed" in reason for reason in reasons), reasons)

    def test_boarding_affected_jobs_are_pinned_to_their_runners(self):
        # K7b (PLAN-pr-to-merge-latency-20261202 §2 A1): the affected tests' Windows group is pinned to windows-2025
        # (LONG_TERM_HOSTED_JOB_RUNNERS) and every other affected boarding job to the file's hosted label; swapping
        # either label is rejected with the pinned runner named.
        texts = self.real()
        text = texts["whimwren-boarding.yml"]
        windows = text.replace("    runs-on: windows-2025\n", "    runs-on: ubuntu-24.04\n", 1)
        self.assertNotEqual(windows, text)
        report = policy.evaluate_workflows({**texts, "whimwren-boarding.yml": windows})
        self.assertEqual(report["status"], "FAIL")
        reasons = [row["reason"] for row in report["violations"] if row.get("job") == "affected-part-windows"]
        self.assertTrue(any("long-term hosted job must run on windows-2025" in reason for reason in reasons), reasons)
        for job_id in ["affected-plan", "affected-part", "affected-tests"]:
            with self.subTest(job=job_id):
                at = text.index("  " + job_id + ":\n")
                run_at = text.index("    runs-on: ubuntu-24.04\n", at)
                changed = (text[:run_at] + "    runs-on: windows-2025\n"
                           + text[run_at + len("    runs-on: ubuntu-24.04\n"):])
                self.assertNotEqual(changed, text)
                report = policy.evaluate_workflows({**texts, "whimwren-boarding.yml": changed})
                self.assertEqual(report["status"], "FAIL")
                reasons = [row["reason"] for row in report["violations"] if row.get("job") == job_id]
                self.assertTrue(any("long-term hosted job must run on ubuntu-24.04" in reason for reason in reasons), reasons)

    def test_an_unregistered_hosted_job_or_changed_controls_fail(self):
        texts = self.real()
        text = texts[self.FILE]
        extra = policy.evaluate_workflows({**texts, self.FILE: text + job("extra", "ubuntu-slim")})
        self.assertEqual(extra["status"], "FAIL")
        self.assertIn({"workflow": self.FILE, "job": "extra",
                       "reason": "new GitHub-hosted execution is prohibited; use literal self-hosted routing"}, extra["violations"])
        controls = text.replace("  actions: write\n", "  actions: read\n", 1)
        self.assertNotEqual(controls, text)
        report = policy.evaluate_workflows({**texts, self.FILE: controls})
        self.assertTrue(any("long-term hosted workflow controls changed" in row["reason"] for row in report["violations"]), report)
        removed = {name: body for name, body in texts.items() if name != self.FILE}
        report = policy.evaluate_workflows(removed)
        self.assertTrue(any("removed long-term hosted job must be deleted" in row["reason"] for row in report["violations"]), report)

    def test_long_term_table_schema_fails_closed(self):
        text = PREFIX + job("check", "ubuntu-slim")
        exact = frozen(text)
        self.assertEqual(policy.evaluate_workflows({"legacy.yml": text}, {}, {}, {}, {}, exact, {})["status"], "PASS")
        for invalid in [[], {"legacy.yml": {"control_sha256": "0" * 64, "jobs": {}}},
                        {"legacy.yml": {**exact["legacy.yml"], "extra": True}}]:
            with self.subTest(invalid=invalid):
                report = policy.evaluate_workflows({"legacy.yml": text}, {}, {}, {}, {}, invalid, {})
                self.assertTrue(any("long-term hosted" in row["reason"] for row in report["violations"]), report)
        for owner, scaffold in [(exact, {}), ({}, exact)]:
            report = policy.evaluate_workflows({"legacy.yml": text}, {}, owner, scaffold, {}, exact, {})
            self.assertTrue(any("never both" in row["reason"] for row in report["violations"]), report)


class Native617MigrationTests(unittest.TestCase):
    def test_three_primary_routes_leave_no_hosted_debt_permit(self):
        workflows = {
            "whimwren-native617-admission-dispatch.yml": "admit",
            "whimwren-handover-external-qualification.yml": "qualify",
            "whimwren-handover-disposable-idle.yml": "disposable-idle",
        }
        for filename, primary in workflows.items():
            self.assertNotIn(filename, policy.LEGACY_HOSTED_DEBT)
            text = (policy.WORKFLOW_DIR / filename).read_text(encoding="utf-8")
            report = policy.evaluate_workflows({filename: text}, baseline={}, owner_hosted={}, scaffold={},
                                                shared_groups={}, long_term={}, local_calls={})
            self.assertEqual(report["status"], "PASS", report)
            self.assertIn("handover-native-", text)
            self.assertIn("node scripts/ci/clued-handover-native-entry.mjs --check", text)
            # Restoring the original hosted primary is prohibited after migration.
            route = ("[self-hosted, Linux, X64, whimwren, trust-internal, "
                     + ("handover-native-control-once" if primary == "admit"
                        else "handover-native-task617-once") + "]")
            restored = text.replace("runs-on: " + route, "runs-on: ubuntu-24.04")
            self.assertNotEqual(restored, text)
            self.assertEqual(policy.evaluate_workflows({filename: restored}, baseline={},
                                                      owner_hosted={}, scaffold={}, shared_groups={}, long_term={},
                                                      local_calls={})["status"], "FAIL")


class SharedConcurrencyGroupTests(unittest.TestCase):
    """Task 2fb32dc7: a literal concurrency group belongs to one workflow file. Two files sharing one hold each other back (the
    self-hosted front merge's no-op held the hosted copy for 17 minutes); the only exemption is an exact row of the table."""

    TRIO = ("a.yml", "b.yml", "c.yml")
    ROW = {"fixture": {"workflows": ("a.yml", "b.yml", "c.yml"), "note": "n"}}

    def trio(self):
        return {name: PREFIX + job() for name in self.TRIO}

    def evaluate(self, texts, shared):
        return policy.evaluate_workflows(texts, {}, {}, {}, shared, {}, {})

    def real(self):
        return {p.name: p.read_text(encoding="utf-8") for p in policy.WORKFLOW_DIR.glob("*.yml")}

    def shared(self, report):
        return [row for row in report["violations"] if "concurrency group" in row["reason"]]

    def assert_shared(self, report, reason):
        self.assertEqual(report["status"], "FAIL")
        self.assertTrue(any(reason in row["reason"] for row in self.shared(report)), report["violations"])

    def test_real_tree_shares_no_literal_group(self):
        # Task f44b11aa: the merge executor and slot report are deleted; the reconcile alone holds clued-merge-executor.
        self.assertEqual(policy.SHARED_CONCURRENCY_GROUPS, {})
        report = policy.evaluate_workflows(self.real())
        self.assertEqual(self.shared(report), [])
        self.assertEqual(report["status"], "PASS", report["violations"])

    def test_two_files_sharing_a_literal_group_fail_naming_both(self):
        job_level = PREFIX.replace("concurrency:\n  group: fixture\n  cancel-in-progress: true\n", "").replace(
            "  pull_request:\n", "  push:\n") + job().replace(
            "    timeout-minutes: 3\n", "    timeout-minutes: 3\n    concurrency:\n      group: fixture\n      cancel-in-progress: false\n", 1)
        for first, second in [(PREFIX + job(), PREFIX + job()), (PREFIX + job(), job_level), (job_level, job_level)]:
            with self.subTest(first=first, second=second):
                report = policy.evaluate_workflows({"a.yml": first, "b.yml": second}, {}, {}, {}, {}, {}, {})
                self.assert_shared(report, "'fixture'")
                self.assertEqual({row["workflow"] for row in self.shared(report)}, {"a.yml", "b.yml"})
                self.assertTrue(all("a.yml, b.yml" in row["reason"] for row in self.shared(report)), report["violations"])
        # A group scoped by the workflow, or the same group twice in one file, is not shared between files.
        scoped = PREFIX.replace("  group: fixture\n", "  group: ${{ github.workflow }}-${{ github.ref }}\n")
        self.assertEqual(policy.evaluate_workflows({"a.yml": scoped + job(), "b.yml": scoped + job()}, {}, {}, {}, {}, {}, {})["status"], "PASS")
        twice = PREFIX + job("one") + job("two").replace(
            "    timeout-minutes: 3\n", "    timeout-minutes: 3\n    concurrency:\n      group: fixture\n      cancel-in-progress: false\n", 1)
        self.assertEqual(policy.evaluate_workflows({"a.yml": twice}, {}, {}, {}, {}, {}, {})["status"], "PASS")
        ambiguous = PREFIX.replace("  group: fixture\n", "  group: >-\n    fixture\n")
        self.assert_shared(policy.evaluate_workflows({"a.yml": ambiguous + job()}, {}, {}, {}, {}, {}, {}), "ambiguous concurrency group")

    def test_group_names_differing_only_in_case_are_one_group(self):
        # GitHub compares concurrency group names case-insensitively.
        upper = PREFIX.replace("  group: fixture\n", "  group: FIXTURE\n") + job()
        report = policy.evaluate_workflows({"a.yml": PREFIX + job(), "b.yml": upper}, {}, {}, {}, {}, {}, {})
        self.assert_shared(report, "'fixture' is shared by a.yml, b.yml")
        self.assertEqual({row["workflow"] for row in self.shared(report)}, {"a.yml", "b.yml"})
        # The exemption compares the same way: a fourth file in another case is one more, a row in another case still holds.
        texts = self.trio()
        self.assertEqual(self.evaluate(texts, self.ROW)["status"], "PASS")
        fourth = PREFIX.replace("  group: fixture\n", "  group: FIXTURE\n") + job()
        self.assert_shared(self.evaluate({**texts, "d.yml": fourth}, self.ROW), "shared concurrency group exemption 'fixture'")
        self.assertEqual(self.shared(self.evaluate(texts, {"FIXTURE": self.ROW["fixture"]})), [])

    def test_a_new_pair_on_the_real_tree_fails(self):
        texts = self.real()
        copied = PREFIX.replace("  group: fixture\n", "  group: whimwren-release-tags\n") + job()
        report = policy.evaluate_workflows({**texts, "copied.yml": copied})
        self.assert_shared(report, "'whimwren-release-tags'")
        self.assertEqual({row["workflow"] for row in self.shared(report)}, {"whimwren-release-tags.yml", "copied.yml"})

    def test_the_exemption_is_an_exact_set_one_more_one_fewer_or_another_name_fails(self):
        texts = self.trio()
        fourth = PREFIX + job()
        renamed = PREFIX.replace("  group: fixture\n", "  group: fixture-2\n") + job()
        fewer = {name: body for name, body in texts.items() if name != "c.yml"}
        for case, changed in {"one more": {**texts, "d.yml": fourth}, "one fewer": fewer,
                              "one renamed out": {**texts, "c.yml": renamed}}.items():
            with self.subTest(case=case):
                self.assert_shared(self.evaluate(changed, self.ROW), "shared concurrency group exemption 'fixture'")
        # A row whose group name does not match: the row is stale and the three files are an unexempted share.
        report = self.evaluate(texts, {"fixtures": self.ROW["fixture"]})
        self.assert_shared(report, "shared concurrency group exemption 'fixtures'")
        self.assert_shared(report, "'fixture' is shared by")
        # Without the row the three files fail by name.
        report = self.evaluate(texts, {})
        self.assertEqual({r["workflow"] for r in self.shared(report)}, set(self.TRIO))

    def test_exemption_table_schema_fails_closed(self):
        text = PREFIX + job()
        for invalid in [[], {"": {"workflows": ("a.yml", "b.yml"), "note": "n"}},
                        {"g": {"workflows": ("a.yml",), "note": "n"}},
                        {"g": {"workflows": ("a.yml", "a.yml"), "note": "n"}},
                        {"g": {"workflows": ("a.yml", "b/c.yml"), "note": "n"}},
                        {"g": {"workflows": ("a.yml", "b.yml"), "note": ""}},
                        {"g": {"workflows": ("a.yml", "b.yml"), "note": "n", "extra": True}},
                        {"${{ github.workflow }}": {"workflows": ("a.yml", "b.yml"), "note": "n"}},
                        {"g": {"workflows": ("a.yml", "b.yml"), "note": "n"},
                         "G": {"workflows": ("c.yml", "d.yml"), "note": "n"}}]:
            with self.subTest(invalid=invalid):
                report = policy.evaluate_workflows({"a.yml": text}, {}, {}, {}, invalid, {}, {})
                self.assert_shared(report, "invalid shared concurrency group exemption")



# Task 7ed7aa16 (PLAN-migrate-on-merge-20261201 §1.1): a job that calls a workflow of this repository runs nothing of its
# own; what runs is the called workflow's jobs, routed and pinned in that file. Such a call is admitted only as an exact
# row of LOCAL_CALL_JOBS (whole workflow controls, the job block and its local target), and a stale row fails.
CALLER = """name: caller
on:
  push:
    branches: [main]
permissions: {}
concurrency:
  group: caller
  cancel-in-progress: false
jobs:
  migrate:
    uses: ./.github/workflows/called.yml
    with:
      mode: migrate
    permissions:
      contents: read
"""
CALLED = PREFIX.replace("name: fixture", "name: called") + job()


def local_call(text=CALLER, name="caller.yml", target="./.github/workflows/called.yml"):
    control, jobs, _ = policy.split_workflow(text)
    return {name: {"control_sha256": policy.source_hash(control),
                   "jobs": {"migrate": policy.source_hash(jobs["migrate"])}, "calls": {"migrate": target}}}


class LocalCallJobTests(unittest.TestCase):
    def evaluate(self, texts, local_calls):
        return policy.evaluate_workflows(texts, {}, {}, {}, {}, {}, local_calls)

    def assert_rejected(self, report, reason):
        self.assertEqual(report["status"], "FAIL")
        self.assertTrue(any(reason in row["reason"] for row in report["violations"]), report["violations"])

    def test_an_exact_local_call_passes_and_runs_nothing_of_its_own(self):
        report = self.evaluate({"caller.yml": CALLER, "called.yml": CALLED}, local_call())
        self.assertEqual(report["violations"], [])
        caller = next(row for row in report["workflows"] if row["workflow"] == "caller.yml")
        self.assertEqual([(row["job"], row["kind"], row["local_call"]) for row in caller["jobs"]], [("migrate", "local-call", True)])
        self.assertFalse(caller["hosted"])
        self.assertFalse(caller["self_hosted"])

    def test_an_unregistered_or_changed_call_fails(self):
        texts = {"caller.yml": CALLER, "called.yml": CALLED}
        self.assert_rejected(self.evaluate(texts, {}), "reusable")
        for changed, reason in [
            (CALLER.replace("mode: migrate", "mode: deploy"), "local call job changed"),
            (CALLER.replace("    branches: [main]\n", "    branches: [main]\n  schedule:\n    - cron: '0 * * * *'\n"),
             "local call workflow controls changed"),
            (CALLER.replace("./.github/workflows/called.yml", "./.github/workflows/other.yml"), "local call job changed"),
        ]:
            with self.subTest(reason=reason):
                self.assert_rejected(self.evaluate({**texts, "caller.yml": changed}, local_call()), reason)
        # The registered target must be the job's own, a workflow file of this repository that exists here.
        self.assert_rejected(self.evaluate(texts, local_call(target="./.github/workflows/other.yml")), "local call target")
        self.assert_rejected(self.evaluate({"caller.yml": CALLER}, local_call()), "local call target")
        remote = CALLER.replace("./.github/workflows/called.yml", "octo/repo/.github/workflows/called.yml@v1")
        self.assert_rejected(self.evaluate({"caller.yml": remote, "called.yml": CALLED},
                                           local_call(remote, target="octo/repo/.github/workflows/called.yml@v1")),
                             "invalid local call")

    def test_a_stale_or_malformed_row_fails(self):
        self.assert_rejected(self.evaluate({"called.yml": CALLED}, local_call()), "removed local call job must be deleted")
        exact = local_call()
        for invalid in [[], {"caller.yml": {**exact["caller.yml"], "extra": True}},
                        {"caller.yml": {**exact["caller.yml"], "calls": {}}},
                        {"caller.yml": {**exact["caller.yml"], "calls": {"other": "./.github/workflows/called.yml"}}},
                        {"caller.yml": {**exact["caller.yml"], "jobs": {}}}]:
            with self.subTest(invalid=invalid):
                self.assert_rejected(self.evaluate({"caller.yml": CALLER, "called.yml": CALLED}, invalid), "invalid local call")

    def test_the_real_tree_registers_exactly_migrate_on_main(self):
        self.assertEqual(set(policy.LOCAL_CALL_JOBS), {"whimwren-migrate-on-main.yml"})
        # Task 57445713 (PLAN-57445713-3c-open §B3): the automatic Worker release is the second call, after migrate.
        self.assertEqual(policy.LOCAL_CALL_JOBS["whimwren-migrate-on-main.yml"]["calls"],
                         {"migrate": "./.github/workflows/whimwren-cloud-production-release.yml",
                          "release": "./.github/workflows/whimwren-cloud-production-release.yml",
                          "fleet": "./.github/workflows/whimwren-fleet-publish.yml"})
        texts = {p.name: p.read_text(encoding="utf-8") for p in policy.WORKFLOW_DIR.glob("*.yml")}
        report = policy.evaluate_workflows(texts)
        self.assertEqual(report["violations"], [])
        caller = next(row for row in report["workflows"] if row["workflow"] == "whimwren-migrate-on-main.yml")
        self.assertEqual({row["job"]: (row["kind"], row["hosted_scaffold"], row["local_call"]) for row in caller["jobs"]},
                         {"plan": ("hosted", True, False), "migrate": ("local-call", False, True),
                          "release": ("local-call", False, True), "fleet": ("local-call", False, True),
                          "halt": ("hosted", True, False)})
        # Task 51776de0: the fleet publish called workflow is registered long-term hosted, job by job.
        self.assertEqual(set(policy.LONG_TERM_HOSTED_JOBS["whimwren-fleet-publish.yml"]["jobs"]),
                         {"plan", "previous-interfaces", "fleet-publish"})
        callee = next(row for row in report["workflows"] if row["workflow"] == "whimwren-fleet-publish.yml")
        self.assertEqual({row["job"]: (row["kind"], row["long_term_hosted"]) for row in callee["jobs"]},
                         {"plan": ("hosted", True), "previous-interfaces": ("hosted", True),
                          "fleet-publish": ("hosted", True)})


class SinglePoolPlacementTests(unittest.TestCase):
    evaluate = RunnerBudgetPolicyTests.evaluate
    assert_pass = RunnerBudgetPolicyTests.assert_pass
    assert_rejected = RunnerBudgetPolicyTests.assert_rejected

    # 丁′ (Decision 3ba39ac0, PLAN-cicd-endstate-v3-20261130 1.4, 2.2): the required-test workflows' jobs take runs-on from
    # their place job only; place is pinned by its bytes; nothing else may route by expression.
    def test_single_pool_place_job_and_placed_routes(self):
        texts = {p.name: p.read_text(encoding="utf-8") for p in policy.WORKFLOW_DIR.glob("*.yml")}
        report = policy.evaluate_workflows(texts)
        self.assert_pass(report)
        self.assertEqual(report["single_pool_source"], "3ba39ac0")
        kinds = {(workflow["workflow"], row["job"]): row["kind"] for workflow in report["workflows"] for row in workflow["jobs"]}
        # 提交 C (PLAN-s6v3-ding-followup-20261130 第 2 条③): place itself routes by repository visibility and ref only:
        # public or clued-train/staging-hosted (Whimwren rename B7-1c-a: whimwren-train/staging-hosted too) -> the hosted
        # slim machine, otherwise the node Linux pool.
        place_route = ("    runs-on: ${{ (github.event.repository.visibility == 'public' || github.ref == "
                       "'refs/heads/clued-train/staging-hosted' || github.ref == "
                       "'refs/heads/whimwren-train/staging-hosted') && 'ubuntu-slim' || "
                       "fromJSON('[\"self-hosted\",\"Linux\",\"X64\",\"whimwren\",\"pool-general\",\"trust-internal\"]') }}\n")
        for file in ["whimwren-required-tests.yml", "whimwren-required-tests-windows.yml"]:
            self.assertEqual(kinds[(file, "place")], "place", file)
            self.assertIn(place_route, texts[file], file)
        # 戊′: gitleaks, trivy and contract-placement left for clued-boarding.yml (long-term hosted, on the PR head).
        self.assertEqual({job for (file, job), kind in kinds.items() if kind == "placed"},
                         {"clued-cloud-tests", "ci-suites", "migration-verify", "ci-suites-windows"})
        # 缺陷 216：四个必需名由 <job>-verdict 汇总作业产出。
        self.assertEqual({job for (file, job), kind in kinds.items() if kind == "placed-verdict"},
                         {"clued-cloud-tests-verdict", "ci-suites-verdict",
                          "migration-verify-verdict", "ci-suites-windows-verdict"})
        linux = texts["whimwren-required-tests.yml"]
        route = "    runs-on: ${{ fromJSON(needs.place.outputs.linux) }}\n"
        self.assertIn(route, linux)
        by_visibility = "place job must route by repository visibility"
        for reason, changed in [
            ("place job changed", linux.replace("    timeout-minutes: 5\n", "    timeout-minutes: 6\n", 1)),
            (by_visibility, linux.replace(place_route, "    runs-on: ubuntu-slim\n", 1)),
            (by_visibility, linux.replace(place_route, "    runs-on: " + SELF_HOSTED + "\n", 1)),
            (by_visibility, linux.replace(place_route, place_route.replace("staging-hosted", "staging"), 1)),
            ("unknown, dynamic", linux.replace(route, "    runs-on: ${{ fromJSON(needs.place.outputs.other) }}\n", 1)),
            ("removed Decision 3ba39ac0 place job", linux.replace("  place:\n", "  placer:\n", 1)),
        ]:
            self.assertNotEqual(changed, linux, reason)
            with self.subTest(reason=reason, at=changed.index("  place") if "  place:" in changed else -1):
                self.assert_rejected(policy.evaluate_workflows({**texts, "whimwren-required-tests.yml": changed}), reason)
        # 缺陷 216：汇总作业形状不对（等错作业、去掉 always()、改名）就是动态路由，被拒。
        verdict_needs = "    needs: [place, ci-suites]\n"
        verdict_if = "    if: always() && (needs.place.outputs.run == 'true' || needs.place.outputs.reuse == 'true')\n"
        for old, new in [(verdict_needs, "    needs: [place, migration-verify]\n"),
                         (verdict_if, "    if: needs.place.outputs.run == 'true'\n"),
                         ("  ci-suites-verdict:\n", "  ci-suites-summary:\n")]:
            self.assertIn(old, linux, old)
            with self.subTest(verdict=old):
                self.assert_rejected(policy.evaluate_workflows({**texts, "whimwren-required-tests.yml": linux.replace(old, new, 1)}),
                                     "unknown, dynamic")
        # A placed route without needs: place, or without place's run condition, is a dynamic route.
        for old, new in [("    needs: place\n", "    needs: [place]\n"),
                         ("    if: needs.place.outputs.run == 'true'\n", "    if: always()\n")]:
            with self.subTest(old=old):
                self.assert_rejected(policy.evaluate_workflows({**texts, "whimwren-required-tests.yml": linux.replace(old, new, 1)}),
                                     "unknown, dynamic")
        # Another workflow cannot borrow the placed route.
        borrowed = PREFIX + "  place:\n    runs-on: ubuntu-slim\n    steps:\n      - run: echo\n" + \
            "  heavy:\n    needs: place\n    if: needs.place.outputs.run == 'true'\n" + route + "    steps:\n      - run: echo\n"
        report = self.evaluate({"borrowed.yml": borrowed})
        self.assert_rejected(report, "new GitHub-hosted")
        self.assert_rejected(report, "unknown, dynamic")


class PublisherRegistryPinTests(unittest.TestCase):
    """方案甲 (PLAN-9ed84866-release-pins-20261214): the release workflow's hash pins live only in the publisher source
    registry (re-pinned by scripts/ci/clued-publisher-source-pins.mjs); the validator reads the registry's final source
    at runtime: a byte-identity gate, then control/job hashes derived from the registered source_yaml."""

    FILE = "whimwren-cloud-production-release.yml"

    def setUp(self):
        self.text = (policy.WORKFLOW_DIR / self.FILE).read_text(encoding="utf-8")
        self.registry = json.loads(policy.PUBLISHER_SOURCE_REGISTRY.read_text(encoding="utf-8"))

    def repin(self, text):
        """A registry fixture exactly as `node scripts/ci/clued-publisher-source-pins.mjs --write` would leave it."""
        source = self.registry["workflows"][".github/workflows/" + self.FILE]["sources"][-1]
        content = text.encode("utf-8")
        source["workflow_blob"] = hashlib.sha1(b"blob %d\0" % len(content) + content).hexdigest()
        source["source_sha256"] = policy.source_hash(text)
        source["source_yaml"] = text
        return self.registry

    def test_repinning_the_registry_accepts_a_changed_workflow(self):
        # The regression: the workflow's bytes change and only the registry is re-pinned; the validator must pass.
        changed = self.text + "# registry-pin regression fixture\n"
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "clued-production-publisher-sources.json"
            path.write_text(json.dumps(self.repin(changed)), encoding="utf-8")
            with patch.object(policy, "PUBLISHER_SOURCE_REGISTRY", path):
                report = policy.evaluate_workflows({self.FILE: changed}, {}, {}, {}, {}, {}, {})
        self.assertEqual(report["violations"], [], report["violations"])
        self.assertEqual(report["status"], "PASS")

    def test_missing_registry_fails_closed_with_the_repin_command(self):
        # The unreadable-registry path must refuse (never crash): a rejection row naming the re-pin command.
        path = Path(tempfile.gettempdir()) / "clued-production-publisher-sources-absent.json"
        with patch.object(policy, "PUBLISHER_SOURCE_REGISTRY", path):
            report = policy.evaluate_workflows({self.FILE: self.text}, {}, {}, {}, {}, {}, {})
        self.assertEqual(report["status"], "FAIL")
        self.assertTrue(any("node scripts/ci/clued-publisher-source-pins.mjs --write" in row["reason"]
                            for row in report["violations"]), report["violations"])

    def test_malformed_registry_fails_closed_with_the_repin_command(self):
        # Same for a registry whose bytes are not valid JSON / not the expected shape.
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "clued-production-publisher-sources.json"
            path.write_text('{"workflows": ', encoding="utf-8")
            with patch.object(policy, "PUBLISHER_SOURCE_REGISTRY", path):
                report = policy.evaluate_workflows({self.FILE: self.text}, {}, {}, {}, {}, {}, {})
        self.assertEqual(report["status"], "FAIL")
        self.assertTrue(any("node scripts/ci/clued-publisher-source-pins.mjs --write" in row["reason"]
                            for row in report["violations"]), report["violations"])

    def test_changed_workflow_with_a_stale_registry_fails_closed(self):
        # The drift guard: file changed, registry not re-pinned; the refusal names the re-pin command.
        changed = self.text + "# registry-pin drift fixture\n"
        report = policy.evaluate_workflows({self.FILE: changed}, {}, {}, {}, {}, {}, {})
        self.assertEqual(report["status"], "FAIL")
        self.assertTrue(any("node scripts/ci/clued-publisher-source-pins.mjs --write" in row["reason"]
                            for row in report["violations"]), report["violations"])


if __name__ == "__main__":
    unittest.main()
