// Which test suites a change needs, and what each suite runs (Task 2a5fdb66;
// design in work/ci-required-tests-v1/DESIGN.md).
//
// The required checks ci-suites, whimwren-cloud-tests and migration-verify
// (.github/workflows/whimwren-required-tests.yml) always report, so they can sit
// in the main ruleset; this file decides what each one runs. The workflow
// runs it from the pull request's trusted base checkout, so a pull request
// cannot narrow its own selection, swap a suite's command line or extend the
// known-failure list (the server's quarantine list, read once at the job's start; Task 0cc090b2). The
// baseline commands run first, followed by commands the candidate adds to
// the selected suite (requiredCommands), each side's commands as it expands them; a suite only the
// candidate has runs whole (candidateSuites). The commands run the candidate's code and tests: that code is
// reviewed through the protected-path rules, not through this file. The
// candidate's own changes to the selection (this file, the workflow) select
// every suite.
//
// A pull request changing this entry or its runtime imports selects every
// suite. After its trusted run passes, each suite also runs via the candidate
// entry in a separate process (Task 04f9b91b). Both runs must pass. The hosted
// suite jobs' timeout-minutes is a hang backstop, not a speed gate.
//
//   node scripts/ci/ci-required-selection.mjs --check <ci-suites|whimwren-cloud-tests|migration-verify> [--root <checkout>]
//     reads GITHUB_EVENT_PATH and lists the pull request's files through the
//     API (GITHUB_TOKEN, pull-requests: read); a push, a listing it cannot
//     read or a listing at GitHub's 3000-file limit selects everything.
//     Writes suites=<json>, app_deps=<json> (SUITE_APP_DEPENDENCIES) and
//     run_<suite>=true|false to GITHUB_OUTPUT. Only
//     the suites declared for the host's platform (SUITE_PLATFORMS) are listed. With --root, the suites the
//     checkout's own selector adds to the check follow, by its own platform table (selectWithCandidate).
//   node scripts/ci/ci-required-selection.mjs --run-selected <check> [--root <checkout>] [--shard <i>/<n>]
//     selects as --check does, then runs every selected suite in turn and fails
//     when any of them fails: one job step, the same on Linux and on Windows
//     (the ci-suites-windows job; resident ADR 0032). With --shard, only the
//     i-th of n parts of that plan (parseShard); only in a CI job. Without it,
//     a CI job on a machine with 8 or more cores runs the plan in lanes: the
//     n parts --shard would make, at once in the one job (laneCount, runSelected). In a CI job it first reads the
//     server's quarantine list (withQuarantine; an unreadable list is empty) and writes each flaky or quarantined test
//     failure to $RUNNER_TEMP/whimwren-flaky-record (FLAKY_RECORD_DIR).
//   node scripts/ci/ci-required-selection.mjs --run <suite> [--root <checkout>] [--shard <i>/<n>]
//     runs one suite's commands (SUITE_COMMANDS) in the checkout at --root. In a CI job (on S) it reads the quarantine
//     list and writes the record as --run-selected does (jobStart). With --shard, only the i-th of n parts of that
//     suite's own plan (planSuiteShards); only in a CI job (the boarding gate's whole-suite entries, affected-plan.mjs).
//   node scripts/ci/ci-required-selection.mjs --write-shard-seconds <log> [<log>...]
//     rewrites ci-shard-seconds.json from file-seconds and whole-seconds job
//     logs: each timed key's median (whole seconds, at least 1). The table packs --shard (the staging batch's
//     shard jobs in whimwren-required-tests*.yml) and the lanes (FABLE-ci-duration-node-side-20261124, 做法 2).
//   node scripts/ci/ci-required-selection.mjs --run-prepush --root <tree> [--base <commit>]
//     runs PREPUSH_COMMANDS plus prepushDynamic's affected fast tests and change checks in <tree>: the push entry's check
//     of the tree a push would merge into main. Exit 0 all passed, 1 a command failed or a dynamic check found a red
//     (printed with "prepush 红：" lines; static commands still run), 3 one could not run and nothing was red.
//     --base is what {base} expands to (the push entry gives the remote main tip); without it a command that compares
//     with the base does not run. No suite slot, no application install (runPrepush, prepushDynamic).
//   node scripts/ci/ci-required-selection.mjs --prepush-lint [--root <tree>] [--lint-modules <node_modules>] <file>...
//     lints ONLY the listed changed cloud files with the app's eslint (temporarily junction/symlink linking a donor
//     node_modules when <tree> has none, removing only the link afterwards), so eslint prints file:line errors.
// The suite run modes (--run, --run-selected, --run-files) wait for a machine-wide suite slot outside GitHub Actions.
import { spawn as spawnAsync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownIdentityDir, testEnv } from './test-env.mjs';
import { clockGuardEnv, recordVerdict } from './test-clock-scan.mjs';
import { canonicalCloudPath, cloudAppDir, cloudAppPath, cloudPathAliases, cloudPathIn, withCloudAliases } from './cloud-app.mjs';

// The resident layer imports Source v2, Source v2 imports scripts/ci (and
// through it scripts/runner) and the resident's node profile, the admission
// self-tests reach Source v2 through scripts/ci, and both read the gitleaks
// configuration; a change to any of them runs all of these suites
// (ci-required-selection.test.mjs checks the transitive imports of each).
const RESIDENT_AND_SOURCE = ['work/independent-ci-resident-v1/**', 'work/actions-hosted-migration/independent-ci-v1/**',
  'scripts/ci/**', 'scripts/runner/**', 'config/merge-admission-policy.json', '.gitleaks.toml'];

// The node-version naming test (resident test/node-version-vocabulary.test.mjs, task b886f783) reads these files outside the
// resident's tree: a change to one runs the resident's Node suite, which lists every file of the resident's test directory.
// The test's own scan paths are the list (ci-required-selection.test.mjs checks one file of each); the scripts/ci file and
// .github/actions/** are selected by their own patterns.
// B5-T1 过渡：应用目录下的条目新旧两个位置都列（withCloudAliases），挪动前后同样选中。
export const NAMING_SCAN_INPUTS = withCloudAliases(['.github/workflows/whimwren-cloud-production-release.yml', 'apps/whimwren-cloud/app/merge-queue/**',
  'apps/whimwren-cloud/tests/fleet-*', 'apps/whimwren-cloud/tests/fleet-*/**',
  'apps/whimwren-cloud/supabase/migrations/*fleet*', 'apps/whimwren-cloud/supabase/migrations/*merge_train*']);

// Select the registry checks for the reconcile source closure and
// the component manifest. Generated outputs also select on their generators and inputs.
// check-pinned-registries.test.mjs checks that every pinned file matches.
export const PINNED_REGISTRY_PATHS = withCloudAliases(['scripts/ci/**', 'scripts/runner/**', '.github/workflows/**', '.github/actions/ci-temporary-storage/**',
  'config/merge-admission-policy.json', 'apps/whimwren-cloud/app/supabase-public-config.ts', 'apps/whimwren-cloud/package.json',
  'apps/whimwren-cloud/package-lock.json', 'config/whimwren-components.json', 'scripts/whimwren_components.py', 'scripts/hooks/**', 'skills/**', 'integrations/**',
  'protocol/agent/agent-contract.md', 'apps/whimwren-cloud/worker/generated/**', 'apps/whimwren-cloud/scripts/generate-*.mjs',
  'apps/whimwren-cloud/app/imprints/imprint-suggestions.ts', 'apps/whimwren-cloud/supabase/migrations/*_imprint_auto_domains_v1.sql', 'scripts/build_claude_code_plugin.py', 'config/whimwren-mechanical-files.json']);

// Every file the one generated-file list names, read at run time from the
// checkout this selector belongs to (no copy of the list here).
export function generatedFilePatterns(file = fileURLToPath(new URL('../../config/whimwren-mechanical-files.json', import.meta.url))) {
  try {
    const policy = JSON.parse(readFileSync(file, 'utf8'));
    // B5-T1 过渡：云端应用下的条目在新旧两个位置都算。
    return withCloudAliases([...policy.mechanical_paths, ...(policy.marker_paths ?? [])].filter((p) => typeof p === 'string'));
  } catch { return []; }
}
// A generator, the list or a generated file changed: integrate a throwaway
// copy and fail on any written file the list does not declare.
const GENERATED_OUTPUTS = [...new Set([...PINNED_REGISTRY_PATHS, ...generatedFilePatterns()])];

// Database tests of invariants every later migration must keep, on the database every migration builds. Database
// tests run in no other required check; a verifier rewrite (20261108161615) once left every scan start refused in
// production. The scan start (both providers) end to end; one reader of whether a role row has started; the
// Integration Runtime derivation and its 250,000 fixed-seed random facts, the CI half of IntegrationRuntime v0.1.8
// §13.2 P2 (c) (the nightly 2,000,000 is whimwren-integration-runtime-nightly.yml); the database security hygiene,
// which stops its own embedded PostgreSQL servers and so runs without --test-force-exit.
export const MIGRATION_DB_TESTS = ['apps/whimwren-cloud/tests/ci-scan-start-native-db.test.mjs', 'apps/whimwren-cloud/tests/ci-scan-start-batch-key-db.test.mjs',
  'apps/whimwren-cloud/tests/fleet-delivery-release-db.test.mjs', 'apps/whimwren-cloud/tests/fleet-delivery-release-db-2.test.mjs',
  'apps/whimwren-cloud/tests/ci-node-binding-rebind-db.test.mjs', 'apps/whimwren-cloud/tests/ci-connection-self-db.test.mjs',
  'apps/whimwren-cloud/tests/binding-role-single-reader-db.test.mjs', 'apps/whimwren-cloud/tests/integration-runtime-derivation-db.test.mjs',
  'apps/whimwren-cloud/tests/db-security-hygiene-db.test.mjs',
  'apps/whimwren-cloud/tests/storage-runtime-authority-db.test.mjs',
  'apps/whimwren-cloud/tests/work-claims-pr-end-release-db.test.mjs',
  'apps/whimwren-cloud/tests/work-claims-handover-activation-db.test.mjs',
  'apps/whimwren-cloud/tests/work-claims-handover-execution-db.test.mjs',
  'apps/whimwren-cloud/tests/merge-train-rollout-db.test.mjs',
  'apps/whimwren-cloud/tests/merge-train-handover-db.test.mjs',
  'apps/whimwren-cloud/tests/merge-train-landing-db.test.mjs',
  'apps/whimwren-cloud/tests/train-executor-db.test.mjs', 'apps/whimwren-cloud/tests/train-executor-db-2.test.mjs',
  'apps/whimwren-cloud/tests/train-executor-db-3.test.mjs', 'apps/whimwren-cloud/tests/train-executor-db-4.test.mjs', 'apps/whimwren-cloud/tests/ci-flaky-quarantine-db.test.mjs',
  'apps/whimwren-cloud/tests/train-parallel-bisect-db.test.mjs', 'apps/whimwren-cloud/tests/merge-train-view-db.test.mjs',
  'apps/whimwren-cloud/tests/hosted-identity-db.test.mjs',
  'apps/whimwren-cloud/tests/fleet-version-order-db.test.mjs',
  'apps/whimwren-cloud/tests/fleet-version-gates-db.test.mjs',
  'apps/whimwren-cloud/tests/fleet-evidence-window-db.test.mjs',
  'apps/whimwren-cloud/tests/credential-prefix-db.test.mjs',
  'apps/whimwren-cloud/tests/train-capacity-retry-db.test.mjs',
  'apps/whimwren-cloud/tests/resume-read-scope-reduction-db.test.mjs'];
// The database tests whimwren-connection-authorization.yml ran (authorization, context v2, projection refresh, work
// claims, Information Flow, records, MTPE, invitations, migration chain, Resource Center authority, end-to-end
// authorization, DatasetSplit grants); nothing ran them once it was disabled
// (2026-10-17). Their tests that need no database run in whimwren-cloud-tests already. The S2c identity, lifecycle and
// verification suites and five work-claim files were red on main while nothing ran them (stale against the gateway closeout
// replay and the PR-binding plan of 20261108161615); repaired 2026-11-14 and listed here.
const AUTHORIZATION_DB_TESTS = [
  'agent-messages-db', 'all-contexts-authorization-db', 'all-contexts-authorization-locks-db', 'authorization-closeout', 'authorization-end-to-end',
  'authorization-expiry-db', 'authorization-migration-chain', 'authorization-roles-db', 'checkpoint-backlog-controls-db', 'checkpoint-idempotency-db',
  'checkpoint-replay-receipt-db', 'checkpoint-session-renewal-db', 'client-advisories-db', 'connection-authorization-db', 'connection-permission-request-db',
  'context-archive-structure-db', 'context-ownership-db', 'context-v2-terminal-restore-db', 'currentness-admission-db', 'currentness-record-fence-db', 'currentness-retained-all',
  'currentness-work-claims-db', 'dataset-split-native-grant-binding-successor-db', 'dataset-split-native-grant-correction-db',
  'dataset-split-native-grant-currentness-scope-db', 'decision-supersede-schema-guard-db', 'event-carrier-block-reasons-db',
  'event-continuity-manifest-db', 'global-scope-projection-invalidation-db', 'headless-binding-issuance-db', 'information-flow-candidate-store-db',
  'information-flow-context-db', 'information-flow-intake-transport-db', 'information-flow-invalidation-db', 'information-flow-promotion-db',
  'information-flow-token-hardening-db', 'integration-runtime-identity-db', 'integration-runtime-lifecycle-db',
  'integration-runtime-verification-db',
  'issuer-credentials-db', 'k-cont-db', 'model-domain-bootstrap-db', 'mtpe-frontier-eligibility-v2-1-db', 'mtpe-frontier-eligibility-v2-db',
  'mtpe-owner-pin-consistency-db', 'mtpe-universal-intake-db', 'now-conflict-null-project-db', 'owner-grants-db', 'owner-grants-release-door-db',
  'owner-grants-resident-upgrade-door-db', 'owner-grants-fleet-accept-door-db', 'owner-confirm-auto-approve-db', 'owner-grants-scope-db', 'owner-notify-db', 'owner-request-bundles-db', 'priority-projection-db', 'production-release-door-flow-db',
  'project-board-db', 'project-board-sections-db', 'project-invitations-db', 'project-owner-create-db',
  'project-list-authorization-db', 'projection-refresh-pipeline-db', 'record-update-field-merge-db', 'resource-center-authority-db',
  'migration-size-gate-db', 'resume-constraint-index-db', 'rules-brief-db', 'retention-ci-trace-db', 'retention-classes-db', 'retention-receipts-db', 'retention-sweep-db', 'retention-trace-7d-db', 'storage-compact-db', 'search-context-cross-scope-db', 'search-context-recall-db', 'search-context-rereview-db', 'search-text-partition-parallel-db', 'session-context-from-token-db',
  'task-board-switch-db', 'task-dependency-guard-db', 'work-claim-exemptions-db', 'work-claims-acceptance-db', 'work-claims-binding-roles-db', 'work-claims-ci-metering-db',
  'work-claims-continuation-db', 'work-claims-hardening-db', 'work-claims-main-merge-db', 'work-claims-multi-copy-db', 'work-claims-reject-receipts-db', 'work-claims-occupancy-db', 'adapter-claim-check-db', 'work-claims-owner-grants-db', 'work-claims-rate-buckets-db',
  'work-claims-resource-kinds-db', 'work-next-db', 'work-review-db', 'worker-gateway-db', 'worker-gateway-request-context-db',
  // Database tests no required suite ran until ci-required-selection.test.mjs required each to run or be exempted
  // (2026-11-19); each of these passed when listed. The exempted ones and their reasons are in ci-uncovered-tests.json.
  'approved-legacy-successor-reconcile-db', 'audit-receipt-lookup-indexes-db', 'ci-database-lint-type-fixes-db', 'ci-heartbeat-scope-db',
  'credential-table-privileges-db', 'credential-verifier-db', 'currentness-legacy-inventory', 'future-consent-authorization-db',
  'imprint-bulk-backfill-db', 'imprint-development-organization-db', 'imprint-organization-db', 'imprint-owner-scope-query-db',
  'imprint-source-history-db', 'integration-runtime-transport', 'integration-status-lookup-indexes-db', 'alt-issuer-provision',
  'legacy-audit-binding-revoke-db', 'legacy-create-carrier-reconcile-db', 'legacy-existing-retraction-reconcile-db',
  'merge-admission-clock-audit-transport-db', 'merge-admission-measurement-capabilities-db', 'merge-admission-measurement-clock-target-db',
  'merge-admission-measurement-history-db', 'merge-train-failover-db', 'model-domain-bootstrap-claim-currentness-scope-db', 'model-domain-bootstrap-names-db',
  // M2 资格签发 normalizer 修复的数据库回归（任务 7ce9db08，PR #2230）：全迁移集 + 真实 owner 请求路径上 issuer 必须提交三件工件。
  'model-m2-qualification-issue-db-repro', 'owner-auto-approve-persistent-db',
  'owner-request-answers-db', 'priority-custom-db', 'project-lifecycle-successor-v2-db', 'storage-admission-retry-db',
  'storage-conflict-isolation-db', 'storage-file-version-denial-db', 'storage-google-redirect-cutover',
  'storage-legacy-create-registration-db', 'storage-legacy-directory-recovery-db', 'storage-master-control-db',
  'storage-registration-reconcile-db', 'storage-semantic-recovery-db', 'task-goal-delivery-db', 'task-goal-delivery-production-schema-db',
  'task-owner-detail-db', 'work-claims-generated-files-db', 'work-claims-lease-pin-db',
  // 钥匙回执确认 key_unconfirmed 与 holder 主动缩短 lease（573d5dce，提案 08e0e633 第二层 1+2，20261228120000）。
  'work-claims-key-ack-shorten-db',
  // The merge queue of a served repository is joined only through the CI door (20261122140000).
  'merge-queue-ci-join-only-db',
  'merge-queue-resident-db',
  // 旧式连接与部分授权连接的读取范围（edef9c71）。
  'legacy-connection-read-scope-db',
  // Task 53326f79 PR-C: the node queue view, the takeover page and the merge queue page RPCs are dropped (20261212030000-050000).
  'pr-c-queue-view-off-db', 'pr-c-merge-queue-page-off',
  // Task 53326f79 PR-C repair: issuing a heartbeat token links it to the chosen node (20261212070000).
  'heartbeat-issue-link-db',
  // The drill test project is brought to production's applied list (FABLE-drill-test-project-sync-20261124 §1).
  'drill-test-sync-db',
  // Repository paths are exclusive until delivery: a claim with a live head authorization does not block another (20261124160000).
  'work-claims-delivered-paths-db',
  'work-claims-release-pr-open-db',
  // Script identity: a script's P-256 key registered under its anchoring connection, used through /script-identity/v1 (7a226a65).
  'script-identity-db',
  // f7d96f7b：入口拒跑，纳入必需套件。这两个数据库套件不在任何必需套件清单里，--run-files 一直抛 suite does not run，
  // 豁免表（ci-uncovered-tests.json）里记着它们的过时期望；它们测的函数仍在用，纳入 production-schema 执行，期望随本批改。
  'ci-admission-handover-db', 'owner-auto-approve-db',
  // 个人资料的读取：列表、搜索、开始会话、续期，日志与历史按当前范围判断（7d3fccaf）。
  'scope-profile-read-db',
  'scope-profile-write-db',
  // 范围显示名：数据库与页面同名，印记查询认个人资料，改名不改授权条目（7d3fccaf）。
  'scope-names-db',
  // 项目改名保留旧名、合并后目标能读到来源的记录（c713fafc、ce432482）。
  'project-merge-read-scope-db', 'project-rename-db',
  // 改名 B7：whimwren_* 表上 whimwren_ 开头的约束、索引、触发器改成 whimwren_ 开头（489152fa）。
  'whimwren-b7-constraint-index-trigger-names-db',
  // 改名 B8：独立 CI 合约名新旧都认；认领发布在切换期把另一个名字重交的同一作业拒掉（20261225020000）。
  'whimwren-b8-ci-contract-ids-dual-db',
  // 改名 B8：凭据校验值 cv1、cv2 都认，还不写 cv2（20261226003000）。
  'whimwren-b8-credential-verifier-dual-db',
  // 改名 B8：新凭据写成 cv2，代理连接用到时转成 cv2（20261226015000）。
  'whimwren-b8-credential-verifier-write-v2-db',
  'whimwren-cv1-stop-db',
  'whimwren-b8-drop-old-shells-db',
  'whimwren-b8-old-name-callers-db',
  'whimwren-b8-role-successors-db',
  // 改名：whimwren_private 里 21 个 ii_ 内部函数换新名（20261227060000）。
  'whimwren-internal-function-names-db',
  // 改名：库内函数里的旧品牌字样（锁名、令牌前缀、提示）换新名（20261227080000）。
  'whimwren-internal-strings-db',
  // 改名：删掉三个旧名数据库角色（20261231233000）。
  'whimwren-drop-old-roles-db',
  // 资料中心改名：存储函数里的保留目录和自动改放目录换成 Start-Here、Inbox（20270101060000）。
  'storage-account-binding-db', 'storage-library-names-db',
  // 改名 B8：资料中心 artifact_role 新旧值都认，权限回显请求所带的值（20261226002000）。
  'whimwren-b8-resource-role-dual-db',
  // 合并遗留修复：候选、交付元数据、旧名解析、删除标记（96b52978）。
  'project-merge-leftovers-db',
  // 过时测试修复后纳入（5ba48256、28c9d784、41bdbc17）。
  'agent-messages-switch-db', 'ci-duty-holder-db', 'ci-node-gateway-db', 'ci-scheduling-stage1-db',
  'ci-scheduling-stage1-effects-db', 'ci-scheduling-t2a2-db', 'context-ownership-independent', 'merge-train-queue-db',
  'model-domain-successor-db', 'p6-shadow-canary', 'raw-binding-fallback-db', 'resident-upgrade-auto-approve-db',
  'resident-upgrade-auto-approve-v2-db', 'search-context-text-cache-db', 'work-claims-ci-queue-assist-db', 'work-claims-pr-task-binding-db',
  'work-verify-shared-observation-db',
  // Owner 明确要求时的项目操作与一次确认的合并（96b52978）。
  'project-owner-ops-db',
].map((name) => `apps/whimwren-cloud/tests/${name}.test.mjs`);
// What those tests read besides the migrations: their shared test helpers, the worker code some of them bundle, the
// Resource Center host and policy modules, the context compiler and the vendored Information Flow and DatasetSplit
// inputs (ci-required-selection.test.mjs checks that every file a database test imports is listed here). The worker's
// own files only (worker/*): worker/generated is rewritten by every component bump, and those version strings are
// not what these tests check.
const MIGRATION_DB_TEST_INPUTS = ['apps/whimwren-cloud/tests/cluster-cleanup.mjs', 'apps/whimwren-cloud/tests/legacy-name-tokens.json', 'scripts/ci/test-clock-guard.mjs', 'scripts/ci/test-clock-imports.mjs', 'apps/whimwren-cloud/tests/fixtures/integration-runtime/**',
  // ci-scan-start-native-db imports this sub-test module directly (it runs inside that file's production-schema run).
  'apps/whimwren-cloud/tests/work-claims-pr-merged-event-db.test.mjs',
  'apps/whimwren-cloud/tests/ci-connection-renew-db.test.mjs',
  'apps/whimwren-cloud/tests/fixtures/ci-connection-self-v1.json',
  'apps/whimwren-cloud/tests/*fixture*.mjs', 'apps/whimwren-cloud/tests/*.case.mjs', 'apps/whimwren-cloud/tests/worker/**',
  'apps/whimwren-cloud/tests/worker-continuity-loader.mjs', 'apps/whimwren-cloud/tests/independent-review-db.test.mjs',
  'work/actions-hosted-migration/independent-ci-v1/src/**', 'work/independent-ci-resident-v1/src/**',
  'work/independent-ci-resident-v1/test/multi-duty-fixture.mjs', 'scripts/ci/whimwren-independent-publication-*.mjs',
  'apps/whimwren-cloud/worker/*', 'apps/whimwren-cloud/build/pdfjs-decode-guard.mjs', 'kernel/host/resource-center-*.mjs',
  'kernel/policy/resource-center-*.mjs',
  // raw-binding-fallback-db executes the rollback SQL written in this document.
  'docs/maintenance/database-security.md',
  // p6-shadow-canary imports the canary script it tests and that script's snapshot module.
  'apps/whimwren-cloud/scripts/p6-shadow-canary.mjs', 'apps/whimwren-cloud/scripts/two-level-snapshot.mjs',
  // B8-A1 已归档：minimum-context-compiler/** 只在 archive/ 位置，选中 production-schema。
  'archive/scripts/phase2-qualification/minimum-context-compiler/**',
  'development/contracts/information-flow/vendored/**',
  'development/contracts/model-program/stage-admission/DatasetSplitBootstrapPlan.db8c6063.json',
  'apps/whimwren-cloud/scripts/alt-issuer-provision.mjs', 'apps/whimwren-cloud/scripts/storage-google-redirect-cutover.mjs',
  // B6 PR-6b: issuer-credentials-db.test.mjs runs the release issuer step's SQL builders, so the step script and what it
  // imports (projection-postflight.mjs) select production-schema too.
  'apps/whimwren-cloud/scripts/issuer-provision.mjs', 'apps/whimwren-cloud/scripts/projection-postflight.mjs',
  'apps/whimwren-cloud/scripts/release-migration-compat.mjs',
  // storage-compact-db.test.mjs runs the capacity gate, which reads SQL through sql-tokens.mjs.
  'apps/whimwren-cloud/scripts/migration-size-gate.mjs', 'scripts/ci/sql-tokens.mjs',
  'scripts/ci/whimwren-independent-publication-identity.mjs', 'scripts/ci/merge-admission-clock-source.mjs',
  'scripts/ci/merge-admission-measurement-history.mjs', 'work/actions-hosted-migration/independent-ci-v1/src/job-v2.mjs',
  'work/actions-hosted-migration/independent-ci-v1/src/proof.mjs', 'work/actions-hosted-migration/independent-ci-v1/src/queue.mjs',
  'work/actions-hosted-migration/independent-ci-v1/src/merge-train-v2-contract.mjs',
  'work/independent-ci-resident-v1/test/multi-duty-fixture.mjs',
  // The fleet delivery contract assembles the universal tree, then runs both release sides and the node readers.
  ...RESIDENT_AND_SOURCE, 'config/whimwren-mechanical-files.json',
  '.github/workflows/contract-placement.yml', '.github/workflows/gitleaks.yml', '.github/workflows/trivy.yml'];

// The landing suite points to a test also registered in the migration suite.
const TRAIN_DB_INPUTS = [
  'apps/whimwren-cloud/tests/merge-train-v2-db.fixture.mjs', 'apps/whimwren-cloud/tests/ci-scheduling-stage1-fixture.mjs',
  'apps/whimwren-cloud/tests/cluster-cleanup.mjs', 'apps/whimwren-cloud/tests/pg-cluster-fixture.mjs',
  'apps/whimwren-cloud/tests/raw-binding-grants-fixture.mjs', 'apps/whimwren-cloud/tests/worker-gateway-caller-fixture.mjs',
  'apps/whimwren-cloud/worker/ci-node-gateway-v1.ts', 'apps/whimwren-cloud/worker/ci-scheduling-v1.ts',
  'apps/whimwren-cloud/supabase/migrations/**', 'scripts/ci/test-clock-guard.mjs', 'scripts/ci/test-clock-imports.mjs',
];
// suite id -> path patterns ("**" any depth, "*" within a segment).
export const SUITES = {
  'ci-suites': {
    'retrigger-counter': ['scripts/ci/retrigger-counter*', 'scripts/ci/fixtures/retrigger-counter/**'],
    'compute-panel': ['scripts/ci/self-hosted/compute_panel.py', 'tests/test_compute_panel.py', '.github/workflows/whimwren-compute-panel.yml'],
    // Node Resource Governance v1: the renderer, its sweep and installer, the declarations and the standard (whose archive numbers the resident tests hold too).
    'node-governance': ['scripts/ci/self-hosted/node-governance/**', 'scripts/ci/self-hosted/node-profiles.json', 'scripts/ci/self-hosted/validate_node_profiles.py',
      // The bootstrap scripts register runners with labels read from node-profiles.json; the validator holds that (task 2300bcd8).
      'scripts/ci/self-hosted/bootstrap-*',
      'config/node-governance-standard.json'],
    // The renewal contract is the server's file; the resident package carries it (build-package.mjs RESIDENT_EXTERNAL) and these
    // tests verify the fixed signature vector against it, so a server-side change runs them (D2c ruling B1; package.test.mjs checks it).
    'resident-node': [...RESIDENT_AND_SOURCE, 'config/node-governance-standard.json', 'apps/whimwren-cloud/worker/ci-connection-renew.contract.json', ...NAMING_SCAN_INPUTS],
    'resident-python': [...RESIDENT_AND_SOURCE, 'config/node-governance-standard.json'],
    // The reinstall tools' own tests (work/independent-ci-resident-v1/reinstall/test) pin the launcher template, read the resident's
    // windows/linux/rollout files and the Source v2 resident-v2 record code, so they run on the same paths as the resident suites.
    'reinstall-python': RESIDENT_AND_SOURCE,
    'offline-drill': RESIDENT_AND_SOURCE,
    'source-v2-node': [...RESIDENT_AND_SOURCE, ...TRAIN_DB_INPUTS,
      'apps/whimwren-cloud/tests/fixtures/ci-connection-self-v1.json', 'apps/whimwren-cloud/tests/ci-connection-self-db.test.mjs'],
    'source-v2-python': RESIDENT_AND_SOURCE,
    // The fleet node contract (task 976a131c): the package's node clients against the migrations, through the contract fixture,
    // and the replay of the latest sealed generation's contract against this tree (the release preflight's check, in a PR).
    'fleet-contract': [...RESIDENT_AND_SOURCE, ...TRAIN_DB_INPUTS, 'apps/whimwren-cloud/package-lock.json',
      'apps/whimwren-cloud/tests/fleet-node-contract-fixture.mjs', 'apps/whimwren-cloud/tests/fleet-node-contract-db.test.mjs',
      'apps/whimwren-cloud/tests/fleet-previous-contract-db.test.mjs', 'apps/whimwren-cloud/tests/pg-cluster-pgctl-db.test.mjs',
      // The Windows installer against the real maintenance RPC (2f404059): only a win32 suite runs it.
      'apps/whimwren-cloud/tests/fleet-installer-windows-db.test.mjs', 'apps/whimwren-cloud/tests/fleet-delivery-db-fixture.mjs',
      // The Windows-only cases of two files that also run on Linux (6174c09e, 7b868409): they run here as whole files, skipping nothing on win32.
      'scripts/ci/whimwren-independent-supervisor.test.mjs', 'scripts/runner/qualify-work-handover.test.mjs',
      // The daily launcher's UTF-8 stdin case (7b868409): the test runs the launcher template under pwsh, so only a win32 suite runs it; the template is its input.
      'apps/whimwren-cloud/tests/resource-center-daily-install.test.mjs', 'apps/whimwren-cloud/scripts/install-resource-center-daily-runner.mjs',
      // The connection renewal spliced end to end (5639a11b): migrations, the Worker's renewal branch, the compiled SwapBroker and the
      // install's real wait under Windows PowerShell 5.1, so only a win32 suite runs it.
      'apps/whimwren-cloud/tests/ci-connection-renew-splice.test.mjs',
      // The splice test loads these at run time (the renewal contract, the loader that bundles the Worker and the Worker's
      // database gateway it swaps): a change to one of them alone must select this suite (e6d3a6e6).
      'apps/whimwren-cloud/worker/ci-connection-renew.contract.json', 'apps/whimwren-cloud/tests/worker-continuity-loader.mjs',
      'apps/whimwren-cloud/worker/continuity.ts', 'apps/whimwren-cloud/worker/database-gateway.ts',
      // 068fad9e: the loader bundles continuity.ts (bundle:true, no externals), so the entry's whole import
      // closure is a run-time input: every Worker file (the Worker tree, the generated outputs and the contract
      // JSONs it imports), the Supabase public config the database gateway reads, the Resource Center host and
      // policy modules the Worker's storage code bundles, and the storage demand contract it imports. The kernel
      // patterns follow MIGRATION_DB_TEST_INPUTS's convention (line above); ci-required-selection.test.mjs walks
      // the closure from the entry and fails on any file these patterns do not cover.
      'apps/whimwren-cloud/worker/**', 'apps/whimwren-cloud/app/supabase-public-config.ts',
      'kernel/host/resource-center-*.mjs', 'kernel/policy/resource-center-*.mjs',
      'development/contracts/storage/StorageDemandRenewal.v0.1.json',
      // The same loader's second bundle entry, the extractor Worker's own code.
      'apps/whimwren-cloud/worker/storage-pdf-extractor-core.ts', 'apps/whimwren-cloud/build/pdfjs-decode-guard.mjs',
      'work/independent-ci-resident-v1/rollout/fleet/test/test-exchange-splice.ps1'],
    // The fleet publish chain rehearsed before merge (task e4117208): the workflow's own command line against a real bare origin, a real
    // PostgreSQL with every migration and real child processes; only gh is a shim. It runs on what the chain is made of: the package
    // tree (resident tree, scripts/ci), the three files fleet-plan.mjs TOOLS names (the publish workflow, the migrate workflow, the accept
    // script) and the migrations. ci-required-selection.test.mjs holds that every TOOLS entry and every selectTree file selects it.
    'fleet-publish-chain': [...RESIDENT_AND_SOURCE, '.github/workflows/whimwren-fleet-publish.yml', '.github/workflows/whimwren-migrate-on-main.yml',
      '.github/workflows/contract-placement.yml', '.github/workflows/gitleaks.yml', '.github/workflows/trivy.yml',
      'apps/whimwren-cloud/worker/ci-connection-renew.contract.json', 'config/whimwren-mechanical-files.json',
      'apps/whimwren-cloud/supabase/migrations/**', 'apps/whimwren-cloud/package-lock.json', 'apps/whimwren-cloud/app/supabase-public-config.ts',
      'apps/whimwren-cloud/tests/pg-cluster-fixture.mjs', 'apps/whimwren-cloud/tests/cluster-cleanup.mjs', 'apps/whimwren-cloud/tests/fleet-delivery-db-fixture.mjs'],
    'components': ['scripts/whimwren_components.py', 'scripts/hooks/**', 'skills/**', 'integrations/**',
      'config/whimwren-components.json', 'tests/test_whimwren_components.py', 'tests/test_whimwren_version_check.py',
      'tests/test_whimwren_capture_guard.py', 'tests/test_whimwren_client_report.py',
      'tests/test_whimwren_rules.py', 'tests/fixtures/whimwren_rules/**',
      'scripts/build_claude_code_plugin.py',
      'scripts/hook_projection.py', 'tests/test_hook_projection.py',
      'scripts/ci/component-version-integration.py', 'scripts/ci/component-version-integration.test.py',
      'scripts/update_whimwren_skills.py', 'scripts/test_update_whimwren_skills.py', 'plugins/whimwren/**',
      'VERSION', '.claude/settings.json', 'scripts/ci/whimwren_release_tags.py', 'scripts/ci/test_whimwren_release_tags.py'],
    // The fixed qualification entry (Task 1502fd80): its bridge and Python child require a Windows
    // host, so its tests live in the win32-only model-qualification suite over the entry's scripts.
    'model-qualification': ['scripts/model-program/**', 'tests/test_model_qualification_*.cjs'],
    'runner-budget-policy': ['.github/workflows/**', 'scripts/ci/validate_runner_budget_policy.py',
      'scripts/ci/test_validate_runner_budget_policy.py'],
    'admission-self-tests': [...RESIDENT_AND_SOURCE, '.github/workflows/**'],
    'pinned-registries': PINNED_REGISTRY_PATHS,
    'mechanical-outputs': GENERATED_OUTPUTS,
    'powershell-count': ['**/*.ps1', 'scripts/ci/check-powershell-count.mjs', 'scripts/ci/check-powershell-count.test.mjs'],
    // Adapter registry deterministic checks (batch 2b): registered hosts/levels, mirror consistency, core per-host branches.
    'adapter-registry': ['integrations/**', 'config/adapter-registry.json', 'config/adapter-registry.schema.json',
      'plugins/**', 'kernel/**', 'apps/whimwren-cloud/worker/**',
      'scripts/ci/check-adapter-registry.mjs', 'scripts/ci/check-adapter-registry.test.mjs'],
    'cron-budget': ['**/wrangler*.jsonc', '**/migrations/*.sql', 'scripts/ci/check-cron-budget*.mjs', 'scripts/ci/sql-tokens.mjs',
      'scripts/ci/cron-budget-allowlist.json'],
    // Every CI dependency install goes through scripts/ci/ci-deps.mjs (offline; preparing its store is the one networked step).
    'ci-deps-entry': ['.github/workflows/**', '.github/actions/**', 'scripts/ci/**', 'scripts/runner/**'],
    // Its tests read the database tests of apps/whimwren-cloud/tests and what they import, so a new or changed test there, or
    // the classifier, selects it.
    'selection': ['scripts/ci/ci-required-selection.mjs', 'scripts/ci/test-env.mjs', 'scripts/ci/test-clock-scan.mjs', 'scripts/ci/test-clock-guard.mjs',
      'scripts/ci/test-clock-imports.mjs', 'scripts/ci/ci-required-selection.test.mjs', 'scripts/ci/ci-required-selection-candidate.test.mjs',
      'scripts/ci/ci-required-selection-flaky.test.mjs', 'scripts/ci/ci-required-selection-lanes.test.mjs', 'scripts/ci/ci-required-selection-timeout.test.mjs',
      'scripts/ci/ci-required-selection-budget.test.mjs', 'scripts/ci/ci-required-selection-toolchain.test.mjs',
      'scripts/ci/ci-required-selection-runfiles.test.mjs', 'scripts/ci/ci-required-selection-shard.test.mjs', 'scripts/ci/ci-required-selection-slots.test.mjs',
      'scripts/ci/repo-guards-registered.test.mjs',
      'scripts/ci/ci-required-selection-fixtures.mjs', 'config/ci-toolchain.json',
      'scripts/ci/local-suite-slots.mjs', 'scripts/ci/local-suite-capacity.mjs', 'scripts/ci/self-hosted/node-profiles.json',
      'scripts/ci/local-suite-slot-guard.mjs', 'scripts/ci/local-suite-slot-job.ps1', 'scripts/ci/ci-test-failures-reporter.mjs',
      'scripts/ci/local-verify.mjs', 'scripts/ci/local-verify.test.mjs', 'scripts/ci/local-verify-concurrency.test.mjs',
      'scripts/ci/local-suite-slots-windows.test.mjs',
      'scripts/ci/check-tests-covered.mjs', 'scripts/ci/ci-shard-seconds.json',
      '.github/workflows/whimwren-required-tests-windows.yml', 'apps/whimwren-cloud/tests/**',
      'scripts/ci/targeted-remote.mjs', 'scripts/ci/targeted-remote.test.mjs', 'scripts/ci/allocation.mjs', 'scripts/ci/whimwren-place.mjs', 'scripts/ci/allocation.test.mjs', 'scripts/ci/push-preflight.mjs', '.github/workflows/whimwren-targeted-tests.yml',
      'apps/whimwren-cloud/scripts/select-tests.mjs', 'apps/whimwren-cloud/scripts/run-tests.mjs'],
  },
  // The application suite reads files from across the repository (workflow,
  // contract and CI-script tests), so every change runs it. It runs
  // check-tests-covered.mjs --base {base}: every test file runs in a required
  // suite or is listed in ci-uncovered-tests.json, checked on every change.
  'whimwren-cloud-tests': {
    'whimwren-cloud': ['**'],
  },
  'migration-verify': {
    'production-schema': ['apps/whimwren-cloud/supabase/**', 'apps/whimwren-cloud/scripts/production-schema-*.mjs',
      'apps/whimwren-cloud/scripts/migration-ledger.mjs', 'apps/whimwren-cloud/scripts/production-release-baseline.json',
      // The drill test project sync and what its database test reaches (the drift module imports the compatibility check; the
      // sync script imports its generated client, scripts/generated/drill-pg.mjs).
      'apps/whimwren-cloud/scripts/drill-test-sync.mjs', 'apps/whimwren-cloud/scripts/generated/drill-pg.mjs', 'apps/whimwren-cloud/scripts/release-migration-compat.mjs',
      // The release door flow test runs the release workflow steps and the grant script (FABLE-release-identity-autonomous §3.1).
      '.github/workflows/whimwren-cloud-production-release.yml', 'scripts/ci/whimwren-release-door.mjs',
      'work/independent-ci-resident-v1/rollout/fleet/previous-interface-check.mjs',
      'apps/whimwren-cloud/tests/production-schema-drift.test.mjs', ...MIGRATION_DB_TESTS, ...AUTHORIZATION_DB_TESTS, ...MIGRATION_DB_TEST_INPUTS, 'apps/whimwren-cloud/package.json',
      'apps/whimwren-cloud/package-lock.json',
      // The real database command (Task 4432ee9b): its script and test, the database start it reuses, the local migration
      // executor, and the backup coverage test with the script it tests.
      'scripts/ci/whimwren-real-database.mjs', 'scripts/ci/whimwren-real-database.test.mjs', 'scripts/ci/whimwren-g4-fresh-start.mjs',
      'scripts/ci/whimwren-local-migrate.mjs', 'apps/whimwren-cloud/scripts/verify-production-backup-scope.mjs',
      'apps/whimwren-cloud/tests/production-backup-scope-db.test.mjs'],
  },
};
// 路径表里应用目录下的条目统一写成现在的目录（去重）。
for (const suites of Object.values(SUITES)) for (const id of Object.keys(suites)) suites[id] = withCloudAliases(suites[id]);

// The entry's relative import closure, including the guard preloaded by the clock scanner.
export const SELECTOR_IMPORTS = ['test-env.mjs', 'test-clock-scan.mjs', 'test-clock-guard.mjs', 'test-clock-imports.mjs', 'local-suite-slot-job.ps1',
  'cloud-app.mjs'];

// A change to selection, the required-check workflow or the clock guard's code selects every suite. The guard's two lists
// (config/test-clock-debt.txt, scripts/ci/test-clock-allow.json) are not here: a line bears only on the file it names, so
// the targeted plan selects the tests of the files a changed line names (check-tests-covered.mjs planTargetedFiles), and
// whimwren-cloud, which every change selects ('**'), runs the clock scan that judges the lists (CLOCK_SCAN_COMMAND; Task 40a31cc0).
export const SELECT_ALL = ['scripts/ci/ci-required-selection.mjs', 'scripts/ci/ci-test-failures-reporter.mjs',
  ...SELECTOR_IMPORTS.map((name) => `scripts/ci/${name}`), '.github/workflows/whimwren-required-tests.yml', '.github/actions/**'];

export const FILE_LIMIT = 3000;

// Where each suite runs (resident ADR 0032). The required checks run the same
// selection once on each platform: on the self-hosted Linux pool (ci-suites,
// whimwren-cloud-tests, migration-verify) and on the Windows runner of a resident
// node's host (ci-suites-windows). A suite runs on every platform its code runs
// on in production; a suite of one platform only is simply not selected on the
// other. This table is the only place that says so: a suite it does not name
// runs on both, and each entry gives its reason.
export const PLATFORMS = ['linux', 'win32'];
export const SUITE_PLATFORMS = {
  // Renders the panel on a Linux runner from GitHub's API; nothing of it runs on a Windows host.
  'compute-panel': { platforms: ['linux'], reason: 'the panel is rendered on the Linux pool only' },
  // The application is built and deployed from Linux (Workers, Supabase); its unit tests take 16 minutes.
  'whimwren-cloud': { platforms: ['linux'], reason: 'the application is built, tested and released on Linux only' },
  'production-schema': { platforms: ['linux'], reason: 'the embedded PostgreSQL replay uses the Linux binary package' },
  // Repository bookkeeping with one answer for a commit whatever the host: once is enough (execute once, ADR 0003).
  'components': { platforms: ['linux'], reason: 'a commit has one component state; checked once' },
  // The fixed qualification bridge asserts win32 and a Windows SystemRoot for its child, so only a
  // Windows host can run it (ADR 0032: a suite runs on every platform its code runs on).
  'model-qualification': { platforms: ['win32'], reason: 'the fixed bridge and its child run on the Windows host only' },
  'runner-budget-policy': { platforms: ['linux'], reason: 'a commit has one set of workflows; checked once' },
  'pinned-registries': { platforms: ['linux'], reason: 'a commit has one set of pinned bytes; checked once (needs the application dependencies)' },
  'mechanical-outputs': { platforms: ['linux'], reason: 'integrates a throwaway worktree from the Linux dependency store; one answer for a commit' },
  'ci-deps-entry': { platforms: ['linux'], reason: 'the dependency store it guards exists on the Linux pool only' },
  // Its 10 Windows failures on main (test_resume_launcher and others) are an open defect; until they are fixed a
  // required Windows run could never be green. Remove this entry with that fix: the reinstall tools run on Windows.
  'reinstall-python': { platforms: ['linux'], reason: 'fails on Windows on main today (open defect); joins win32 with its fix' },
  // The node clients it calls are Windows PowerShell 5.1 and .NET (package-lifecycle.ps1): only a Windows host is their target.
  'fleet-contract': { platforms: ['win32'], reason: 'the node clients it calls run on Windows (Windows PowerShell 5.1)' },
  // Run and verified on Windows only (gh and docker launchers are built there); the Linux pool's psql, pg and docker are not checked (PLAN-e4117208 s.9).
  'fleet-publish-chain': { platforms: ['win32'], reason: 'rehearsed where it was verified (Windows); the Linux pool is not checked' },
};
export const hostPlatform = (platform = process.platform) => (platform === 'win32' ? 'win32' : 'linux');
export const suitePlatforms = (id) => SUITE_PLATFORMS[id]?.platforms ?? PLATFORMS;

// The suites whose commands need an application's npm dependencies in the checkout, and that application (Whimwren Task
// 10399304). This is the only place that says so. --check writes app_deps=<json> for the suites it selected; the job that
// runs them installs those applications (scripts/ci/ci-deps.mjs install, offline) and then sets APP_DEPS_MARKER=1 for the
// suites' processes. The selection test fails a required-tests job that can run one of these suites without that step.
export const SUITE_APP_DEPENDENCIES = {
  'pinned-registries': 'apps/whimwren-cloud',
  'fleet-contract': 'apps/whimwren-cloud',
  'fleet-publish-chain': 'apps/whimwren-cloud',
};
export const APP_DEPS_MARKER = 'WHIMWREN_CI_APP_DEPS';
export const appDependencies = (suites) => [...new Set(suites.map((id) => SUITE_APP_DEPENDENCIES[id]).filter(Boolean))].sort();
// A command that needs files of an application's dependencies (paths under the checkout) and finds one missing. With the
// marker the job said it installed them, so that is a failure; without it this run did not provide them, and the command
// says so and checks nothing. null when nothing is missing.
export function appDependencyGap(root, needs, env = process.env) {
  // Whimwren 改名 B5-T1 过渡：云端应用下的依赖文件按本检出里实际存在的应用目录找。
  const missing = needs.map((file) => cloudPathIn(root, file)).find((file) => !existsSync(path.join(root, file)));
  if (!missing) return null;
  return env.WHIMWREN_CI_APP_DEPS === '1'
    ? { fail: true, reason: `${missing} is missing although this job provided the application dependencies (WHIMWREN_CI_APP_DEPS=1)` }
    : { fail: false, reason: `${missing} is missing: this run did not provide the application dependencies (${APP_DEPS_MARKER} is not set)` };
}

// What each suite runs; cwd is relative to the checkout root. Source v2 tests
// resolve paths from the root, so they run there. {tests:<dir>} expands to the
// sorted *.test.mjs files directly in <dir> (relative to cwd), {unit-tests}
// to the application's unit test files (scripts/select-tests.mjs),
// {ci-script-tests} to the CI-script tests (ciScriptTests), {db-concurrency} and
// {unit-concurrency} to a --test-concurrency (testConcurrency), {base} to
// the base commit (CI_BASE_SHA), {report} to a file under RUNNER_TEMP. A
// command with `known` runs Node's test runner with ci-test-failures-reporter.mjs
// and passes only when every failure is an entry of the server's quarantine list
// for that suite (knownFailureVerdict; the server's quarantine list is the one source). Any other node --test command of this list reports to it as well, so that a command
// that fails once can run again in full (passesAgain).
const PYTHON = process.platform === 'win32' ? 'python' : 'python3';
const RESIDENT = 'work/independent-ci-resident-v1';
const SOURCE_V2 = 'work/actions-hosted-migration/independent-ci-v1';
// The real-clock debt list only shrinks against the base, and the static rules hold (Task 11092b8b;
// PLAN-main-red-ci-base-sha-20261124 §4). One object, in the whimwren-cloud suite, in PREPUSH_COMMANDS and after a --run-files
// run (withClockScan): it takes no test file, so --run-files never kept it, and a change went red only once pushed
// (Task 77e88395, PLAN-targeted-balanced-allocation-20261130 §15). The whole tree is scanned: a helper a named test
// imports and a test file nobody named count too.
export const CLOCK_SCAN_COMMAND = { cwd: '.', argv: ['node', 'scripts/ci/test-clock-scan.mjs', '--check', '--base', '{base}'] };
// Every test file runs in a required suite or is listed (check-tests-covered.mjs). One object, in the whimwren-cloud suite and
// in PREPUSH_COMMANDS (Task 137c2c7d, PLAN-137c2c7d-prepush-tests-covered-20261211 §3).
export const COVERAGE_COMMAND = { cwd: '.', argv: ['node', 'scripts/ci/check-tests-covered.mjs', '--base', '{base}'] };
export const SUITE_COMMANDS = {
  'retrigger-counter': [{ cwd: '.', argv: ['node', '--test', 'scripts/ci/retrigger-counter.test.mjs'] }],
  'compute-panel': [{ cwd: '.', argv: [PYTHON, '-I', '-B', 'tests/test_compute_panel.py'] }],
  'node-governance': [{ cwd: '.', argv: ['node', '--test', '{tests:scripts/ci/self-hosted/node-governance}'] },
    { cwd: '.', argv: [PYTHON, '-I', '-B', 'scripts/ci/self-hosted/validate_node_profiles.py'], quiet: true }],
  // The upgrade precheck and rollout tools' own tests (rollout/test) run with the resident's (defect 15894c2a review M1).
  // perFile: the command runs as one command per file (residentFilePool), each with its own limit.
  'resident-node': [{ cwd: RESIDENT, perFile: true, argv: ['node', '--test', '{tests:test}', '{tests:rollout/test}'] }],
  'resident-python': [{ cwd: RESIDENT, argv: [PYTHON, '-I', '-B', '-m', 'unittest', 'discover', '-s', 'test', '-p', 'test_*.py'] },
    { cwd: RESIDENT, argv: [PYTHON, '-I', '-B', '-m', 'unittest', 'discover', '-s', 'rollout/test', '-p', 'test_*.py'] }],
  'reinstall-python': [{ cwd: `${RESIDENT}/reinstall`, argv: [PYTHON, '-I', '-B', '-m', 'unittest', 'discover', '-s', 'test', '-p', 'test_*.py'] }],
  'offline-drill': [{ cwd: RESIDENT, argv: ['node', 'drill/offline-drill.mjs'] }],
  'source-v2-node': [{ cwd: '.', argv: ['node', '--test', `{tests:${SOURCE_V2}/test}`] }],
  'source-v2-python': [{ cwd: '.', argv: [PYTHON, '-I', '-B', '-m', 'unittest', 'discover', '-s', `${SOURCE_V2}/test`, '-p', 'test_*.py'] }],
  'components': [
    { cwd: '.', argv: [PYTHON, 'scripts/whimwren_components.py', 'check', '--base', '{base}'] },
    { cwd: '.', argv: [PYTHON, '-m', 'unittest', 'tests.test_whimwren_components', 'tests.test_whimwren_version_check',
      'tests.test_whimwren_capture_guard', 'tests.test_whimwren_client_report', 'tests.test_whimwren_rules',
      // The M2 domain-authority issuer tests (Task 1502fd80): the coverage check names tests/ Python tests for this command.
      'tests.test_issue_m2_domain_authority', 'tests.test_adapter_registry'] },
    // The repo-hosted hook projection's emit/check semantics (hooks/consumer is the source of truth).
    { cwd: '.', argv: [PYTHON, '-m', 'unittest', 'tests.test_hook_projection'] },
    // The integration builder's own tests (they were in no suite before defect C).
    { cwd: '.', argv: [PYTHON, 'scripts/ci/component-version-integration.test.py'] },
    // The Skill publishing entries refuse a changed Skill under its released version (ComponentVersioning v0.4).
    { cwd: '.', argv: [PYTHON, '-m', 'unittest', 'scripts/test_update_whimwren_skills.py', 'plugins/whimwren/test_build_bundle.py'] },
    // The Codex local plugin's package validator (it was on the uncovered list; B6 PR-5 moved it to integrations/codex/whimwren).
    { cwd: '.', argv: ['node', '--test', 'integrations/codex/whimwren/validate-package.test.mjs'] },
    // VERSION and its git tag agree (ComponentVersioning v0.2; the checkout has full history).
    { cwd: '.', argv: [PYTHON, 'scripts/ci/whimwren_release_tags.py', 'check'] },
    { cwd: '.', argv: [PYTHON, '-m', 'unittest', 'scripts/ci/test_whimwren_release_tags.py'] },
  ],
  // The M2 qualification entry's own source-only node tests (Task 1502fd80): reader, host bridge,
  // request preparation. Windows-only suite: the bridge and its child run on the Windows host only.
  'model-qualification': [
    { cwd: '.', argv: ['node', '--test', 'tests/test_model_qualification_whimwren_currentness.cjs',
      'tests/test_model_qualification_host_bridge.cjs', 'tests/test_model_qualification_request_host.cjs'] },
  ],
  'runner-budget-policy': [
    { cwd: '.', argv: [PYTHON, 'scripts/ci/validate_runner_budget_policy.py'], quiet: true },
    { cwd: '.', argv: [PYTHON, '-m', 'unittest', 'scripts/ci/test_validate_runner_budget_policy.py'] },
  ],
  'admission-self-tests': [{ cwd: '.', known: 'admission-self-tests', argv: ['node', '--test',
    'scripts/ci/whimwren-work-admission.test.mjs', 'scripts/ci/merge-admission-policy.test.mjs',
    'scripts/ci/merge-admission-policy-file.test.mjs', 'scripts/ci/whimwren-release-door.test.mjs', 'scripts/ci/whimwren-production-release-rollback-cancel.test.mjs',
    'scripts/runner/whimwren-runner-job-started.test.mjs', 'scripts/runner/whimwren-runner-hook-loader.test.mjs', 'scripts/runner/install-hook-loader.test.mjs', 'scripts/ci/whimwren-merge-slot-ci.test.mjs', 'scripts/ci/whimwren-tree-reuse.test.mjs'] }],
  // Stale pinned registries fail whimwren-cloud-tests 16 minutes in; this says so in seconds and names the command that fixes each.
  'pinned-registries': [
    { cwd: '.', argv: ['node', 'scripts/ci/check-pinned-registries.mjs', '--base', '{base}'] },
    { cwd: '.', argv: ['node', '--test', 'scripts/ci/generated-registry-merge.test.mjs'] },
  ],
  // Integrates a throwaway worktree. It never installs into the checkout: there
  // node_modules may be a link to a shared store (local-verify), which npm ci would empty.
  // It installs the worktree through ci-deps.mjs (offline from the runner's store).
  'mechanical-outputs': [
    { cwd: '.', argv: [PYTHON, 'scripts/ci/component-version-integration.py', '--audit', '--base', '{base}'] },
  ],
  // Under StrictMode, .Count off a one-item or empty pipeline throws in Windows PowerShell 5.1; this scan takes under a second.
  'powershell-count': [{ cwd: '.', argv: ['node', '--test', 'scripts/ci/check-powershell-count.test.mjs'] },
    { cwd: '.', argv: ['node', 'scripts/ci/check-powershell-count.mjs'] }],
  // Deterministic adapter-registry checks plus warn-only duplication observation; under a second.
  'adapter-registry': [{ cwd: '.', argv: ['node', '--test', 'scripts/ci/check-adapter-registry.test.mjs'] },
    { cwd: '.', argv: ['node', 'scripts/ci/check-adapter-registry.mjs', '--base', '{base}'] }],
  'cron-budget': [{ cwd: '.', argv: ['node', '--test', 'scripts/ci/check-cron-budget.test.mjs'] },
    { cwd: '.', argv: ['node', 'scripts/ci/check-cron-budget.mjs'] }],
  'ci-deps-entry': [{ cwd: '.', argv: ['node', '--test', 'scripts/ci/ci-deps.test.mjs', 'scripts/ci/check-ci-deps-entry.test.mjs'] },
    { cwd: '.', argv: ['node', 'scripts/ci/check-ci-deps-entry.mjs', '--base', '{base}'] }],
  'selection': [{ cwd: '.', perFile: true, argv: ['node', '--test', 'scripts/ci/ci-required-selection.test.mjs', 'scripts/ci/ci-required-selection-candidate.test.mjs',
    'scripts/ci/ci-required-selection-flaky.test.mjs', 'scripts/ci/ci-required-selection-lanes.test.mjs', 'scripts/ci/ci-required-selection-timeout.test.mjs',
    'scripts/ci/ci-required-selection-budget.test.mjs',
    'scripts/ci/ci-required-selection-toolchain.test.mjs',
    'scripts/ci/ci-required-selection-runfiles.test.mjs', 'scripts/ci/ci-required-selection-shard.test.mjs',
    'scripts/ci/ci-required-selection-slots.test.mjs',
    'scripts/ci/repo-guards-registered.test.mjs',
    'scripts/ci/local-verify.test.mjs',
    'scripts/ci/local-verify-concurrency.test.mjs',
    'scripts/ci/local-suite-slots-windows.test.mjs',
    'scripts/ci/targeted-remote.test.mjs',
    'scripts/ci/allocation.test.mjs'] }],
  'whimwren-cloud': [
    { cwd: 'apps/whimwren-cloud', argv: ['npm', 'run', 'lint'] },
    { cwd: 'apps/whimwren-cloud', argv: ['npm', 'run', 'ledger:verify'] },
    { cwd: 'apps/whimwren-cloud', argv: ['npm', 'run', 'typecheck'] },
    { cwd: 'apps/whimwren-cloud', argv: ['npm', 'run', 'build'], every: true },
    { cwd: 'apps/whimwren-cloud', argv: ['node', '--test', '{tests:../whimwren-connect/tests}'] },
    // The CI tools' Python tests (FABLE-tests-outside-required-suites-20261121, C2). scripts/ci is listed file by file:
    // test_check_design_refs.py is red on its first run (ci-uncovered-tests.json), and the components and runner budget
    // suites run their own two.
    { cwd: '.', argv: [PYTHON, '-B', '-m', 'unittest', 'scripts/ci/test_check_contract_placement.py', 'scripts/ci/test_whimwren_docs_only.py'] },
    { cwd: 'apps/whimwren-cloud', known: 'whimwren-cloud', argv: ['node', 'scripts/run-tests.mjs', '--test', '{unit-concurrency}', '{unit-tests}', '{ci-script-tests}'] },
    // Every test file runs in a required suite or is listed, and both lists only shrink against the base: a check, so it takes
    // the job's base from here (Task 700f2b68; PLAN-main-red-real-repo-20261124 §4.3). Last, so the units before it keep their
    // shard numbers; one command, run whole, so one shard runs it.
    COVERAGE_COMMAND,
    // The real-clock scan (CLOCK_SCAN_COMMAND): after the coverage check, so the units before it keep their shard numbers.
    CLOCK_SCAN_COMMAND,
  ],
  // One command: the contract's own run, the replay of the latest sealed generation's contract, the fixture's
  // Windows start path (pg_ctl) they both stand on (PR-1), and the Windows installer's maintenance RPC cases (2f404059).
  'fleet-contract': [{ cwd: 'apps/whimwren-cloud', argv: ['node', '--test', 'tests/fleet-node-contract-db.test.mjs',
    'tests/fleet-previous-contract-db.test.mjs', 'tests/pg-cluster-pgctl-db.test.mjs', 'tests/fleet-installer-windows-db.test.mjs',
    '../../scripts/ci/whimwren-independent-supervisor.test.mjs', '../../scripts/runner/qualify-work-handover.test.mjs',
    'tests/resource-center-daily-install.test.mjs', 'tests/ci-connection-renew-splice.test.mjs'] }],
  // The publish chain rehearsal: two files, each its own world (a real bare origin, PostgreSQL with every migration, the workflow's
  // own command line), and each alone in a shard (soloShard): the chain file runs ~8 minutes, the prereq cache file ~15.
  // perFile: a file is ended only one limit after its last progress, not for its length.
  'fleet-publish-chain': [{ cwd: 'apps/whimwren-cloud', perFile: true, soloShard: true, argv: ['node', '--test',
    '../../work/independent-ci-resident-v1/rollout/test/fleet-publish-chain.e2e.test.mjs',
    '../../work/independent-ci-resident-v1/rollout/test/fleet-publish-prereq-cache.e2e.test.mjs'] }],
  'production-schema': [
    { cwd: 'apps/whimwren-cloud', argv: ['node', '--test', 'tests/ci-connection-renew-db.test.mjs'] },
    { cwd: 'apps/whimwren-cloud', argv: ['node', '--test', 'tests/production-schema-drift.test.mjs'] },
    { cwd: 'apps/whimwren-cloud', argv: ['node', 'scripts/production-schema-drift.mjs', 'check', '--base', '{base}', '--report', '{report}'] },
    { cwd: 'apps/whimwren-cloud', argv: ['node', '--test', '{db-concurrency}',
      ...MIGRATION_DB_TESTS.map((file) => file.slice('apps/whimwren-cloud/'.length))] },
    { cwd: 'apps/whimwren-cloud', argv: ['node', 'scripts/run-tests.mjs', '--test', '{db-concurrency}', '--test-force-exit',
      ...AUTHORIZATION_DB_TESTS.map((file) => file.slice('apps/whimwren-cloud/'.length))] },
    // The checks only whimwren-g4-database.yml ran, on a real Supabase database: plpgsql_check lint, pgTAP and the PostgreSQL
    // 17 backup coverage test named here (PLAN-g4-red-merged-20261125 §2.2, Task 4432ee9b). Observed first: a failure is a
    // warning until --observe is removed.
    { cwd: 'apps/whimwren-cloud', argv: ['node', '../../scripts/ci/whimwren-real-database.mjs', '--observe', 'tests/production-backup-scope-db.test.mjs'] },
  ],
};

// What the push entry runs before a push, on the tree the push would merge into main (--run-prepush; task 3435f8bf,
// FABLE-ci-one-round-20261124 §3.2 and §3.7 ruling 1). A command joins only when it reads tracked files alone, uses only
// Node's and Python's standard library, gives one answer on every platform and takes under 120 seconds; and once the
// same static check has failed a whole CI round. A suite's commands are referenced, never copied: one place each.
// Whole-repository static guards: each reads the tracked files with Node's standard library only, gives one answer on every
// platform and takes seconds. They run with every --run-prepush and after every --run-files (withRepoGuards), whichever file
// the run named: a new test that a guard rejects was red only once pushed (#1757, process.stdout.write = ...; task b954fe78,
// PLAN-b954fe78-repo-guards-20261214 plan A). One list: PREPUSH_COMMANDS and withRepoGuards both read it, and
// repo-guards-registered.test.mjs fails for a whole-repository scanning test that is in neither this list nor NOT_REPO_GUARD.
export const REPO_GUARD_TESTS = [
  'scripts/ci/main-entry-realpath.test.mjs',
  'scripts/ci/test-output-capture.test.mjs',
  'scripts/ci/whimwren-release-door.test.mjs',
  // Whimwren rename B1 (Task 489152fa): every old-name occurrence in the repository has a row in the rename map.
  'scripts/whimwren-rename-coverage.test.mjs',
];
// Whole-repository scanning tests that are not guards here, with the reason each stays out (measured in --run-prepush's
// environment: no node_modules, no application dependencies).
export const NOT_REPO_GUARD = {
  'work/independent-ci-resident-v1/test/node-version-vocabulary.test.mjs': 'its pending-count check needs CI_BASE_SHA: it is VOCABULARY_COMMAND in PREPUSH_COMMANDS, which sets it from --base (and does not run without one)',
  'work/independent-ci-resident-v1/test/first-install-chain.test.mjs': 'most of it runs Windows PowerShell 5.1 (skipped elsewhere): no single answer on every platform',
  'work/independent-ci-resident-v1/test/first-install-r5-host-prep.test.mjs': 'most of it runs Windows PowerShell 5.1 (skipped elsewhere): no single answer on every platform',
  'apps/whimwren-cloud/tests/resource-center-google-scopes.test.mjs': 'imports esbuild, an npm dependency; --run-prepush links none',
  'work/independent-ci-resident-v1/test/package-ps1-ascii.test.mjs': 'runs Windows PowerShell 5.1 on the package scripts: no single answer on every platform',
};
export const REPO_GUARD_COMMANDS = REPO_GUARD_TESTS.map((file) => ({ cwd: '.', argv: ['node', '--test', file] }));
// Red a whole CI round twice on 12-14 (#1757, #1760; task 62b35764): a forbidden word in a scanned file. Under a second, reads
// tracked files with the standard library only. Its pending check compares with the base commit, so it needs --base (needsBase:
// without one the command does not run, never a red) and gets it as CI_BASE_SHA, as in a suite.
export const VOCABULARY_COMMAND = { cwd: RESIDENT, needsBase: true, argv: ['node', '--test', 'test/node-version-vocabulary.test.mjs'] };
export const PREPUSH_COMMANDS = [
  ...REPO_GUARD_COMMANDS,
  ...SUITE_COMMANDS['runner-budget-policy'],
  ...SUITE_COMMANDS['cron-budget'],
  // Task c1076656 (#1796 red in check-ci-deps-entry.test.mjs while prepush stayed green): both commands of ci-deps-entry
  // are pure standard library, pass with no node_modules on Windows and Linux alike (~5 s together), and run by reference.
  ...SUITE_COMMANDS['ci-deps-entry'],
  // Red a whole CI round (#1742, a migration without a final newline; task bdf94f6c): node scripts/migration-ledger.mjs verify reads
  // tracked files and Node's standard library only, seconds, no database. The whimwren-cloud suite's own object. (production-schema-drift.test.mjs
  // stays out: one test imports async-exit-hook, an npm dependency, and --run-prepush links none.)
  SUITE_COMMANDS['whimwren-cloud'].find((command) => command.argv.join(' ') === 'npm run ledger:verify'),
  // Red a whole CI round on 12-11 (#1664, task 137c2c7d): about a second, git and the standard library; its {base} is --base.
  COVERAGE_COMMAND,
  VOCABULARY_COMMAND,
  // Red a whole CI round twice on 11-30 (Task 77e88395): seconds, git and the standard library; its {base} is --base.
  CLOCK_SCAN_COMMAND,
];
export const PREPUSH_TIMEOUT_MS = 120_000;
// Exit codes of --run-prepush: 0 all passed, 1 a command failed (the push entry refuses), PREPUSH_ERROR_EXIT a command timed
// out, did not start or could not be expanded (the push entry pushes and says the check did not run).
export const PREPUSH_ERROR_EXIT = 3;

// Task d8695114 (and merged ce0633ee, ab2def64, 0c241a16, 26861321, c1076656, 2e838684, 6d999c92, 309c8316):
// dynamic prepush checks on top of PREPUSH_COMMANDS. Referencing tests are found by the repository's dependency graph
// (check-tests-covered.mjs reverseSuiteEntries: relative/extensionless TS imports, execution edges, base blobs and
// opaque esbuild/loader readers), never by basename grep. Only pure standard-library tests with measured runtime under
// 20 s are run inline (grouped per owning suite cwd, with --test-timeout so a hung test is a red, not a timeout pass).
// Tests needing a database or npm packages, or slow suites, are named with their owning suite and exact --run-files
// command. Migrations follow B8 (no new clued_ shells/views/old schemas — retention-classes-db drops them), collision
// checks compare new files against the base and origin/main trees, and fleet release-list coverage runs the existing
// releaseCoverage test by name. Pure: prints nothing, returns { commands, reds, notices }; the CLI merges the verdicts.
const DB_ONLY_SUITES = new Set(['production-schema', 'fleet-contract', 'fleet-publish-chain']);
// Old names are assembled from parts (B8 rename coverage): a done-row old name written literally in scripts/** fails the
// repository rename check, so the guard itself must never spell one out.
const OLD_NAME_PREFIX = 'clued_';
export const PREPUSH_AUTO_TEST_MAX_SECONDS = 20;
// Inline test batches run at most this many files per spawn; --test-timeout bounds one test, the spawn timeout bounds
// the whole batch (a hung top-level await is not bounded by --test-timeout) and a timeout there is a red, not "did not
// run" (#2151 review).
const PREPUSH_INLINE_BATCH_SIZE = 10;
const PREPUSH_INLINE_BATCH_OVERHEAD_MS = 30_000;
const PREPUSH_TIMEOUT_EXIT = 124;
const B8_GRANT_DOOR_FUNCTION = `${OLD_NAME_PREFIX}owner_grant_door_consume_v1`;
const B8_RETIRED_SCHEMAS = ['private', 'storage_source', 'watchdog'].map((suffix) => `${OLD_NAME_PREFIX}${suffix}`);

const slashPath = (file) => file.replaceAll('\\', '/');
const linkExists = (target) => { try { lstatSync(target); return true; } catch { return false; } };
const escapeRegExpText = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Lexical token stream (strings, templates and comments consumed as whole tokens so `import x from "y"` inside a string
// literal or a test's sample-source fixture is NEVER mistaken for a real import edge). Pure: no file reads.
const JS_LEX = /\s+|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^\\`])*`|[A-Za-z_$][\w$]*|[^\s]/g;

function lexJs(source) {
  const tokens = [];
  for (const match of String(source).matchAll(JS_LEX)) {
    const raw = match[0];
    if (raw.trim() === '' || raw.startsWith('//') || raw.startsWith('/*')) continue;
    if (raw[0] === '"' || raw[0] === "'") tokens.push({ kind: 'str', value: raw.slice(1, -1).replace(/\\(['"\\])/g, '$1') });
    else if (/^[A-Za-z_$]/.test(raw)) tokens.push({ kind: 'id', value: raw });
    else tokens.push({ kind: 'punct', value: raw });
  }
  return tokens;
}

export function analyzeJsImports(source) {
  const tokens = lexJs(source);
  const specifiers = new Set();
  let dynamic = false;
  const prevValue = (i) => (i > 0 ? tokens[i - 1]?.value : undefined);
  const isCallOpen = (i) => tokens[i]?.kind === 'punct' && tokens[i].value === '(';
  const fromTarget = (start) => {
    for (let i = start; i < tokens.length && i < start + 60; i += 1) {
      const token = tokens[i];
      if (token.kind === 'punct' && (token.value === ';' || token.value === '=' || token.value === '(')) return null;
      if (token.kind === 'id' && token.value === 'from') {
        const next = tokens[i + 1];
        return next?.kind === 'str' ? next.value : null;
      }
    }
    return null;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.kind !== 'id' || prevValue(i) === '.') continue;
    if (token.value === 'import') {
      const next = tokens[i + 1];
      if (!next || (next.kind === 'punct' && next.value === '.')) continue; // import.meta
      if (next.kind === 'str') { specifiers.add(next.value); continue; }
      if (isCallOpen(i + 1)) {
        const arg = tokens[i + 2];
        if (arg?.kind === 'str') specifiers.add(arg.value);
        else dynamic = true; // import(variable): target package cannot be proven stdlib statically
        continue;
      }
      if (next.kind === 'id' || next.value === '{' || next.value === '*') {
        const spec = fromTarget(i + 1);
        if (spec) specifiers.add(spec);
      }
    } else if (token.value === 'require' && isCallOpen(i + 1)) {
      const arg = tokens[i + 2];
      if (arg?.kind === 'str') specifiers.add(arg.value);
      else dynamic = true;
    } else if (token.value === 'createRequire') {
      // createRequire(<base>)('pkg'): the outer call's argument after the closing ')' is the module specifier.
      let openDepth = 0;
      let closeIndex = -1;
      for (let j = i + 1; j < tokens.length && j < i + 30; j += 1) {
        if (tokens[j].kind === 'punct' && tokens[j].value === '(') openDepth += 1;
        else if (tokens[j].kind === 'punct' && tokens[j].value === ')') {
          openDepth -= 1;
          if (openDepth === 0) { closeIndex = j; break; }
        }
      }
      if (closeIndex >= 0 && isCallOpen(closeIndex + 1)) {
        const arg = tokens[closeIndex + 2];
        if (arg?.kind === 'str') specifiers.add(arg.value);
        else dynamic = true;
      }
    } else if (token.value === 'export') {
      const next = tokens[i + 1];
      if (next && (next.value === '{' || next.value === '*' || (next.kind === 'id' && next.value !== 'default' && next.value !== '{'))) {
        const spec = fromTarget(i + 1);
        if (spec) specifiers.add(spec);
      }
    }
  }
  return { specifiers: [...specifiers], dynamic };
}

function jsSpecifiers(source) {
  return analyzeJsImports(source).specifiers;
}

function resolveTreeImport(fromRel, spec, filesSet) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  if (base === '..' || base.startsWith('../') || path.posix.isAbsolute(base)) return null;
  const candidates = [base, `${base}.mjs`, `${base}.js`, `${base}.cjs`, `${base}.ts`, `${base}/index.mjs`, `${base}/index.js`, `${base}/index.ts`];
  if (/\.js$/.test(base)) candidates.push(base.replace(/\.js$/, '.ts'));
  return candidates.find((candidate) => filesSet.has(candidate)) ?? null;
}

// Transitive relative-import closure of a test file: is it a self-contained Node built-in unit test that can run in
// seconds in a node_modules-free worktree? Tests that import or string-reference OTHER test files (sub-suite aggregators
// and harnesses that spawn child `node --test` runs, e.g. fleet-node-children or gate-evidence) are NOT inline-safe:
// their children are invisible to static import edges and can time out (which exits 1). Pure: file reads only.
function pureNodeTestClosure(root, startFile, filesSet) {
  const builtins = new Set(builtinModules);
  const seen = new Set();
  const stack = [startFile];
  while (stack.length > 0) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const full = path.join(root, file);
    if (!/\.(?:mjs|cjs|js)$/.test(file) || !existsSync(full) || statSync(full).size > 2 * 1024 * 1024) continue;
    const text = readFileSync(full, 'utf8');
    const analyzed = analyzeJsImports(text);
    if (analyzed.dynamic) {
      return { pure: false, reason: '含非字面量参数的动态 import/require/createRequire，无法在 prepush 静态确认依赖' };
    }
    for (const spec of analyzed.specifiers) {
      if (spec.startsWith('node:') || spec.startsWith('data:') || builtins.has(spec) || builtins.has(spec.replace(/^node:/, ''))) continue;
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const target = resolveTreeImport(file, spec, filesSet);
        if (target && !target.endsWith('.json') && /\.(?:mjs|cjs|js)$/.test(target)) {
          if (target !== startFile && /\.test\.(?:mjs|cjs|js)$/.test(target)) {
            return { pure: false, reason: `导入其他测试文件 ${target}（子套件聚合器），按归属套件点名跑` };
          }
          stack.push(target);
        }
        continue;
      }
      return { pure: false, reason: `依赖非内置包 ${spec}` };
    }
    // A string literal naming a test file (`main(['--files', 'tests/foo.test.mjs'])`) schedules a child test process.
    for (const token of lexJs(text)) {
      if (token.kind !== 'str' || !/\.test\.(?:mjs|cjs|js)(?:$|\?)/.test(token.value)) continue;
      const rawRef = token.value.split('?')[0].replaceAll('\\', '/');
      const bases = file.startsWith('apps/whimwren-cloud/')
        ? [path.posix.dirname(file), path.posix.dirname(cloudPathIn(root, 'apps/whimwren-cloud/tests'))]
        : [path.posix.dirname(file), '.'];
      const candidates = [path.posix.normalize(path.posix.join(bases[0], rawRef)),
        path.posix.normalize(path.posix.join(bases[1], rawRef)), path.posix.normalize(rawRef)];
      if (candidates.some((candidate) => candidate !== startFile && filesSet.has(candidate))) {
        return { pure: false, reason: `以字符串路径调度其他测试文件（${rawRef}），按归属套件点名跑` };
      }
    }
  }
  return { pure: true };
}

function alreadyInPrepushFiles() {
  const set = new Set();
  for (const command of PREPUSH_COMMANDS) {
    for (const arg of command.argv) {
      if (/\.test\.(?:mjs|cjs|js|py)$/.test(arg)) set.add(path.posix.normalize(path.posix.join(command.cwd, slashPath(arg))));
    }
  }
  return set;
}

// ab2def64: every repository file reached through relative imports from MIGRATION_DB_TESTS must select production-schema
// (the selection suite asserts it). Pure standard library, milliseconds; also runs on trees without git.
export function migrationDbSelectionProblems(root, { roots = MIGRATION_DB_TESTS } = {}) {
  const inventory = new Set();
  const collect = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) collect(full);
      else inventory.add(slashPath(path.relative(root, full)));
    }
  };
  for (const top of ['apps', 'scripts', 'work', 'kernel', 'development']) collect(path.join(root, top));
  const closure = new Set();
  const pending = roots.filter((file) => existsSync(path.join(root, file)));
  while (pending.length > 0) {
    const file = slashPath(pending.pop());
    if (closure.has(file) || !inventory.has(file)) continue;
    closure.add(file);
    if (!/\.(?:m?js|cjs|ts)$/.test(file)) continue;
    for (const spec of jsSpecifiers(readFileSync(path.join(root, file), 'utf8'))) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const target = resolveTreeImport(file, spec, inventory);
      if (target) pending.push(target);
    }
  }
  const problems = [];
  for (const file of [...closure].sort()) {
    if (!selectSuites('migration-verify', [file], 'linux').suites.includes('production-schema')) {
      problems.push(`数据库测试 import 闭包中的 ${file} 未被 migration-verify 的 production-schema 触发路径选中（MIGRATION_DB_TEST_INPUTS 漏登记；selection 套件会红，请补触发路径或收窄依赖）`);
    }
  }
  return problems;
}

// B8 (20261227020000) dropped the old-name shells; retention-classes-db allows only the Grant door function as an
// old-name function, and zero old-name views or old schemas. A new migration may NOT bring them back.
export function migrationB8OldNameReds(file, sql) {
  const clean = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\r\n]*/g, ' ');
  const reds = [];
  for (const match of clean.matchAll(/\bcreate\s+(?:or\s+replace\s+)?function\s+(?:public\.)?(clued_[a-z0-9_]+)/gi)) {
    const name = match[1].toLowerCase();
    if (name !== B8_GRANT_DOOR_FUNCTION) {
      reds.push(`迁移 ${file} 新建/替换旧名函数 ${name}：B8 已退役 clued_ 包装，retention-classes-db 只允许 Grant door（${B8_GRANT_DOOR_FUNCTION}）一个旧名函数`);
    }
  }
  for (const match of clean.matchAll(/\bcreate\s+(?:or\s+replace\s+)?(?:materialized\s+)?view\s+(?:public\.)?(clued_[a-z0-9_]+)/gi)) {
    reds.push(`迁移 ${file} 新建旧名视图 ${match[1].toLowerCase()}：B8 禁止在 public 下新建 clued_ 前缀视图（retention-classes-db 全库扫描会红）`);
  }
  const retired = B8_RETIRED_SCHEMAS.map(escapeRegExpText).join('|');
  const schemaHead = `\\bcreate\\s+schema\\s+(?:if\\s+not\\s+exists\\s+)?(?:${retired})\\b`;
  const schemaObject = `\\bcreate\\s+(?:table|view|sequence|type|function)\\s+(?:if\\s+not\\s+exists\\s+)?(?:${retired})\\s*\\.`;
  if (new RegExp(schemaHead, 'i').test(clean) || new RegExp(schemaObject, 'i').test(clean)) {
    reds.push(`迁移 ${file} 重建了 B8 已删除的旧 schema（${B8_RETIRED_SCHEMAS.join(' / ')}）：retention-classes-db 会红`);
  }
  return reds;
}

// Donor node_modules (read-only, junction-linked temporarily by --prepush-lint; never installed into, never deleted into):
// an explicit env override first, then the main checkout of this worktree's git common dir.
export function findLintModules(root, { env = process.env, eslintModulesDir } = {}) {
  const usable = (dir) => Boolean(dir) && existsSync(path.join(dir, 'eslint', 'bin', 'eslint.js'));
  const override = eslintModulesDir ?? env.WHIMWREN_PRE_PUSH_LINT_MODULES;
  if (usable(override)) return path.resolve(override);
  for (const app of ['apps/whimwren-cloud']) {
    if (usable(path.join(root, app, 'node_modules'))) return path.join(root, app, 'node_modules');
  }
  try {
    const common = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: root, encoding: 'utf8', timeout: 10_000, windowsHide: true });
    if (common.status !== 0 || common.error) return null;
    const commonDir = path.resolve(root, common.stdout.trim());
    const mainCheckout = path.dirname(commonDir);
    for (const app of ['apps/whimwren-cloud']) {
      const candidate = path.join(mainCheckout, app, 'node_modules');
      if (usable(candidate)) return candidate;
    }
  } catch { /* git unavailable: no donor found */ }
  return null;
}

// --prepush-lint <root-relative cloud files...> (cwd is the tree to lint): lints ONLY those changed files with the app's
// eslint config so file:line errors print. Without node_modules in this tree, links a donor node_modules as a temporary
// junction/symlink and removes ONLY the link in finally (never rmSync on the link, so the shared store is never touched).
export function runPrepushLint(root, files, { log = console.log, spawn = spawnSync, env = process.env, eslintModulesDir } = {}) {
  const appDir = cloudAppDir(root);
  const appAbs = path.join(root, appDir);
  const relFiles = [...new Set(files.map(slashPath).filter((file) => {
    const match = /^apps\/whimwren-cloud\/(.+)$/.exec(file);
    return Boolean(match) && existsSync(path.join(appAbs, match[1]));
  }).map((file) => file.replace(/^apps\/whimwren-cloud\//, '')))].sort();
  if (relFiles.length === 0) return 0;
  const modules = findLintModules(root, { env, eslintModulesDir });
  if (!modules) {
    log(`prepush: 本树与主检出均未找到可用的 eslint，未跑改动 cloud 文件的 lint：${relFiles.slice(0, 10).join('、')}${relFiles.length > 10 ? ` 等 ${relFiles.length} 个` : ''}；请在已装依赖的检出执行 npm run lint`);
    return 0;
  }
  const ownModules = path.join(appAbs, 'node_modules');
  const needLink = path.resolve(modules) !== path.resolve(ownModules);
  let linked = false;
  try {
    if (needLink) {
      if (linkExists(ownModules)) throw new Error(`node_modules 路径已存在但不是有效目录：${ownModules}`);
      symlinkSync(path.resolve(modules), ownModules, process.platform === 'win32' ? 'junction' : 'dir');
      linked = true;
    }
    const eslintBin = path.join(ownModules, 'eslint', 'bin', 'eslint.js');
    let red = false;
    let unran = false;
    for (let at = 0; at < relFiles.length; at += 100) {
      const batch = relFiles.slice(at, at + 100);
      log(`prepush eslint（归属 whimwren-cloud，只查改动文件 ${batch.length} 个）：${batch.slice(0, 5).join('、')}${batch.length > 5 ? '…' : ''}`);
      const result = spawn(process.execPath, [eslintBin, ...batch], { cwd: appAbs, env: { ...env }, stdio: 'inherit', timeout: PREPUSH_TIMEOUT_MS });
      if (result.error || result.signal || result.status === null) {
        log(`prepush eslint 没跑成：${result.error?.message ?? result.signal ?? '退出码为空'}`);
        unran = true;
      } else if (result.status !== 0) red = true;
    }
    return red ? 1 : unran ? PREPUSH_ERROR_EXIT : 0;
  } catch (error) {
    log(`prepush eslint 没跑成：${error.message}`);
    return PREPUSH_ERROR_EXIT;
  } finally {
    if (linked && linkExists(ownModules)) {
      try {
        if (process.platform === 'win32') rmdirSync(ownModules);
        else unlinkSync(ownModules);
      } catch (error) {
        log(`prepush: 警告，临时 node_modules 链接未能删除（${ownModules}）：${error.message}，请勿递归删除它指向的目录`);
      }
    }
  }
}

// Identifiers renamed or removed from a unified diff (snake_case domain names and exported JS/TS symbols), split into
// removed-old and added-new sets so 309c8316 can find tests pinning either spelling without running every test.
export function prepushRenamedIdentifiers(diffText, { cap = 64 } = {}) {
  const keywords = new Set(['as', 'const', 'let', 'var', 'function', 'class', 'return', 'import', 'export', 'default', 'from', 'async', 'await', 'public']);
  const tokenize = (line, snakeOnly = false) => {
    const out = [];
    for (const match of line.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+){2,}\b/g)) if (match[0].length >= 6 && match[0].length <= 80) out.push(match[0]);
    if (!snakeOnly) {
      const exp = /\bexport\s+(?:async\s+)?(?:const|let|function|class)\s+([A-Za-z_$][\w$]*)/g;
      for (const match of line.matchAll(exp)) out.push(match[1]);
      for (const match of line.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
        for (const part of match[1].split(',')) {
          for (const name of part.trim().split(/\s+as\s+/)) if (/^[A-Za-z_$][\w$]*$/.test(name.trim())) out.push(name.trim());
        }
      }
    }
    return out.filter((name) => !keywords.has(name) && !/^\d/.test(name));
  };
  const removedLines = [];
  const addedLines = [];
  let active = false;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      active = target !== '/dev/null' && /\.(?:[cm]?[jt]s|sql)$/.test(target);
      continue;
    }
    if (line.startsWith('--- ')) continue;
    if (!active) continue;
    if (line.startsWith('-')) removedLines.push(line.slice(1));
    else if (line.startsWith('+')) addedLines.push(line.slice(1));
  }
  const addedAll = new Set();
  for (const line of addedLines) for (const match of line.matchAll(/[A-Za-z_$][\w$]*/g)) addedAll.add(match[0]);
  const removedAll = new Set();
  for (const line of removedLines) for (const match of line.matchAll(/[A-Za-z_$][\w$]*/g)) removedAll.add(match[0]);
  const sortTop = (set) => [...set].sort((a, b) => b.length - a.length || a.localeCompare(b)).slice(0, cap);
  return {
    removed: sortTop(new Set(removedLines.flatMap((line) => tokenize(line)).filter((name) => !addedAll.has(name)))),
    added: sortTop(new Set(addedLines.flatMap((line) => tokenize(line, true)).filter((name) => !removedAll.has(name)))),
  };
}

export async function prepushDynamic(root, { base, env = process.env, platform = process.platform, eslintModulesDir } = {}) {
  root = path.resolve(root);
  const commands = [];
  const reds = [...migrationDbSelectionProblems(root)];
  const notices = [];
  const pushRed = (text) => { if (!reds.includes(text)) reds.push(text); };

  const gitRaw = (...args) => {
    try {
      const result = spawnSync('git', args, {
        cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
        env: { ...env, GIT_TERMINAL_PROMPT: '0' },
      });
      return result.status === 0 && !result.error ? result.stdout : null;
    } catch {
      return null;
    }
  };
  const git = (...args) => {
    const out = gitRaw(...args);
    return out === null ? null : out.trim();
  };

  if (!base) {
    notices.push('prepush: 没有 --base，跳过改动反查与迁移基准检查（数据库测试 import 闭包守卫已跑）');
    return { commands, reds, notices };
  }
  if (git('rev-parse', '--verify', `${base}^{commit}`) === null) {
    notices.push(`prepush: 读不出基准提交 ${base}（git rev-parse 失败），跳过改动反查与迁移基准检查`);
    return { commands, reds, notices };
  }
  const mergeBase = git('merge-base', base, 'HEAD') ?? base;
  const diffRaw = gitRaw('diff', '--no-ext-diff', '--no-color', '--name-status', '-z', '-M', mergeBase, '--');
  if (diffRaw === null) {
    notices.push(`prepush: 读不出 ${base} 的改动（git diff 失败），跳过改动反查与迁移基准检查`);
    return { commands, reds, notices };
  }
  const tokens = diffRaw.split('\0');
  const byFile = new Map();
  for (let index = 0; index < tokens.length;) {
    const status = tokens[index++];
    if (!status) continue;
    if (/^[RC]/.test(status)) {
      const oldFile = tokens[index++];
      const file = tokens[index++];
      if (file) byFile.set(file, { status: status[0], file: slashPath(file), oldFile: slashPath(oldFile) });
    } else {
      const file = tokens[index++];
      if (file) byFile.set(file, { status: status[0], file: slashPath(file), oldFile: null });
    }
  }
  for (const untracked of (gitRaw('ls-files', '--others', '--exclude-standard', '-z') ?? '').split('\0')) {
    if (untracked && !byFile.has(untracked)) byFile.set(untracked, { status: 'A', file: slashPath(untracked), oldFile: null, untracked: true });
  }
  const changed = [...byFile.values()].sort((a, b) => a.file.localeCompare(b.file));
  const changedSet = new Set(changed.map((entry) => entry.file));
  const filesSet = new Set((gitRaw('ls-files', '--cached', '--others', '--exclude-standard', '-z') ?? '')
    .split('\0').map(slashPath).filter((file) => file && existsSync(path.join(root, file))));

  const alreadyInPrepush = alreadyInPrepushFiles();
  const shardFile = path.join(root, 'scripts/ci/ci-shard-seconds.json');
  let shardSeconds = {};
  try { shardSeconds = JSON.parse(readFileSync(shardFile, 'utf8')); } catch { shardSeconds = {}; }

  // Dependency-graph reverse lookup + owners of every test file.
  let graphMatches = [];
  let affectedTests = [];
  let testOwners = Object.create(null);
  const graphSeeds = [...new Set(changed.flatMap((entry) => [entry.file, ...(entry.oldFile ? [entry.oldFile] : [])]))];
  if (graphSeeds.length > 0 && existsSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-tests-covered.mjs'))) {
    try {
      const { reverseSuiteEntries } = await import('./check-tests-covered.mjs');
      const graph = reverseSuiteEntries(root, { base: mergeBase, seeds: graphSeeds, env });
      graphMatches = graph.matches;
      affectedTests = graph.affectedTests ?? graphMatches.map((match) => match.file);
      testOwners = graph.testOwners ?? testOwners;
    } catch (error) {
      notices.push(`prepush: 依赖图反查未跑成（${error.message}），改动引用方测试未能自动点名，请按受影响套件确认`);
    }
  }
  const minChain = new Map();
  const graphSeen = new Set();
  for (const file of affectedTests) {
    if (!changedSet.has(file)) graphSeen.add(file);
  }
  for (const match of graphMatches) {
    if (!changedSet.has(match.file)) {
      graphSeen.add(match.file);
      const length = Array.isArray(match.chain) ? match.chain.length : 99;
      minChain.set(match.file, Math.min(minChain.get(match.file) ?? 99, length));
    }
  }

  // 309c8316: tests pinning an old or new renamed identifier, even by string literal (not an import edge).
  const diffPatch = gitRaw('diff', '--no-ext-diff', '--no-color', '-U0', mergeBase, '--') ?? '';
  const { removed: removedIds, added: addedIds } = prepushRenamedIdentifiers(diffPatch);
  const idHits = new Set();
  if (removedIds.length + addedIds.length > 0) {
    const ids = [...new Set([...removedIds, ...addedIds])];
    const combined = new RegExp(`(?<![\\w$])(?:${ids.map(escapeRegExpText).join('|')})(?![\\w$])`);
    for (const file of filesSet) {
      if (changedSet.has(file) || !/\.test\.(?:mjs|cjs|js)$/.test(file)) continue;
      try { if (combined.test(readFileSync(path.join(root, file), 'utf8'))) idHits.add(file); } catch { /* unreadable test */ }
    }
  }

  const candidates = new Set([...graphSeen, ...idHits]);
  const runnableByCwd = new Map();
  const noticeGroups = new Map();
  for (const file of [...candidates].sort()) {
    if (changedSet.has(file) || alreadyInPrepush.has(file) || !filesSet.has(file)) continue;
    const owners = (testOwners[file] ?? []).filter((owner) => owner?.suite);
    if (owners.length === 0) {
      notices.push(`prepush: 改动相关测试 ${file} 不属于任何必跑套件命令（请归套件或确认 ci-uncovered-tests.json 登记）`);
      continue;
    }
    const suites = [...new Set(owners.map((owner) => owner.suite))];
    const recordNotice = (reason) => {
      for (const suite of suites) {
        const key = `${suite}\0${reason}`;
        if (!noticeGroups.has(key)) noticeGroups.set(key, { suite, reason, files: [] });
        noticeGroups.get(key).files.push(file);
      }
    };
    if (/-db\.test\.mjs$/.test(file)) {
      recordNotice('数据库测试需真实数据库');
      continue;
    }
    const runnableOwners = owners.filter((owner) => !DB_ONLY_SUITES.has(owner.suite) && !SUITE_APP_DEPENDENCIES[owner.suite]);
    if (runnableOwners.length === 0) {
      recordNotice('归属套件需要数据库或应用 npm 依赖');
      continue;
    }
    const platformOwners = runnableOwners.filter((owner) => !owner.platforms || owner.platforms.includes(platform));
    if (platformOwners.length === 0) {
      recordNotice(`归属套件仅声明在 ${[...new Set(runnableOwners.flatMap((owner) => owner.platforms ?? []))].join('/') || 'linux'} 平台运行，当前平台为 ${platform}`);
      continue;
    }
    const entry = platformOwners[0];
    const seconds = shardSeconds[file] ?? shardSeconds[canonicalCloudPath(file)];
    if (typeof seconds === 'number' && seconds > PREPUSH_AUTO_TEST_MAX_SECONDS) {
      recordNotice(`实测耗时约 ${seconds}s，超过 prepush 内联 ${PREPUSH_AUTO_TEST_MAX_SECONDS}s 上限`);
      continue;
    }
    const pure = pureNodeTestClosure(root, file, filesSet);
    if (!pure.pure) {
      recordNotice(pure.reason);
      continue;
    }
    if (typeof seconds !== 'number' && statSync(path.join(root, file)).size > 65_536) {
      recordNotice('未测速且测试文件较大');
      continue;
    }
    const cwd = cloudPathIn(root, entry.cwd || '.');
    const rel = path.posix.relative(cwd, file);
    if (!runnableByCwd.has(cwd)) runnableByCwd.set(cwd, []);
    runnableByCwd.get(cwd).push(rel);
  }
  for (const [cwd, files] of [...runnableByCwd.entries()].sort()) {
    for (let at = 0; at < files.length; at += PREPUSH_INLINE_BATCH_SIZE) {
      const batch = files.slice(at, at + PREPUSH_INLINE_BATCH_SIZE);
      commands.push({
        cwd,
        timeoutMs: batch.length * PREPUSH_AUTO_TEST_MAX_SECONDS * 1000 + PREPUSH_INLINE_BATCH_OVERHEAD_MS,
        redOnTimeout: true,
        argv: ['node', '--test', '--test-force-exit', `--test-timeout=${PREPUSH_AUTO_TEST_MAX_SECONDS * 1000}`, ...batch],
      });
    }
  }
  for (const { suite, reason, files } of [...noticeGroups.values()].sort((a, b) => a.suite.localeCompare(b.suite) || a.reason.localeCompare(b.reason))) {
    const uniqueFiles = [...new Set(files)].sort();
    notices.push(`prepush: 以下改动相关测试不在无依赖的 prepush 内联执行，按归属套件 ${suite}（原因：${reason}）确认：${uniqueFiles.join('、')}；点名复跑：node scripts/ci/ci-required-selection.mjs --run-files ${suite} ${uniqueFiles.join(' ')}`);
  }

  // Migrations: B8 old-name static guard, fleet release-list coverage test by name, base/main timestamp collisions, and
  // an explicit notice naming the full-DB retention/security scan tests of production-schema.
  const appDir = cloudAppDir(root);
  const migrationDir = `${appDir}/supabase/migrations`;
  const migrationRe = /^([0-9]{14})_([a-z0-9_]+)\.sql$/;
  const newMigrations = changed.filter((entry) => entry.status.startsWith('A') && entry.file.startsWith(`${migrationDir}/`) &&
    migrationRe.test(path.posix.basename(entry.file)));
  const driftTestRel = cloudPathIn(root, 'apps/whimwren-cloud/tests/production-schema-drift.test.mjs');
  if (newMigrations.length > 0 || changed.some((entry) => /release-migrations(?:-not-required)?\.json$/.test(entry.file))) {
    if (existsSync(path.join(root, driftTestRel))) {
      commands.push({ cwd: '.', argv: ['node', '--test', '--test-name-pattern=舰队发布清单覆盖', driftTestRel] });
    } else if (newMigrations.length > 0) {
      notices.push('prepush: 树里没有 production-schema-drift.test.mjs，舰队发布清单覆盖测试未内联执行');
    }
  }
  if (newMigrations.length > 0) {
    // Timestamps already on base (merge base and --base) and on origin/main when the ref exists.
    const stampMap = new Map();
    const addTree = (ref, label) => {
      if (!ref) return;
      const listing = gitRaw('ls-tree', '-r', '--name-only', '-z', ref, '--', migrationDir);
      if (listing === null) return;
      for (const pathName of listing.split('\0').filter(Boolean)) {
        const name = path.posix.basename(pathName);
        const match = migrationRe.exec(name);
        if (!match) continue;
        if (!stampMap.has(match[1])) stampMap.set(match[1], new Map());
        stampMap.get(match[1]).set(pathName, label);
      }
    };
    addTree(mergeBase, `合并基点 ${mergeBase.slice(0, 12)}`);
    if (base !== mergeBase) addTree(base, `基准 ${base.slice(0, 12)}`);
    const originMain = git('rev-parse', '--verify', 'refs/remotes/origin/main^{commit}');
    if (originMain) addTree(originMain, 'origin/main');
    const byNewStamp = new Map();
    for (const entry of newMigrations) {
      let sql = '';
      try { sql = readFileSync(path.join(root, entry.file), 'utf8'); } catch { /* missing file */ }
      for (const red of migrationB8OldNameReds(entry.file, sql)) pushRed(red);
      const stamp = migrationRe.exec(path.posix.basename(entry.file))[1];
      if (!byNewStamp.has(stamp)) byNewStamp.set(stamp, []);
      byNewStamp.get(stamp).push(entry.file);
    }
    for (const [stamp, files] of [...byNewStamp.entries()].sort()) {
      const existing = stampMap.get(stamp);
      if (existing && existing.size > 0) {
        const detail = [...existing.entries()].map(([file, label]) => `${file}（${label}）`).join('、');
        for (const file of files) {
          const others = [...existing.entries()].filter(([otherFile]) => otherFile !== file).map(([otherFile, label]) => `${otherFile}（${label}）`);
          if (others.length > 0) pushRed(`迁移撞号：新增迁移 ${file} 的时间戳 ${stamp} 与基准已有迁移 ${others.join('、')} 撞号：换一个未占用的时间戳前缀再推`);
        }
      }
      if (files.length > 1) pushRed(`迁移撞号：本次新增的 ${files.length} 个迁移共用时间戳 ${stamp}（${files.join('、')}）：改成互不相同的唯一时间戳再推`);
    }
    const retentionTest = cloudPathIn(root, 'apps/whimwren-cloud/tests/retention-classes-db.test.mjs');
    const hygieneTest = cloudPathIn(root, 'apps/whimwren-cloud/tests/db-security-hygiene-db.test.mjs');
    notices.push(`prepush: 本次有 ${newMigrations.length} 个新增迁移，必须在归属套件 production-schema 跑全库扫描测试（prepush 无数据库不内联跑，缺测试文件时也同样点名）：${retentionTest}、${hygieneTest}；点名复跑：node scripts/ci/ci-required-selection.mjs --run-files production-schema ${retentionTest} ${hygieneTest}`);
  }

  // ce0633ee: --audit-local runs the deterministic generators + unregistered-output + component checks in a throwaway
  // worktree with NO npm install (skips only the fixed-path yaml reconcile builder when yaml is unavailable, ~2–8 s).
  // Trigger is narrowed to generator scripts, declared generated/marker copies and the manifest — never scripts/ci/**.
  const mechanicalPolicyPath = path.join(root, 'config/whimwren-mechanical-files.json');
  const generatedPatterns = existsSync(mechanicalPolicyPath) ? generatedFilePatterns(mechanicalPolicyPath) : [];
  const mechanicalInputs = ['config/whimwren-mechanical-files.json', 'scripts/ci/component-version-integration.py',
    'scripts/build_claude_code_plugin.py', 'scripts/ci/whimwren-control-source-pins.mjs',
    'scripts/ci/whimwren-merge-reconcile-source-build.mjs', `${appDir}/scripts/generate-agent-contract.mjs`, ...generatedPatterns];
  if (changed.some((entry) => matchesAny(entry.file, mechanicalInputs) || (entry.oldFile && matchesAny(entry.oldFile, mechanicalInputs)))) {
    if (existsSync(path.join(root, 'scripts/ci/component-version-integration.py'))) {
      commands.push({ cwd: '.', quiet: true, needsBase: true,
        argv: [SUITE_COMMANDS['mechanical-outputs'][0].argv[0], 'scripts/ci/component-version-integration.py', '--audit-local', '--base', mergeBase] });
    } else {
      notices.push('prepush: 命中机械生成文件改动但树里找不到 component-version-integration.py，未内联审计');
    }
  }

  // 2e838684: eslint only the changed cloud files, reporting file:line. Uses local eslint or a temporary donor junction.
  const cloudSources = changed.filter((entry) => entry.status !== 'D' &&
    /^apps\/whimwren-cloud\/.+\.(?:[cm]?[jt]sx?)$/.test(entry.file) && !entry.file.includes('/node_modules/') &&
    existsSync(path.join(root, entry.file)));
  if (cloudSources.length > 0) {
    const lintModules = findLintModules(root, { env, eslintModulesDir });
    if (lintModules) {
      commands.push({ cwd: '.', argv: ['node', fileURLToPath(import.meta.url), '--prepush-lint', '--root', '.', '--lint-modules', lintModules, ...cloudSources.map((entry) => entry.file)] });
    } else {
      notices.push(`prepush: 改动了 ${cloudSources.length} 个 cloud 源文件，但本树与主检出均无可用 eslint，未跑 lint（请在有依赖的检出执行 npm run lint）：${cloudSources.map((entry) => entry.file).slice(0, 10).join('、')}`);
    }
  }

  // No duplicate of a static command and no duplicate dynamic commands.
  const staticKeys = new Set(PREPUSH_COMMANDS.map((command) => `${command.cwd}\0${command.argv.join('\0')}`));
  const seenCommand = new Set();
  const dedupedCommands = [];
  for (const command of commands) {
    const key = `${command.cwd}\0${command.argv.join('\0')}`;
    if (staticKeys.has(key) || seenCommand.has(key)) continue;
    seenCommand.add(key);
    dedupedCommands.push(command);
  }
  return { commands: dedupedCommands, reds, notices };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPORTER_PATH = path.join(HERE, 'ci-test-failures-reporter.mjs');
// The seconds that order {tests:} and pack the plan (packShards), read next to this file (the trusted base checkout,
// the same for every shard). Written only by --write-shard-seconds.
export const SHARD_SECONDS_PATH = path.join(HERE, 'ci-shard-seconds.json');

// Tests that already fail on main (quarantine, Task 679a0c2b), by suite: each
// entry names the test file (relative to the checkout), the test's full path
// of names (describe and parent tests first) and the fingerprint of why it
// fails (ci-test-failures-reporter.mjs), with a reason. They still run. A
// failure that matches no entry exactly fails the suite, so the same test
// failing for a new reason is a new failure; a listed test that passes, or
// no longer exists, is reported so its entry can be removed.
export const knownKey = ({ file, path: names, fingerprint }) => `${file} :: ${names.join(' > ')} :: ${fingerprint}`;

// Flaky record and quarantine (S6 v3 庚′, Task 53bab9eb; PLAN-cicd-endstate-v3-20261130 §2.2, limits §3). A test that failed
// and passed when its command ran again in full (passesAgain) and a quarantined test that failed are each written, with
// knownKey's fingerprint and the warning the job showed, as one JSON line to FLAKY_RECORD_DIR under RUNNER_TEMP: the artifact
// the train reads after a run on S and records on the server (whimwren_private.ci_flaky_record_v1). The quarantine list is the
// server's (20261130160000_ci_flaky_quarantine_v1.sql): a test on it still runs and is recorded, and its failure (the same
// suite, file, names and failure fingerprint) does not fail its command. The job reads the list once at its start through the
// anonymous read QUARANTINE_RPC (withQuarantine, from jobStart: both CI entries, --run and --run-selected) and hands it to
// every suite of the job (lanes, the candidate pass) in the file
// QUARANTINE_FILE_VARIABLE names. An aid that fails only does nothing: a list that cannot be read is an empty list, said in one
// plain log line, and a record that cannot be written is left out.
export const FLAKY_RECORD_DIR = 'whimwren-flaky-record';
export const QUARANTINE_RPC = 'whimwren_ci_flaky_quarantine_v1';
export const QUARANTINE_FILE_VARIABLE = 'WHIMWREN_CI_QUARANTINE_FILE';
// The repository's public Supabase address and publishable key, from this file's own (trusted base) checkout, the way
// whimwren-work-admission.mjs resolvePublicSupabaseConfig reads its default; never the environment or the candidate.
// 应用目录是 apps/whimwren-cloud（cloud-app.mjs）。
export const QUARANTINE_CONFIG_PATH = cloudAppPath(path.join(HERE, '..', '..'), 'app', 'supabase-public-config.ts');
// The time this file gives a read of GitHub at a job's start.
const QUARANTINE_READ_TIMEOUT_MS = 20_000;
// Three tries (the usual default), a second apart, before the list is read as empty.
const QUARANTINE_READ_TRIES = 3;
const QUARANTINE_READ_BACKOFF_MS = 1000;
const RECORD_FILE = `${randomUUID()}.jsonl`;
const quarantineEntry = (entry) => entry !== null && typeof entry === 'object' && /^[a-z0-9][a-z0-9-]*$/.test(entry.suite ?? '')
  && typeof entry.file === 'string' && entry.file !== '' && Array.isArray(entry.path) && entry.path.length > 0
  && entry.path.every((name) => typeof name === 'string') && /^[0-9a-f]{16}$/.test(entry.fingerprint ?? '');

// The list as the server answers it: { entries, problem } where problem is null or why the list is empty.
export async function readQuarantine({ configFile = QUARANTINE_CONFIG_PATH, fetchImpl = fetch, readFile = readFileSync,
  timeoutMs = QUARANTINE_READ_TIMEOUT_MS, tries = QUARANTINE_READ_TRIES, backoffMs = QUARANTINE_READ_BACKOFF_MS } = {}) {
  let answer;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    answer = await readQuarantineOnce({ configFile, fetchImpl, readFile, timeoutMs });
    if (!answer.retry) break;
    if (attempt < tries && backoffMs > 0) await new Promise((resolve) => setTimeout(resolve, backoffMs * attempt));
  }
  return { entries: answer.entries, problem: answer.problem };
}

// One read; retry says the failure may pass on another try (the network, a server error), not a missing or odd answer.
async function readQuarantineOnce({ configFile, fetchImpl, readFile, timeoutMs }) {
  try {
    let text;
    try { text = readFile(configFile, 'utf8'); } catch { return { entries: [], problem: `no public configuration (${configFile})` }; }
    const config = /return \{ url: "(https:\/\/[^"]+)", key: "(sb_publishable_[A-Za-z0-9_-]+)" \};/.exec(text);
    if (!config) return { entries: [], problem: `no recognizable public configuration in ${configFile}` };
    const key = config[2];
    // Only the network part may pass on another try: a request that fails or times out, a body that is not read.
    let response, body;
    try {
      response = await fetchImpl(`${config[1].replace(/\/$/, '')}/rest/v1/rpc/${QUARANTINE_RPC}`, {
        method: 'POST', body: '{}', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' },
      });
      body = await response.text();
    } catch (error) {
      return { entries: [], problem: `${error?.name ?? 'Error'}: ${error?.cause?.code ?? error?.message ?? error}`, retry: true };
    }
    if (response.status !== 200) return { entries: [], problem: `HTTP ${response.status} ${body.slice(0, 200)}`, retry: response.status >= 500 || response.status === 429 };
    const answer = JSON.parse(body);
    if (answer === null || typeof answer !== 'object' || !Array.isArray(answer.entries)) return { entries: [], problem: 'the answer has no entries' };
    return { entries: answer.entries.filter(quarantineEntry)
      .map(({ suite, file, path: names, fingerprint, origin }) => ({ suite, file, path: names, fingerprint, origin })), problem: null };
  } catch (error) {
    return { entries: [], problem: `${error?.name ?? 'Error'}: ${error?.cause?.code ?? error?.message ?? error}` };
  }
}

// At a job's start: the list in a file of the job's temporary directory, named in the environment the suites get.
export async function withQuarantine(env, { read = readQuarantine, log = console.log } = {}) {
  let entries = [];
  try {
    const answer = await read();
    entries = answer.entries;
    log(answer.problem ? `隔离名单取不到，按空名单跑：${answer.problem}` : `隔离名单 ${entries.length} 条`);
    const file = path.join(env.RUNNER_TEMP || os.tmpdir(), `whimwren-quarantine-${randomUUID()}.json`);
    writeFileSync(file, JSON.stringify(entries));
    return { ...env, [QUARANTINE_FILE_VARIABLE]: file };
  } catch (error) {
    log(`隔离名单取不到，按空名单跑：${error?.message ?? error}`);
    const rest = { ...env };
    delete rest[QUARANTINE_FILE_VARIABLE];
    return rest;
  }
}

// The list the job's start wrote; none, or one that cannot be read, is empty.
export function readQuarantineFile(env = process.env) {
  const file = env.WHIMWREN_CI_QUARANTINE_FILE;
  if (!file) return [];
  try {
    const entries = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(entries) ? entries.filter(quarantineEntry) : [];
  } catch {
    return [];
  }
}

// One line per test to the record (the artifact); kind 'flaky' (failed, then passed when its command ran again) or
// 'quarantined' (failed while on the list).
// A line of no run (no GITHUB_RUN_ID) is not written: the reader (whimwren-train-flaky.mjs) drops it (task f44b11aa).
function recordTests(id, kind, events, warningOf, { env, log }) {
  if (!env.RUNNER_TEMP || !env.GITHUB_RUN_ID || events.length === 0) return;
  try {
    const dir = path.join(env.RUNNER_TEMP, FLAKY_RECORD_DIR);
    mkdirSync(dir, { recursive: true });
    appendFileSync(path.join(dir, RECORD_FILE), events.map((event) => `${JSON.stringify({ v: 1, kind, suite: id,
      // B5-T1 过渡：记录给服务器的文件按规范形（旧位置），和隔离名单的键一致。
      file: typeof event.file === 'string' ? canonicalCloudPath(event.file) : event.file,
      path: event.path, fingerprint: event.fingerprint, sha: env.GITHUB_SHA ?? null, run_id: env.GITHUB_RUN_ID ?? null,
      run_attempt: env.GITHUB_RUN_ATTEMPT ?? null, warning: warningOf(event) })}\n`).join(''));
  } catch (error) {
    log(`${id}: the flaky record was not written (${error?.message ?? error})`);
  }
}

export function unitTestFiles(cwd, spawn = spawnSync, env = process.env) {
  const result = spawn(process.execPath, ['scripts/select-tests.mjs', 'unit', '--list'], { cwd, encoding: 'utf8', env: testEnv(env) });
  if (result.status !== 0 || typeof result.stdout !== 'string') throw new Error('select-tests --list failed');
  return result.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

export function globToRegExp(glob) {
  let source = '';
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i];
    if (char === '*' && glob[i + 1] === '*') {
      source += '.*';
      i += 1;
      if (glob[i + 1] === '/') i += 1;
    } else if (char === '*') source += '[^/]*';
    else source += char.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

const matchesAny = (file, patterns) => patterns.some((pattern) => globToRegExp(pattern).test(file));

// files: repository paths changed, or null when they are unknown. A renamed
// file counts under both names (listPullRequestFiles returns both).
// platform: 'linux' or 'win32' keeps only the suites declared for it
// (SUITE_PLATFORMS), whatever selected them, also when every suite is selected;
// null (callers that are not a CI job, such as local-verify) keeps them all.
export function selectSuites(check, files, platform = null) {
  const suites = SUITES[check];
  if (!suites) throw new Error(`unknown check: ${check}`);
  if (platform !== null && !PLATFORMS.includes(platform)) throw new Error(`unknown platform: ${platform}`);
  const ids = Object.keys(suites).filter((id) => platform === null || suitePlatforms(id).includes(platform));
  if (files === null) return { suites: ids, reason: 'changed files unknown: every suite runs' };
  if (files.some((file) => matchesAny(file, SELECT_ALL))) {
    return { suites: ids, reason: 'the selection or the required-check workflow changed: every suite runs' };
  }
  const selected = ids.filter((id) => files.some((file) => matchesAny(file, suites[id])));
  return { suites: selected, reason: selected.length === 0 ? 'no file this check covers changed' : 'selected by changed paths' };
}

// Task cb5017b6: the selection of the trusted table, then the suites the candidate at root adds to the check (candidateSuites),
// each selected whole whatever changed: a pull request that adds a suite runs it. A candidate table that cannot be read
// keeps the trusted selection and is returned as the error, which fails the check.
export function selectWithCandidate(check, files, platform, root, { trusted, env, withPlatforms } = {}) {
  const selection = selectSuites(check, files, platform);
  let added = [];
  try {
    added = candidateSuites(check, root, { platform, env, withPlatforms, ...(trusted ? { trusted } : {}) });
  } catch (error) {
    return { selection, error };
  }
  if (added.length === 0) return { selection, error: null };
  const ids = added.map(({ id }) => id);
  return { selection: { suites: [...selection.suites, ...ids], added,
    reason: `${selection.reason}; the candidate adds ${ids.join(', ')}: each runs whole` }, error: null };
}

export async function listPullRequestFiles({ repository, number, token, fetchImpl = fetch }) {
  const files = [];
  for (let page = 1; page <= FILE_LIMIT / 100; page += 1) {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}/pulls/${number}/files?per_page=100&page=${page}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
    });
    if (!response.ok) return null;
    const batch = await response.json();
    if (!Array.isArray(batch)) return null;
    for (const entry of batch) {
      if (typeof entry?.filename !== 'string') return null;
      files.push(entry.filename);
      if (typeof entry.previous_filename === 'string') files.push(entry.previous_filename);
    }
    if (batch.length < 100) return files;
  }
  return null; // at GitHub's listing limit: the list may be incomplete
}

export async function changedFiles({ event, env, fetchImpl = fetch }) {
  const number = event?.pull_request?.number;
  if (!Number.isInteger(number) || !env.GITHUB_TOKEN || !env.GITHUB_REPOSITORY) return null;
  try {
    return await listPullRequestFiles({ repository: env.GITHUB_REPOSITORY, number, token: env.GITHUB_TOKEN, fetchImpl });
  } catch {
    return null;
  }
}

// --shard: each of the n jobs reads the changed files itself, and a push while they start could give them different lists,
// so different selections (review H1). A list counts only when the pull request's head is still the event's once it has
// been read; any doubt runs every suite (null), which takes in every other shard's selection, so no unit is left out.
export async function shardChangedFiles({ event, env, fetchImpl = fetch }) {
  const head = event?.pull_request?.head?.sha;
  if (typeof head !== 'string' || !head) return null;
  const files = await changedFiles({ event, env, fetchImpl });
  if (!files) return null;
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/pulls/${event.pull_request.number}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${env.GITHUB_TOKEN}`, 'x-github-api-version': '2022-11-28' },
    });
    if (!response.ok) return null;
    return (await response.json())?.head?.sha === head ? files : null;
  } catch {
    return null;
  }
}

export function outputLines(check, selection) {
  const apps = [...appDependencies(selection.suites), ...(selection.added ?? []).map(({ app }) => app).filter(Boolean)];
  return [
    `suites=${JSON.stringify(selection.suites)}`,
    `app_deps=${JSON.stringify([...new Set(apps)].sort())}`,
    ...Object.keys(SUITES[check]).map((id) => `run_${id.replace(/-/g, '_')}=${selection.suites.includes(id)}`),
  ];
}

// The test files a Node test process runs at once (FABLE-ci-10min-20261119 7.3): the database tests always, the unit tests
// in a hosted job (GITHUB_ACTIONS), max(2, min(4, floor(cores / 4))); a local run keeps the unit tests at 2, as the local
// limits (two suites at once) assume.
export function testConcurrency(cores = os.availableParallelism()) {
  return Math.max(2, Math.min(4, Math.floor(cores / 4)));
}

// The test files one command runs at once (task 33670baf): node --test takes its last --test-concurrency=N, a hosted job's
// {db-concurrency} or {unit-concurrency} testConcurrency, and otherwise Node's own default, availableParallelism - 1 (at
// least 1). Every other command (python -m unittest, a script) runs its files one after another. residentFilePool's
// limit and affected-plan.mjs's wall-clock estimate both read it here.
export function commandConcurrency(argv, cores = os.availableParallelism()) {
  if (argv[0] !== 'node' || !argv.includes('--test')) return 1;
  for (let at = argv.length - 1; at >= 0; at -= 1) {
    if (argv[at] === '{db-concurrency}' || argv[at] === '{unit-concurrency}') return testConcurrency(cores);
    const limit = /^--test-concurrency=(\d+)$/.exec(argv[at]);
    if (limit && Number(limit[1]) >= 1) return Number(limit[1]);
  }
  return Math.max(1, cores - 1);
}

// The wall-clock seconds of files that run `concurrency` at a time (task 33670baf): no less than the longest file, and no
// less than their sum spread over the slots.
export function wallSeconds(seconds, concurrency = 1) {
  if (seconds.length === 0) return 0;
  return Math.max(Math.max(...seconds), seconds.reduce((sum, value) => sum + value, 0) / Math.max(1, concurrency));
}

// No base commit: unset, empty, or GitHub's all-zero SHA. expandArgv refuses {base} then, executeSuite refuses the suite.
const missingBase = (base) => !base || /^0+$/.test(base);
const BASE_REQUIRED = 'CI_BASE_SHA is required for this suite';
const TEST_LIST = /^\{tests:(.+)\}$/;
// fleet-publish-chain.e2e.test.mjs and fleet-publish-prereq-cache.e2e.test.mjs run only in the fleet-publish-chain suite (win32):
// they rehearse the whole publish chain, need the whimwren-cloud dependencies and a Windows world; resident-node's {tests:rollout/test}
// must not take them (task e4117208 T4; task 00d4a449 split them into two solo shards).
const EXCLUDED_TEST_FILES = new Set(['rollout/test/fleet-publish-chain.e2e.test.mjs',
  'rollout/test/fleet-publish-prereq-cache.e2e.test.mjs']);

// hosted: a CI job's expansion. The trusted side passes it and its core count to the candidate's (readCandidate), whose
// environment has no GITHUB_ACTIONS (test-env.mjs keep), so both sides expand the same command alike.
export function expandArgv(argv, { cwd, root, base, report, listUnit = () => unitTestFiles(cwd),
  hosted = process.env.GITHUB_ACTIONS === 'true', cores = os.availableParallelism(), seconds, shardSecondsFile }) {
  let unit = null;
  const units = () => (unit ??= listUnit());
  const listed = [];
  const expanded = argv.flatMap((arg) => {
    if (arg === '{ci-script-tests}') {
      if (!root) throw new Error('{ci-script-tests} needs the checkout root');
      return ciScriptTests(root, cwd, units());
    }
    if (arg === '{unit-tests}') {
      const files = units();
      // An empty list would make `node --test` run every file it finds.
      if (files.length === 0) throw new Error('no unit test files');
      return files;
    }
    if (arg === '{db-concurrency}') return [`--test-concurrency=${testConcurrency(cores)}`];
    if (arg === '{unit-concurrency}') return [`--test-concurrency=${hosted ? testConcurrency(cores) : 2}`];
    const tests = TEST_LIST.exec(arg);
    if (tests) {
      const files = readdirSync(path.join(cwd, tests[1])).filter((name) => name.endsWith('.test.mjs'))
        .filter((name) => !EXCLUDED_TEST_FILES.has(`${tests[1]}/${name}`)).sort()
        .map((name) => `${tests[1]}/${name}`);
      if (files.length === 0) throw new Error(`no test files in ${tests[1]}`);
      // Candidate comparison keeps the declared list order, including when the trusted selector predates timing.
      if (seconds === undefined && shardSecondsFile === undefined) return files;
      listed.push(...files);
      return files.map(() => null);
    }
    if (arg === '{base}') {
      if (missingBase(base)) throw new Error(BASE_REQUIRED);
      return [base];
    }
    if (arg === '{report}') return [report];
    return [arg];
  });
  if (listed.length === 0) return expanded;
  const table = seconds ?? readShardSeconds(shardSecondsFile).table;
  const directory = posixPath(path.relative(root ?? cwd, cwd));
  const weight = (file) => table.get(tableKey(table, path.posix.join(directory, file))) ?? Infinity;
  listed.sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0));
  let at = 0;
  return expanded.map((arg) => arg ?? listed[at++]);
}

// {ci-script-tests}: the *.test.mjs files directly in CI_SCRIPT_TEST_DIRS (from the checkout root) that run in no other
// way here, sorted, relative to cwd; a new file joins without an edit (defect ddc94356; FABLE-tests-outside-required-
// suites-20261121, addendum ruling 1). Left out: what an application unit test (unit, relative to cwd) imports, and the
// admission self-tests, which run in their own suite whenever their code changes, keep their own known failures and
// print GitHub annotations; with both, the tests they import. Other suite-listed tests, such as the selection test,
// check the whole repository but run only when a few files change: they stay.
export const CI_SCRIPT_TEST_DIRS = ['scripts', 'scripts/ci', 'scripts/ci/runner-jit', 'scripts/ci/self-hosted', 'scripts/runner'];
// The module specifiers a file names, read as apps/whimwren-cloud/scripts/select-tests.mjs reads them (its SPECIFIER_PATTERNS;
// check-tests-covered.test.mjs holds the two equal). Kept here because this file is loaded alone (local-verify copies it).
export const IMPORT_PATTERNS = [
  /\b(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];
const importSpecifiers = (source) => IMPORT_PATTERNS.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1]));
export function ciScriptTests(root, cwd, unit) {
  const source = (file) => {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  };
  const covered = new Set();
  for (const file of unit.map((name) => path.resolve(cwd, name))) {
    for (const specifier of importSpecifiers(source(file))) covered.add(path.resolve(path.dirname(file), specifier));
  }
  for (const command of SUITE_COMMANDS['admission-self-tests']) {
    for (const arg of command.argv) if (arg.endsWith('.test.mjs')) covered.add(path.resolve(root, command.cwd, arg));
  }
  for (const file of covered) { // the Set visits what is added
    if (!file.endsWith('.test.mjs')) continue;
    for (const specifier of importSpecifiers(source(file))) {
      if (specifier.startsWith('.')) covered.add(path.resolve(path.dirname(file), specifier));
    }
  }
  const files = CI_SCRIPT_TEST_DIRS.flatMap((dir) => (existsSync(path.join(root, dir)) ? readdirSync(path.join(root, dir), { withFileTypes: true }) : [])
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mjs')).map((entry) => `${dir}/${entry.name}`))
    .filter((file) => !covered.has(path.resolve(root, file))).sort();
  if (files.length === 0) throw new Error(`no CI-script test files under ${root}`);
  return files.map((file) => path.relative(cwd, path.join(root, file)).replaceAll('\\', '/'));
}

const real = (file) => {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};

// Reads the reporter's JSON lines (ci-test-failures-reporter.mjs). Files are
// made relative to the checkout root with forward slashes, both sides resolved
// to real paths (Node reports a test file's real path; a runner directory may
// sit behind a link), so entries match on any runner.
export function readReport(text, root) {
  const events = [];
  let metronome = null;
  const base = root ? real(root) : null;
  const normalized = new Map();
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return { events, summary: null, metronome, corrupt: true };
    }
    if (base) {
      for (const key of ['file', 'wallFile']) {
        const file = event[key];
        if (typeof file !== 'string') continue;
        if (!normalized.has(file)) normalized.set(file, posixPath(path.relative(base, real(file))));
        event[key] = normalized.get(file);
      }
    }
    if (event.type === 'metronome' && Number.isSafeInteger(event.n)
        && (event.n === 0 ? event.median_ms === null : event.n > 0 && Number.isFinite(event.median_ms) && event.median_ms > 0)) {
      metronome = event;
    }
    events.push(event);
  }
  return { events, summary: events.find((event) => event.type === 'summary') ?? null, metronome, corrupt: false };
}

// The verdict of a run with known failures. It fails on: any failure that is
// not exactly a known entry; an exit other than 0 or 1 (a signal, a timeout,
// a crash of the runner); a report without the run's summary (the runner did
// not finish); or a nonzero exit with no failure in the report.
export function knownFailureVerdict({ status, report, known }) {
  const keys = new Map(known.map((entry) => [knownKey(entry), entry]));
  const failures = report.events.filter((event) => event.type === 'fail');
  const unexpected = failures.filter((event) => !keys.has(knownKey(event)));
  const expected = failures.filter((event) => keys.has(knownKey(event)));
  const where = (entry) => `${entry.file} :: ${entry.path.join(' > ')}`;
  const failedAt = new Set(failures.map(where));
  const passedAt = new Set(report.events.filter((event) => event.type === 'pass').map(where));
  const fixed = known.filter((entry) => passedAt.has(where(entry)) && !failedAt.has(where(entry)));
  const missing = known.filter((entry) => !passedAt.has(where(entry)) && !failedAt.has(where(entry)));
  const problems = [];
  if (report.corrupt) problems.push('the test report is not readable');
  if (!report.summary) problems.push('the test run did not finish (no summary in the report)');
  if (status !== 0 && status !== 1) problems.push(`the test runner exited ${status}`);
  if (status === 1 && failures.length === 0) problems.push('the test runner failed without a failing test in the report');
  if (status === 0 && failures.length > 0) problems.push('the report has failures but the runner exited 0');
  return { ok: problems.length === 0 && unexpected.length === 0, problems, unexpected, expected, fixed, missing };
}

// Windows ships npm/npx as .cmd shims, which spawn cannot start without a shell
// (ENOENT, or EINVAL since the CVE-2024-27980 fix). Run npm's own JS entry with this
// node instead: no shell, so no quoting or argument injection. Elsewhere unchanged.
const NPM_ENTRIES = { npm: 'npm-cli.js', npx: 'npx-cli.js' };
export function resolveCommand(argv, { platform = process.platform, nodePath = process.execPath, exists = existsSync } = {}) {
  const entry = NPM_ENTRIES[argv[0]];
  if (platform !== 'win32' || !entry) return argv;
  const script = path.win32.join(path.win32.dirname(nodePath), 'node_modules', 'npm', 'bin', entry);
  return exists(script) ? [nodePath, script, ...argv.slice(1)] : argv;
}

// The environment of every suite child (test marker, listed variables, fake identity) is test-env.mjs; local-verify.mjs reads it too.
export {
  FAKE_GITHUB_TOKEN, GH_PLACEHOLDER, KEEP_VARIABLE, TEST_ENV_RULES, TEST_ENV_VERSION, TEST_GIT_IDENTITY, fakeIdentityEnv, keptVariables, ownIdentityDir, testEnv,
} from './test-env.mjs';
// The command line marks its own environment first, before any child starts (the unit-test listing included), when it runs
// suites: --run, --run-selected, --run-files, and --run-prepush; it also makes the run's fake identity
// directory (Task 2ee162c2). --check runs nothing and is left as it is.
// Read when this module loads, before main marks its own environment: true only in a process a test started.
const STARTED_UNDER_TEST = process.env.WHIMWREN_UNDER_TEST === '1';
export function markTestRun(argv, env) {
  if (!['--run', '--run-selected', '--run-files', '--run-prepush'].some((flag) => argv.includes(flag))) return;
  env.WHIMWREN_UNDER_TEST = '1';
  const identityDir = ownIdentityDir(env);
  env.WHIMWREN_TEST_IDENTITY_DIR = identityDir;
}
// A run whose identity directory cannot be made does not start (ruling 11-20 "补：止血 PR 第四轮" §1).
export const TEST_IDENTITY_EXIT = 71;

// --run-files: the suite's own commands with the test-file operands replaced by
// the named files. Only the operands change, so the command is the one CI runs.
// A command that cannot take a named file is skipped (lint, build, validators,
// drills); a named file no command takes is refused before anything starts.
const posixPath = (file) => file.replaceAll('\\', '/');
// B5-T1 过渡：命令表的 cwd 按旧位置写（apps/whimwren-cloud）；对着一个检出跑时换成那里实际的应用目录（cloud-app.mjs，先新后旧），
// 之后的路径（展开、--run-files、分片、缺文件判断）都是这个检出里的真实路径。不在应用目录下的命令原样。
export function commandIn(root, command) {
  if (!root || typeof command?.cwd !== 'string') return command;
  const cwd = cloudPathIn(root, command.cwd);
  return cwd === posixPath(command.cwd) ? command : { ...command, cwd };
}
// B5-T1 过渡：秒数表的键按旧位置写；挪动后的文件键和命令键（其中的 cwd）按规范形（旧位置）查表。
const canonicalShardKey = (key) => key.replace(/(^|\()apps\/whimwren-cloud(?=[/)]|$)/g, '$1apps/whimwren-cloud');
const tableKey = (table, key) => (table.has(key) ? key : canonicalShardKey(key));
const operandsAfter = (argv, index) => argv.slice(index + 1).filter((arg) => !arg.startsWith('-'));
const optionValue = (argv, flag) => argv[argv.indexOf(flag) + 1];
// Switches the lists use after the anchor (--test, -m unittest) that take no value. After it, an element that follows any other switch
// without = may be that switch's value (--test-name-pattern foo, --import ./setup.mjs, -k foo): dropping the other operands
// would drop it too, so such a command cannot be planned (gap A L1). A switch missing here only runs the whole command.
const VALUELESS_SWITCHES = new Set(['--test-force-exit']);
const takesSeparateValue = (argv, anchor) => argv.some((arg, i) => i > anchor + 1 && !arg.startsWith('-')
  && argv[i - 1].startsWith('-') && !argv[i - 1].includes('=') && !VALUELESS_SWITCHES.has(argv[i - 1]));

export function filterCommand(command, argv, named) {
  const repo = (operand) => path.posix.join(command.cwd, posixPath(operand));
  const result = { runs: [], matched: [], accepts: [] };
  const testAt = argv.indexOf('--test');
  const unittestAt = argv.findIndex((arg, i) => arg === 'unittest' && argv[i - 1] === '-m');
  const listAt = testAt >= 0 ? testAt : unittestAt >= 0 && argv[unittestAt + 1] !== 'discover' ? unittestAt : -1;
  if (listAt >= 0 && takesSeparateValue(argv, listAt)) return result;
  if (testAt >= 0) {
    const files = operandsAfter(argv, testAt);
    result.accepts = files.map(repo);
    const kept = new Set(files.filter((file) => named.has(repo(file))));
    if (kept.size > 0) {
      result.runs = [argv.filter((arg, i) => i <= testAt || arg.startsWith('-') || kept.has(arg))];
      result.matched = [...kept].map(repo);
    }
  } else if (unittestAt >= 0 && argv[unittestAt + 1] === 'discover') {
    const directory = repo(optionValue(argv, '-s'));
    const pattern = optionValue(argv, '-p') ?? 'test*.py';
    result.accepts = [`${directory}/${pattern}`];
    for (const file of named) {
      if (path.posix.dirname(file) !== directory || !globToRegExp(pattern).test(path.posix.basename(file))) continue;
      const argvFor = [...argv];
      argvFor[argv.indexOf('-p') + 1] = path.posix.basename(file);
      result.runs.push(argvFor);
      result.matched.push(file);
    }
  } else if (unittestAt >= 0) {
    // A file operand, or a dotted module name (tests.test_x is tests/test_x.py under cwd).
    const fileOf = (arg) => (/[\\/]/.test(arg) || arg.endsWith('.py') ? arg
      : /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(arg) ? `${arg.replaceAll('.', '/')}.py` : null);
    const operands = operandsAfter(argv, unittestAt).filter(fileOf);
    result.accepts = operands.map((arg) => repo(fileOf(arg)));
    const kept = new Set(operands.filter((arg) => named.has(repo(fileOf(arg)))));
    if (kept.size > 0) {
      result.runs = [argv.filter((arg, i) => i <= unittestAt || arg.startsWith('-') || kept.has(arg))];
      result.matched = [...kept].map((arg) => repo(fileOf(arg)));
    }
  } else {
    // A script, alone or followed by the test files it runs (whimwren-real-database.mjs): naming any of them runs the command.
    const operands = operandsAfter(argv, 0);
    if (operands.length >= 1 && /\.(mjs|py)$/.test(operands[0]) && operands.slice(1).every((operand) => /\.test\.mjs$/.test(operand))) {
      result.accepts = operands.map(repo);
      const kept = operands.filter((operand) => named.has(repo(operand)));
      if (kept.length > 0) {
        result.runs = [argv];
        result.matched = kept.map(repo);
      }
    }
  }
  return result;
}

// The test files a candidate command only adds to a trusted command of the same directory: the trusted argv is a
// subsequence of the candidate's and every other element is a new test file operand, as --run-files recognises one
// (filterCommand). Null for any other change (a switch, a changed or removed element): that command is added whole.
function addedTestFiles(command, baseline) {
  for (const trusted of baseline) {
    if (trusted.cwd !== command.cwd) continue;
    const extra = [];
    let next = 0;
    for (const arg of command.argv) {
      if (next < trusted.argv.length && arg === trusted.argv[next]) next += 1;
      else extra.push(arg);
    }
    if (next < trusted.argv.length || extra.length === 0 || new Set(extra).size !== extra.length) continue;
    if (extra.some((arg) => arg.startsWith('-') || /^\{.*\}$/.test(arg) || trusted.argv.includes(arg))) continue;
    const files = extra.map((arg) => path.posix.join(command.cwd, posixPath(arg)));
    const { runs, matched } = filterCommand(command, command.argv, new Set(files));
    if (runs.length === 1 && matched.length === new Set(files).size) return files;
  }
  return null;
}

// The argv a suite command runs: its placeholders expanded and, for a command that only adds test files to a trusted one
// (requiredCommands), just those files, planned as --run-files plans them.
export function commandArgv(command, options) {
  const argv = command.expanded ? command.argv : expandArgv(command.argv, options);
  if (!command.files) return argv;
  const [only] = filterCommand(command, argv, new Set(command.files)).runs;
  if (!only) throw new Error(`cannot run only the added test files of (${command.cwd}) ${command.argv.join(' ')}`);
  return only;
}

// --shard i/n splits the full plan of a check on this platform, then runs only the selected suites' units in plan order.
// A file-list command contributes one unit per file. Other commands contribute one whole unit, except trusted `every`
// commands, which run on every shard outside the partition. A shard falling back to selecting every suite still gives
// each unit of the real selection to the same shard (REVIEW-hosted-speed-b3-20261124 H1).
export function parseShard(text) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(String(text ?? ''));
  if (!match || Number(match[1]) > Number(match[2])) throw new Error(`--shard takes i/n with 1 <= i <= n: ${text}`);
  return { index: Number(match[1]), total: Number(match[2]) };
}

const validShardKey = (key) => key.length > 0 && !key.startsWith('/') && !key.includes('\\');

// ci-shard-seconds.json as a Map of file or command key -> whole seconds. A table that is missing or not that shape is an empty
// one (problem says why): an aid that fails only does nothing, it never stops a shard (FABLE-hosted-win-shard-balance §1.3).
export function readShardSeconds(file = SHARD_SECONDS_PATH) {
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    return { table: new Map(), problem: `${path.basename(file)} cannot be read (${error?.code ?? error?.message ?? error}); every unit weighs 1` };
  }
  const entries = data && typeof data === 'object' && !Array.isArray(data) ? Object.entries(data) : null;
  const valid = entries && entries.every(([key, value]) => validShardKey(key) && Number.isSafeInteger(value) && value > 0);
  if (!valid) return { table: new Map(), problem: `${path.basename(file)} is not {"<file or command key>": whole seconds}; every unit weighs 1` };
  return { table: new Map(entries), problem: null };
}

// The shard seconds of one run (block G1, task 1c677eab): a workflow hands over the table the latest green staging run
// measured, as WHIMWREN_SHARD_SECONDS_JSON, and every shard of that run packs by the same bytes. Valid by readShardSeconds'
// rules (a whole object of legal keys and positive whole seconds) and non-empty, it is written to a file under the temporary
// directory and used as the shard seconds; unusable or empty it falls back to the checked-in table and says why on one line,
// and not set at all it is the checked-in table as before, with nothing to explain. An aid that fails only does nothing
// (FABLE-hosted-win-shard-balance §1.3): this never stops a shard, and the table means exactly what the checked-in one means
// (readShardSeconds reads it back).
export function shardSecondsFileFromEnv(env = process.env, tmpdir = os.tmpdir(), log = console.log) {
  const fallback = (reason) => {
    log(`shard seconds: ${reason}; 用仓库表 ${path.basename(SHARD_SECONDS_PATH)}`);
    return SHARD_SECONDS_PATH;
  };
  const name = 'WHIMWREN_SHARD_SECONDS_JSON';
  const json = env[name];
  if (typeof json !== 'string' || json.trim() === '') {
    log(`shard seconds: 来源=仓库表, 键数=${readShardSeconds(SHARD_SECONDS_PATH).table.size}`);
    return SHARD_SECONDS_PATH;
  }
  let data;
  try {
    data = JSON.parse(json);
  } catch (error) {
    return fallback(`${name} 不是 JSON（${error?.message ?? error}）`);
  }
  const entries = data && typeof data === 'object' && !Array.isArray(data) ? Object.entries(data) : null;
  if (!entries || entries.length === 0) return fallback(`${name} 是空表`);
  if (!entries.every(([key, value]) => validShardKey(key) && Number.isSafeInteger(value) && value > 0)) {
    return fallback(`${name} 不是 {"<file or command key>": whole seconds}`);
  }
  const file = path.join(mkdtempSync(path.join(tmpdir, 'whimwren-shard-seconds-env-')), 'ci-shard-seconds.json');
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  log(`shard seconds: 来源=环境表, 键数=${entries.length}; ${name} 的 ${entries.length} 个键写入 ${path.basename(file)}`);
  return file;
}

function shardFiles(command, argv) {
  const testAt = argv.indexOf('--test');
  const unittestAt = argv.findIndex((arg, i) => arg === 'unittest' && argv[i - 1] === '-m');
  const anchor = testAt >= 0 ? testAt : argv[unittestAt + 1] === 'discover' ? -1 : unittestAt;
  if (anchor < 0) return [];
  const { accepts } = filterCommand(command, argv, new Set());
  // A mixed operand list must run whole: narrowing it would erase the non-file operands (review M1).
  return accepts.length === operandsAfter(argv, anchor).length && new Set(accepts).size === accepts.length ? accepts : [];
}

// Use the declared argv so placeholders such as {base} and {report} do not change the key on each job.
// The interpreter is spelled python on every host (PYTHON is python3 on Linux, python on Windows): one key, one table entry.
export const wholeShardKey = ({ id, command }) => `${id} (${command.cwd}) ${command.argv.map((arg, at) => (at === 0 && arg === 'python3' ? 'python' : arg)).join(' ')}`
  .replaceAll('\\', '/');

// LPT over the whole plan, with ties in plan and shard-number order. Candidate additions use the loads the trusted units
// leave behind, so an addition never changes where a trusted unit runs. Equal file keys in different commands are timed by
// the same table entry but remain separate units of those commands.
// Task 666dd26a (PLAN-666dd26a-shard-packing-20261211 §二): with monoSeconds (hosted Windows ci-suites pass 200), a timed
// unit whose weight reaches it takes an empty shard and keeps it — no other unit joins that shard — and the remaining units
// break load ties by fewest units, then lowest shard number. Without monoSeconds the assignment is the old one, unit for unit.
export function packShards(steps, { total, seconds = new Map(), monoSeconds = null }) {
  const loads = new Array(total).fill(0);
  const counts = new Array(total).fill(0);
  const packed = steps.map((step) => {
    const { command, argv } = step;
    const accepts = command.every ? [] : shardFiles(command, argv);
    const keys = command.every ? [] : accepts.length > 0 ? accepts : [wholeShardKey(step)];
    const units = keys.map((key) => {
      const value = seconds.get(tableKey(seconds, key));
      return { key, weight: Number.isSafeInteger(value) && value > 0 ? value : 1, timed: seconds.has(tableKey(seconds, key)),
        ...(command.soloShard ? { solo: true } : {}) };
    });
    return { ...step, accepts, units };
  });
  // 审查须改 2：locked 在批循环外建一次，候选新增批（expanded）也避开已独占的片。
  const locked = monoSeconds === null ? null : new Set();
  for (const added of [false, true]) {
    const units = packed.filter(({ command }) => Boolean(command.expanded) === added).flatMap((step) => step.units);
    units.sort((a, b) => b.weight - a.weight);
    if (locked !== null) {
      // Task 493d9237: a unit of a soloShard command takes an empty shard first, timed or not (a new file has no entry yet).
      // More solo units than empty shards: the rest fall back to the ordinary packing below, no error.
      for (const unit of units) {
        if (!unit.solo) continue;
        const free = loads.findIndex((load, at) => load === 0 && !locked.has(at));
        if (free === -1) break;
        unit.shard = free + 1;
        loads[free] += unit.weight;
        counts[free] += 1;
        locked.add(free);
      }
      for (const unit of units) {
        if (unit.shard !== undefined || !unit.timed || unit.weight < monoSeconds) continue;
        const free = loads.findIndex((load, at) => load === 0 && !locked.has(at));
        if (free === -1) break;
        unit.shard = free + 1;
        loads[free] += unit.weight;
        counts[free] += 1;
        locked.add(free);
      }
    }
    for (const unit of units) {
      if (unit.shard !== undefined) continue;
      let best = -1;
      for (let at = 0; at < loads.length; at += 1) {
        if (locked !== null && locked.has(at)) continue;
        if (best === -1) { best = at; continue; }
        if (loads[at] < loads[best]
          || (locked !== null && loads[at] === loads[best] && counts[at] < counts[best])) best = at;
      }
      if (best === -1) {
        for (let at = 0; at < loads.length; at += 1) {
          if (best === -1 || loads[at] < loads[best]) best = at;
        }
      }
      unit.shard = best + 1;
      loads[best] += unit.weight;
      counts[best] += 1;
    }
  }
  return packed;
}

export function shardPart({ command, argv, accepts, units }, index) {
  if (command.every) return { argv, units: 0, files: null };
  if (accepts.length === 0) return { argv: units[0].shard === index ? argv : null, units: 1, files: null };
  const files = new Set(units.filter((unit) => unit.shard === index).map((unit) => unit.key));
  if (files.size === 0) return { argv: null, units: units.length, files: null };
  const { runs, matched } = filterCommand(command, argv, files);
  if (runs.length !== 1 || matched.length !== files.size) throw new Error(`cannot shard (${command.cwd}) ${argv.join(' ')}`);
  return { argv: runs[0], units: units.length, files, listed: new Set(accepts) };
}

// Prefer the file's wall clock. Earlier reporters and runs without an isolated file fall back to the top-level tests.
export function shardSecondsOf(report, files) {
  const tests = new Map();
  const wall = new Map();
  for (const event of report.events) {
    if (!Number.isFinite(event.ms)) continue;
    if (event.type === 'end' && event.nesting === 0) {
      const file = event.wallFile ?? (event.name === event.file ? event.file : null);
      if (files.has(file)) wall.set(file, event.ms);
    } else if ((event.type === 'pass' || event.type === 'fail') && files.has(event.file)) {
      tests.set(event.file, (tests.get(event.file) ?? 0) + event.ms);
    }
  }
  const ms = new Map([...tests, ...wall]);
  return Object.fromEntries([...ms.keys()].sort().map((file) => [file, Math.round(ms.get(file) / 100) / 10]));
}

function logFileSeconds(id, report, command, argv, log) {
  const files = new Set(filterCommand(command, argv, new Set()).accepts);
  const timed = report ? shardSecondsOf(report, files) : {};
  log(`${id}: file-seconds ${JSON.stringify(timed)} metronome ${report?.metronome?.median_ms ?? 'null'}`);
}

// Gap A (FABLE r8 B2): the trusted list first, in its order and with its policy, even if the PR removes or replaces a
// command; then the commands the candidate's selector adds to the suite. Serial runs read the candidate after the
// baseline commands run, and sharded runs read it while planning. When the selector is another file, its bytes say
// nothing about the modules it imports. A separate Node process exports the candidate's list, and only what it prints, once validated here,
// can add a command; candidate code never runs inside the process that decides which commands passed. A candidate command
// that only adds test files to a trusted command runs just those files, and none carries a policy. A checkout without
// scripts/ci adds nothing; one with scripts/ci but no selector moved or deleted it, so what it adds cannot be read and the
// suite fails.
// The permission flags are no boundary of any kind (FABLE-new-suite-run-points-20261121 §3): the commands list may start
// processes (--allow-child-process), which the permission model does not follow, the model follows symbolic links and the
// network is open. They only keep an unintended write out. This guards against a change that would run less, swap a command
// or widen the known failures by editing the selection, not against hostile code: that is for the protected-path rules and
// review, and the suite commands run the candidate's code with the same user and environment anyway. What still holds:
// candidate code never runs in the process that decides; the candidate only adds commands; what it adds carries no policy;
// suite names, platforms and application dependencies are validated before they reach GITHUB_OUTPUT. The child gets the
// suite environment (no real token), but its parent's token is readable to a process of the same user, so a step that holds
// a token with write access or any secret must never call this selector with --root.
// Task cb5017b6 (FABLE-c2-review-rulings-20261121, "补" ruling 2): each side expands its own commands and the expanded
// commands are compared, so a placeholder only the candidate knows, or one the candidate expands differently, adds just the
// test files it adds. The candidate's process reads the whole checkout and may start the unit-test listing, with the
// environment a suite command gets. A suite only the candidate has (no trusted commands) runs the candidate's commands
// whole. Equal expanded commands add nothing.
const CANDIDATE_EXPORT = `const [url, mode, name, root, base, report, hosted, cores] = process.argv.slice(1);
const path = await import('node:path');
const m = await import(url);
const fs = await import('node:fs');
// 候选的命令表 cwd 换成这个检出里实际的应用目录，和可信一侧（commandIn）一致。
const APPS = ['apps/whimwren-cloud'];
const at = (cwd) => {
  const text = String(cwd).split(String.fromCharCode(92)).join('/');
  const name = APPS.find((app) => text === app || text.startsWith(app + '/'));
  if (!name) return cwd;
  return (APPS.find((app) => fs.existsSync(path.join(root, app))) ?? APPS[1]) + text.slice(name.length);
};
const plain = (c) => typeof c?.cwd === 'string' && Array.isArray(c.argv) && c.argv.every((a) => typeof a === 'string');
let out = null;
if (mode === 'commands') {
  if (m.SUITE_COMMANDS && Object.hasOwn(m.SUITE_COMMANDS, name)) {
    const list = m.SUITE_COMMANDS[name];
    // declared keeps the list as written (placeholders unexpanded): a trusted {tests:<dir>} whose directory the checkout
    // lacks is compared with it (trustedCommands). A command the candidate's own expandArgv cannot expand (a stale
    // {tests:<dir>}) comes back unexpanded with its error, for the trusted side to decide or report.
    out = !Array.isArray(list) ? list : list.map((c) => {
      if (!plain(c) || typeof m.expandArgv !== 'function') return c;
      try {
        return { cwd: at(c.cwd), argv: m.expandArgv(c.argv, { cwd: path.join(root, at(c.cwd)), root, base: base || undefined, report, hosted: hosted === 'true', cores: Number(cores) }), declared: c.argv };
      } catch (error) {
        return { cwd: at(c.cwd), argv: c.argv, declared: c.argv, expandError: String(error?.message ?? error) };
      }
    });
  }
} else {
  out = Object.keys(m.SUITES?.[name] ?? {}).map((id) => ({ id,
    platforms: typeof m.suitePlatforms === 'function' ? m.suitePlatforms(id) : m.SUITE_PLATFORMS?.[id]?.platforms ?? null,
    app: m.SUITE_APP_DEPENDENCIES?.[id] ?? null }));
}
process.stdout.write(JSON.stringify(out));`;

// The candidate's selector: null when it is this file or the checkout has no scripts/ci.
function candidateSelectorOf(root, trusted, what) {
  const candidate = path.resolve(root, 'scripts/ci/ci-required-selection.mjs');
  if (real(candidate) === real(trusted)) return null;
  if (!existsSync(candidate)) {
    if (!existsSync(path.dirname(candidate))) return null;
    throw new Error(`the candidate has scripts/ci but no ci-required-selection.mjs: ${what} cannot be read`);
  }
  return candidate;
}

function readCandidate(candidate, root, mode, name, { base, report, env }, what) {
  const reads = [...new Set([path.resolve(root), real(root)])].map((dir) => `--allow-fs-read=${dir}`);
  // Only expanding commands may start a process (the unit-test listing); reading the suite tables does not.
  const spawns = mode === 'commands' ? ['--allow-child-process'] : [];
  const read = spawnSync(process.execPath, ['--permission', ...reads, ...spawns, '--input-type=module', '-e', CANDIDATE_EXPORT,
    pathToFileURL(candidate).href, mode, name, root, base ?? '', report, String(env.GITHUB_ACTIONS === 'true'), String(os.availableParallelism())], {
    cwd: root, env: testEnv(env), encoding: 'utf8', timeout: 60_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (read.status !== 0) throw new Error(`cannot read ${what}: ${read.error?.message ?? read.stderr}`);
  return JSON.parse(read.stdout);
}

// Task f44b11aa (PLAN-train-missing-file-undetermined-20261203 §2 缺陷 1): a file of the trusted list the candidate's checkout
// lacks is decided here, before any command starts, so the serial run, the shard plan and its units all read the same list. The
// candidate's own list no longer naming it either (a consistent removal or rename) leaves it out with a notice; a command left
// with no file does not run. Still named there, main lacks it once the change lands: the suite fails, starting nothing, naming
// every such file, and on the train's staging branch as a terminal failure (a missing file stays missing when run again).
// The files are the operands filterCommand accepts, as declared: a named file with a wildcard is not judged; a {tests:<dir>}
// placeholder (task 489152fa) is judged by its directory, absentTestsDirs below.
export class ListedFilesMissing extends Error {
  constructor(id, files) {
    super(`候选清单仍列着、候选检出里却没有的文件：${files.join(', ')}（合入后 main 自己就缺，重跑不会变）；no command started`);
    this.files = files;
  }
}
const absentOperands = (command, root) => filterCommand(command, command.argv, new Set()).accepts
  .filter((file) => !/[*?\[\]{}]/.test(file) && !existsSync(path.join(root, file)));
// Task 489152fa (PLAN-489152fa-B6PRE-20261219): a trusted {tests:<dir>} whose directory the candidate's checkout lacks
// (a renamed or removed directory) is decided like a missing named file, before any command starts, serial and sharded
// alike. The candidate still lists the directory when one of its commands, as written (declared), has a {tests:<dir>}
// resolving to the same repository path: cwd and relative directory normalized, so another cwd or spelling of the same
// directory counts. No candidate selector (candidate is this file): it lists what this file lists.
const absentTestsDirs = (command, root) => command.argv.flatMap((arg) => {
  const tests = TEST_LIST.exec(arg);
  if (!tests) return [];
  return existsSync(path.join(root, command.cwd, tests[1])) ? []
    : [{ arg, repo: path.posix.join(posixPath(command.cwd), posixPath(tests[1])) }];
});
const declaredTestsDirs = (command) => {
  const declared = Array.isArray(command.declared) && command.declared.every((arg) => typeof arg === 'string') ? command.declared : command.argv;
  return declared.flatMap((arg) => {
    const tests = TEST_LIST.exec(arg);
    return tests ? [path.posix.join(posixPath(command.cwd), posixPath(tests[1]))] : [];
  });
};
// The command without the files in gone; null when none of its files is left or it runs whole (a script with its test files).
function withoutFiles(command, gone) {
  const kept = new Set(filterCommand(command, command.argv, new Set()).accepts.filter((file) => !gone.has(file)));
  if (kept.size === 0) return null;
  const [argv] = filterCommand(command, command.argv, kept).runs;
  return argv && filterCommand(command, argv, gone).matched.length === 0 ? { ...command, argv } : null;
}
// The command without the {tests:<dir>} arguments in gone; null when no test source is left. `node --test` with nothing
// after it would run every test file under cwd, so such a command never runs.
function withoutTestsDirs(command, gone) {
  const argv = command.argv.filter((arg) => !gone.has(arg));
  const source = argv.some((arg) => TEST_LIST.test(arg) || arg === '{unit-tests}' || arg === '{ci-script-tests}')
    || filterCommand(command, argv, new Set()).accepts.length > 0;
  return source ? { ...command, argv } : null;
}
function trustedCommands(id, root, own, candidateList, log) {
  const absent = own.map((command) => absentOperands(command, root));
  const absentDirs = own.map((command) => absentTestsDirs(command, root));
  if (absent.every((files) => files.length === 0) && absentDirs.every((dirs) => dirs.length === 0)) return own;
  const { candidate, commands } = candidateList();
  const listed = new Set();
  const listedDirs = new Set();
  for (const command of Array.isArray(commands) ? commands : []) {
    if (typeof command?.cwd !== 'string' || !Array.isArray(command.argv) || !command.argv.every((arg) => typeof arg === 'string')) continue;
    const repo = (operand) => path.posix.join(command.cwd, posixPath(operand));
    for (const file of [...filterCommand(command, command.argv, new Set()).accepts, ...operandsAfter(command.argv, 0).map(repo)]) listed.add(file);
    for (const dir of declaredTestsDirs(command)) listedDirs.add(dir);
  }
  // A candidate whose selector is this file lists what this file lists.
  const still = [...new Set([...absent.flat(), ...absentDirs.flat().map(({ repo }) => repo)])]
    .filter((file) => !candidate || listed.has(file) || listedDirs.has(file)).sort();
  if (still.length > 0) throw new ListedFilesMissing(id, still);
  return own.flatMap((command, at) => {
    const files = absent[at];
    const dirs = absentDirs[at];
    if (files.length === 0 && dirs.length === 0) return [command];
    for (const file of files) log(`::notice title=${id}::${file}：候选已从清单和检出同时移除，不运行`);
    for (const { arg, repo } of dirs) log(`::notice title=${id}::(${command.cwd}) ${arg}（${repo}）：候选已从清单和检出同时移除，不运行`);
    const kept = files.length > 0 ? withoutFiles(command, new Set(files)) : command;
    const after = kept && dirs.length > 0 ? withoutTestsDirs(kept, new Set(dirs.map(({ arg }) => arg))) : kept;
    if (!after) log(`::notice title=${id}::(${command.cwd}) ${command.argv.join(' ')}：去掉这些文件后无可运行的部分，整条不跑`);
    return after ? [after] : [];
  });
}

export function* requiredCommands(id, root, { baseline = SUITE_COMMANDS[id], trusted = fileURLToPath(import.meta.url), env = process.env,
  base = env.CI_BASE_SHA, report = path.join(env.RUNNER_TEMP || os.tmpdir(), `${id}-report.json`), log = console.log } = {}) {
  if (baseline !== undefined && !Array.isArray(baseline)) throw new Error(`unknown suite: ${id}`);
  const what = `the commands the candidate adds to ${id}`;
  let list = null;
  const candidateList = () => {
    if (list) return list;
    const candidate = candidateSelectorOf(root, trusted, what);
    list = { candidate, commands: candidate ? readCandidate(candidate, root, 'commands', id, { base, report, env }, what) : null };
    return list;
  };
  const own = trustedCommands(id, root, (baseline ?? []).map((command) => commandIn(root, command)), candidateList, log);
  yield* own;
  const { candidate, commands } = candidateList();
  if (!candidate) {
    if (baseline === undefined) throw new Error(`unknown suite: ${id}`);
    return;
  }
  if (commands === null && baseline === undefined) throw new Error(`unknown suite: ${id}`);
  // A new suite that runs nothing would pass having checked nothing.
  if (baseline === undefined && Array.isArray(commands) && commands.length === 0) throw new Error(`the candidate's suite ${id} has no command`);
  if (commands !== null && !Array.isArray(commands)) throw new Error(`invalid candidate command list for ${id}`);
  const key = ({ cwd, argv }) => JSON.stringify([cwd, argv]);
  // The trusted commands as they ran: expanded by this file's rules, with the same base commit and report file.
  const expanded = own.map((command) => ({ cwd: command.cwd,
    argv: expandArgv(command.argv, { cwd: path.join(root, command.cwd), root, base, report, hosted: env.GITHUB_ACTIONS === 'true' }) }));
  const seen = new Set(expanded.map(key));
  for (const command of commands ?? []) {
    // A command the candidate's own selector could not expand: reported as before (the trusted commands still run first).
    if (command?.expandError !== undefined) throw new Error(`cannot read ${what}: ${command.expandError}`);
    const { cwd, argv } = command ?? {};
    if (typeof cwd !== 'string' || !Array.isArray(argv) || !argv[0] || !argv.every((arg) => typeof arg === 'string')) {
      throw new Error(`invalid candidate command for ${id}`);
    }
    const identity = key(command);
    if (seen.has(identity)) continue;
    const relative = path.relative(real(root), real(path.resolve(root, cwd)));
    if (path.isAbsolute(cwd) || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
      throw new Error(`candidate command directory is outside the checkout: ${cwd}`);
    }
    seen.add(identity);
    // Only the trusted list can attach a known-failure allowance (or any other policy) to a command.
    const files = addedTestFiles({ cwd, argv }, expanded);
    yield files ? { cwd, argv, expanded: true, files } : { cwd, argv, expanded: true };
  }
}

// The suites of a check only the candidate has (no trusted check names them), each runnable by --run, by the candidate's
// own platform table (all platforms when it names none), with its application dependency. Empty when the checkout's
// selector is this file or the checkout has no scripts/ci.
const SUITE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
export function candidateSuites(check, root, { platform = null, trusted = fileURLToPath(import.meta.url), env = process.env, withPlatforms = false } = {}) {
  const what = `the suites the candidate adds to ${check}`;
  const candidate = candidateSelectorOf(root, trusted, what);
  if (!candidate) return [];
  const listed = readCandidate(candidate, root, 'suites', check, { report: '', env }, what);
  if (!Array.isArray(listed)) throw new Error(`invalid candidate suite list for ${check}`);
  const known = new Set([...Object.keys(SUITE_COMMANDS), ...Object.values(SUITES).flatMap((suites) => Object.keys(suites))]);
  const added = [];
  for (const { id, platforms, app } of listed) {
    if (typeof id !== 'string' || !SUITE_NAME.test(id)) throw new Error(`invalid candidate suite name in ${check}: ${JSON.stringify(id)}`);
    if (known.has(id)) continue;
    const on = platforms ?? PLATFORMS;
    if (!Array.isArray(on) || !on.every((name) => PLATFORMS.includes(name))) throw new Error(`invalid candidate platforms for ${id}`);
    // The trusted ci-deps.mjs installs it from the runner's store: an application of the checkout, with its lockfile.
    if (app !== null && (typeof app !== 'string' || !/^apps\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(app)
        || !existsSync(path.join(root, app, 'package-lock.json')))) {
      throw new Error(`invalid candidate application dependency for ${id}: ${JSON.stringify(app)} (apps/<name> with a package-lock.json)`);
    }
    if (platform === null || on.includes(platform)) added.push({ id, app, ...(withPlatforms ? { platforms: on } : {}) });
  }
  return added;
}

// A suite whose list names a file its checkout lacks (ListedFilesMissing) is no unit of any shard: its plan is that one entry,
// and every shard of it fails before starting a command (executeSuite).
// Task 666dd26a (PLAN-666dd26a-shard-packing-20261211 §二 1): on a GitHub-hosted Windows runner a single timed file of
// 200+ seconds otherwise pins the slowest shard; it takes a shard of its own there. Every other platform keeps the old
// packing. MONO_SHARD_SECONDS 来历：实测托管 Windows 上 selection 单文件 280–303 秒
// （D:/agent-temp/666dd26a/RESULT-666dd26a-impl.md），200 留有余量。
// 审查须改 1：自托管 runner 也满足 GITHUB_ACTIONS，但机器不可控，只有 RUNNER_ENVIRONMENT=github-hosted 才独占片。
const MONO_SHARD_SECONDS = 200;
export const monoSecondsFor = (env, platform) => (env.RUNNER_ENVIRONMENT === 'github-hosted' && platform === 'win32' ? MONO_SHARD_SECONDS : null);

function planSuiteShards(ids, { root, env, total, seconds, log = console.log, monoSeconds = null, cores = os.availableParallelism() }) {
  const steps = [];
  const missing = new Map();
  for (const id of ids) {
    const report = path.join(env.RUNNER_TEMP || os.tmpdir(), `${id}-report.json`);
    const options = { root, base: env.CI_BASE_SHA, report, hosted: env.GITHUB_ACTIONS === 'true', cores, seconds, shardSecondsFile: SHARD_SECONDS_PATH };
    try {
      for (const command of requiredCommands(id, root, { env, report, log })) {
        const argv = commandArgv(command, { ...options, cwd: path.join(root, command.cwd) });
        steps.push({ id, command, argv });
      }
    } catch (error) {
      if (!(error instanceof ListedFilesMissing)) throw error;
      missing.set(id, [{ id, missing: error.files }]);
    }
  }
  const bySuite = new Map(ids.map((id) => [id, missing.get(id) ?? []]));
  for (const step of packShards(steps, { total, seconds, monoSeconds })) bySuite.get(step.id).push(step);
  return bySuite;
}

// No selected-suites input: each job and each lane must assign the same units even when path selection differs.
export function planShards(check, { root, env = process.env, platform = hostPlatform(), total, seconds, log = console.log }) {
  const trusted = selectSuites(check, null, platform).suites;
  const added = candidateSuites(check, root, { platform, env }).map(({ id }) => id);
  return planSuiteShards([...trusted, ...added], { root, env, total, seconds, log, monoSeconds: monoSecondsFor(env, platform) });
}

// The seconds each of `total` shards of one suite would take: the suite's own shard plan (planSuiteShards, the plan
// --run <suite> --shard i/n runs), each unit by the table, an untimed one by `untimed`. units counts the units (`every`
// commands, which run on each shard, are none). Throws for an unknown suite or a list naming a file the checkout lacks
// (PLAN-affected-whole-suite-timeout-20261203 §二 1: affected-plan.mjs weighs and splits whole-suite entries by it).
// walls is each shard's wall-clock seconds (task 33670baf): per command, wallSeconds of its units in that shard at the
// command's concurrency (commandConcurrency on `cores`), summed over the commands, which run one after another.
export function suiteShardSeconds(id, { root, env = process.env, total = 1, seconds = new Map(), untimed = 1, log = () => {},
  cores = os.availableParallelism() } = {}) {
  const steps = planSuiteShards([id], { root, env, total, seconds, log, cores }).get(id);
  const missing = steps.find((step) => step.missing);
  if (missing) throw new ListedFilesMissing(id, missing.missing);
  const loads = new Array(total).fill(0);
  const walls = new Array(total).fill(0);
  let units = 0;
  for (const step of steps) {
    const byShard = new Map();
    for (const unit of step.units) {
      const value = unit.timed ? unit.weight : untimed;
      loads[unit.shard - 1] += value;
      byShard.set(unit.shard, [...(byShard.get(unit.shard) ?? []), value]);
      units += 1;
    }
    const concurrency = commandConcurrency(step.argv, cores);
    for (const [shard, values] of byShard) walls[shard - 1] += wallSeconds(values, concurrency);
  }
  return { loads, walls, units };
}

function shardTiming(file) {
  const { table, problem } = readShardSeconds(file);
  const digest = createHash('sha256').update(JSON.stringify([...table])).digest('hex').slice(0, 12);
  return { table, info: { problem, size: table.size, digest } };
}

export class RunFilesError extends Error {}

export function planFiles(id, { root, files, env = process.env, shardSecondsFile = SHARD_SECONDS_PATH }) {
  if (!Object.hasOwn(SUITE_COMMANDS, id)) throw new RunFilesError(`unknown suite: ${id}`);
  const list = (files ?? []).map(posixPath);
  if (list.length === 0) throw new RunFilesError('no test file named');
  for (const file of list) {
    if (path.posix.isAbsolute(file) || /^[a-z]:/i.test(file) || path.posix.normalize(file).startsWith('..')) {
      throw new RunFilesError(`name test files by repository path, relative to the checkout: ${file}`);
    }
  }
  // 点名的应用文件按检出里实际的目录认，与命令 cwd 的解析一致。
  const named = new Set(list.map((file) => cloudPathIn(root, path.posix.normalize(file))));
  const missing = [...named].filter((file) => !existsSync(path.join(root, file)));
  if (missing.length > 0) throw new RunFilesError(`not found under ${root}: ${missing.join(', ')}`);
  const steps = [];
  const matched = new Set();
  const accepts = [];
  const report = path.join(env.RUNNER_TEMP || os.tmpdir(), `${id}-report.json`);
  for (const command of requiredCommands(id, root, { env, base: env.CI_BASE_SHA || 'unset', report })) {
    const cwd = path.join(root, command.cwd);
    // {base} is not a test file; a placeholder keeps commands that need it plannable (they are skipped).
    const argv = command.expanded ? command.argv : expandArgv(command.argv, { cwd, root, base: env.CI_BASE_SHA || 'unset', report, shardSecondsFile });
    // A command that only adds test files to a trusted one runs no other file (the trusted command runs those).
    const filtered = filterCommand(command, argv, command.files ? new Set(command.files.filter((file) => named.has(file)))
      // A whole old-tree command takes only the named files no earlier command matched: one file runs once.
      : command.expanded ? new Set([...named].filter((file) => !matched.has(file))) : named);
    accepts.push(...filtered.accepts);
    filtered.matched.forEach((file) => matched.add(file));
    steps.push(...filtered.runs.map((run) => ({ command, argv: run })));
  }
  const unmatched = [...named].filter((file) => !matched.has(file));
  if (unmatched.length > 0) {
    throw Object.assign(new RunFilesError(`suite ${id} does not run: ${unmatched.join(', ')}\nit runs: ${[...new Set(accepts)].join(' ') || '(no test file)'}`),
      { unmatched });
  }
  return { steps, named };
}

// Where the files a suite refused run instead, read as the coverage check reads them (check-tests-covered.mjs): the suite
// whose command takes each one, directly or through the running test that imports it, or why none does (its table). Only a
// hint, given after the refusal: when it cannot be read it says why.
async function whereFilesRun(files, root) {
  if (!files?.length) return [];
  try {
    const { TABLE_PATH, readTable, whereTestsRun } = await import('./check-tests-covered.mjs');
    const where = whereTestsRun(root, files);
    // 清单按旧前缀（规范形）记；查时也按规范形查，挪到 apps/whimwren-cloud 后一样找得到。
    const listed = new Map((readTable(root).tests ?? []).map((entry) => [canonicalCloudPath(entry.path), entry]));
    return files.map((file) => {
      const runs = where.get(file);
      if (runs) {
        const itself = runs.through.length === 1 && runs.through[0] === file;
        return `${file} runs in ${runs.suites.join(', ')}${itself ? '' : ` imported by ${runs.through.join(', ')}`}: --run-files ${runs.suites[0]} ${runs.through.join(' ')}`;
      }
      const entry = listed.get(canonicalCloudPath(file));
      return `${file}: no required suite runs it${entry ? ` (${TABLE_PATH}: ${entry.kind}, ${entry.reason})` : ''}`;
    });
  } catch (error) {
    return [`(where ${files.join(', ')} run could not be read: ${error.message})`];
  }
}

// The files --run-files runs for the ones named: a file the suite does not take but a test it takes starts as a child process
// (the subprocess execution edges of check-tests-covered.mjs, the same ones CI's affected plan reads) is replaced by those
// executors, deduplicated, with one line saying so per file. Any other refusal stands, with the hint lines of whereFilesRun
// on the error (hints). Returns planFiles' { steps, named } and the lines (notes).
export async function resolveRunFiles(id, { root, files, env = process.env, shardSecondsFile }) {
  const options = { root, files, env, ...(shardSecondsFile ? { shardSecondsFile } : {}) };
  try {
    return { ...planFiles(id, options), notes: [] };
  } catch (error) {
    if (!(error instanceof RunFilesError) || !error.unmatched) throw error;
    let replaced = null;
    try {
      const { whereTestsRun } = await import('./check-tests-covered.mjs');
      const where = whereTestsRun(root, error.unmatched);
      const executors = new Map(error.unmatched.map((file) => {
        const runs = where.get(file);
        return [file, (runs?.spawnedBy ?? []).filter((test) => runs.suitesOf[test].includes(id))];
      }));
      if ([...executors.values()].every((list) => list.length > 0)) replaced = executors;
    } catch { /* only a hint: without it the refusal stands */ }
    if (replaced) {
      const unmatched = new Set(error.unmatched);
      const run = [...new Set([...(files ?? []).map(posixPath).filter((file) => !unmatched.has(path.posix.normalize(file))), ...[...replaced.values()].flat()])];
      const notes = [...replaced].map(([file, list]) => `${file} 由 ${id} 的 ${list.join(', ')} 子进程执行，改跑：--run-files ${id} ${list.join(' ')}（与 CI affected 同）`);
      return { ...planFiles(id, { ...options, files: run }), notes };
    }
    error.hints = await whereFilesRun(error.unmatched, root);
    throw error;
  }
}

// --run-prepush --root <tree>: PREPUSH_COMMANDS in order, expanded and run in the environment a suite's commands get
// (expandArgv, testEnv, resolveCommand). Unlike --run it is not a suite run: it does not go through --run-files, does not
// link or install an application's dependencies (linkSuiteDependencies) and does not wait for a machine-wide suite slot:
// the commands take seconds together, and the slots keep heavy suites from crowding the node's production CI. Every
// command runs, each with its own timeoutMs (PREPUSH_TIMEOUT_MS when it has none); a red one is named with the tests that failed. A command marked
// redOnTimeout (the inline test batches) is red when it times out or is killed; any other timeout stays "did not run".
// base is what {base} expands to: without it such a command cannot be expanded and does not run (never a red).
export function runPrepush(root, { base, env = process.env, spawn = spawnSync, log = console.log, platform = process.platform,
  commands = PREPUSH_COMMANDS, timeoutMs = PREPUSH_TIMEOUT_MS, readReportFile = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '') } = {}) {
  // One verdict at the end: a red command is a clear red even when a later one timed out, did not start, could not be
  // expanded or threw (the push entry refuses only on exit 1 with a "prepush 红：" line); no red but a command that did
  // not run is PREPUSH_ERROR_EXIT, never 1, so a check that could not run never stops a push.
  const red = [];
  const notRun = [];
  for (const listed of commands) {
    const command = commandIn(root, listed);
    const cwd = path.join(root, command.cwd);
    const named = `(${command.cwd}) ${command.argv.join(' ')}`;
    try {
      if (command.needsBase && !base) throw new Error('cannot be expanded: it needs --base');
      let argv;
      try {
        argv = expandArgv(command.argv, { cwd, root, base, hosted: false });
      } catch (error) {
        throw new Error(`cannot be expanded: ${error.message}`);
      }
      let reportDir = null;
      if (isNodeTest(argv) && existsSync(REPORTER_PATH)) {
        try {
          reportDir = mkdtempSync(path.join(os.tmpdir(), 'prepush-tests-'));
        } catch { /* runs without naming its failed tests */ }
      }
      const report = reportDir ? path.join(reportDir, 'failures.jsonl') : null;
      log(`::group::prepush: (${command.cwd}) ${argv.join(' ')}`);
      let result;
      try {
        const run = resolveCommand(report ? withReporter(argv, report) : argv, { platform });
        result = spawn(run[0], run.slice(1), { cwd, env: testEnv(command.needsBase ? { ...env, CI_BASE_SHA: base } : env), stdio: command.quiet ? ['ignore', 'pipe', 'inherit'] : 'inherit', timeout: command.timeoutMs ?? timeoutMs });
        if (command.quiet && result.stdout) {
          const text = result.stdout.toString();
          log(result.status === 0 ? `${text.split('\n').slice(0, 4).join('\n')}\n...` : text);
        }
      } finally {
        log('::endgroup::');
      }
      let tests = [];
      if (report) {
        let ran = null;
        try {
          ran = readReport(readReportFile(report), root);
          tests = [...new Set(ran.events.filter((event) => event.type === 'fail').map(testAt))];
        } catch { /* the command's own output names them */ }
        logFileSeconds('prepush', ran, command, argv, log);
        try {
          rmSync(reportDir, { recursive: true, force: true });
        } catch { /* a report directory left in the temp directory is litter, not a verdict */ }
      }
      if (result.error || result.signal || result.status === null) {
        const timedOut = result.error?.code === 'ETIMEDOUT';
        const reason = timedOut ? `timed out after ${(command.timeoutMs ?? timeoutMs) / 1000} s`
          : result.error ? `did not start: ${result.error.message}` : `ended by ${result.signal}`;
        // A command marked redOnTimeout (prepushDynamic's inline test batches) that ran out of time or was killed is a
        // red, never "did not run" (exit 3 lets a push through); a command that did not start stays not-run.
        if (command.redOnTimeout && !(result.error && !timedOut)) {
          // 124 for a timeout, 128 for a killed process: shown in the log only, nothing parses it.
          log(`prepush: ${named} ${reason}; redOnTimeout，按红处理`);
          red.push({ command, argv, status: timedOut ? PREPUSH_TIMEOUT_EXIT : 128, tests });
          continue;
        }
        throw new Error(reason);
      }
      if (result.status !== 0) red.push({ command, argv, status: result.status, tests });
    } catch (error) {
      log(`prepush: ${named} ${error.message}; this command did not run`);
      notRun.push(`${named}: ${error.message}`);
    }
  }
  if (red.length === 0) {
    if (notRun.length) {
      log(`prepush: 没跑成 ${notRun.length} 条、没有红，按未跑处理`);
      return PREPUSH_ERROR_EXIT;
    }
    log(`prepush: 全部通过（${commands.length} 条）`);
    return 0;
  }
  for (const { command, argv, status, tests } of red) {
    log(`prepush 红：(${command.cwd}) ${argv.join(' ')} 退出 ${status}`);
    for (const name of tests) log(`  失败的测试：${name}`);
  }
  for (const line of notRun) log(`  另有没跑成的：${line}`);
  log(`复现：node scripts/ci/ci-required-selection.mjs --run-prepush --root ${root}${base ? ` --base ${base}` : ''}`);
  return 1;
}

export async function runSuite(id, { root, env = process.env, log = console.log, files = null, shard = null,
  shardSecondsFile = null, targetedTiming = false, beforeStart, signal, onBlocked } = {}) {
  // A suite this file does not have may be one the candidate adds (requiredCommands reads it); not in this file's own checkout.
  if (!Object.hasOwn(SUITE_COMMANDS, id) && (files || !candidateSelectorOf(root, fileURLToPath(import.meta.url), id))) {
    throw new Error(`unknown suite: ${id}`);
  }
  if (files) {
    if (targetedRefusedInActions(env)) {
      log(TARGETED_ACTIONS_REFUSAL);
      return 2;
    }
    try {
      planFiles(id, { root, files, env });
    } catch (error) {
      if (!(error instanceof RunFilesError)) throw error;
      log(`run-files ${id}: ${error.message}`);
      for (const line of await whereFilesRun(error.unmatched, root)) log(line);
      return 2;
    }
  }
  // The targeted workflow's job runs only the named files: they go down as they do to the local slot's worker. Its node
  // job enters through that node's own admission (the slot below), like any targeted run started on that node.
  const onTargetNode = Boolean(files) && targetedOnNode(env);
  if (env.GITHUB_ACTIONS === 'true' && !onTargetNode) {
    return executeSuite(id, { root, env, log, ...(shard ? { shard } : {}), ...(shardSecondsFile ? { shardSecondsFile } : {}),
      ...(files ? { files } : {}) });
  }
  // The local suite slot runs the suite whole: a shard of it would pass having run a part.
  if (shard) {
    log(`${id}: --shard runs only in a CI job (GITHUB_ACTIONS=true); run locally with --run or --run-files`);
    return 2;
  }
  // The application's dependencies the CI job installs: a local run in a checkout without them (a fresh worktree) links
  // local-verify's store first, outside the slot (R2 review 11-21: a targeted database test failed on its first import).
  // Loaded only for a checkout that has the application and lacks its dependencies: every other run keeps its startup.
  const app = cloudAppPath(root);
  if (!onTargetNode && existsSync(path.join(app, 'package.json')) && !existsSync(path.join(app, 'node_modules'))) {
    const { linkSuiteDependencies } = await import('./local-verify.mjs');
    linkSuiteDependencies(id, root, { env, log });
  }
  const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
  const queuedAt = performance.now();
  // The slot guard copies the environment when it starts, after acquiring the slot. Both names (Whimwren 改名 B4): the
  // worker reads WHIMWREN_CI_TARGETED_WAIT_MS first.
  const waited = () => String(Math.round(performance.now() - queuedAt));
  const workerEnv = targetedTiming ? { ...env, get WHIMWREN_CI_TARGETED_WAIT_MS() { return waited(); },
    get WHIMWREN_CI_TARGETED_WAIT_MS() { return waited(); } } : env;
  try {
    return await withLocalSuiteSlot(id, {
      root, env: workerEnv, timeoutExit: LOCAL_TIMEOUT_EXIT, beforeStart,
      work: { selectorUrl: import.meta.url, files },
      // onBlocked: called when the ticket cannot be admitted at once (the overflow of a targeted run starts there).
    }, { ...(signal ? { signal } : {}), ...(onBlocked ? { onBlocked } : {}) });
  } catch (error) {
    if (process.platform !== 'win32') throw error;
    log(`${id}: suite did not complete: ${error.message}`);
    return 2;
  }
}

// A targeted run is never a suite verdict, so a CI job refuses --run-files, except the targeted workflow's job
// (whimwren-targeted-tests.yml, the one setter of WHIMWREN_CI_TARGETED_REMOTE:
// targeted-remote.test.mjs), which runs only the named files. The value is where the job runs (scripts/ci/allocation.mjs): hosted
// or node.
const targetedRemote = (env) => env.WHIMWREN_CI_TARGETED_REMOTE;
const targetedRefusedInActions = (env) => env.GITHUB_ACTIONS === 'true' && !['hosted', 'node'].includes(targetedRemote(env));
const targetedOnNode = (env) => env.GITHUB_ACTIONS === 'true' && targetedRemote(env) === 'node' && process.platform === 'win32';
const TARGETED_ACTIONS_REFUSAL = 'run-files: refused under GITHUB_ACTIONS; a targeted run is never a suite verdict, use --run';

function verifyTargetedInputs(plan) {
  try { plan.verify(); } catch (error) {
    throw new Error('run-files：输入已变，请重算（' + (String(error.stderr ?? '').trim() || error.message) + '）');
  }
}

async function runTargetedFiles(id, { root, env, files, onlyNamed, runtimeReader, log = console.log }) {
  let named, plan;
  try {
    const resolved = await resolveRunFiles(id, { root, files, env });
    ({ named } = resolved);
    for (const note of resolved.notes) log(note);
    if (runtimeReader !== undefined) {
      const { assertRuntimeTestEdges } = await import('./check-tests-covered.mjs');
      assertRuntimeTestEdges({ root, reader: runtimeReader, files: named });
    }
  } catch (error) {
    log('run-files ' + id + ': ' + error.message);
    for (const line of error.hints ?? []) log(line);
    return 2;
  }
  if (onlyNamed) {
    log('run-files ' + id + '：仅执行 ' + named.size + ' 个点名文件，定向结果，不是套件结论');
    const options = { root, log, files: [...named], targetedTiming: true };
    if (process.platform !== 'win32') {
      const { execFileSync } = await import('node:child_process');
      const base = execFileSync('git', ['merge-base', 'HEAD', 'origin/main'], { cwd: root, encoding: 'utf8' }).trim();
      return runSuite(id, { ...options, env: { ...env, CI_BASE_SHA: base } });
    }
    try {
      const { namedTargetInputs } = await import('./check-tests-covered.mjs');
      const inputs = namedTargetInputs(root, named);
      const verify = () => verifyTargetedInputs(inputs);
      const local = { ...options, env: { ...env, CI_BASE_SHA: inputs.base } };
      if (targetedOnNode(env)) {
        // The workflow's node job: no room on this node at once means leaving, not holding the runner; while it runs it
        // stops for other jobs queued for the same labels. The job's read-only token stays out of the tests' environment.
        const { runOnTargetNode, jobQueueReader } = await import('./targeted-remote.mjs');
        const { GH_TOKEN: token, ...rest } = local.env;
        const status = await runOnTargetNode({ log, queued: jobQueueReader({ token, env }),
          runLocal: (signal, { onBlocked }) => runSuite(id, { ...local, env: rest, signal, onBlocked, beforeStart: verify }) });
        if (status !== LOCAL_INTERRUPTED_EXIT) verify();
        return status;
      }
      // Outside a CI job the ticket queues on this node first. Admitted at once, it runs here and nothing else happens.
      // Only when it is blocked does the run overflow, to one place (targeted-remote.mjs asks allocation.mjs where):
      // not usable means one line why, and this node's ticket alone.
      // An entry a test started (its process already carried the test marker) never sends anything to GitHub.
      if (env.GITHUB_ACTIONS !== 'true' && !STARTED_UNDER_TEST) {
        const { startRemote, runWithOverflow } = await import('./targeted-remote.mjs');
        let ranHere = false;
        const status = await runWithOverflow({ log,
          start: () => startRemote({ root, suite: id, files: [...named], base: inputs.base, env, log }),
          runLocal: (signal, { onBlocked, claim }) => runSuite(id, { ...local, signal, onBlocked, beforeStart: async () => {
            verify();
            await claim();
            ranHere = !signal.aborted;
          } }) });
        if (ranHere && status !== LOCAL_INTERRUPTED_EXIT) verify();
        return status;
      }
      const status = await runSuite(id, { ...local, beforeStart: verify });
      if (status !== LOCAL_INTERRUPTED_EXIT) verify();
      return status;
    } catch (error) {
      log('run-files ' + id + ' 未执行完：' + error.message);
      return 2;
    }
  }
  const started = performance.now();
  try {
    const { planTargetedFiles } = await import('./check-tests-covered.mjs');
    plan = planTargetedFiles(root, id, named, { env });
  } catch (error) {
    log('run-files ' + id + '：覆盖未确定，退出 2：' + error.message);
    return 2;
  }
  const additions = new Set(plan.matches.map(({ file }) => file).filter((file) => !named.has(file))).size;
  log('run-files 基准：HEAD ' + plan.head + '，origin/main ' + plan.main + '，共同祖先 ' + plan.base + '；以工作树字节为准');
  log('run-files 建图 ' + plan.graphMs + ' ms，规划及校验 ' + Math.round(performance.now() - started) +
    ' ms，显式 ' + named.size + '，新增文件 ' + additions + '，新增套件/文件组合 ' + plan.matches.length);
  for (const { suite, file, local, platforms, chain } of plan.matches) {
    const reason = chain.length > 1 ? '因依赖带上' : '因改动带上';
    const pending = local ? '' : '（待 ' + platforms.map((platform) => platform === 'linux' ? 'Linux' : 'Windows').join('/') + ' 验证）';
    const dependency = chain.length > 1 ? '，依赖链 ' + chain.join(' -> ') : '';
    log('  ' + reason + ' ' + suite + pending + '：' + file + dependency);
  }
  for (const group of plan.deferred) {
    for (const reason of group.reasons) log('  ' + group.suite + '（待该平台 CI 整套）：' + reason);
  }
  const failures = [];
  let changed = false;
  const beforeStart = () => {
    try { verifyTargetedInputs(plan); } catch (error) {
      changed = true;
      throw error;
    }
  };
  for (const [index, group] of plan.groups.entries()) {
    const whole = group.reasons.length > 0;
    for (const reason of group.reasons) log('  ' + group.suite + ' 整套兜底：' + reason);
    const options = { root, env: { ...env, CI_BASE_SHA: plan.base }, log, files: whole ? null : group.files, targetedTiming: true, beforeStart };
    let status;
    try {
      status = Object.hasOwn(SUITE_COMMANDS, group.suite)
        ? await runSuite(group.suite, options) : await runSuiteWithCandidate(group.suite, options);
    } catch (error) {
      status = 2;
      log('run-files ' + group.suite + ' 未执行完：' + error.message);
    }
    log('run-files 组 ' + group.suite + '：' + (whole ? '整套' : group.files.length + ' 个文件') + '，退出 ' + status);
    if (status !== 0) failures.push({ suite: group.suite, status });
    if (process.platform === 'win32' && status === LOCAL_INTERRUPTED_EXIT) return status;
    // No slot within YIELD_TIMEOUT_MS: the same shortfall holds every later group, which would add up to one wait each.
    if (process.platform === 'win32' && status === LOCAL_TIMEOUT_EXIT) {
      const rest = plan.groups.slice(index + 1).map(({ suite }) => suite);
      if (rest.length) log('run-files 其余组未开始：' + rest.join('，') + '（本机套件槽未等到，同一缺口挡着）');
      break;
    }
    // A setup failure may have left a Job without proof of drain. Let this
    // entry exit so the next owner can verify and reclaim its reservation.
    if (process.platform === 'win32' && status === 2) break;
  }
  if (failures.length) log('run-files 失败或未完成：' + failures.map(({ suite, status }) => suite + '=' + status).join('，'));
  let status = failures.some((failure) => failure.status === LOCAL_TIMEOUT_EXIT) ? LOCAL_TIMEOUT_EXIT
    : failures.some((failure) => failure.status === 2) ? 2 : failures[0]?.status ?? 0;
  try {
    verifyTargetedInputs(plan);
  } catch (error) {
    if (!changed) log(error.message);
    if (status !== LOCAL_TIMEOUT_EXIT) status = 2;
  }
  log('run-files ' + id + ': ' + named.size + ' 个点名文件，新增 ' + additions + '，待其他平台套件 ' + plan.deferred.length +
    '，退出 ' + status + ' —— 定向结果，不是套件结论');
  return status;
}

// --run-files, then the real-clock scan (CLOCK_SCAN_COMMAND) on the whole tree, run as --run-prepush runs it (Task 77e88395,
// PLAN-targeted-balanced-allocation-20261130 §15). Its base is the run's: read before the tests start, as the targeted run
// reads its own. Exit code: a run that is not 0 keeps its code and is not scanned (the scan is also in the push check and
// the whimwren-cloud suite; Task 7938efeb PR-2); a green run with a red scan is 1. Interrupted, no base, or a
// scan that does not run (a tree without the scan) leaves the run's code and says so. Outside the suite slot: seconds.
const pinnedBase = async (root) => (await import('./check-tests-covered.mjs')).namedTargetInputs(root, []).base;
function scanClock(root, base, log) {
  const script = CLOCK_SCAN_COMMAND.argv[1];
  if (!existsSync(path.join(root, CLOCK_SCAN_COMMAND.cwd, script))) {
    log(`run-files 时钟扫描没跑成：树里没有 ${script}`);
    return null;
  }
  log(`run-files 时钟扫描（推送前检查的同一条命令，全树对基准 ${base}）：`);
  return runPrepush(root, { base, commands: [CLOCK_SCAN_COMMAND], log });
}
export async function withClockScan(root, run, { log = console.log, pinBase = pinnedBase, scan = scanClock } = {}) {
  let base = null;
  try {
    base = await pinBase(root);
  } catch (error) {
    log(`run-files 时钟扫描未跑：读不到基准（${error.message}），退出码只看测试`);
  }
  const status = await run();
  if (base === null || status === LOCAL_INTERRUPTED_EXIT) return status;
  if (status !== 0) {
    log('run-files 测试已红，跳过时钟扫描（推送前检查和 CI 仍会扫）');
    return status;
  }
  const scanned = scan(root, base, log);
  if (scanned === 1) return 1;
  if (scanned !== 0) log('run-files 时钟扫描没跑成，退出码只看测试');
  return status;
}

// The whole-repository guards (REPO_GUARD_TESTS) after a --run-files run, as --run-prepush runs them (task b954fe78). Unlike the
// clock scan they also run after a red test run: one run lists every red. A tree without a guard file did not run it, which
// is not a red; interrupted runs are not followed by anything. Exit code: a guard red makes a green run 1 and keeps a red
// run's own code; guards that did not run leave the run's code and say so. Outside the suite slot: seconds.
function runRepoGuards(root, log) {
  const commands = REPO_GUARD_COMMANDS.filter((command) => existsSync(path.join(root, command.argv[2])));
  if (commands.length === 0) {
    log('run-files 全仓守卫没跑成：树里没有任何守卫文件');
    return null;
  }
  log(`run-files 全仓守卫（推送前检查的同一批命令，${commands.length} 条）：`);
  return runPrepush(root, { commands, log });
}
export async function withRepoGuards(root, run, { log = console.log, guards = runRepoGuards } = {}) {
  const status = await run();
  if (status === LOCAL_INTERRUPTED_EXIT) return status;
  const guarded = guards(root, log);
  if (guarded === 1) {
    log('run-files 全仓守卫红，见上方点名的守卫');
    if (status !== 0) log(`run-files 汇总：定向测试退出 ${status}（红），全仓守卫红，最终退出 ${status}，推送拒绝`);
    return status === 0 ? 1 : status;
  }
  if (guarded !== 0) log('run-files 全仓守卫没跑成，退出码只看测试');
  if (status !== 0) log(`run-files 汇总：定向测试退出 ${status}（红），${guarded === 0 ? '全仓守卫通过' : '全仓守卫没跑成'}，最终退出 ${status}，推送拒绝`);
  return status;
}

// A test file that scans the whole repository: git ls-files with no path narrower than a '*' pattern, or a recursive walk of
// the repository root. Such a test is a guard (REPO_GUARD_TESTS) or says why not (NOT_REPO_GUARD); anything else is named here.
const LS_FILES = /['"]ls-files['"]([^\]\)]*)/g;
const quotedArgs = (text) => [...text.matchAll(/['"]([^'"]*)['"]/g)].map((match) => match[1]);
export function scansWholeRepository(text) {
  for (const match of text.matchAll(LS_FILES)) {
    const args = quotedArgs(match[1]);
    if (!args.includes('--') && !args.some((arg) => arg !== '' && !arg.startsWith('-') && !arg.startsWith('*'))) return true;
  }
  return /readdirSync\(\s*(?:ROOT|REPO_ROOT|repoRoot)\b[^)]*recursive/.test(text);
}
export function findUnregisteredRepoScans(root) {
  const listed = spawnSync('git', ['ls-files', '-z', '--', '*.test.mjs'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  // B5-T1 过渡：两张表按旧前缀写，apps/whimwren-cloud 下的同一文件按规范形查。
  return listed.stdout.split('\0').filter(Boolean).filter((file) => !REPO_GUARD_TESTS.some((entry) => canonicalCloudPath(entry) === canonicalCloudPath(file))
    && !Object.keys(NOT_REPO_GUARD).some((entry) => canonicalCloudPath(entry) === canonicalCloudPath(file))
    && existsSync(path.join(root, file)) && scansWholeRepository(readFileSync(path.join(root, file), 'utf8'))).sort();
}
// The guards themselves must run in --run-prepush's environment: each exists and imports only node: modules or relative paths.
export function repoGuardListProblems(root) {
  const problems = [];
  for (const file of REPO_GUARD_TESTS) {
    const at = path.join(root, file);
    if (!existsSync(at)) {
      problems.push(`${file}: not in the tree`);
      continue;
    }
    for (const match of readFileSync(at, 'utf8').matchAll(/^\s*import\b[^'"\n;]*?['"]([^'"]+)['"]/gm)) {
      if (!/^(?:node:|\.{1,2}\/)/.test(match[1])) problems.push(`${file}: imports ${match[1]}`);
    }
  }
  for (const file of Object.keys(NOT_REPO_GUARD)) if (REPO_GUARD_TESTS.includes(file)) problems.push(`${file}: in both lists`);
  return problems;
}

// Whimwren 改名 B4: the candidate pass is marked under both names (a candidate entry that predates the rename reads only the
// old one) and read new name first.
const candidatePass = (env) => env.WHIMWREN_CI_CANDIDATE_PASS === '1';

// The shard the candidate pass runs for trusted shard {index, total} (task 40fd3aed): half a ring on, so a file the trusted
// pass ran in shard i is run by the candidate in another shard. A shift on the ring is a permutation for any total.
export function candidateShard({ index, total }) {
  return { index: ((index - 1 + Math.floor(total / 2)) % total) + 1, total };
}

function runCandidateSuite(id, { root, env = process.env, log = console.log, shard = null }) {
  if (candidatePass(env)) return 0;
  const trusted = fileURLToPath(import.meta.url);
  const candidate = candidateSelectorOf(root, trusted, `the candidate entry for ${id}`);
  if (!candidate) return 0;
  const unchanged = [path.basename(trusted), ...SELECTOR_IMPORTS].every((name) =>
    readFileSync(path.join(HERE, name)).equals(readFileSync(path.join(path.dirname(candidate), name))));
  if (unchanged) return 0;

  const argv = [real(candidate), '--run', id, '--root', root];
  const candidateAt = shard?.check ? candidateShard(shard) : shard;
  if (candidateAt) argv.push('--shard', `${candidateAt.index}/${candidateAt.total}`);
  if (shard?.check) {
    argv.push('--shard-plan', shard.check);
    log(`${id}: 候选入口分第 ${candidateAt.index}/${candidateAt.total} 片（可信第 ${shard.index}/${shard.total} 片），按 ${shard.check} 整份计划分片`);
  }
  // The candidate's shard packs by the table this run packs by (task 33670baf).
  const hostLacksValue = env.WHIMWREN_CI_HOST_LACKS;
  const shardSeconds = env.WHIMWREN_SHARD_SECONDS_JSON;
  const quarantineFile = env.WHIMWREN_CI_QUARANTINE_FILE;
  const childEnv = { ...testEnv(env), GITHUB_ACTIONS: env.GITHUB_ACTIONS, RUNNER_TEMP: env.RUNNER_TEMP,
    [HOST_LACKS_VARIABLE]: hostLacksValue,
    [QUARANTINE_FILE_VARIABLE]: quarantineFile,
    WHIMWREN_CI_CANDIDATE_PASS: '1',
    ...(shardSeconds ? { WHIMWREN_SHARD_SECONDS_JSON: shardSeconds } : {}) };
  const logFile = path.join(env.RUNNER_TEMP || os.tmpdir(), `${id}-candidate-${randomUUID()}.log`);
  log(`${id}: 可信入口已通过，开始用候选入口再跑一遍`);
  // A regular file captures both streams in order without waiting on pipes held by a descendant.
  const fd = openSync(logFile, 'wx');
  try {
    let run;
    try {
      run = spawnSync(process.execPath, argv, { cwd: root, env: childEnv, stdio: ['ignore', fd, fd], windowsHide: true });
    } finally {
      closeSync(fd);
    }
    const localWindows = process.platform === 'win32' && env.GITHUB_ACTIONS !== 'true';
    // A candidate entry can still report its own slot timeout.
    const status = localWindows && (run.status === LOCAL_TIMEOUT_EXIT || run.status === null) ? 2 : run.status;
    if (localWindows && status === 2) {
      log(`::error title=${id}::候选入口未执行完（${run.error?.message ?? run.status ?? run.signal}）`);
    } else if (status !== 0 && !(localWindows && status === LOCAL_INTERRUPTED_EXIT)) {
      const reason = run.error?.message ?? (run.signal ? `信号 ${run.signal}` : `退出 ${run.status}`);
      log(`::error title=${id}::候选入口自己跑这一套是红的：合入后 main 上就是这个结果（${reason}）`);
    }
    const output = readFileSync(logFile, 'utf8').trimEnd();
    if (output) log(stagingOutput(output, env));
    return status === TRAIN_TERMINAL_EXIT ? 1 : (status ?? 1);
  } finally {
    try {
      rmSync(logFile, { force: true });
    } catch { /* a log held open by a descendant does not decide the suite */ }
  }
}

async function runSuiteWithCandidate(id, options) {
  const status = await runSuite(id, options);
  return status === 0 ? runCandidateSuite(id, options) : status;
}

// What a host cannot give a test (FABLE-hosted-windows-suites-20261122 §2.3, task 04f9b91b). The host says what it lacks
// in WHIMWREN_CI_HOST_LACKS (only the hosted jobs set it: hosted-runner-steps.test.mjs), a test says what it needs in its own
// name ("... [needs:non-elevated]"), and every node --test command of a suite gets Node's skip pattern for those names:
// the marked tests and every subtest under them do not run there (ci-required-selection.test.mjs runs Node on a fixture).
// A host that does not set it runs them all, so a node that turns elevated stays red rather than skipping in silence.
// A value not in this table runs nothing.
export const HOST_LACKS_VARIABLE = 'WHIMWREN_CI_HOST_LACKS';
export const HOST_CAPABILITIES = {
  'non-elevated': 'the job process is not an elevated administrator (GitHub-hosted Windows runners run elevated)',
};
export function hostLacks(env = process.env) {
  const value = String(env.WHIMWREN_CI_HOST_LACKS ?? '');
  const lacks = [...new Set(value.split(/[\s,]+/).filter(Boolean))].sort();
  const unknown = lacks.filter((name) => !Object.hasOwn(HOST_CAPABILITIES, name));
  if (unknown.length > 0) {
    return { lacks: [], error: `WHIMWREN_CI_HOST_LACKS=${value}: unknown capability ${unknown.join(', ')}; known: ${Object.keys(HOST_CAPABILITIES).join(', ')}; nothing runs` };
  }
  return { lacks, error: null };
}
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const hostLacksSwitches = (lacks) => (lacks.length === 0 ? []
  : [`--test-skip-pattern=\\[needs:(?:${lacks.map(escapeRegExp).join('|')})\\]`]);
export const hostLacksNote = (lacks) => `本机缺 ${lacks.join('、')}（${HOST_LACKS_VARIABLE}），带 ${lacks.map((name) => `[needs:${name}]`).join('、')} 的用例不在此运行`;

// A failed command run again in full (Task 11092b8b; FABLE-flaky-fingerprint-20261122 §7.3). When a node --test command
// fails only because of one to RERUN_MAX_FAILURES tests (a known-failure command: tests off its list) in at most
// RERUN_MAX_FILES files the change did not touch, and that run took at most RERUN_MAX_ELAPSED_MS, the same command runs once
// more, whole and with the same arguments, with an empty temporary directory of its own (TEMP, TMP, TMPDIR) and a timeout
// of twice the first run (at least RERUN_MIN_TIMEOUT_MS). The command passes when that run finishes with a summary, passes
// as the command does (exit 0; a known-failure command: knownFailureVerdict) and passes, not skips, every test that failed,
// with one flaky warning per test. Anything else keeps the failure: a runner that crashed, was killed or timed out (exit
// other than 1, no summary in the report), a missing dependency, a test file that differs from the base commit's
// (CI_BASE_SHA) or that git cannot read, a run too long, any error on the way. It starts only after a command failed, so it
// never fails a command that passed; --run-files never does it. It is the job's own run again: a failure the command's
// context makes every time (another file of the same run) fails again; what this lets through is a failure one full run has
// and the next has not.
export const RERUN_MAX_FAILURES = 3;
export const RERUN_MAX_FILES = 2;
export const RERUN_MAX_ELAPSED_MS = 10 * 60_000;
export const RERUN_MIN_TIMEOUT_MS = 2 * 60_000;
const isNodeTest = (argv) => argv[0] === 'node' && argv.includes('--test');

// One limit at the entry (FABLE-flaky-four-replan-20261124 §2; PLAN-ci-p90-next-20261125 补充裁定, task 3435f8bf): a test or
// command that hangs fails with its name, not at the job's limit (90 minutes for hosted and node Windows jobs, 30 for
// migration-verify) with none. executeSuite starts the first run of every command (node --test, the run-tests wrapper, any
// other) with COMMAND_TIMEOUT_MS and ends it with SIGKILL. A command marked perFile (resident-node, selection) runs as one
// command per file, each with its own limit; for a file with the trusted reporter the limit counts from the report's last
// line (a test beginning or ending), so a file is never ended for its length, only for a hang, one limit after its last
// progress (task f2f76533). Node times each test (--test-timeout) but never a
// test file (its FileTest has no timeout). For a node
// --test command with the trusted reporter, the entry names each file and test that began and did not end:
// the reporter writes Node's test:dequeue and test:complete, which reach it as they happen (not in report order), and the
// parent sends both for each file itself, so a file that hangs is named even when its process sent nothing
// (unfinishedTests). 25 minutes: 1.5 times the longest step of a passing job (987 s), above the one command of the 11-23
// slow window (1287 s), and a hang is named 25 minutes after the command starts or, in a perFile command, after the file's
// last test began or ended: before the job's own limit when that comes early in the job (migration-verify 90 minutes,
// ci-suites 45). It catches a hang; it is not a speed gate. The wait for a local suite slot before a command starts is not
// counted here: YIELD_TIMEOUT_MS (local-suite-capacity.mjs) caps it, then LOCAL_SUITE_SLOT_TIMEOUT and exit 75.
export const COMMAND_TIMEOUT_MS = 25 * 60_000;
const UNFINISHED_SHOWN = 20;
const limitText = (ms) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${ms / 1000} 秒`);
// The files and tests a report (the trusted reporter's lines) began and did not end, in the order each first appears: per
// (file, nesting, name), more begin lines than end lines. A line cut off by the kill ends the reading (readReport).
export function unfinishedTests(text, root) {
  const open = new Map();
  for (const event of readReport(text, root).events) {
    if (event.type !== 'begin' && event.type !== 'end') continue;
    const at = { file: event.file ?? null, nesting: event.nesting ?? null, name: event.name ?? null };
    const key = JSON.stringify([at.file, at.nesting, at.name]);
    const entry = open.get(key) ?? { at, count: 0 };
    entry.count += event.type === 'begin' ? 1 : -1;
    open.set(key, entry);
  }
  return [...open.values()].filter((entry) => entry.count > 0).map((entry) => entry.at);
}
function withReporter(argv, out) {
  const index = argv.indexOf('--test');
  // The reporter comes from this file's (trusted base) checkout.
  return [...argv.slice(0, index + 1), '--test-reporter=spec', '--test-reporter-destination=stdout',
    `--test-reporter=${pathToFileURL(REPORTER_PATH).href}`, `--test-reporter-destination=${out}`, ...argv.slice(index + 1)];
}

function logUnfinishedTests(id, raw, root, log) {
  const open = unfinishedTests(raw, root);
  for (const entry of open.slice(0, UNFINISHED_SHOWN)) log(`::error title=${id} 开始了没结束::${entry.file ?? '<run>'} :: ${entry.name}`);
  if (open.length > UNFINISHED_SHOWN) log(`${id}: 另有 ${open.length - UNFINISHED_SHOWN} 条开始了没结束`);
}

const ORDERED_NODE_TESTS = '--ordered-node-tests';
const RESIDENT_FILE_POOL = '--resident-file-pool';
const RESIDENT_FILE = '--resident-file-test';
const LISTED_TEST_SWITCH = /^--test-(?:concurrency|skip-pattern)=/;
const DRAIN_MS = 10_000;

// Split execution only after expansion, candidate comparison and shard assignment. Keep the effective Node file concurrency.
function residentFilePool(command, argv, cwd) {
  if (!command.perFile || argv[0] !== 'node' || argv[1] !== '--test') return null;
  const args = argv.slice(2);
  const files = args.filter((arg) => !arg.startsWith('-'));
  if (files.length === 0 || new Set(files.map(posixPath)).size !== files.length
      || !files.every((file) => file.endsWith('.test.mjs')
        && (!/[*?\[\]{}]/.test(file) || existsSync(path.resolve(cwd, file))))
      || !args.every((arg) => !arg.startsWith('-') || LISTED_TEST_SWITCH.test(arg))) return null;
  const limit = args.findLast((arg) => arg.startsWith('--test-concurrency='))?.split('=')[1];
  if (limit !== undefined && (!Number.isSafeInteger(Number(limit)) || Number(limit) < 1)) return null;
  return { files, concurrency: commandConcurrency(argv) };
}

// POSIX signals the file's group from inside its verified session. An exited guard's numeric PID is only
// used to observe drain. It is never a signal target.
async function drainResidentGroup(pid) {
  const deadline = performance.now() + DRAIN_MS;
  for (;;) {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    const snapshot = spawnSync('ps', ['-A', '-o', 'pgid=', '-o', 'stat='],
      { encoding: 'utf8', timeout: 1000 });
    if (snapshot.status !== 0) throw snapshot.error ?? new Error('could not read process group state');
    // Orphaned zombies may await init's reaping. They hold no ports or file descriptors.
    const active = snapshot.stdout.trim().split(/\r?\n/).some((line) => {
      const [group, state] = line.trim().split(/\s+/);
      return Number(group) === pid && !state?.startsWith('Z');
    });
    if (!active) return;
    if (performance.now() >= deadline) throw new Error('file process group did not drain');
    await delay(20);
  }
}

async function runPosixResidentFile({ input, output, signal, started }) {
  const fd = openSync(output, 'wx');
  let child;
  try {
    child = spawnAsync(process.execPath, [import.meta.filename, RESIDENT_FILE, input], {
      detached: true, stdio: ['pipe', fd, fd],
    });
  } finally {
    closeSync(fd);
  }
  let spawnError;
  child.once('error', (error) => { spawnError = error; });
  child.stdin.on('error', () => {}); // The file guard may finish before our end-of-input reaches it.
  const stop = () => child.stdin.end();
  signal.addEventListener('abort', stop, { once: true });
  child.once('spawn', () => {
    if (signal.aborted) return stop();
    started();
    child.stdin.write(Buffer.of(1));
  });
  try {
    const [status, signalName] = await new Promise((resolve) => {
      child.once('close', (...result) => resolve(result));
    });
    if (spawnError) return { status: null, error: { code: spawnError.code, message: spawnError.message } };
    try {
      await drainResidentGroup(child.pid);
    } catch (error) {
      return { status: null, signal: signalName, error: { message: error.message, cleanup: error.message } };
    }
    const done = input + '.status';
    return existsSync(done) ? { status: Number(readFileSync(done, 'utf8')) } : { status, signal: signalName };
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

async function runResidentFileTest(input) {
  const args = JSON.parse(readFileSync(input, 'utf8'));
  if (process.platform === 'win32') return runOrderedNodeTests(args);
  const own = spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8', timeout: 1000 });
  if (own.status !== 0 || Number(own.stdout.trim()) !== process.pid) throw new Error('file guard is not its process group leader');
  const stop = () => process.kill(0, 'SIGKILL');
  const permitted = await new Promise((resolve) => {
    process.stdin.once('end', () => resolve(false));
    process.stdin.once('data', ([byte]) => resolve(byte === 1));
  });
  if (!permitted) return 1;
  process.stdin.once('end', stop);
  if (process.stdin.readableEnded) return stop();
  try {
    writeFileSync(input + '.status', String(await runOrderedNodeTests(args)));
  } finally {
    stop();
  }
}

function windowsResidentFiles(dir) {
  const broker = spawnAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(HERE, 'local-suite-slot-job.ps1'), '-ResidentFiles', '-Directory', dir,
    '-Node', process.execPath, '-Worker', import.meta.filename], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const pending = new Map();
  let brokerError;
  const { promise: ready, resolve: readyNow, reject: failReady } = Promise.withResolvers();
  broker.on('error', (error) => { brokerError = error; });
  broker.stdin.on('error', (error) => { brokerError ??= error; });
  const closed = new Promise((resolve) => broker.once('close', (status, signal) => {
    const failure = brokerError ?? new Error('Windows file job host exited ' + (status ?? signal));
    failReady(failure);
    for (const entry of pending.values()) {
      entry.finish({ status: null, error: { message: failure.message, cleanup: 'file job drain was not confirmed' } });
    }
    pending.clear();
    resolve(status === 0 ? brokerError : failure);
  }));
  const lines = createInterface({ input: broker.stdout });
  lines.on('error', (error) => { brokerError ??= error; broker.stdin.end(); });
  lines.on('line', (line) => {
    if (line === 'ready') return readyNow();
    const [index, event, value] = line.split(' ');
    const entry = pending.get(Number(index));
    if (!entry) {
      brokerError = new Error('unexpected Windows file job response: ' + line);
      broker.stdin.end();
      return;
    }
    if (event === 'started') return entry.started();
    pending.delete(Number(index));
    if (event === 'drained') return entry.finish({ status: Number(value) });
    const message = Buffer.from(value ?? '', 'base64').toString('utf8');
    entry.finish({ status: null, error: event === 'failed' ? { message } : { message, cleanup: message } });
  });
  return {
    ready,
    async run({ index, signal, started }) {
      const { promise, resolve: finish } = Promise.withResolvers();
      const stop = () => { if (!broker.stdin.writableEnded) broker.stdin.write('-' + index + '\n'); };
      if (signal.aborted) return { status: null };
      if (!broker.stdin.writable) return { status: null, error: { message: 'Windows file job host is closed' } };
      pending.set(index, { started, finish });
      signal.addEventListener('abort', stop, { once: true });
      broker.stdin.write('+' + index + '\n');
      try { return await promise; } finally { signal.removeEventListener('abort', stop); }
    },
    async close() {
      broker.stdin.end();
      return closed;
    },
  };
}

// Shared scheduling and deadlines for the two file owners. A slot is released only after its owner reports drain.
async function runResidentPool(input) {
  const { options, files, concurrency, timeout, wholeTimeout, wholeDeadline } = JSON.parse(readFileSync(input, 'utf8'));
  const dir = path.dirname(input);
  const deadline = new AbortController();
  const stopAt = wholeDeadline === undefined ? null : BigInt(wholeDeadline);
  const remaining = () => stopAt === null ? Infinity : Number(stopAt - process.hrtime.bigint()) / 1e6;
  const expire = () => deadline.abort({ code: 'ERETRYDEADLINE', message: '整遍复验超过 ' + limitText(wholeTimeout) });
  const deadlineTimer = stopAt === null ? null : setTimeout(expire, Math.max(1, Math.ceil(remaining())));
  const windows = process.platform === 'win32' ? windowsResidentFiles(dir) : null;
  const run = windows?.run ?? runPosixResidentFile;
  const results = [];
  let next = 0;
  let ownerError;
  try {
    if (windows) await windows.ready;
    await Promise.all(Array.from({ length: Math.min(files.length, concurrency) }, async () => {
      while (next < files.length) {
        if (remaining() <= 0) expire();
        if (deadline.signal.aborted) return;
        const index = next++;
        const file = files[index];
        const args = options.map((arg) => arg === '--test-reporter-destination={file-report}'
          ? '--test-reporter-destination=' + path.join(dir, index + '.jsonl') : arg);
        const input = path.join(dir, index + '.args.json');
        const output = path.join(dir, index + '.log');
        const fileLimit = new AbortController();
        const signal = AbortSignal.any([fileLimit.signal, deadline.signal]);
        // With a report (the trusted reporter writes as each test begins and ends) the limit counts from its last write:
        // when it runs out and the report was written since, it waits out the rest of the limit from that write.
        const report = options.includes('--test-reporter-destination={file-report}') ? path.join(dir, index + '.jsonl') : null;
        const sinceProgress = () => {
          if (!report) return Infinity;
          try {
            const { size, mtimeMs } = statSync(report);
            return size > 0 ? Math.max(0, Date.now() - mtimeMs) : Infinity;
          } catch {
            return Infinity; // not written yet
          }
        };
        let timer;
        const expireFile = () => {
          if (signal.aborted) return;
          const idle = sinceProgress();
          if (idle < timeout) timer = setTimeout(expireFile, timeout - idle);
          else fileLimit.abort({ code: 'ETIMEDOUT', message: 'timed out after ' + limitText(timeout) });
        };
        const started = () => {
          if (signal.aborted) return;
          timer = setTimeout(expireFile, timeout);
        };
        let result;
        try {
          writeFileSync(input, JSON.stringify([...args, file]));
          result = await run({ index, input, output, signal, started });
        } catch (error) {
          result = { status: null, error: { code: error.code, message: error.message } };
        } finally {
          clearTimeout(timer);
        }
        results[index] = { file, ...result, ...(signal.aborted
          ? { error: { ...signal.reason, cleanup: result.error?.cleanup } } : {}) };
        if (result.error?.cleanup) deadline.abort({ code: 'ERESIDENTCLEANUP', message: result.error.cleanup });
      }
    }));
    if (remaining() <= 0) expire();
  } finally {
    clearTimeout(deadlineTimer);
    if (windows) ownerError = await windows.close();
  }
  const error = deadline.signal.reason ?? (ownerError && { message: ownerError.message });
  writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ results, error }));
  return 0;
}

function writeResidentReport(destination, reports, complete) {
  const events = reports.flatMap(({ events }) => events.filter(({ type }) => type !== 'summary' && type !== 'metronome'));
  if (complete && reports.every(({ summary, corrupt }) => summary && !corrupt)) {
    events.push({ type: 'summary', success: reports.every(({ summary }) => summary.success) });
  }
  const medians = reports.map(({ metronome }) => metronome?.median_ms).filter(Number.isFinite).sort((a, b) => a - b);
  if (medians.length > 0) {
    const middle = (medians.length - 1) / 2;
    events.push({ type: 'metronome', n: medians.length, median_ms: (medians[Math.floor(middle)] + medians[Math.ceil(middle)]) / 2 });
  }
  writeFileSync(destination, events.map((event) => `${JSON.stringify(event)}\n`).join(''));
}

function spawnResidentPool(command, args, { cwd, env }, { id, files, concurrency, root, commandCwd, log, temp, timeout, wholeTimeout }) {
  const prefix = '--test-reporter-destination=';
  const destination = args.find((arg) => arg.startsWith(prefix) && arg !== `${prefix}stdout`)?.slice(prefix.length);
  const flags = args.slice(1).filter((arg) => arg.startsWith('-'));
  const dir = mkdtempSync(path.join(temp, 'resident-files-'));
  const input = path.join(dir, 'input.json');
  const read = (file) => existsSync(file) ? readFileSync(file, 'utf8') : '';
  try {
    // hrtime uses the host's monotonic counter, so starting the pool also consumes the retry budget.
    const wholeDeadline = wholeTimeout === undefined ? undefined
      : String(process.hrtime.bigint() + BigInt(Math.ceil(wholeTimeout * 1e6)));
    writeFileSync(input, JSON.stringify({ files, concurrency, timeout, wholeTimeout, wholeDeadline,
      options: flags.map((arg) => destination && arg === `${prefix}${destination}` ? `${prefix}{file-report}` : arg) }));
    log(`${id}: ${files.length} 个文件，并发 ${Math.min(concurrency, files.length)}，每文件限额 ${limitText(timeout)}`);
    const pool = spawnSync(process.execPath, [fileURLToPath(import.meta.url), RESIDENT_FILE_POOL, input],
      { cwd, env, stdio: 'inherit', windowsHide: true });
    if (pool.status !== 0) throw pool.error ?? new Error(`file pool exited ${pool.status ?? pool.signal}`);
    const { results, error: poolError } = JSON.parse(readFileSync(path.join(dir, 'results.json'), 'utf8'));
    if ((!poolError && results.length !== files.length) || results.length > files.length
        || results.some((result, index) => result.file !== files[index])) {
      throw new Error('file pool returned invalid file coverage');
    }
    const reports = [];
    for (const [index, result] of results.entries()) {
      const { file, error } = result;
      log(`::group::${id}: (${commandCwd}) ${command} --test ${flags.filter((arg) => !arg.startsWith('--test-reporter')).concat(file).join(' ')}`);
      const output = read(path.join(dir, `${index}.log`));
      if (output) log(output.trimEnd());
      log('::endgroup::');
      const raw = destination ? read(path.join(dir, `${index}.jsonl`)) : '';
      if (destination) reports.push(readReport(raw));
      if (error?.code === 'ETIMEDOUT') {
        log(`::error::${id}: ${file} 超过 ${limitText(timeout)}被终止${destination ? `（${limitText(timeout)}内没有用例开始或结束）` : ''}`);
        logUnfinishedTests(id, raw, root, log);
      } else if (error?.code === 'ERETRYDEADLINE' || error?.code === 'ERESIDENTCLEANUP') {
        logUnfinishedTests(id, raw, root, log);
      } else if (error) {
        log(`::error::${id}: ${file} did not start (limit ${limitText(timeout)}): ${error.message}`);
      } else if (result.status !== 0 && result.status !== 1) {
        log(`::error::${id}: ${file} exited ${result.status ?? result.signal}`);
      }
      if (error?.cleanup) log(`::error::${id}: ${file} 进程归属清理失败：${error.cleanup}`);
    }
    if (destination) writeResidentReport(destination, reports, !poolError);
    if (poolError) {
      log(`::error::${id}: ${poolError.message}`);
      return { status: null, error: poolError, filePoolReported: true };
    }
    // A timeout, start error, signal or crash can never be represented as a normal assertion failure eligible for retry.
    const interrupted = results.find(({ error, status }) => error || ![0, 1].includes(status));
    if (interrupted) return { ...interrupted, filePoolReported: true };
    return { status: results.some(({ status }) => status === 1) ? 1 : 0 };
  } catch (error) {
    return { status: null, error };
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* diagnostics left behind */ }
  }
}

// Node's CLI sorts even explicit operands as glob results. The same Node test runner accepts an ordered file list
// through run({ files }); use that path for trusted {tests:} commands with the switches these commands use.
function spawnSuiteCommand(command, args, { orderedTests, filePool, ...options }) {
  if (filePool) return spawnResidentPool(command, args, options, filePool);
  if (orderedTests && command === 'node' && args[0] === '--test' && operandsAfter(args, 0).length > 1
      && args.slice(1).every((arg) => !arg.startsWith('-') || /^--test-(?:concurrency|skip-pattern|reporter|reporter-destination)=/.test(arg))) {
    return spawnSync(command, [fileURLToPath(import.meta.url), ORDERED_NODE_TESTS, ...args.slice(1)], options);
  }
  return spawnSync(command, args, options);
}

async function runOrderedNodeTests(args) {
  const { run } = await import('node:test');
  const { spec } = await import('node:test/reporters');
  const { compose } = await import('node:stream');
  const { finished, pipeline } = await import('node:stream/promises');
  const values = (flag) => args.filter((arg) => arg.startsWith(`${flag}=`)).map((arg) => arg.slice(flag.length + 1));
  const files = args.filter((arg) => !arg.startsWith('-')).map((file) => path.resolve(file));
  const concurrency = Number(values('--test-concurrency').at(-1)) || true;
  const destination = values('--test-reporter-destination').find((arg) => arg !== 'stdout');
  const reporter = destination ? (await import('./ci-test-failures-reporter.mjs')).default : null;
  const source = run({ files, concurrency, testSkipPatterns: values('--test-skip-pattern') });
  let status = 1;
  source.on('test:summary', ({ success, file }) => { if (file === undefined) status = success ? 0 : 1; });
  const terminal = compose(source, spec);
  terminal.pipe(process.stdout, { end: false });
  const outputs = [finished(terminal, { cleanup: true })];
  if (reporter) outputs.push(pipeline(source, reporter, createWriteStream(destination, { flush: true })));
  await Promise.all(outputs);
  return status;
}

const ordersTestFiles = (command) => !command.expanded && command.argv.some((arg) => TEST_LIST.test(arg));
const testAt = (entry) => `${entry.file} :: ${entry.path.join(' > ')}`;

// Whether CI_BASE_SHA names a commit (Task 11092b8b; PLAN-mainpush-flaky-rerun-20261124 §2): null, or why not. The one
// judgement of the base's form, read by the run again in full (unchangedSinceBase) and by a CI job's --run and
// --run-selected (ciBaseRefusal).
export function baseCommitProblem(base) {
  return typeof base !== 'string' || !/^[0-9a-f]{7,64}$/i.test(base) || /^0+$/.test(base) ? 'CI_BASE_SHA is not a commit' : null;
}

// In a CI job (GITHUB_ACTIONS) the base is an input of the suites, resolved once by the job's train-base step, which writes
// CI_BASE_SHA to GITHUB_ENV for every later step (ci-base.mjs). A step without it is wired wrong, every time (no train-base
// before it, or the step overrides the value): --run and --run-selected start nothing and fail there, so the change that
// breaks it fails in its own pull request (before, the run again in full gave up with one log line and some suites failed
// only when they reached {base}). A local run is not judged here.
export function ciBaseRefusal(env = process.env) {
  if (env.GITHUB_ACTIONS !== 'true') return null;
  const problem = baseCommitProblem(env.CI_BASE_SHA);
  if (!problem) return null;
  return `${problem} (${env.CI_BASE_SHA === undefined ? 'not set' : JSON.stringify(env.CI_BASE_SHA)}): this step does not get `
    + "the base its job's train-base step writes to GITHUB_ENV (no train-base step before it in this job, or the step sets CI_BASE_SHA itself and overrides it); nothing ran";
}

// Each file as the base commit has it: its blob there equals the checkout's file as git would store it. Local reads only.
function unchangedSinceBase(root, base, files, env) {
  const problem = baseCommitProblem(base);
  if (problem) return problem;
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000,
      env: { ...env, GIT_TERMINAL_PROMPT: '0' } });
    return result.status === 0 && !result.error ? result.stdout.trim() : null;
  };
  for (const file of files) {
    const before = git('rev-parse', '--verify', '--quiet', `${base}:${file}`);
    if (!before) return `${file} is not in the base commit ${base} (or git cannot read it)`;
    if (git('hash-object', '--', file) !== before) return `${file} differs from the base commit ${base}`;
  }
  return null;
}

// Why a failed command cannot run again, or null.
function rerunRefusal({ status, signal, report, failures, elapsed, maxElapsed, root, base, env }) {
  if (signal || status !== 1) return `the test runner exited ${status ?? signal}`;
  if (report.corrupt || !report.summary) return 'the test report has no summary of the run';
  if (failures.length === 0) return 'no failing test in the report';
  if (failures.length > RERUN_MAX_FAILURES) return `${failures.length} failing tests (more than ${RERUN_MAX_FAILURES})`;
  if (failures.some((event) => typeof event.file !== 'string' || !event.file || !Array.isArray(event.path))) return 'a failure names no test file';
  if (failures.some((event) => event.missing_dependency)) return 'a module cannot be loaded';
  const files = [...new Set(failures.map((event) => event.file))];
  if (files.length > RERUN_MAX_FILES) return `failures in ${files.length} test files (more than ${RERUN_MAX_FILES})`;
  if (!(elapsed <= maxElapsed)) return `the run took ${Math.round(elapsed)} ms (more than ${maxElapsed} ms)`;
  return unchangedSinceBase(root, base, files, env);
}

// Runs the failed command once more, whole; true when that run passes as the command does and passes every test that
// failed. Logs why not otherwise.
function passesAgain(id, { command, argv, failures, report, status, signal, elapsed, root, cwd, env, spawn, platform, list, log, filePool,
  readReportFile, maxElapsed, minTimeout, terminalFailure, quarantined = () => false }) {
  const refusal = rerunRefusal({ status, signal, report, failures, elapsed, maxElapsed, root, base: env.CI_BASE_SHA, env });
  if (refusal) {
    log(`${id}: not run again in full: ${refusal}`);
    if (!signal && terminalTestReport(status, report, failures)) terminalFailure();
    return false;
  }
  const timeout = Math.max(2 * Math.ceil(elapsed), minTimeout);
  const clock = clockRun(id, root, env);
  const dir = mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), `${id}-again-`));
  let again = null;
  let result, cleanupError;
  try {
    // What the first run left in its temporary directory is not there for this one.
    const temp = path.join(dir, 'tmp');
    mkdirSync(temp);
    const kept = Object.entries(testEnv(env)).filter(([name]) => !/^(TEMP|TMP|TMPDIR)$/i.test(name));
    log(`${filePool ? '' : '::group::'}${id}: run again in full (timeout ${Math.ceil(timeout / 1000)} s): (${command.cwd}) ${argv.join(' ')}`);
    const run = resolveCommand(withReporter(argv, path.join(dir, 'failures.jsonl')), { platform });
    result = spawn(run[0], run.slice(1), { cwd, env: { ...Object.fromEntries(kept), TEMP: temp, TMP: temp, TMPDIR: temp, ...clock.env },
      stdio: 'inherit', timeout, orderedTests: ordersTestFiles(command), filePool: filePool && { ...filePool, wholeTimeout: timeout } });
    if (!filePool) log('::endgroup::');
    again = readReport(readReportFile(path.join(dir, 'failures.jsonl')), root);
  } finally {
    logFileSeconds(id, again, command, argv, log);
    // Removing it never decides the command (a process the run left may still hold a file there).
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      cleanupError = error;
      log(`${id}: could not remove ${dir}: ${error?.message ?? error}`);
    }
  }
  const failed = again.events.filter((event) => event.type === 'fail');
  const problems = new Set();
  const clockUses = clock.refused(log);
  if (clockUses > 0) problems.add(`${clockUses} real-clock use${clockUses === 1 ? '' : 's'} in test code`);
  if (result.error) problems.add(result.error.message);
  if (again.corrupt || !again.summary) problems.add('the test report has no summary of the run');
  // A quarantined test may fail this run too: it does not fail the command.
  let unexpected = failed.filter((event) => !quarantined(event));
  if (command.known) {
    const verdict = knownFailureVerdict({ status: result.signal ? 128 : result.status, report: again, known: list });
    unexpected = verdict.unexpected.filter((event) => !quarantined(event));
    for (const problem of verdict.problems) problems.add(problem);
    for (const event of unexpected) problems.add(`${testAt(event)} failed`);
  } else if (result.status !== 0) {
    if (!(result.status === 1 && failed.length > 0 && unexpected.length === 0)) problems.add(`the test runner exited ${result.status ?? result.signal}`);
    for (const event of unexpected) problems.add(`${testAt(event)} failed`);
  }
  // A skipped test did not pass: it did not run.
  const passed = new Set(again.events.filter((event) => event.type === 'pass' && !event.skip).map(testAt));
  const failedAt = new Set(failed.map(testAt));
  const notPassed = failures.filter((event) => failedAt.has(testAt(event)) || !passed.has(testAt(event)));
  if (notPassed.length > 0) problems.add(`${notPassed.map(testAt).join('; ')} did not pass`);
  if (problems.size > 0) {
    log(`${id}: run again in full, still failing (整条再跑仍失败): ${[...problems].join('; ')}`);
    if (!cleanupError && !result.error && !result.signal && (clockUses > 0 || terminalTestReport(result.status, again, unexpected))) terminalFailure();
    return false;
  }
  return true;
}

function terminalTestReport(status, report, failures) {
  return status === 1 && report?.summary?.success === false && !report.corrupt
    && failures.some(event => event.file && event.failure_type === 'testCodeFailure' && !event.missing_dependency && !event.network_failure);
}

// Only the trusted selector can return this reserved status. Workflow steps
// use it to record a provider-native confirmation for the exact check job.
const TRAIN_TERMINAL_EXIT = 86;
// staging-hosted is the hosted fallback for the same S (PLAN-train-hosted-fallback-20261205 2.3): same rule as staging.
// Exact values only: a prefix match would take whimwren-train/staging.tmp in as well.
const TRAIN_STAGING_REFS = new Set(['refs/heads/whimwren-train/staging', 'refs/heads/whimwren-train/staging-hosted']);
function trainStaging(env) {
  return env.GITHUB_ACTIONS === 'true' && env.GITHUB_EVENT_NAME === 'push'
    && TRAIN_STAGING_REFS.has(env.GITHUB_REF) && /^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? '');
}

function stagingOutput(text, env) {
  return trainStaging(env) ? String(text).replaceAll('::', ': :').replaceAll('##[', '# #[') : text;
}

function spawnWithStagingOutput(spawn, argv, options, env, log) {
  // Keep descendants off the Actions streams. An ordinary file also lets
  // spawnSync return when a descendant still holds its inherited handle.
  const output = path.join(env.RUNNER_TEMP || os.tmpdir(), 'staging-suite-' + randomUUID() + '.log');
  const fd = openSync(output, 'wx');
  let result;
  try {
    result = spawn(argv[0], argv.slice(1), { ...options, stdio: ['ignore', fd, fd] });
    const text = readFileSync(output, 'utf8');
    if (Array.isArray(options.stdio)) result.stdout = text;
    else if (text) log(stagingOutput(text, env));
  } finally {
    closeSync(fd);
    try {
      rmSync(output, { force: true });
    } catch (error) {
      // Unconfirmed command cleanup cannot establish a terminal verdict.
      if (result && !result.error) result.error = error;
    }
  }
  return result;
}

function reportTrainTestFailure(id, env, log) {
  if (trainStaging(env)) log(`::error title=Merge train test failure::${id} ${env.GITHUB_SHA}`);
}

function trainFailureStatus(status, terminal, env) {
  if (terminal && trainStaging(env) && env.WHIMWREN_TRAIN_TERMINAL_EXIT === '1') return TRAIN_TERMINAL_EXIT;
  return status && status !== TRAIN_TERMINAL_EXIT ? status : 1;
}

function reportQuarantined(id, failures, { env, log }) {
  const warning = (event) => `::warning title=${id} quarantined::${testAt(event)} fingerprint=${event.fingerprint}`;
  for (const event of failures) log(warning(event));
  recordTests(id, 'quarantined', failures, warning, { env, log });
}

// PR-B ④（PLAN-ji2-gaps-20261201 §4）：作业最终失败的测试也写进同一工件，kind=failed；重试转绿的那一拍读上一尝试的 failed 行记 flaky。
function reportFailed(id, failures, { env, log }) {
  const warning = (event) => `::error title=${id} failed::${testAt(event)} fingerprint=${event.fingerprint}`;
  recordTests(id, 'failed', failures, warning, { env, log });
}

function reportFlaky(id, failures, { env, log }) {
  const warning = (event) => `::warning title=${id} flaky::${testAt(event)} fingerprint=${event.fingerprint}`;
  for (const event of failures) log(warning(event));
  recordTests(id, 'flaky', failures, warning, { env, log });
  log(`${id}: ${failures.length} test(s) failed once and passed when the command ran again in full (flaky): the command passes`);
  try {
    if (env.GITHUB_STEP_SUMMARY) {
      appendFileSync(env.GITHUB_STEP_SUMMARY, failures.map((event) => `- \`${id}\` flaky: ${testAt(event)} (fingerprint ${event.fingerprint})\n`).join(''));
    }
  } catch { /* the annotations above are the record */ }
}

// The real-clock guard (test-clock-guard.mjs; Task 11092b8b, FABLE-no-real-clock-20261122 §2.1, §2.2): every command of a
// suite runs with it preloaded (NODE_OPTIONS, so every node the command starts has it too), the checkout and a record of
// its own. Once the command has ended, a use the record has outside the debt list fails it, whatever its exit code (a test
// may swallow the error the guard throws). The guard is this file's neighbour: the entry's own checkout's, never the change's.
// A record the entry cannot read fails the command: the verdict is not guessed.
function clockRun(id, root, env) {
  const record = path.join(env.RUNNER_TEMP || os.tmpdir(), `${id}-clock-${randomUUID()}.jsonl`);
  return {
    env: clockGuardEnv({ root, record }),
    refused(log) {
      let text = '';
      try {
        if (existsSync(record)) text = readFileSync(record, 'utf8');
      } catch (error) {
        log(`::error title=${id} real clock::the guard's record ${record} cannot be read: ${error?.message ?? error}`);
        return 1;
      }
      try {
        rmSync(record, { force: true });
      } catch { /* a record left behind decides nothing */ }
      const { refused, lines } = recordVerdict(text, { suite: id });
      if (lines.length > 0) log(`::error title=${id} real clock::${lines[0]}`);
      for (const line of lines) log(line);
      return refused.length;
    },
  };
}

// 构建命令（npm run build）在应用目录里写产物。忽略的（.next/、.vinext/）不进 git status；未忽略的会留在检出里，
// 等 pre-deploy 的脏树判定来拦就太晚了（生产运行 47549273198、47549821257，task 73ec65dd）。构建前后各看一次
// 该目录的工作树，只把新冒出来的路径判红：构建前就有的改动不归它。
const isBuildCommand = (argv) => argv.join(' ') === 'npm run build';

// 读不到（不是仓库、git 失败）返回 null，和“读到、是空的”分开：折叠成 [] 会在构建后读不到时静默放过，也会在
// 构建前读不到时把构建前已有的改动当成新残留误红（task 73ec65dd 返修）。
export function worktreeStatusPaths(cwd) {
  const run = spawnSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8', windowsHide: true });
  if (run.error || run.status !== 0) return null;
  return run.stdout.split('\n').map((line) => line.slice(3).trim()).filter(Boolean)
    .map((path) => path.includes(' -> ') ? path.slice(path.lastIndexOf(' -> ') + 4) : path);
}

export function buildResidue(before, after) {
  const seen = new Set(before);
  return after.filter((path) => !seen.has(path));
}

// The CI process or the already guarded worker executes the suite here.
export function executeSuite(id, options) {
  const { env = process.env, log = console.log } = options;
  const wait = env.WHIMWREN_CI_TARGETED_WAIT_MS;
  if (!/^\d+$/.test(wait ?? '')) return executeSuiteCommands(id, options);
  const start = performance.now();
  log('run-files ' + id + ' 等槽 ' + wait + ' ms');
  try {
    return executeSuiteCommands(id, options);
  } finally {
    log('run-files ' + id + ' 执行 ' + Math.round(performance.now() - start) + ' ms');
  }
}

// A candidate pass shards by the full plan of its check (task 40fd3aed), so the suite's units land in the shards the trusted
// pass gave them. An unknown check, or a plan without this suite, falls back to the suite's own plan and says why; it never
// counts as zero units.
function shardStepsOf(id, shard, { root, env, platform, table, log }) {
  if (shard.check) {
    let reason;
    try {
      const plans = planShards(shard.check, { root, env, platform, total: shard.total, seconds: table, log });
      if (plans.has(id)) return plans.get(id);
      reason = `检查 ${shard.check} 的整份计划里没有套件 ${id}`;
    } catch (error) {
      reason = error.message;
    }
    log(`${id}: 整份计划分片不可用（${reason}），退回按单套件分片`);
  }
  return planSuiteShards([id], { root, env, total: shard.total, seconds: table, log }).get(id);
}

function executeSuiteCommands(id, { root, env = process.env, spawn = spawnSuiteCommand, log = console.log, platform = process.platform,
  files = null, readReportFile = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : ''),
  rerunMaxElapsedMs = RERUN_MAX_ELAPSED_MS, rerunMinTimeoutMs = RERUN_MIN_TIMEOUT_MS, shard = null, shardSecondsFile = SHARD_SECONDS_PATH,
  commandTimeoutMs = COMMAND_TIMEOUT_MS, quarantine = null, worktree = worktreeStatusPaths } = {}) {
  // B5-T1 过渡：服务器的隔离名单按旧位置记文件（apps/whimwren-cloud/tests/...）；对着这个检出跑时换成实际位置再比，报告里的文件
  // 是检出里的真实路径。
  const heldEntries = (quarantine ?? readQuarantineFile(env)).map((entry) => (root && typeof entry?.file === 'string'
    ? { ...entry, file: cloudPathIn(root, entry.file) } : entry));
  const held = new Set(heldEntries.filter((entry) => entry.suite === id).map(knownKey));
  const quarantined = (event) => held.has(knownKey(event));
  if (trainStaging(env)) {
    const launch = spawn;
    spawn = (command, args, options) => spawnWithStagingOutput(launch, [command, ...args], options, env, log);
  }
  const host = hostLacks(env);
  if (host.error) {
    log(`::error title=${id}::${host.error}`);
    return 2;
  }
  if (shard && files) throw new Error('--shard splits a suite run, not --run-files');
  // A suite whose trusted commands compare with the base stops here without one, before its first command, rather than
  // after every command ahead of the one that takes it (task 700f2b68). --run-files plans {base} commands out (planFiles).
  if (!files && missingBase(env.CI_BASE_SHA) && (SUITE_COMMANDS[id] ?? []).some((command) => command.argv.includes('{base}'))) {
    log(`::error title=${id}::${BASE_REQUIRED}; no command started. A CI job sets it in the step that runs the suite; locally: CI_BASE_SHA=$(git merge-base HEAD origin/main)`);
    return 2;
  }
  let shardPlan = shard?.plan;
  if (shard) {
    if (!shardPlan) {
      const { table, info } = shardTiming(shardSecondsFile);
      const steps = shardStepsOf(id, shard, { root, env, platform, table, log });
      shardPlan = { steps, info };
    }
    const { problem, size, digest } = shardPlan.info;
    if (problem) log(`::notice title=${id} shard seconds::${problem}`);
    log(`${id}: ${shard.lane ? '道' : 'shard'} ${shard.index}/${shard.total}; 按秒数分片，表 ${size} 条（${digest}）`);
  }
  const skipSwitches = hostLacksSwitches(host.lacks);
  // A lane's node --test runs at most its share of the cores (laneTestConcurrency), so n lanes do not each start one
  // process per core; a command that sets its own concurrency keeps it.
  const laneSwitches = shard?.lane && Number.isSafeInteger(shard.concurrency) ? [`--test-concurrency=${shard.concurrency}`] : [];
  if (skipSwitches.length > 0) log(`${id}: ${hostLacksNote(host.lacks)}`);
  const report = path.join(env.RUNNER_TEMP || os.tmpdir(), `${id}-report.json`);
  // A file the suite's list names and the checkout lacks (ListedFilesMissing): no command starts, in any shard or serially.
  const refuseMissing = (missing) => {
    log(`::error title=${id}::${new ListedFilesMissing(id, missing).message}`);
    reportTrainTestFailure(id, env, log);
    return trainFailureStatus(1, true, env);
  };
  const unplanned = shardPlan?.steps.find((step) => step.missing);
  if (unplanned) return refuseMissing(unplanned.missing);
  // The trusted commands, then the candidate's additions (read once the trusted ones have run), or, for a suite only the
  // candidate has, the candidate's commands (requiredCommands throws for a suite neither has). The first is taken here, so a
  // missing file is decided before any command starts.
  let steps = shardPlan?.steps;
  if (!steps && !files) {
    const commands = requiredCommands(id, root, { env, base: env.CI_BASE_SHA, report, log });
    let first;
    try {
      first = commands.next();
    } catch (error) {
      if (!(error instanceof ListedFilesMissing)) throw error;
      return refuseMissing(error.files);
    }
    steps = (function* plan() {
      for (let next = first; !next.done; next = commands.next()) yield { command: next.value, argv: null };
    }());
  }
  let named = null;
  if (files) {
    try {
      ({ steps, named } = planFiles(id, { root, files, env, shardSecondsFile }));
    } catch (error) {
      if (!(error instanceof RunFilesError)) throw error;
      log(`run-files ${id}: ${error.message}`);
      return 2;
    }
  }
  for (const step of steps) {
    const { command, argv: planned } = step;
    const cwd = path.join(root, command.cwd);
    const full = planned ?? commandArgv(command, { cwd, root, base: env.CI_BASE_SHA, report, hosted: env.GITHUB_ACTIONS === 'true', shardSecondsFile });
    let given = full;
    // A known failure counts in this shard when its file is one of the shard's, or one the command no longer lists and the
    // shard has the command's first file (one shard warns that it no longer runs, as without --shard).
    let shardKnown = null;
    let part = null;
    if (shard) {
      part = shardPart(step, shard.index);
      if (step.accepts.length > 0) {
        const hits = step.units.filter((unit) => unit.timed).length;
        log(`${id}: 按秒数分片，表里命中 ${hits} / 本命令 ${step.accepts.length} 个文件`);
      }
      // How much of the suite the shard ran, for runSelected's summary (review M2).
      if (shard.tally) {
        shard.tally.units += part.units;
        if (part.argv) shard.tally.ran += part.files ? part.files.size : part.units;
      }
      if (!part.argv) continue;
      given = part.argv;
      if (part.files) {
        const [first] = part.listed;
        shardKnown = (file) => part.files.has(file) || (part.files.has(first) && !part.listed.has(file));
      }
    }
    // What this host lacks is part of the command itself: the first run and the run again in full (passesAgain) both skip it.
    const switches = given[0] === 'node' && given[1] === '--test'
      ? [...skipSwitches, ...(given.some((arg) => arg.startsWith('--test-concurrency')) ? [] : laneSwitches)] : [];
    const plain = switches.length > 0 ? [given[0], given[1], ...switches, ...given.slice(2)] : given;
    const pool = !files && residentFilePool(command, plain, cwd);
    const filePool = pool ? { ...pool, id, root, commandCwd: command.cwd, log, timeout: commandTimeoutMs,
      temp: env.RUNNER_TEMP || os.tmpdir() } : null;
    let argv = plain;
    let reportDir = null;
    // A known-failure command reports to the trusted reporter for its verdict; any other node --test command of the trusted
    // list for the run again in full (passesAgain), which a missing reporter or report directory only rules out. A command the
    // candidate adds gets none: what it adds carries no policy. The log shows such a command as it is, without the reporter.
    if (command.known) reportDir = mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), `${id}-tests-`));
    else if (!files && !command.expanded && isNodeTest(plain) && existsSync(REPORTER_PATH)) {
      try {
        reportDir = mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), `${id}-tests-`));
      } catch { /* runs without a report */ }
    }
    if (reportDir) argv = withReporter(plain, path.join(reportDir, 'failures.jsonl'));
    // Removing that report never decides a command (a known-failure command removes its own as before).
    const dropReport = () => {
      try {
        if (reportDir && !command.known) rmSync(reportDir, { recursive: true, force: true });
      } catch { /* a temporary directory left behind */ }
    };
    const shown = command.known ? argv : plain;
    const grouped = !filePool || spawn !== spawnSuiteCommand;
    if (grouped) log(`::group::${id}: (${command.cwd}) ${shown.join(' ')}`);
    const run = resolveCommand(argv, { platform });
    const clock = clockRun(id, root, env);
    const started = performance.now();
    // 构建的命令：之前之后各看一次工作树，只比差异（task 73ec65dd）。
    const builds = isBuildCommand(plain);
    const statusBefore = builds ? worktree(cwd) : null;
    const result = spawn(run[0], run.slice(1), { cwd, env: { ...testEnv(env), ...clock.env }, stdio: command.quiet ? ['ignore', 'pipe', 'inherit'] : 'inherit',
      orderedTests: ordersTestFiles(command), filePool,
      timeout: commandTimeoutMs, killSignal: 'SIGKILL' });
    const elapsed = performance.now() - started;
    if (command.quiet && result.stdout) {
      // The runner budget report is long; print its head on success, all of it on failure.
      const text = stagingOutput(result.stdout.toString(), env);
      log(result.status === 0 ? `${text.split('\n').slice(0, 4).join('\n')}\n...` : text);
    }
    if (grouped) log('::endgroup::');
    // Timing is diagnostic, including a partial report from a command that timed out.
    let ran = null;
    if (reportDir) {
      try {
        ran = readReport(readReportFile(path.join(reportDir, 'failures.jsonl')), root);
      } catch { /* timing does not decide the command */ }
      logFileSeconds(id, ran, command, plain, log);
    }
    if (part && !part.files && !result.error) {
      log(`${id}: whole-seconds ${JSON.stringify({ [wholeShardKey(step)]: Math.round(elapsed / 100) / 10 })}`);
    }
    // At the limit (COMMAND_TIMEOUT_MS) the command fails, a known-failure command too (no verdict), with what never ended.
    if (result.error && result.filePoolReported) {
      clock.refused(log);
      dropReport();
      return 1;
    }
    if (result.error?.code === 'ETIMEDOUT') {
      log(`::error::${id}: ${shown.join(' ')} 超过 ${limitText(commandTimeoutMs)}被终止`);
      if (reportDir) {
        try {
          logUnfinishedTests(id, readReportFile(path.join(reportDir, 'failures.jsonl')), root, log);
        } catch (error) {
          log(`${id}: the test report cannot be read (${error?.message ?? error})`);
        }
        try {
          rmSync(reportDir, { recursive: true, force: true });
        } catch { /* a temporary directory left behind */ }
      } else {
        log(`${id}: 本命令无受信报告，列不出用例`);
      }
      return 1;
    }
    if (result.error) {
      dropReport();
      clock.refused(() => {});
      log(`${id}: ${shown[0]} did not start: ${result.error.message}`);
      return 1;
    }
    // 构建在检出目录里新留下未忽略的文件：这一条自己红，并列出全部路径，别把脏树交给 pre-deploy 门。
    // 只在构建自己成功（退出码 0）时判：构建失败了就照它的失败报，exited N 与退出码不被残留判定抢在前面。
    if (builds && result.status === 0) {
      const statusAfter = worktree(cwd);
      // 前后任一次读不到工作树：这一次不判残留（既不静默放过，也不把构建前已有的改动当成新残留误红）。
      if (statusBefore === null || statusAfter === null) {
        log(`${id}: 读不到工作树，这一次不判构建残留`);
      } else {
        const left = buildResidue(statusBefore, statusAfter);
        if (left.length > 0) {
          dropReport();
          log(`${id}: 构建在检出目录里留下未忽略的文件：${left.join(', ')}；把它加进 .gitignore 或改输出目录`);
          const terminal = !files;
          if (terminal) reportTrainTestFailure(id, env, log);
          return trainFailureStatus(1, terminal, env);
        }
      }
    }
    // A real-clock use in test code fails the command as it is: running it again would only hide it.
    if (clock.refused(log) > 0) {
      try {
        if (reportDir) rmSync(reportDir, { recursive: true, force: true });
      } catch { /* a temporary directory left behind */ }
      log(`${id}: ${shown.join(' ')} used the real clock in test code (exit ${result.status ?? result.signal})`);
      const terminal = !files && !result.error && !result.signal;
      if (terminal) reportTrainTestFailure(id, env, log);
      return trainFailureStatus(result.status, terminal, env);
    }
    if (result.error && trainStaging(env)) {
      dropReport();
      log(id + ': staging command did not finish cleanly: ' + result.error.message);
      return 1;
    }
    // Every error on the way to running again keeps the failure (FABLE-flaky-no-new-commit-20261122 §2.5).
    let terminal = false;
    const again = (failures, { report: ran, status, list = [] }) => {
      if (files || result.error) return false;
      try {
        return passesAgain(id, { command, argv: plain, failures, report: ran, status, signal: result.signal, elapsed, root, cwd, env,
          spawn, platform, list, log, filePool, readReportFile, maxElapsed: rerunMaxElapsedMs, minTimeout: rerunMinTimeoutMs,
          terminalFailure: () => { terminal = true; }, quarantined });
      } catch (error) {
        log(`${id}: not run again in full: ${error?.message ?? error}`);
        return false;
      }
    };
    if (command.known) {
      // The one source is the server's list the job read at its start (heldEntries), the entries of the command's own suite.
      const list = heldEntries.filter((entry) => entry.suite === command.known)
        .filter((entry) => (!named || named.has(entry.file)) && (!shardKnown || shardKnown(entry.file)));
      ran ??= readReport(readReportFile(path.join(reportDir, 'failures.jsonl')), root);
      rmSync(reportDir, { recursive: true, force: true });
      const status = result.signal ? 128 : result.status;
      const verdict = knownFailureVerdict({ status, report: ran, known: list });
      const label = (entry) => `${entry.file} :: ${entry.path.join(' > ')}`;
      for (const entry of verdict.expected) log(`::warning title=${id} known failure::${label(entry)}`);
      for (const entry of verdict.fixed) log(`::warning title=${id} known failure now passes::${label(entry)}; it leaves the quarantine list by itself`);
      for (const entry of verdict.missing) log(`::warning title=${id} known failure no longer runs::${label(entry)}; it leaves the quarantine list by itself`);
      reportQuarantined(id, ran.events.filter((event) => event.type === 'fail' && quarantined(event)), { env, log });
      const unexpected = verdict.unexpected.filter((event) => !quarantined(event));
      if (!verdict.ok && verdict.problems.length === 0 && unexpected.length === 0) continue;
      if (!verdict.ok && verdict.problems.length === 0
          && again(unexpected, { report: ran, status, list })) {
        reportFlaky(id, unexpected, { env, log });
        continue;
      }
      for (const entry of unexpected) {
        log(`::error title=${id} new failure::${label(entry)} (${entry.failure_type ?? 'failure'}, fingerprint ${entry.fingerprint})`);
      }
      for (const problem of verdict.problems) log(`::error title=${id}::${problem}`);
      if (!verdict.ok) {
        log(`${id}: ${unexpected.length} failure(s) not on the known-failure list${verdict.problems.length ? `; ${verdict.problems.join('; ')}` : ''}`);
        reportFailed(id, unexpected, { env, log });
        if (terminal) reportTrainTestFailure(id, env, log);
        return trainFailureStatus(status, terminal, env);
      }
      continue;
    }
    if (result.status !== 0 || result.error) {
      log(`${id}: ${shown.join(' ')} exited ${result.status ?? result.signal}`);
      if (reportDir) {
        try {
          ran ??= readReport(readReportFile(path.join(reportDir, 'failures.jsonl')), root);
        } catch (error) {
          log(`${id}: not run again in full: the test report cannot be read (${error?.message ?? error})`);
        }
        dropReport();
        const failures = ran ? ran.events.filter((event) => event.type === 'fail') : [];
        const listedFailures = failures.filter(quarantined);
        const unexpected = failures.filter((event) => !quarantined(event));
        reportQuarantined(id, listedFailures, { env, log });
        // Only quarantined tests failed, in a run that finished as a test failure: the command passes.
        if (ran && listedFailures.length > 0 && unexpected.length === 0 && result.status === 1 && !result.signal && ran.summary && !ran.corrupt) {
          continue;
        }
        if (ran && again(unexpected, { report: ran, status: result.status })) {
          reportFlaky(id, unexpected, { env, log });
          continue;
        }
        reportFailed(id, unexpected, { env, log });
      }
      if (terminal) reportTrainTestFailure(id, env, log);
      return trainFailureStatus(result.status, terminal, env);
    }
    dropReport();
  }
  return 0;
}

// Lanes (FABLE-ci-duration-node-side-20261124, 做法 2): a CI job without --shard runs the n parts --shard i/n would make of
// its plan at once, each part in a process of its own (runLanePart), each lane its suites in order. The parts are --shard's
// (shardPart, ci-shard-seconds.json): together they run every unit once, a file in one lane only. n is read from the
// machine, max(1, min(LANES_MAX, floor(cores / 4))): a 4-core hosted machine gets 1, today's serial run command for
// command. CI_SELECTED_LANES lowers it, never raises it; a value that is not a whole number from 1 runs serially (an aid
// that fails only does nothing). Outside a CI job (the local suite slots hold one suite at a time) and with --shard: 1.
// Stop-loss: a timing failure lanes bring lowers LANES_MAX, then CI_SELECTED_LANES=1 (the design's 止损).
export const LANES_MAX = 3;
export const LANES_VARIABLE = 'CI_SELECTED_LANES';
export function laneCount({ cores = os.availableParallelism(), env = process.env, shard = null, suites = [] } = {}) {
  if (shard || env.GITHUB_ACTIONS !== 'true' || suites.some((id) => SUITE_COMMANDS[id]?.some((command) => command.every))) return 1;
  const ceiling = Math.max(1, Math.min(LANES_MAX, Math.floor(cores / 4)));
  const asked = env[LANES_VARIABLE];
  if (asked === undefined || asked === '') return ceiling;
  return /^[1-9]\d*$/.test(String(asked).trim()) ? Math.min(ceiling, Number(String(asked).trim())) : 1;
}
export const laneTestConcurrency = (cores, lanes) => Math.max(2, Math.floor((cores - 1) / lanes));

// One lane's part of one suite, in a child process: runSuite with --shard's part i/n, so its commands, known failures and
// run again in full are --shard's. Its output (the suite's commands inherit it) is held and handed back whole; the result
// comes back in a file, never parsed out of that output. A process a test leaves behind may hold the output pipe open (it
// inherited it): the part ends LANE_DRAIN_MS after its process exits, with the output read by then, and says so in a
// notice line (what that process writes later is not in the log; review M2).
export const LANE_DRAIN_MS = 5_000;
const LANE_PART = `const [url, id, root, index, total, concurrency, out, input] = process.argv.slice(1);
const { readFileSync, writeFileSync } = await import('node:fs');
const { runSuite } = await import(url);
const tally = { units: 0, ran: 0 };
let status = 1;
try {
  const plan = input ? JSON.parse(readFileSync(input, 'utf8')) : undefined;
  status = await runSuite(id, { root, shard: { index: Number(index), total: Number(total), tally, plan, lane: true, concurrency: Number(concurrency) } });
} catch (error) {
  console.log('::error title=' + id + '::' + error.message);
}
writeFileSync(out, JSON.stringify({ status, tally }));
if (status === 86) process.exitCode = status;`;
export function runLanePart(id, { root, env = process.env, lane, drainMs = LANE_DRAIN_MS }) {
  const dir = mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), `${id}-lane-`));
  const out = path.join(dir, 'result.json');
  const input = lane.plan ? path.join(dir, 'plan.json') : '';
  if (input) writeFileSync(input, JSON.stringify(lane.plan));
  return new Promise((resolve) => {
    const chunks = [];
    const child = spawnAsync(process.execPath, ['--input-type=module', '-e', LANE_PART, import.meta.url, id, root,
      String(lane.index), String(lane.total), String(lane.concurrency), out, input], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    let done = false;
    let exitCode = null;
    let drain = null;
    const finish = (problem, drained = false) => {
      if (done) return;
      done = true;
      clearTimeout(drain);
      child.stdout.destroy();
      child.stderr.destroy();
      let result = null;
      try {
        result = JSON.parse(readFileSync(out, 'utf8'));
      } catch { /* the part did not finish: it failed */ }
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch { /* a temporary directory left behind */ }
      const ok = result && Number.isInteger(result.status) && (result.status !== TRAIN_TERMINAL_EXIT || exitCode === result.status);
      const output = Buffer.concat(chunks).toString('utf8')
        + (drained ? `::notice title=${id}::道 ${lane.index}/${lane.total}：子进程已退出，留下的进程仍占输出管道，${drainMs} 毫秒后收尾，之后的输出未收\n` : '')
        + (ok ? '' : `::error title=${id}::lane ${lane.index}/${lane.total} ended without a result (${problem})\n`);
      resolve({ status: ok ? result.status : 1, output, tally: ok ? result.tally : null });
    };
    child.on('error', (error) => finish(error.message));
    child.on('exit', (code, signal) => {
      exitCode = code;
      drain = setTimeout(() => finish(`exit ${code ?? signal}; its output pipe still open after ${drainMs} ms`, true), drainMs);
    });
    child.on('close', (code, signal) => finish(`exit ${code ?? signal}`));
  });
}

// One job step for a platform: every selected suite runs, in order, even after
// one fails (so the summary names each); any failure fails the step, and with
// it the check. Nothing selected is a pass: the change touches no suite of
// this platform.
export async function runSelected(suites, { root, env = process.env, run = runSuiteWithCandidate, log = console.log, summary = () => {}, shard = null,
  cores = os.availableParallelism(), runPart = runLanePart, check = null, platform = hostPlatform(), shardSecondsFile = SHARD_SECONDS_PATH } = {}) {
  const host = hostLacks(env);
  if (host.error) {
    log(`::error title=${HOST_LACKS_VARIABLE}::${host.error}`);
    summary(`- **${host.error}**\n`);
    return 2;
  }
  if (host.lacks.length > 0) {
    log(hostLacksNote(host.lacks));
    summary(`- ${hostLacksNote(host.lacks)}\n`);
  }
  const failed = [];
  let terminal = false;
  const lanes = laneCount({ cores, env, shard, suites });
  let planFor = () => undefined;
  if (suites.length > 0 && (shard || (lanes > 1 && check))) {
    try {
      const { table, info } = shardTiming(shardSecondsFile);
      const options = { root, env, total: shard?.total ?? lanes, seconds: table };
      const plans = check ? planShards(check, { ...options, platform, log })
        : planSuiteShards(suites, { ...options, log, monoSeconds: monoSecondsFor(env, platform) });
      for (const id of suites) {
        if (!plans.has(id)) throw new Error(`suite ${id} is missing from the full shard plan`);
      }
      planFor = (id) => ({ steps: plans.get(id), info });
    } catch (error) {
      log(`::error title=${check ?? 'shard plan'}::${error.message}`);
      summary(`- **Shard plan failed**: ${error.message}\n`);
      return 1;
    }
  }
  if (lanes > 1 && suites.length > 0) {
    const concurrency = laneTestConcurrency(cores, lanes);
    log(`${suites.length} 个套件分 ${lanes} 道并行（本机 ${cores} 核，每道 node --test 并发 ${concurrency}；${LANES_VARIABLE} 可压低），道内依次跑`);
    const parts = new Map(suites.map((id) => [id, []]));
    const started = performance.now();
    await Promise.all(Array.from({ length: lanes }, async (unused, at) => {
      const lane = { index: at + 1, total: lanes, concurrency };
      for (const id of suites) {
        // A line as the part starts: a job cancelled at its time limit drops the parts still held, and the suites that
        // started and never ended name where it stopped (review M1).
        log(`${id}: 道 ${lane.index}/${lanes} 开始`);
        const begun = performance.now();
        let part;
        try {
          part = await runPart(id, { root, env, lane: { ...lane, plan: planFor(id) } });
        } catch (error) {
          part = { status: 1, output: `::error title=${id}::${error.message}\n`, tally: null };
        }
        const took = ((performance.now() - begun) / 1000).toFixed(1);
        // Printed whole when it ends: one block per suite and lane, never interleaved with another lane's.
        log(`${id}: 道 ${lane.index}/${lanes} 用时 ${took} 秒，${part.status === 0 ? 'passed' : `failed (${part.status})`}\n${String(part.output ?? '').trimEnd()}`);
        parts.get(id).push(part);
      }
    }));
    for (const id of suites) {
      const results = parts.get(id);
      if (results.some(part => part.status === TRAIN_TERMINAL_EXIT)) terminal = true;
      let status = results.find((part) => part.status !== 0)?.status ?? 0;
      // All the trusted lanes must pass before the candidate entry runs the suite once.
      if (status === 0) {
        try {
          status = runCandidateSuite(id, { root, env, log });
        } catch (error) {
          log(`::error title=${id}::${error.message}`);
          status = 1;
        }
      }
      summary(`- \`${id}\`: ${status === 0 ? 'passed' : '**failed**'}\n`);
      if (status !== 0) failed.push(id);
    }
    log(`${lanes} 道全部结束，墙钟 ${((performance.now() - started) / 1000).toFixed(1)} 秒`);
    if (failed.length > 0) log(`::error title=${hostPlatform()} suites::failed: ${failed.join(' ')}`);
    return terminal ? TRAIN_TERMINAL_EXIT : failed.length > 0 ? 1 : 0;
  }
  let timedOut = false;
  const localWindows = process.platform === 'win32' && env.GITHUB_ACTIONS !== 'true';
  if (shard) summary(`- shard ${shard.index}/${shard.total}\n`);
  for (const id of suites) {
    let status = 1;
    const tally = { units: 0, ran: 0 };
    try {
      status = await run(id, shard ? { root, env, log, shard: { index: shard.index, total: shard.total, tally, plan: planFor(id), check } } : { root, env, log });
    } catch (error) {
      // e.g. a candidate selector whose command list cannot be read: this suite fails, the next ones still run
      log(`::error title=${id}::${error.message}`);
    }
    if (status === TRAIN_TERMINAL_EXIT) terminal = true;
    if (env.GITHUB_ACTIONS !== 'true') {
      if (localWindows && status === LOCAL_INTERRUPTED_EXIT) return status;
      // No local slot within YIELD_TIMEOUT_MS: the suite did not start, which is no failure. The same shortfall holds the
      // later suites, so none of them starts either.
      if (localWindows && status === LOCAL_TIMEOUT_EXIT) {
        timedOut = true;
        summary(`- \`${id}\`: **did not start** (no local suite slot)\n`);
        const rest = suites.slice(suites.indexOf(id) + 1);
        if (rest.length) log(`local suites not started: ${rest.join(' ')} (no local suite slot)`);
        break;
      }
      if (!localWindows && status === LOCAL_TIMEOUT_EXIT) timedOut = true;
      if (localWindows && status === 2) {
        summary(`- \`${id}\`: **did not complete**\n`);
        return status;
      }
    }
    if (shard) {
      // A suite this shard ran no unit of did not pass here: it did not run here (review M2).
      const part = `${tally.ran} of ${tally.units} unit${tally.units === 1 ? '' : 's'}`;
      const outcome = status !== 0 ? `**failed** (${part} counted in this shard)`
        : tally.ran === 0 ? `not run in this shard (${part}; 本片未分到)` : `passed (${part} in this shard)`;
      log(`${id}: shard ${shard.index}/${shard.total}: ${outcome.replaceAll('**', '')}`);
      summary(`- \`${id}\`: ${outcome}\n`);
    } else {
      summary(`- \`${id}\`: ${status === 0 ? 'passed' : '**failed**'}\n`);
    }
    if (status !== 0) failed.push(id);
  }
  if (failed.length > 0) log(`::error title=${hostPlatform()} suites::failed: ${failed.join(' ')}`);
  if (timedOut) return LOCAL_TIMEOUT_EXIT;
  return terminal ? TRAIN_TERMINAL_EXIT : failed.length > 0 ? 1 : 0;
}

const ROOT = path.resolve(HERE, '..', '..');

// The known-failure entries of one run: every failure in the report, keeping
// the reason of an entry already listed for the same file and path. A new
// entry gets no reason: a person writes one before it is entered in the
// server's quarantine list (whimwren_private.ci_flaky_quarantine_v1).
// A reason carries over only to the same failure (same fingerprint): a known
// test now failing for another reason needs its reason written again. With
// keep, the previous entries stay as well, so a pull request can list the
// failure a coming change will produce (a count or list a test pins) before
// that change lands.
export function knownEntriesFromReport(report, previous = [], { keep = false } = {}) {
  const reasons = new Map(previous.map((entry) => [knownKey(entry), entry.reason]));
  const entries = new Map(keep ? previous.map((entry) => [knownKey(entry), entry]) : []);
  for (const event of report.events.filter((candidate) => candidate.type === 'fail')) {
    const entry = { file: event.file, path: event.path, fingerprint: event.fingerprint, reason: reasons.get(knownKey(event)) ?? '' };
    entries.set(knownKey(entry), entry);
  }
  return [...entries.values()].sort((a, b) => knownKey(a).localeCompare(knownKey(b)));
}

// Rewrite the table from file-seconds, whole-seconds and older shard-seconds lines: each key's median, rounded to whole
// seconds (at least 1: every timed unit keeps an entry, so a unit with none was never measured). An unreadable log or no
// timing samples leaves the table as it was.
export function writeShardSeconds(logs, { file = SHARD_SECONDS_PATH, log = console.log } = {}) {
  const samples = new Map();
  if (logs.length === 0) {
    log('write-shard-seconds: no log named; nothing written');
    return 2;
  }
  for (const name of logs) {
    let text;
    try {
      text = readFileSync(name, 'utf8');
    } catch (error) {
      log(`write-shard-seconds: ${name} cannot be read (${error?.code ?? error?.message ?? error}); nothing written`);
      return 1;
    }
    for (const line of text.split(/\r?\n/)) {
      const match = /: (?:file|shard|whole)-seconds (\{.*\})(?: metronome \S+)?\s*$/.exec(line);
      if (!match) continue;
      let data;
      try {
        data = JSON.parse(match[1]);
      } catch {
        continue;
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
      for (const [key, value] of Object.entries(data)) {
        if (!validShardKey(key) || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) continue;
        samples.set(key, [...(samples.get(key) ?? []), value]);
      }
    }
  }
  if (samples.size === 0) {
    log('write-shard-seconds: no valid timing samples in the logs; nothing written');
    return 1;
  }
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  const table = {};
  for (const key of [...samples.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const seconds = median(samples.get(key));
    table[key] = Math.max(1, Math.round(seconds));
  }
  writeFileSync(file, `${JSON.stringify(table, null, 2)}\n`);
  log(`write-shard-seconds: ${Object.keys(table).length} keys written to ${path.basename(file)} (of ${samples.size} timed)`);
  return 0;
}

const USAGE = 'usage: node scripts/ci/ci-required-selection.mjs --check <ci-suites|whimwren-cloud-tests|migration-verify> [--root <checkout>] | --run-selected <check> [--root <checkout>] [--shard <i>/<n>] | --run <suite> [--root <checkout>] [--shard <i>/<n> [--shard-plan <check>]] | --run-files <suite> <file> [<file>...] [--root <checkout>] | --run-prepush --root <tree> [--base <commit>] | --prepush-lint [--root <tree>] [--lint-modules <node_modules>] <file>... | --write-shard-seconds <log> [<log>...]';
export const LOCAL_TIMEOUT_EXIT = 75;
const LOCAL_INTERRUPTED_EXIT = 130;

function gitToolchainRefusal(env) {
  // Match the policy to this selector's checkout. A candidate passed through --root cannot change the trusted baseline.
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  let policy;
  try {
    policy = JSON.parse(readFileSync(new URL('../../config/ci-toolchain.json', import.meta.url), 'utf8'));
  } catch (error) {
    return `环境不符：无法读取 config/ci-toolchain.json 的 Git 声明（${error.message}）`;
  }
  const declared = policy?.[platform]?.git;
  if (declared === undefined) {
    return `环境不符：config/ci-toolchain.json 的 Git 声明缺少本平台（${platform}，${process.platform}）`;
  }
  if (typeof declared !== 'string' || !/^\d+\.\d+\.\d+$/.test(declared)) {
    return '环境不符：config/ci-toolchain.json 的 Git 声明必须包含主、次和补丁版本';
  }
  const result = spawnSync('git', ['--version'], { cwd: ROOT, env, encoding: 'utf8', timeout: 10_000, windowsHide: true });
  const actual = /^git version (\d+\.\d+\.\d+\S*)(?:\s|$)/.exec(result.stdout ?? '')?.[1];
  if (result.status !== 0 || !actual) {
    const reason = result.error?.message || (result.status !== 0 ? `退出 ${result.status ?? result.signal}` : '输出格式无效');
    return `环境不符：声明 ${declared}，实际未知（git --version：${reason}）`;
  }
  if (declared.split('.').slice(0, 2).join('.') !== actual.split('.').slice(0, 2).join('.')) {
    return `环境不符：声明 ${declared}，实际 ${actual}`;
  }
  return null;
}

async function main(argv, env = process.env) {
  try {
    markTestRun(argv, env);
  } catch (error) {
    console.error(`test identity: cannot make the run's directory, nothing started: ${error.message}`);
    return TEST_IDENTITY_EXIT;
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    const { YIELD_TIMEOUT_MS } = await import('./local-suite-capacity.mjs');
    console.log(process.platform === 'win32'
      ? `Exit codes: 1 for a suite failure; 2 if the suite did not complete; ${LOCAL_TIMEOUT_EXIT} if the suite did not start within `
        + `${YIELD_TIMEOUT_MS / 60_000} minutes (no local suite slot, LOCAL_SUITE_SLOT_TIMEOUT); ${LOCAL_INTERRUPTED_EXIT} if interrupted (Ctrl+C).`
      : `Exit codes: 1 for a suite failure; ${LOCAL_TIMEOUT_EXIT} for a local suite slot timeout (waiting or holding).`);
    console.log('--run-files 执行点名测试，并按与本地 origin/main 的共同祖先计算影响范围，涵盖分支提交、暂存、未暂存和未忽略的新文件。');
    console.log('--run-files <套件> <文件...> --only-named 仅执行点名文件，不扩展影响范围。');
    console.log('回放助手用 --only-named --runtime-reader <读取者测试绝对路径> 核对实际点名路径的登记。');
    console.log('各组轮流使用本机套件槽。基准或覆盖范围无法确定时退出 2，GitHub Actions 也拒绝此入口（定向测试工作流的 --only-named 除外）。输出为定向结果。');
    console.log('--only-named 先在发起节点排队，当场批下就在这里跑；被挡且点名文件不含 [needs: 时溢出一处（whimwren-targeted-tests.yml）：仓库公开去 GitHub 托管机；私有要等定向测试准入到位，暂不溢出。');
    return 0;
  }
  const secondsIndex = argv.indexOf('--write-shard-seconds');
  if (secondsIndex >= 0) {
    const logs = argv.slice(secondsIndex + 1);
    if (logs.length === 0 || logs.some((arg) => arg.startsWith('--'))) {
      console.error(`--write-shard-seconds <log> [<log>...] takes the test-run logs and nothing else\n${USAGE}`);
      return 2;
    }
    return writeShardSeconds(logs);
  }
  // Written any other way --shard would be ignored and the shard would run the whole plan (review L3).
  if (argv.some((arg) => arg.startsWith('--shard='))) {
    console.error(`--shard takes i/n as its own argument (--shard 2/4)\n${USAGE}`);
    return 2;
  }
  if (argv.filter((arg) => arg === '--shard').length > 1) {
    console.error(`--shard is given once\n${USAGE}`);
    return 2;
  }
  const shardIndex = argv.indexOf('--shard');
  let shard = null;
  if (shardIndex >= 0) {
    try {
      shard = parseShard(argv[shardIndex + 1]);
    } catch (error) {
      console.error(`${error.message}\n${USAGE}`);
      return 2;
    }
    if (!argv.includes('--run-selected') && !argv.includes('--run')) {
      console.error(`--shard goes with --run-selected or --run only\n${USAGE}`);
      return 2;
    }
    if (env.GITHUB_ACTIONS !== 'true') {
      console.error('--shard runs only in a CI job (GITHUB_ACTIONS=true); run locally with --run or --run-files');
      return 2;
    }
  }
  // --shard-plan <check>: the full plan a candidate pass shards by (runCandidateSuite). Only with --run and --shard, given once.
  const planFlags = argv.filter((arg) => arg === '--shard-plan' || arg.startsWith('--shard-plan='));
  let shardPlanCheck = null;
  if (planFlags.length > 0) {
    const planAt = argv.indexOf('--shard-plan');
    const value = planAt >= 0 ? argv[planAt + 1] : undefined;
    if (planFlags.length > 1 || planFlags[0] !== '--shard-plan' || value === undefined || value.startsWith('--')) {
      console.error(`--shard-plan takes one check name as its own argument (--shard-plan ci-suites), given once\n${USAGE}`);
      return 2;
    }
    const runAt = argv.indexOf('--run');
    if (shardIndex < 0 || runAt < 0 || argv.includes('--run-selected') || String(argv[runAt + 1]).startsWith('--')) {
      console.error(`--shard-plan goes with --run <suite> --shard i/n only\n${USAGE}`);
      return 2;
    }
    shardPlanCheck = value;
  }
  if (argv.includes('--prepush-lint')) {
    const lintStart = argv.indexOf('--prepush-lint');
    const rootIndex = argv.indexOf('--root');
    const modulesIndex = argv.indexOf('--lint-modules');
    const lintRoot = path.resolve(rootIndex >= 0 && argv[rootIndex + 1] && !argv[rootIndex + 1].startsWith('--') ? argv[rootIndex + 1] : process.cwd());
    const eslintModulesDir = modulesIndex >= 0 && argv[modulesIndex + 1] && !argv[modulesIndex + 1].startsWith('--') ? path.resolve(argv[modulesIndex + 1]) : undefined;
    const files = [];
    for (let index = lintStart + 1; index < argv.length; index += 1) {
      const arg = argv[index];
      if (arg === '--root' || arg === '--lint-modules') { index += 1; continue; }
      if (arg.startsWith('--')) continue;
      files.push(arg);
    }
    try {
      return runPrepushLint(lintRoot, files, { eslintModulesDir });
    } catch (error) {
      console.error(`prepush-lint: did not run: ${error.message}`);
      return PREPUSH_ERROR_EXIT;
    }
  }
  if (argv.includes('--run-prepush')) {
    const rootIndex = argv.indexOf('--root');
    const tree = rootIndex >= 0 ? argv[rootIndex + 1] : undefined;
    if (!tree || tree.startsWith('--')) {
      console.error(`run-prepush: needs the tree to check: --run-prepush --root <tree>\n${USAGE}`);
      return 2;
    }
    const baseIndex = argv.indexOf('--base');
    const base = baseIndex >= 0 ? argv[baseIndex + 1] : undefined;
    if (baseIndex >= 0 && (!base || base.startsWith('--'))) {
      console.error(`run-prepush: --base takes the commit the tree is compared with: --base <commit>\n${USAGE}`);
      return 2;
    }
    try {
      // Task d8695114: dynamic checks run ON TOP OF the static list, never instead of it. Static commands and dynamic
      // commands both run to completion (a dynamic red never skips a static guard); any red (static exit 1, dynamic exit 1
      // or a dynamic red line) is exit 1 with "prepush 红：" lines, and only a pure did-not-run is PREPUSH_ERROR_EXIT (3).
      const treeRoot = path.resolve(tree);
      const dynamic = await prepushDynamic(treeRoot, { env, base });
      for (const notice of dynamic.notices) console.log(notice);
      const staticStatus = runPrepush(treeRoot, { env, base, commands: PREPUSH_COMMANDS });
      const dynamicStatus = dynamic.commands.length > 0 ? runPrepush(treeRoot, { env, base, commands: dynamic.commands }) : 0;
      for (const red of dynamic.reds) console.log(`prepush 红：${red}`);
      if (dynamic.reds.length > 0) {
        console.log(`复现：node scripts/ci/ci-required-selection.mjs --run-prepush --root ${treeRoot}${base ? ` --base ${base}` : ''}`);
      }
      if (staticStatus === 1 || dynamicStatus === 1 || dynamic.reds.length > 0) return 1;
      if (staticStatus !== 0) return staticStatus;
      return dynamicStatus;
    } catch (error) { // an exception is "did not run" (PREPUSH_ERROR_EXIT), never the red exit 1 the push entry refuses on
      console.error(`run-prepush: did not run: ${error.message}`);
      return PREPUSH_ERROR_EXIT;
    }
  }
  const filesIndex = argv.indexOf('--run-files');
  if (filesIndex >= 0) {
    const rootIndex = argv.indexOf('--root');
    const root = rootIndex >= 0 ? path.resolve(argv[rootIndex + 1]) : ROOT;
    const id = argv[filesIndex + 1];
    const named = [];
    for (const arg of argv.slice(filesIndex + 2)) {
      if (arg.startsWith('--')) break;
      named.push(arg);
    }
    if (targetedRefusedInActions(env) || (env.GITHUB_ACTIONS === 'true' && !argv.includes('--only-named'))) {
      console.error(TARGETED_ACTIONS_REFUSAL);
      return 2;
    }
    if (!Object.hasOwn(SUITE_COMMANDS, id) && Object.hasOwn(SUITES, id)) {
      console.error(`run-files: ${id} is a required check, not a suite; its suites: ${Object.keys(SUITES[id]).join(', ')}`);
      return 2;
    }
    if (!Object.hasOwn(SUITE_COMMANDS, id) || named.length === 0) {
      console.error(`run-files: needs a known suite and at least one test file\n${USAGE}`);
      return 2;
    }
    const onlyNamed = argv.includes('--only-named');
    const readerIndex = argv.indexOf('--runtime-reader');
    const runtimeReader = readerIndex < 0 ? undefined : argv[readerIndex + 1];
    if (readerIndex >= 0 && (!onlyNamed || !runtimeReader || !path.isAbsolute(runtimeReader) ||
        argv.lastIndexOf('--runtime-reader') !== readerIndex)) {
      console.error('run-files: --runtime-reader <读取者测试绝对路径> 须和 --only-named 一起使用，且只可传入一次');
      return 2;
    }
    return withRepoGuards(root, () => withClockScan(root, () => runTargetedFiles(id, { root, env, files: named, onlyNamed, runtimeReader })));
  }
  const runIndex = argv.indexOf('--run');
  const selectedIndex = argv.indexOf('--run-selected');
  const target = argv[(runIndex >= 0 ? runIndex : selectedIndex) + 1];
  if (runIndex >= 0 || (selectedIndex >= 0 && Object.hasOwn(SUITES, target))) {
    const baseRefusal = ciBaseRefusal(env);
    if (baseRefusal) {
      console.log(`::error title=${target} CI_BASE_SHA::${baseRefusal}`);
      return 2;
    }
    const toolchainRefusal = gitToolchainRefusal(env);
    if (toolchainRefusal) {
      console.error(toolchainRefusal);
      return 2;
    }
  }
  if (runIndex >= 0) {
    const rootIndex = argv.indexOf('--root');
    const root = rootIndex >= 0 ? path.resolve(argv[rootIndex + 1]) : ROOT;
    // A shard packs by the table the plan packed by (task 33670baf): the affected-plan job hands it over as
    // WHIMWREN_SHARD_SECONDS_JSON; empty or unusable, both ends use the checked-in table.
    const jobEnv = await jobStart(env);
    const shardWithPlan = shard && shardPlanCheck ? { ...shard, check: shardPlanCheck } : shard;
    return runSuiteWithCandidate(target, { root, env: jobEnv, shard: shardWithPlan, ...(shard ? { shardSecondsFile: shardSecondsFileFromEnv(jobEnv) } : {}) });
  }
  const index = selectedIndex >= 0 ? selectedIndex : argv.indexOf('--check');
  const check = index >= 0 ? argv[index + 1] : undefined;
  if (!Object.hasOwn(SUITES, check)) {
    console.error(USAGE);
    return 2;
  }
  const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : {};
  const files = env.GITHUB_EVENT_NAME === 'pull_request' ? await (shard ? shardChangedFiles : changedFiles)({ event, env }) : null;
  const platform = hostPlatform();
  const rootIndex = argv.indexOf('--root');
  const root = rootIndex >= 0 ? path.resolve(argv[rootIndex + 1]) : ROOT;
  const { selection, error } = selectWithCandidate(check, files, platform, root);
  if (error) console.log(`::error title=${check} candidate suites::${error.message}`);
  console.log(`${check}: ${selection.reason}; suites: ${selection.suites.join(', ') || 'none'}`);
  console.log(`platform: ${platform} (suites declared for another platform only are not selected here)`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${outputLines(check, selection).join('\n')}\n`);
  const summary = (text) => { if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text); };
  summary(`### ${check}\n\n${selection.reason}.\n\nSuites (${platform}): ${selection.suites.map((id) => `\`${id}\``).join(', ') || 'none (not affected)'}\n`);
  if (selectedIndex < 0) return error ? 1 : 0;
  const jobEnv = selection.suites.length > 0 ? await jobStart(env) : env;
  // The seconds this run packs by (block G1): WHIMWREN_SHARD_SECONDS_JSON, the table the latest green staging run measured, as a
  // file every shard of this run reads the same way; unusable or empty it is the checked-in table and says why, and not set it
  // is the checked-in table as before. A shard always runs (FABLE-hosted-win-shard-balance §1.3).
  const shardSecondsFile = shardSecondsFileFromEnv(env);
  const status = await runSelected(selection.suites, { root, env: jobEnv, summary, check, platform, shardSecondsFile,
    ...(shard ? { shard } : {}) });
  return status !== 0 ? status : error ? 1 : 0;
}

// A CI job's start, for both entries the workflows call (--run on S, --run-selected on the hosted and Windows jobs): the
// quarantine list, once, for every suite the step runs (withQuarantine). A candidate pass has the file its trusted entry
// wrote (runCandidateSuite) and does not read it again; outside Actions there is no list.
async function jobStart(env) {
  return env.GITHUB_ACTIONS === 'true' && !candidatePass(env) ? withQuarantine(env) : env;
}

// The entry runs main without a top-level await (task 0d2fb345). A module main loads that imports this one (check-tests-
// covered.mjs, for a refused file) waits for this module to finish evaluating; under a top-level await of main that never
// came, and Node ended the process with exit 13 and nothing said. A run that still never settles leaves the event loop
// empty: that is said, with exit 1.
export function runEntry(run) {
  let settled = false;
  process.once('beforeExit', () => {
    if (settled) return;
    console.error('ci-required-selection: ended before the run finished: a step it awaited never settled (nothing was left to settle it)');
    process.exitCode = 1;
  });
  return Promise.resolve().then(run).then((code) => { process.exitCode = code; }, (error) => {
    console.error(`ci-required-selection: ${error.message}`);
    process.exitCode = 1;
  }).finally(() => { settled = true; });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  runEntry(() => {
    if (args[0] === ORDERED_NODE_TESTS) return runOrderedNodeTests(args.slice(1));
    if (args[0] === RESIDENT_FILE_POOL) return runResidentPool(args[1]);
    if (args[0] === RESIDENT_FILE) return runResidentFileTest(args[1]);
    return main(args);
  });
}
