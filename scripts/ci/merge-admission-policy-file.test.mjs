// Merge Admission v0.1: the repository's own policy file and the workflows
// that pass the state, as a pull request head has them. Run by the ci-suites
// admission-self-tests suite on every pull request head, NOT by the admission job's self-test on the
// default branch: a later, Owner-approved change to these files must not fail
// the admission of every pull request (review MAJOR-1, the deadlock of Owner
// Decision 22c20e14). The admission run itself refuses a pull request whose
// policy file would not load (policyFileFindings).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { BOARDING_DEFAULT, loadPolicy, POLICY_PATH, readPolicy, STATE_VARIABLE } from "./merge-admission-policy.mjs";
import { RECOMMENDED_POLICY_TEXT } from "./merge-admission-policy.fixtures.mjs";
import { SUITE_COMMANDS } from "./ci-required-selection.mjs";
import { ADMISSION_MODES } from "./clued-work-admission.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
// Whimwren rename B4 transition (task 3bae5056): the train reads the boarding list from the default branch, so until the pull request
// that renames clued-boarding.yml to whimwren-boarding.yml lands, the list names both files; a check passes when either file's run of
// it is green. The new file is not in the repository before that pull request lands; B4 batch 3 drops the old name.
const BOARDING_TRANSITION_FILES = Object.freeze([".github/workflows/clued-boarding.yml", ".github/workflows/whimwren-boarding.yml"]);

test("policy file: the repository's file loads, and since step 2 it is the recommended table (version 2)", () => {
  const loaded = readPolicy(ROOT);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.policy.version, 2);
  // Whimwren rename B4 transition (task 3bae5056): the file sets `boarding` (the default list's checks, each from the old and the new
  // boarding workflow file); every other field is the recommended table's.
  const { boarding, ...rest } = JSON.parse(JSON.stringify(loaded.policy));
  const { boarding: _default, ...recommended } = JSON.parse(JSON.stringify(loadPolicy(RECOMMENDED_POLICY_TEXT).policy));
  assert.deepEqual(rest, recommended);
  assert.deepEqual(boarding, BOARDING_DEFAULT.flatMap((entry) => BOARDING_TRANSITION_FILES.map((workflow) => ({ ...entry, workflow }))));
  const text = fs.readFileSync(path.join(ROOT, POLICY_PATH), "utf8");
  assert.ok(!text.startsWith("\uFEFF"), "no byte order mark");
});

test("workflows: the admission and re-verification jobs read the state variable; the self-tests are split as intended", () => {
  const read = (name) => fs.readFileSync(path.join(ROOT, ".github", "workflows", name), "utf8");
  const admission = read("clued-work-admission.yml");
  const admit = admission.slice(admission.indexOf("id: admit"), admission.indexOf("--mode required"));
  assert.ok(admit.includes(`${STATE_VARIABLE}: \${{ vars.WHIMWREN_MERGE_ADMISSION_STATE }}`));
  const post = admission.slice(admission.indexOf("- name: Post the result as the clued-admission App"), admission.indexOf("--mode app-check"));
  assert.ok(post.includes("ADMISSION_MODE: ${{ steps.admit.outputs.admission_mode }}"));
  // Step 2: a pull request that is no longer open is not judged.
  assert.match(admission, /^ {6}github\.event\.action != 'closed' &&\n {6}github\.event\.pull_request\.state == 'open' &&\n/m);
  // Step 2 (§4.2): turning auto-merge on or off re-judges the pull request.
  assert.match(admission, /^ {4}types: \[opened, synchronize, reopened, edited, ready_for_review, auto_merge_enabled, auto_merge_disabled\]$/m);
  // K4 (PLAN-pr-to-merge-latency-20261202 §2 D): the admission job self-tests
  // no more (about 61 s per admission, the same tests twice). The S
  // admission-self-tests suite (each pull request head) carries them all before
  // the code can reach the default branch, the file's own test included.
  assert.ok(!read("clued-work-admission.yml").includes("node --test"), "no self-test step before admission");
  const suite = SUITE_COMMANDS["admission-self-tests"][0].argv;
  for (const file of ["scripts/ci/clued-work-admission.test.mjs", "scripts/ci/merge-admission-policy.test.mjs",
    "scripts/ci/clued-release-door.test.mjs", "scripts/runner/clued-runner-job-started.test.mjs"])
    assert.ok(suite.includes(file), `${file} runs in the admission-self-tests suite`);
  assert.ok(suite.includes("scripts/ci/merge-admission-policy-file.test.mjs"));
});

// 癸′（PLAN-cicd-endstate-v3-20261130 §4.3；PLAN-pr-to-merge-latency-20261202 收尾）：脚手架 hosted-required 删净后的判据，
// 端到端读仓库现场：策略文件装出来的上车门清单、.github/workflows 目录、列车一拍的触发清单。修前（脚手架还在）必红。
test("癸′: the boarding list, the workflows and the train's triggers name no scaffold (hosted-required) job", () => {
  const workflows = path.join(ROOT, ".github", "workflows");
  const { policy, errors } = readPolicy(ROOT);
  assert.deepEqual(errors, []);
  // 上车门清单：每一项都指向仓库里现有的工作流文件，文件里有这个名字的作业；没有 hosted- 脚手架作业名。
  // B4 transition (task 3bae5056): one of the two boarding files is in the repository (the old one before the rename lands, the new one
  // after); every check has a source in the file that is, and an entry naming a file that is in the repository names one of its jobs.
  const present = BOARDING_TRANSITION_FILES.filter((file) => fs.existsSync(path.join(ROOT, file)));
  assert.equal(present.length, 1, `exactly one of ${BOARDING_TRANSITION_FILES.join(", ")} is in the repository`);
  for (const entry of policy.boarding) {
    assert.ok(!entry.job.startsWith("hosted-"), `boarding lists the scaffold job ${entry.job}`);
    if (!present.includes(entry.workflow)) continue;
    const names = [...fs.readFileSync(path.join(ROOT, entry.workflow), "utf8").matchAll(/^ {4}name: (.+)$/gm)].map((m) => m[1]);
    assert.ok(names.includes(entry.job), `${entry.workflow} has no job named ${entry.job}`);
  }
  for (const check of new Set(policy.boarding.map((entry) => entry.check)))
    assert.ok(policy.boarding.some((entry) => entry.check === check && present.includes(entry.workflow)), `${check} has no source in ${present[0]}`);
  assert.deepEqual([...new Set(policy.boarding.map((entry) => entry.workflow))], BOARDING_TRANSITION_FILES);
  assert.deepEqual([...new Set(policy.boarding.map((entry) => entry.check))], ["gitleaks", "trivy", "contract-placement", "affected-tests"]);
  // 脚手架工作流不在仓库里；作业名以 hosted- 开头的只剩三个，都不是脚手架、不进任何清单：合入后迁移的计划作业与
  // 自动发布的判停作业（clued-migrate-on-main.yml，发布路径；任务 57445713）与定向测试作业（clued-targeted-tests.yml，只派发）。
  assert.ok(!fs.existsSync(path.join(workflows, "hosted-required.yml")), "hosted-required.yml is deleted");
  const files = fs.readdirSync(workflows).filter((file) => /\.ya?ml$/.test(file));
  const scaffoldJobs = files.flatMap((file) => [...fs.readFileSync(path.join(workflows, file), "utf8").matchAll(/^ {4}name: (hosted-.+)$/gm)]
    .map((m) => `${file}#${m[1]}`));
  assert.deepEqual(scaffoldJobs, ["clued-migrate-on-main.yml#hosted-migrate-plan", "clued-migrate-on-main.yml#hosted-release-halt",
    "clued-targeted-tests.yml#hosted-targeted-tests"]);
  // 列车一拍的触发清单：每个名字都是现有工作流的名字，其中没有 hosted-required。
  const train = fs.readFileSync(path.join(workflows, "clued-train-hosted.yml"), "utf8");
  const listed = /^ {2}workflow_run:\n {4}workflows: \[([^\]]+)\]$/m.exec(train)[1].split(",").map((name) => name.trim());
  const workflowNames = files.map((file) => /^name: (.+)$/m.exec(fs.readFileSync(path.join(workflows, file), "utf8"))?.[1]);
  for (const name of listed) assert.ok(workflowNames.includes(name), `the train waits for ${name}, which is no workflow's name`);
  assert.deepEqual(listed, ["kooyumi-work-admission", "clued-boarding", "clued-required-tests", "clued-required-tests-windows"]);
  // 没有工作流文件还提到脚手架。
  const mentions = files.filter((file) => fs.readFileSync(path.join(workflows, file), "utf8").includes("hosted-required"));
  assert.deepEqual(mentions, []);
});

// S8 癸′-1 第二轮（任务 1a84f92a）：落地预检、影子对照、切换演练已删净，仓库里不再有它们的文件或指向。
// 常驻 src/** 里的三处注释（status.mjs、train.mjs）按计划第四节 D 不动，不在此判；27843120（脚手架规则集号）仍在 s7-rules-fixture.mjs 与规则夹具里作历史数据，归癸′-2，不在此判。
test("S8 round 2: landing precheck, shadow compare, failover drill and bypass-events are gone, with no pointer left", () => {
  const gone = [
    "work/independent-ci-resident-v1/rollout/landing-precheck.mjs",
    "work/independent-ci-resident-v1/rollout/test/landing-precheck.test.mjs",
    "scripts/ci/shadow-compare.mjs", "scripts/ci/shadow-compare.test.mjs",
    "scripts/ci/fixtures/shadow-compare",
    "scripts/ci/bypass-events.mjs",
    "work/independent-ci-resident-v1/drill/failover-drill.mjs",
    "work/independent-ci-resident-v1/drill/failover-drill-verdict.mjs",
    "work/independent-ci-resident-v1/drill/failover-drill-cut.ps1",
    "work/independent-ci-resident-v1/test/failover-drill-entry.test.mjs",
    "work/independent-ci-resident-v1/test/failover-drill-verdict.test.mjs",
    "work/independent-ci-resident-v1/test/failover-drill-cut.test.mjs",
    "work/independent-ci-resident-v1/test/failover-drill-fixtures.mjs",
    "work/independent-ci-resident-v1/test/fixtures/failover-drill-gen18-readings.json",
  ];
  assert.deepEqual(gone.filter((file) => fs.existsSync(path.join(ROOT, file))), []);
  const self = "scripts/ci/merge-admission-policy-file.test.mjs";
  const tracked = execFileSync("git", ["ls-files", "-z", "--", "scripts", "work", ".github"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\0").filter((file) => /\.(mjs|yml|json|ps1|py)$/.test(file) && file !== self && !file.startsWith("work/independent-ci-resident-v1/src/") && fs.existsSync(path.join(ROOT, file)));
  const pointer = /shadow-compare\.mjs|landing-precheck\.mjs|failover-drill|bypass-events\.mjs/;
  assert.deepEqual(tracked.filter((file) => pointer.test(fs.readFileSync(path.join(ROOT, file), "utf8"))), []);
  const seconds = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts/ci/ci-shard-seconds.json"), "utf8"));
  assert.deepEqual(Object.keys(seconds).filter((key) => /shadow-compare|landing-precheck|failover-drill|bypass-events/.test(key)), []);
});

// Task 53326f79 PR-B: the independent node's old path (the scan engine, the old admission, the old control checks) is removed
// from the repository's shared core. CI is the independent-ci-v1 directory; the closure is its source-closure.json (package identity).
const CI = "work/actions-hosted-migration/independent-ci-v1/";
const CLOSURE_JSON = CI + "src/resident-v2/source-closure.json";
const REMOVED = [
  "runtime/one-shot.mjs",
  "src/formal-work-admission-check-v1/publisher.mjs",
  "src/formal-work-admission-check-v1/startup.mjs",
  "src/full-admission.mjs",
  "src/independent-control-checks-v1/closure.mjs",
  "src/independent-control-checks-v1/consumer.mjs",
  "src/independent-control-checks-v1/publisher.mjs",
  "src/independent-control-checks-v1/queue-facts.mjs",
  "src/independent-control-checks-v1/startup.mjs",
  "src/independent-control-checks-v2/consumer.mjs",
  "src/provenance-v1/verify.mjs",
  "src/staged-check-publisher.mjs",
  "worker/formal-contract-placement-v1/adapter.mjs",
  "worker/formal-contract-placement-v1/container-entry.mjs",
  "worker/formal-fixed-role-policy-v2/integration.mjs",
  "worker/formal-fixed-role-policy-v2/policy.mjs",
  "worker/formal-gitleaks-v2/adapter.mjs",
  "worker/formal-gitleaks-v2/required-history/prepare.mjs",
  "worker/formal-gitleaks-v2/required-history/selftest-shim.mjs",
  "worker/formal-gitleaks-v3/adapter.mjs",
  "worker/formal-gitleaks-v3/required-history/prepare.mjs",
  "worker/formal-gitleaks-v3/required-history/selftest-shim.mjs",
  "worker/formal-trivy-v2/adapter.mjs",
  "worker/formal-trivy-v2/cache.mjs",
  "worker/formal-trivy-v2/docker.mjs",
  "worker/formal-trivy-v3/adapter.mjs",
  "worker/linux-formal-install-v1/README.md",
  "worker/linux-formal-install-v1/install.mjs",
  "worker/linux-formal-install-v1/manifest.json",
  "worker/linux-formal-install-v1/selftest.mjs",
  "worker/protected-controller-ports-v1/refs.mjs",
  "worker/protected-job-bridge-v2/boundary.mjs",
  "worker/protected-job-bridge-v2/formal-spool-acl.ps1",
  "worker/protected-job-bridge-v2/held-source.mjs",
  "worker/protected-job-bridge-v2/hold-source.ps1",
  "worker/protected-job-bridge-v2/linux-worker.mjs",
  "worker/protected-job-bridge-v2/mailbox.mjs",
  "worker/protected-job-bridge-v2/protocol.mjs",
  "worker/protected-job-bridge-v2/relay-public.ps1",
  "worker/protected-job-bridge-v2/relay-record.mjs",
  "worker/protected-job-bridge-v2/signed-result.mjs",
  "worker/protected-job-bridge-v2/windows-issuer.mjs",
  "worker/protected-job-bridge-v3/boundary.mjs",
  "worker/protected-job-bridge-v3/formal-spool-acl.ps1",
  "worker/protected-job-bridge-v3/held-source.mjs",
  "worker/protected-job-bridge-v3/hold-source.ps1",
  "worker/protected-job-bridge-v3/issue-job.mjs",
  "worker/protected-job-bridge-v3/linux-worker.mjs",
  "worker/protected-job-bridge-v3/mailbox.mjs",
  "worker/protected-job-bridge-v3/protocol.mjs",
  "worker/protected-job-bridge-v3/relay-public.ps1",
  "worker/protected-job-bridge-v3/relay-record.mjs",
  "worker/protected-job-bridge-v3/signed-result.mjs",
  "worker/protected-job-bridge-v3/windows-issuer.mjs",
].map((file) => CI + file);
// What the frozen Linux upgrader pins and loads (PINNED_FILE_MISSING_IN_NEW_COMMIT / LINUX_GENERATION_NOT_VERIFIED if missing).
const KEPT = [
  "worker/qualification-v2.mjs",
  "worker/protected-job-bridge-v4/linux-worker.mjs",
  "src/worker-v2.mjs",
  "src/job-v2.mjs",
  "src/proof.mjs",
  "src/queue.mjs",
].map((file) => CI + file);

test("PR-B: the removed old-path files do not exist", () => {
  assert.deepEqual(REMOVED.filter((file) => fs.existsSync(path.join(ROOT, file))), []);
});

test("PR-B: the source closure does not list the removed files", () => {
  const closure = JSON.parse(fs.readFileSync(path.join(ROOT, CLOSURE_JSON), "utf8"));
  assert.deepEqual(REMOVED.filter((file) => closure.paths.includes(file)), []);
});

test("PR-B: the admission modes no longer include node", () => {
  assert.ok(!ADMISSION_MODES.includes("node"), JSON.stringify(ADMISSION_MODES));
});

test("PR-B: the files the frozen Linux upgrader pins still exist and are still in the closure", () => {
  const closure = JSON.parse(fs.readFileSync(path.join(ROOT, CLOSURE_JSON), "utf8"));
  assert.deepEqual(KEPT.filter((file) => !fs.existsSync(path.join(ROOT, file))), []);
  assert.deepEqual(KEPT.filter((file) => !closure.paths.includes(file)), []);
});
