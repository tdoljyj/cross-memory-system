// Shared offline world for the hosted and node train entries, moved verbatim from train-hosted-entry.test.mjs (task 1c677eab block E).
// Used by train-hosted-entry.test.mjs and scripts/ci/train-rehearsal.mjs.
// H7 (PLAN-public-train-parallel-20261130 §8): the hosted train entry (scripts/ci/clued-train-hosted.mjs, one tick on a GitHub-hosted
// machine) and the node entry (stage 10: runTrain over sharedTrainRuntime, as train-maintenance.mjs#main assembles it; stage 8: the
// production control publisher over createSharedTrainPorts, as startup.mjs assembles it) run the same K/ batch, compose and landing
// code against one offline world: a server that answers the batch protocol, a GitHub with commits, refs, check runs and Actions
// runs, and a landing port that moves the train's refs. Each case runs once per entry, each on a fresh world, and both must leave the
// same effects and send the server the same actions:
//   1. two ready members -> exactly one batch, staging pushed once, then the tick exits (it never waits for the checks);
//   2. every required check on S green -> main updated exactly once, to S;
//   3. one required check on S red -> one bisect, main does not move.
// Before PR-己 the hosted entry does not exist and every case fails on its import.
// 己′＋乙′ (PLAN-cicd-endstate-v3-20261130 §2.2): the tick is the train's only executor, acting as the executor App the caller passes
// in, under the final rules (§1.3: the four project checks pinned to GitHub Actions and the seal kooyumi-train-landed pinned to the
// executor App, which alone bypasses; the fast-forward-only guard next to it). Each entry runs under rules that name its own App. Three
// cases fail before 己′:
//   ① no node on duty, every heartbeat stopped: a PR past the boarding gate is still composed, and once S is green the executor App
//     fast-forwards main (before: K/ read the rules as the node App, the main ruleset was not identified, nobody composed);
//   ② two ticks at once: one acts; the other, finding the batch held with a write intent not yet settled, only reads and exits;
//   ③ the tick on the current main throws twice: the third tick runs the train code of main as it was at the last landing
//     (scripts/ci/clued-train-rescue.mjs; before: no such step).
// Review fixes (REVIEW-s6v3-ji-yi-20261201), each red before its fix:
//   B2 the rescue tick lands an unrelated PR first: the next rescue still runs the newest code whose tick passed (the head of the
//     last successful run), so the PR that repairs the train lands (before: the executor's newest push to main, its own landing);
//   M1 a port inside K/ throws a TypeError: the tick's conclusion is a failure, so the run is red and the rescue runs (before: K/
//     turned it into a decision and the entry exited 0);
//   M2 the broken code reserved a batch and then threw: the rescue tick, running other code, takes the batch over and lands the
//     repairing PR (the server keys a batch by its own configured source, not by the tick's digest; before: the tick keyed it by
//     its own digest and could never take any batch).
// 戊′ (PLAN-cicd-endstate-v3-20261130 §2.2 上车门, §6 卡点一): the tick composes a member only past the boarding gate: admission
// green, each boarding-list check green on that head from the named workflow and App, the PR open and not a draft. Unmet items are
// listed together in one comment, updated in place. Six cases, each red before 戊′:
//   ① gitleaks red, admission green -> not composed, the comment says "gitleaks 未通过";
//   ② two checks missing -> both listed at once;
//   ③ a same-named check from another App or another workflow -> not accepted;
//   ④ a draft is not composed; once ready, the next tick composes it;
//   ⑤ a protected-path PR whose head lacks main's tip -> admitted and composed (up_to_date moved from admission to composition);
//   ⑥ main changed the same protected file -> sent back at composition, the comment names the file.
// The last case holds the workflow's structure (environment, default-branch checkout, a concurrency group that never cancels,
// the trigger set, the rescue steps), as the other workflow structure tests do: a regular expression over the file's text.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { admittedFacts } from './resident-v2-fixtures.mjs';
import { digest } from '../src/proof.mjs';
import { batchJobsV2 } from '../src/job-v2.mjs';
import { makeTrainRun, TRAIN_RUN_SHADOW_DEFAULTS } from '../src/resident-v2/train-run.mjs';
import { protectedTrainPort } from '../src/resident-v2/entry-runtime.mjs';
import { TRAIN_REQUIRED_RUN_FIELDS, trainEffectKey } from '../src/merge-train-v2-contract.mjs';
import { TRAIN_ONLY_CHECK } from '../src/independent-control-checks-v2/train-rules.mjs';
import { ABSENT_OID, BATCH_MAX_LIMIT, TRAIN_STAGING_WORKFLOWS } from '../src/independent-control-checks-v2/train-landing.mjs';
import { createLandingPort } from '../src/independent-control-checks-v2/train-landing-port.mjs';
import { createGitHubChecksPort } from '../src/github.mjs';
import { runTrain, sharedBatchEffects, sharedTrainRuntime } from '../src/independent-control-checks-v2/train-maintenance.mjs';
import { createSharedTrainPorts } from '../src/independent-control-checks-v2/train-shared-ports.mjs';
import { createProductionControlPublisherV2 } from '../src/independent-control-checks-v2/publisher.mjs';
import * as hostedEntry from '../../../../scripts/ci/clued-train-hosted.mjs';
import { HOSTED_EXECUTOR_APP_ID, HOSTED_TRAIN_ACTION, HOSTED_TRAIN_RPC, HOSTED_TRAIN_LANDING, HOSTED_TRAIN_TRIGGERS, hostedBoardMember,
  hostedTrainSource, hostedTrainTick, openHostedTransport } from '../../../../scripts/ci/clued-train-hosted.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const REPO = 'tdoljyj/cross-memory-system', REPOSITORY_ID = 1334673495;
const APP = 5368905, ACTIONS = 15368, MAIN_RS = 24182890, FF_RS = 27500001, EXECUTOR = 5164952;
const NOW = Date.parse('2026-11-30T04:00:00.000Z');
const SOURCE = 'c'.repeat(64), POLICY = 'policy-1';
const TENANT = '00000000-0000-4000-8000-0000000000a1', PROJECT = '00000000-0000-4000-8000-0000000000a2';
const NODE = '00000000-0000-4000-8000-0000000000a3', QUALIFICATION = '00000000-0000-4000-8000-0000000000a4';
const SCOPE = Object.freeze({ contextKey: 'project:' + PROJECT, tenantId: TENANT, projectId: PROJECT, repositoryId: REPOSITORY_ID, targetBranch: 'main' });
const iso = ms => new Date(ms).toISOString();
const sha = text => createHash('sha1').update(text).digest('hex');
const flakyZip = entries => {
  const locals = [], dirs = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const raw = Buffer.from(text), payload = deflateRawSync(raw), filename = Buffer.from(name);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(payload.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(filename.length, 26);
    const dir = Buffer.alloc(46); dir.writeUInt32LE(0x02014b50); dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(payload.length, 20); dir.writeUInt32LE(raw.length, 24); dir.writeUInt16LE(filename.length, 28); dir.writeUInt32LE(offset, 42);
    locals.push(local, filename, payload); dirs.push(dir, filename);
    offset += 30 + filename.length + payload.length;
  }
  const directory = Buffer.concat(dirs);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
};
const T = sha('main T'), G0 = sha('generation 0');
const MEMBERS = Object.freeze([41, 42].map((pr, i) => Object.freeze({ pr, headSha: sha('head ' + pr),
  claimId: `0000000${i + 1}-2222-4333-8444-555555555555`, fence: 3, epoch: 1 })));
const ACTIONS_CHECKS = Object.freeze([['ci-suites', 'linux'], ['clued-cloud-tests', 'linux'], ['migration-verify', 'linux'], ['ci-suites-windows', 'windows']]);
// main's final rules as the GitHub port gives them (v3 §1.3): the four project checks pinned to Actions and the seal
// kooyumi-train-landed pinned to the executor App, strict, the executor App alone bypassing it; the guard ruleset (fast-forward only,
// no deletion, nobody bypasses) next to it. The App is the entry's own: the node App for the node entry, the executor App for the tick.
const rulesFor = app => Object.freeze([
  { type: 'required_status_checks', rulesetId: MAIN_RS, parameters: { strict_required_status_checks_policy: true, required_status_checks: [
    ...ACTIONS_CHECKS.map(([context]) => ({ context, integration_id: ACTIONS })), { context: TRAIN_ONLY_CHECK, integration_id: app }] } },
  { type: 'non_fast_forward', rulesetId: FF_RS, parameters: null }, { type: 'deletion', rulesetId: FF_RS, parameters: null },
]);

// serverSource: the source the server keys batches by. For a node it is the node's own (the server refuses any other); for the tick
// it is the server's configured (sealed) source whatever code the tick runs (M/20261130150000 exempts the executor from the source
// check, keeps the configured source on every batch row and echoes the tick's own digest on the probe).
// 戊′ (v3 §2.2): every member head starts past the boarding gate (the hosted admission's check of the executor App green and the three
// light checks green in clued-boarding.yml); a case changes a head's boarding runs, its draft flag, its paths, main's files.
const BOARDING_WF = '.github/workflows/clued-boarding.yml';
const lightJobs = (prefix = '', verdicts = {}) => ['gitleaks', 'trivy', 'contract-placement'].map(name => ({ name: prefix + name,
  status: verdicts[name] === 'pending' ? 'in_progress' : 'completed', conclusion: verdicts[name] === 'pending' ? null : verdicts[name] ?? 'success' }));
// K7b (PLAN-pr-to-merge-latency-20261202 §2 A1): clued-boarding.yml carries a fourth light job, affected-tests.
const boardingRun = (verdicts, runNumber = 1) => ({ path: BOARDING_WF, event: 'pull_request', runNumber,
  jobs: [...lightJobs('', verdicts), ...['affected-tests'].map(name => ({ name, status: verdicts?.[name] === 'pending' ? 'in_progress' : 'completed',
    conclusion: verdicts?.[name] === 'pending' ? null : verdicts?.[name] ?? 'success' }))] });
function world({ app = APP, members: initialMembers = MEMBERS, serverSource = SOURCE, paths = {}, behind = [], mainFiles = {}, headFiles = {}, parallel = false, fresh = false, refuseUpdateRefs = false,
  memberBaseSha = null, hiddenBypass = null, held: heldPrs = [], staleMerge = false, adoptRefused = false, extendRefused = false,
  // 本例（12-02 #1469）真实形状的一角：重跑失败作业那一次（attempt 2）被取消，作业没跑起来、无可观察的作业记录，
  // required_run_recovery 那行因此永远到不了 settled（observeRequiredRuns 只在作业齐了才 observe）。
  retryCancelled = false,
  // retryQueued：重跑失败作业那一次（attempt 2）刚发出、还在排队，新作业尚未出现在 S 的检查里（旧的失败检查原样留着）。
  retryQueued = false,
  // rerunLag（V0，12-03 #1482 的形状）：重跑 POST 成功后 GitHub 还没切到第 2 次尝试，紧接着读第 2 次尝试抛一次 train_run_unconfirmed。
  rerunLag = false,
  // runsNeverCreated（块 B′，PLAN-train-f-leftovers-20261203 B）：推了暂存而 GitHub 始终没有为 S 建出必需运行（S 上没有任何检查）。
  runsNeverCreated = false,
  // shardsOnly（块 B′ 返修 R1，生产形状）：四个必需名都是汇总作业，needs 分片，分片跑完才建检查（clued-required-tests.yml、
  // clued-required-tests-windows.yml）。分片阶段 S 上只有 Actions App 的 *-shard-1 在跑，还没有任何必需名的检查。
  shardsOnly = false,
  // attempt2ReadFails（返修 R3）：读第 2 次（及以后）尝试一律抛读错误（github_http_502，网络等），不是“对不上”。
  attempt2ReadFails = false,
  // runStatusFromJobs（R4）：运行的 status 按它的作业算——有作业没 completed 就是 in_progress（同 GitHub），不再一律 completed。
  runStatusFromJobs = false,
  // 叠批块 1（PLAN-train-overlap-batch-20261203 §3）。queueDuringBatch：有未结批时 work_pending 照样带回队列（同服务端：
  // M/20261202120000 ci_train_queue_entries_v1 只剔除已落地/已完成批的成员，在跑批的成员也在队列里）。
  // staleMergeOf：这些 PR 的测试合并提交还是按旧 main 算的（第一父不是当前 main）；olderMainFiles：那个旧 main 上的文件。
  queueDuringBatch = false, staleMergeOf = [], olderMainFiles = {},
  // headMessages（PLAN-85203b96 2.2）：成员 head 提交的 message，按 PR 号；readGitCommit 读得到（其余成员 head 仍是 404）。
  headMessages = {},
  // 托管兜底（PLAN-train-hosted-fallback-20261205）：role_probe 带回的本项目节点在班状态（同服务端 probe.fleet）；缺省不带。
  fleet = null,
  // 返修（PLAN-train-hosted-fallback-rework-20261205 二、1）：fresh 世界的 /merges 同 GitHub，每建一次合并提交都是新 sha
  // （现场提交带建出时刻的时间戳并签名，同一 (基, 头) 重组也不会得到同一个 S）。stableMerges：只给前提就是“重组得同一 S”的
  // 用例（辛⑤）用，/merges 回到只按 (基, 头) 定 sha。
  stableMerges = false } = {}) {
  const RULES = rulesFor(app);
  // 块 A（漂移退回后带起）：update-branch 给 PR 换出新 head，准入通过后以新 head 重新入队，所以成员表要可增。调用方给的数组照旧
  // 原样使用（演练 train-rehearsal.mjs 靠往它里面追加成员表示新到达）；只有冻结的（缺省 MEMBERS）才换成副本。
  const members = Object.isFrozen(initialMembers) ? [...initialMembers] : initialMembers;
  const heads = new Map();
  const headOf = pr => heads.get(pr) ?? members.find(m => m.pr === pr).headSha;
  const boarding = new Map(members.map(m => [m.headSha, { runs: [boardingRun()], checks: [{ id: 90 + m.pr, name: 'kooyumi-admission-verified',
    head_sha: m.headSha, app: { id: EXECUTOR }, status: 'completed', conclusion: 'success' }] }]));
  const drafts = new Set(), comments = new Map(), threads = new Map(), queued = [...members];
  // 辛① fresh：真实起点——main = T，暂存与代次引用都不存在（全零 = 引用不存在）。
  // Whimwren 改名 B7-1d：新名两条暂存引用（stagingWhimwren / stagingHostedWhimwren）起点都不存在。
  const refs = fresh ? { main: T, staging: ABSENT_OID, generation: ABSENT_OID, stagingHosted: ABSENT_OID, stagingWhimwren: ABSENT_OID,
    stagingHostedWhimwren: ABSENT_OID }
    : { main: T, staging: sha('old staging'), generation: G0, stagingHosted: ABSENT_OID, stagingWhimwren: ABSENT_OID,
      stagingHostedWhimwren: ABSENT_OID };
  const commits = new Map([[T, { sha: T, tree: sha('tree T'), parents: [sha('root')] }]]);
  const merge = (base, head, salt = '') => {
    const s = sha('merge ' + base + ' ' + head + salt);
    commits.set(s, { sha: s, tree: sha('tree ' + s), parents: [base, head] });
    return s;
  };
  const effects = { batches: [], staging: [], main: [], bisects: 0, returned: [], cleanups: [], flaky: 0, reruns: 0, kicked: [] };
  // 托管兜底引用上推过的 S，单记（不进 effects：既有用例逐字比 effects）。
  const hostedPushes = [];
  const stagedMembers = [], extended = [];
  // C2-c 用：每次 batch_cleanup 的完整入参（新加的记录，既有字段不动）。
  const cleanupPayloads = [];
  // 块 V2（任务 bd07572d）：服务端 work_pending 的 settled（M/20261203150000）——近 24 小时结清的成员：退队（批清理退回，带原因、
  // 受保护文件与那一批的精简视图）与随批落地（mainSha 是该批的 S）。
  const settled = [];
  const settledBatch = batch => structuredClone({ batchId: batch.batchId, baseSha: batch.baseSha, testSha: batch.testSha ?? null,
    parentBatchId: batch.parentBatchId ?? null, members: batch.members, requiredRuns: batch.requiredRuns ?? [] });
  const settleReleased = (member, reason, batch, files = []) => settled.push({ pr: member.pr, headSha: member.headSha, state: 'released',
    reason, files: [...files], at: iso(Date.now()), batch: settledBatch(batch) });
  const recordedFlaky = new Set();
  const log = [];
  const checks = new Map(), runOf = new Map(), temporary = new Map(), runAttempts = new Map();
  // 托管兜底：每个 S 推在哪条列车分支上（Actions 运行的 head_branch），缺省 clued-train/staging。
  const branchOf = new Map();
  // Whimwren 改名 B7-1d：新旧两套暂存引用各记各的引用值；推送按角色记（节点那条进 effects.staging，托管那条进 hostedPushes），
  // stagingPushes 按完整引用名单记。
  const STAGING_KEYS = { 'refs/heads/clued-train/staging': 'staging', 'refs/heads/clued-train/staging-hosted': 'stagingHosted',
    'refs/heads/whimwren-train/staging': 'stagingWhimwren', 'refs/heads/whimwren-train/staging-hosted': 'stagingHostedWhimwren' };
  const BRANCH_OF_KEY = Object.fromEntries(Object.entries(STAGING_KEYS).map(([ref, key]) => [key, ref.slice('refs/heads/'.length)]));
  const HOSTED_KEYS = new Set(['stagingHosted', 'stagingHostedWhimwren']);
  const stagingPushes = [];
  const pushStaging = (key, testSha) => {
    refs[key] = testSha;
    (HOSTED_KEYS.has(key) ? hostedPushes : effects.staging).push(testSha);
    stagingPushes.push({ ref: `refs/heads/${BRANCH_OF_KEY[key]}`, testSha });
    branchOf.set(testSha, BRANCH_OF_KEY[key]);
  };
  let nextCheck = 500, nextRun = 0, markers = 0, writes = 0, mergesMade = 0;
  let flakyReady = false;
  let lagging = false;

  // GitHub Actions starts the required runs on clued-train/staging: the four project checks start in progress, one Actions run per
  // platform. Nothing of the seal's App is on S (nobody ever publishes the seal).
  function startRuns(testSha) {
    if (runsNeverCreated) { checks.set(testSha, []); return {}; }
    nextRun++;
    const runIds = { linux: 1000 + nextRun, windows: 2000 + nextRun };
    runAttempts.set(runIds.linux, 1);
    runAttempts.set(runIds.windows, 1);
    const list = [...ACTIONS_CHECKS.map(([name, platform]) => {
        const check = { id: ++nextCheck, name: shardsOnly ? `${name}-shard-1` : name, head_sha: testSha, app: { id: ACTIONS },
          status: 'in_progress', conclusion: null, platform };
        runOf.set(check.id, runIds[platform]);
        return check;
      })];
    checks.set(testSha, list);
    return runIds;
  }
  // verdict：'red' 终结红（ci-suites failure 带终结步骤）；'unsettled' 无结论的红（failure 没有终结步骤：作业没确认是测试红）；其余绿。
  function finish(testSha, verdict) {
    for (const check of checks.get(testSha).filter(c => c.app.id === ACTIONS)) {
      const red = (verdict === 'red' || verdict === 'unsettled') && check.name === 'ci-suites';
      Object.assign(check, { status: 'completed', conclusion: red ? 'failure' : 'success', completed_at: iso(NOW - 6 * 60_000),
        steps: red && verdict === 'red' ? [{ name: 'Confirm merge train test failure', status: 'completed', conclusion: 'success' }] : [] });
    }
  }
  // As GitHub: an open PR's base.sha follows main's tip (the same tip its test merge is computed on).
  const pullOf = pr => {
    const member = members.find(m => m.pr === pr);
    return { number: pr, state: 'open', draft: drafts.has(pr), merged: false, mergeable: true, merge_commit_sha: merge(staleMerge || staleMergeOf.includes(pr) ? sha('older main') : refs.main, headOf(pr)),
      head: { sha: headOf(pr), repo: { full_name: REPO } }, base: { sha: memberBaseSha ?? refs.main, ref: 'main', repo: { full_name: REPO } } };
  };
  // A file's blob at a commit: main T has the files others changed (mainFiles), a head the files its PR changed (headFiles[pr]), a merge
  // the three-way result against the original (both changed it differently: a third blob, as git's merge of two edits).
  const original = file => 'orig:' + file;
  const blobAt = (ref, file) => {
    if (ref === T) return mainFiles[file] ?? original(file);
    if (ref === sha('older main')) return olderMainFiles[file] ?? original(file);
    const member = members.find(m => m.headSha === ref && !commits.has(ref));
    if (member) return headFiles[member.pr]?.[file] ?? original(file);
    const commit = commits.get(ref);
    if (!commit || commit.parents.length !== 2) return original(file);
    // 第二父已含第一父（main 已合进那个 head：update-branch 的合并提交）：合并结果就是第二父的内容，同 git。
    if (commits.get(commit.parents[1])?.parents.includes(commit.parents[0])) return blobAt(commit.parents[1], file);
    const [b, h] = commit.parents.map(parent => blobAt(parent, file));
    return b === original(file) ? h : h === original(file) || h === b ? b : `merged:${b}+${h}`;
  };
  const github = {
    readBranchRules: async branch => ({ complete: true, branch, rules: structuredClone(RULES) }),
    readRuleset: async id => ({ id, currentUserCanBypass: id === MAIN_RS ? 'always' : 'never' }),
    readRuleBypass: async id => (hiddenBypass ? { hidden: true, can: id === FF_RS ? hiddenBypass.guard : hiddenBypass.other }
      : id === FF_RS ? [] : [{ actor_id: app, actor_type: 'Integration', bypass_mode: 'always' }]),
    readBranchHead: async name => { assert.equal(name, 'main'); return { sha: refs.main }; },
    readPullRequest: async pr => pullOf(pr),
    readChangedPaths: async job => ({ complete: true, pr: job.pr, headSha: job.headSha, baseSha: job.baseSha, paths: paths[job.pr] ?? [`apps/clued-cloud/lib/pr-${job.pr}.ts`] }),
    readCompare: async (baseSha, headSha) => (members.some(m => m.headSha === headSha && behind.includes(m.pr))
      ? { baseSha, headSha, mergeBaseSha: sha('older main'), status: 'diverged', behindBy: 1 }
      : { baseSha, headSha, mergeBaseSha: baseSha, status: 'ahead', behindBy: 0 }),
    // The latest run of each named workflow on the head (GitHub Actions' runs, so every job is App 15368's), or null.
    async readHeadWorkflowJobs({ headSha, workflows }) {
      const runs = boarding.get(headSha)?.runs ?? [];
      return { complete: true, runs: Object.fromEntries(workflows.map(file => [file, structuredClone(runs.filter(r => r.path === file)
        .sort((a, b) => b.runNumber - a.runNumber)[0] ?? null)])) };
    },
    readFileBlob: async (file, ref) => blobAt(ref, file),
    async readGitCommit(s) {
      const memberHead = members.find(m => m.headSha === s && !commits.has(s) && typeof headMessages[m.pr] === 'string');
      if (memberHead) return { sha: s, tree: sha('tree ' + s), parents: [], message: headMessages[memberHead.pr] };
      const c = commits.get(s); if (!c) throw Object.assign(new Error('404'), { code: 'github_http_404' }); return structuredClone(c); },
    readChecks: async s => ({ complete: true, checks: structuredClone([...checks.get(s) ?? [], ...boarding.get(s)?.checks ?? [], ...attested.get(s) ?? []]).map(({ platform, ...c }) => c) }),
    // 同真实端口：按分支查（缺省 clued-train/staging），S 不在这条分支上就查不到（train_run_unconfirmed）。
    async readTrainStagingRun({ testSha, workflow, branch = 'clued-train/staging' }) {
      if ((branchOf.get(testSha) ?? 'clued-train/staging') !== branch)
        throw Object.assign(new Error('train_run_unconfirmed'), { code: 'train_run_unconfirmed' });
      const platform = Object.keys(TRAIN_STAGING_WORKFLOWS).find(p => TRAIN_STAGING_WORKFLOWS[p] === workflow);
      return runOf.get(checks.get(testSha).find(c => c.platform === platform).id);
    },
    // 同真实端口（src/github.mjs readTrainRun）：要读的尝试不是运行当前的尝试即抛 train_run_unconfirmed。
    async readTrainRun({ runId, attempt, testSha }) {
      if (lagging && attempt >= 2) { lagging = false; throw Object.assign(new Error('train_run_unconfirmed'), { code: 'train_run_unconfirmed' }); }
      if (attempt2ReadFails && attempt >= 2) throw Object.assign(new Error('github_http_502'), { code: 'github_http_502' });
      if (runAttempts.get(runId) !== attempt) throw Object.assign(new Error('train_run_unconfirmed'), { code: 'train_run_unconfirmed' });
      return { actorId: 337003645, triggeringActorId: attempt >= 2 ? 41898282 : 337003645,
        status: retryQueued && attempt >= 2 ? 'queued' : runStatusFromJobs
          && checks.get(testSha).some(c => runOf.get(c.id) === runId && c.status !== 'completed') ? 'in_progress' : 'completed', runAttempt: attempt,
        // 重跑那次被取消：attempt 2 上没有任何作业记录可观察（GitHub 记为 cancelled, unrun）。
        jobs: (retryCancelled || retryQueued) && attempt >= 2 ? [] : checks.get(testSha).filter(c => runOf.get(c.id) === runId)
          .map(c => ({ name: c.name, checkRunId: c.id, status: c.status, conclusion: c.conclusion, steps: c.steps ?? [] })) };
    },
    // As GitHub's "re-run failed jobs": the run's failed jobs start again (in progress until the next finish of their S).
    // retryCancelled：那一次重跑随即被取消，失败作业的检查停在 completed/cancelled，不再在跑。
    async rerunTrainRun({ runId }) {
      runAttempts.set(runId, 2);
      effects.reruns++;
      if (rerunLag) lagging = true;
      if (retryQueued) return true;
      for (const check of [...checks.values()].flat())
        if (runOf.get(check.id) === runId && ['failure', 'cancelled', 'timed_out'].includes(check.conclusion)) Object.assign(check, retryCancelled
          ? { status: 'completed', conclusion: 'cancelled', completed_at: iso(NOW - 20 * 60_000) }
          : { status: 'in_progress', conclusion: null });
      return true;
    },
    sameTrainWorkflow: async () => true,
    async readCheckAnnotations(id) {
      const check = [...checks.values()].flat().find(c => c.id === id);
      return [{ annotation_level: 'failure', title: 'Merge train test failure', message: `${check.name} ${check.head_sha}` }];
    },
  };
  const landing = {
    readTrainRefs: async () => ({ mainSha: refs.main, stagingSha: refs.staging, generationRefOid: refs.generation, stagingHostedSha: refs.stagingHosted,
      stagingShas: Object.fromEntries(Object.entries(STAGING_KEYS).map(([ref, key]) => [ref, refs[key]])) }),
    async createGenerationMarker({ parentOid, treeOid, effectId, transition }) {
      const s = sha(`marker ${++markers} ${effectId} ${transition}`);
      commits.set(s, { sha: s, tree: treeOid, parents: [parentOid] });
      return s;
    },
    async prepareBatchTmp({ batchId, generation, baseSha }) { temporary.set(batchId + ':' + generation, baseSha); return { acknowledged: true }; },
    async mergeIntoBatchTmp({ batchId, generation, headSha }) {
      const at = batchId + ':' + generation, s = merge(temporary.get(at), headSha);
      temporary.set(at, s);
      return { status: 201, sha: s };
    },
    async stageIntent(intent) {
      const key = STAGING_KEYS[intent.stagingRef ?? 'refs/heads/clued-train/staging'];
      assert.ok(key, intent.stagingRef);
      assert.deepEqual([refs.main, refs[key], refs.generation], [intent.baseSha, intent.stagingBeforeOid, intent.generationRefOid]);
      refs.generation = intent.stagedRefOid;
      pushStaging(key, intent.testSha);
      stagedMembers.push(intent.members.map(m => m.pr));
      startRuns(intent.testSha);
    },
    async landIntent(intent) {
      assert.deepEqual([refs.main, refs.generation], [intent.baseSha, intent.generationRefOid]);
      Object.assign(refs, { main: intent.testSha, generation: intent.landedRefOid });
      effects.main.push(intent.testSha);
    },
  };
  // 辛① fresh：landing 用真实的 createLandingPort，外面套一个假 GitHub（/app、取令牌、GraphQL 读引用、GraphQL updateRefs、
  // POST git/commits）。假 updateRefs 按真实语义：原值全零 = 该引用必须不存在；任一条不符则全部不生效。
  const refUpdates = [], tmpTips = new Map();
  const NODE_ID = 'R_test_repo_node';
  const landingKey = fresh ? generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey : null;
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const refOf = name => name === 'refs/heads/main' ? 'main' : name === 'refs/heads/clued-train/staging' ? 'staging'
    : name === 'refs/heads/clued-train/staging-hosted' ? 'stagingHosted'
    : name === 'refs/heads/whimwren-train/staging' ? 'stagingWhimwren'
    : name === 'refs/heads/whimwren-train/staging-hosted' ? 'stagingHostedWhimwren'
    : name === 'refs/heads/clued-train/generation' ? 'generation' : null;
  const landingFetch = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    if (u.pathname === '/app') return json({ id: app });
    if (u.pathname === '/app/installations/7/access_tokens') return json({ token: 'landing-token', expires_at: iso(Date.now() + 3_600_000),
      permissions: { contents: 'write', workflows: 'write', metadata: 'read' },
      repositories: [{ id: REPOSITORY_ID, full_name: REPO, node_id: NODE_ID }] }, 201);
    if (u.pathname === '/graphql' && String(body?.query).startsWith('query')) return json({ data: { repository: { id: NODE_ID,
      main: { target: { oid: refs.main } },
      generation: refs.generation === ABSENT_OID ? null : { target: { oid: refs.generation } },
      staging: refs.staging === ABSENT_OID ? null : { target: { oid: refs.staging } },
      stagingHosted: refs.stagingHosted === ABSENT_OID ? null : { target: { oid: refs.stagingHosted } },
      stagingWhimwren: refs.stagingWhimwren === ABSENT_OID ? null : { target: { oid: refs.stagingWhimwren } },
      stagingHostedWhimwren: refs.stagingHostedWhimwren === ABSENT_OID ? null : { target: { oid: refs.stagingHostedWhimwren } } } } });
    if (u.pathname === '/graphql' && String(body?.query).startsWith('mutation')) {
      const { input } = body.variables;
      const updates = input.refUpdates.map(r => ({ ...r }));
      // A batch temp branch is created (prepareBatchTmp) on its own, outside the staging/generation updates the cases look at.
      if (updates.every(r => r.name.startsWith('refs/heads/clued-train/tmp/'))) {
        for (const r of updates) tmpTips.set(r.name, r.afterOid);
        return json({ data: { updateRefs: { clientMutationId: input.clientMutationId } } });
      }
      refUpdates.push(updates);
      // 辛④：GitHub 拒绝这次 updateRefs（回答错误、引用不动），让端口把首条错误类型带回来。
      if (refuseUpdateRefs) return json({ errors: [{ type: 'FORBIDDEN', message: 'ref update refused' }] });
      const current = r => { const key = refOf(r.name); return key === null ? ABSENT_OID : refs[key]; };
      if (!updates.every(r => (r.beforeOid === ABSENT_OID ? current(r) === ABSENT_OID : current(r) === r.beforeOid)))
        return json({ errors: [{ type: 'FORBIDDEN', message: 'ref update refused' }] });
      for (const r of updates) {
        const key = refOf(r.name);
        if (Object.values(STAGING_KEYS).includes(key)) {
          pushStaging(key, r.afterOid);
          stagedMembers.push(members.map(m => m.pr));
          startRuns(r.afterOid);
        } else if (key === 'generation') refs.generation = r.afterOid;
        else if (key === 'main') { refs.main = r.afterOid; effects.main.push(r.afterOid); }
        else tmpTips.set(r.name, r.afterOid);
      }
      return json({ data: { updateRefs: { clientMutationId: input.clientMutationId } } });
    }
    // As GitHub's merge API on a batch temp branch: the branch tip advances to a merge of (tip, head).
    if (u.pathname === `/repos/${REPO}/merges` && init.method === 'POST') {
      const at = 'refs/heads/' + body.base, s = merge(tmpTips.get(at), body.head, stableMerges ? '' : ' #' + ++mergesMade);
      tmpTips.set(at, s);
      return json({ sha: s }, 201);
    }
    if (u.pathname === `/repos/${REPO}/git/commits` && init.method === 'POST') {
      const s = sha('marker ' + ++markers + ' ' + body.message);
      commits.set(s, { sha: s, tree: body.tree, parents: [...body.parents], message: body.message, author: body.author });
      return json({ sha: s, tree: { sha: body.tree }, parents: body.parents.map(p => ({ sha: p })) }, 201);
    }
    return assert.fail(`landing fake: unexpected request ${init.method ?? 'GET'} ${url}`);
  };
  const landingPort = fresh ? createLandingPort({ repository: REPO, repositoryId: REPOSITORY_ID, appId: app, installationId: 7,
    privateKeyProvider: async () => landingKey.export({ type: 'pkcs8', format: 'pem' }), fetchImpl: landingFetch,
    hostedExecutor: app === EXECUTOR }) : landing;

  // The server's side of the batch protocol (M/ ci_train_batch_command_v2), one batch at a time; replies as the RPC returns them. As the
  // server does, a reserve while a batch is open and an acquire while it is held are refused (ci_head_lease_held).
  const state = { batches: [], held: new Set() };
  // ci_retry_after：同服务端（M/20261126174100:651、:668），答的是持有批的到期时刻。
  const leaseHeld = (held = state.batches[0]) => ({ status: 'rejected', error_code: 'ci_head_lease_held', reason: 'ci_head_lease_held',
    batchId: held?.batchId ?? null, ...(held?.expiresAt ? { ci_retry_after: held.expiresAt } : {}) });
  // As the server (ci_train_batch_key_v2, M/20261204235000_train_batch_round_v1.sql): the batch key is the server's own formula, the
  // round appended only past 1; a key an earlier batch already took (here every batch made before: they are voided or landed and gone)
  // is taken again at round+1. Computed here, not with the client's trainBatchKey, so the world keeps the server's keys whatever the
  // client does.
  const batchKey = (baseSha, members, round = 1) => digest(['clued.merge-train/2', 'batch', SCOPE.tenantId, SCOPE.projectId,
    SCOPE.repositoryId, SCOPE.targetBranch, baseSha, members.map(({ pr, headSha, claimId, fence, epoch }) => [pr, headSha, claimId, fence, epoch]),
    serverSource, POLICY, ...(round > 1 ? [round] : [])]);
  const takenKeys = new Set();
  const make = (baseSha, members, parentBatchId = null, isPrefix = false) => {
    let round = 1;
    while (takenKeys.has(batchKey(baseSha, members, round))) round++;
    const batchId = batchKey(baseSha, members, round);
    takenKeys.add(batchId);
    return { batchId, round, baseSha, members, parentBatchId, isPrefix, generation: 1, expiresAt: iso(Date.now() + 90_000), state: 'forming',
      sourceSha256: serverSource, policyVersion: POLICY };
  };
  const runsDigest = runs => digest(runs.map(run => ({ ...Object.fromEntries(TRAIN_REQUIRED_RUN_FIELDS.map(f => [f, run[f]])),
    runId: run.runId, attempt: run.attempt })).sort((a, b) => Buffer.compare(Buffer.from(a.checkName), Buffer.from(b.checkName))));
  const viewOf = batch => structuredClone({ ...batch, ...(batch?.requiredRuns?.length ? { requiredRunsSha256: runsDigest(batch.requiredRuns) } : {}),
    ...(batch?.requiredRunRecovery?.length
      ? { requiredRunRecovery: batch.requiredRunRecovery.filter(r => r.state !== 'settled') } : {}) });
  const view = () => viewOf(state.batches[0] ?? {});
  const findBatch = p => state.batches.find(b => b.batchId === p?.batchId) ?? null;
  const sameBatch = p => { const b = findBatch(p); return b !== null && p.generation === b.generation; };
  const isHeld = b => state.held.has(b.batchId);
  const hold = (b, value) => value ? state.held.add(b.batchId) : state.held.delete(b.batchId);
  const clearBatch = p => {
    state.batches = state.batches.filter(b => b.batchId !== p?.batchId);
    state.held.delete(p?.batchId);
  };
  async function server(payload) {
    const { action } = payload;
    log.push(action);
    // 写命令计数（生效的写；lease、读命令、被拒的 claim_adopt 不计）：T11 按设计断言自救拍“world 记的写命令数不变”。
    if (['batch_reserve', 'batch_seal', 'staging_prepare', 'staging_send', 'staging_publish', 'batch_cleanup', 'batch_bisect',
      'landing_prepare', 'landing_send', 'landing_reconcile', 'merge_slot_return', 'required_run_register',
      'required_run_recovery_reserve', 'required_run_recovery_send', 'required_run_recovery_observe'].includes(action)
      || action === 'claim_adopt' && !adoptRefused) writes++;
    assert.equal(payload.protocol_version, 2);
    if (action !== 'role_probe') assert.equal(payload.scope, SCOPE.contextKey, action);
    const b = findBatch(payload);
    switch (action) {
      case 'role_probe': return { status: 'ok', protocol_version: 2, on_duty: true, stop_scope: 'none', node_id: NODE, binding_generation: 1,
        source_manifest_sha256: payload.source_manifest_sha256, atomic_landing_qualification_ref: QUALIFICATION, tenant_id: TENANT, project_id: PROJECT,
        ...(fleet ? { fleet: structuredClone(fleet) } : {}) };
      case 'work_pending': {
        const open = state.batches;
        // 同服务端：到期的批（expires_at<=t）也列成可接，不论持有者归还没有。
        const openWork = open.filter(x => !isHeld(x) || Date.parse(x.expiresAt) <= Date.now())
          .map(x => ({ action: 'batch_acquire', batchId: x.batchId, state: x.state, member_count: x.members.length,
            parentBatchId: x.parentBatchId ?? null, isPrefix: x.isPrefix === true }));
        return { status: 'ok', policy_version: POLICY, batch_max: BATCH_MAX_LIMIT, active_batch: open.length > 0,
          active_batch_id: open[0]?.batchId ?? null, active_batch_ids: open.map(x => x.batchId),
          work: openWork, queue: open.length && !queueDuringBatch ? [] : queued.slice(0, 10).map((m, i) => ({ ...m, position: i + 1, sequence: members.indexOf(m) })),
          ...(heldPrs.length ? { held: heldPrs } : {}), ...(settled.length ? { settled: structuredClone(settled) } : {}) };
      }
      // A member returned to its author (merge_slot_return) leaves the queue; the hosted admission queues its next head again.
      case 'queue_action_acquire': {
        const member = queued.find(m => m.pr === payload.pr && m.headSha === payload.head_sha);
        return member ? { status: 'leased', work_key: createHash('sha256').update('return ' + member.pr).digest('hex'), generation: 1, lease_version: 1 }
          : { status: 'rejected', reason: 'not_queued' };
      }
      // C5/S6: the train renews the lease of the first queued and the open batch's members (queue_action_acquire purpose claim_lease_extend,
      // claim_lease_extend, work_release); each step may be refused without ending the tick.
      case 'claim_lease_extend': {
        if (extendRefused) return { status: 'rejected', error_code: 'ci_work_lease_stale' };
        const at = queued.findIndex(m => createHash('sha256').update('return ' + m.pr).digest('hex') === payload.work_key);
        extended.push([queued[at].pr, payload.minutes]);
        return { status: 'ok' };
      }
      case 'merge_slot_return': {
        const at = queued.findIndex(m => createHash('sha256').update('return ' + m.pr).digest('hex') === payload.work_key);
        effects.returned.push(queued[at].pr);
        queued.splice(at, 1);
        return { status: 'ok' };
      }
      case 'work_release': return { status: 'ok' };
      case 'ci_flaky_record': effects.flaky++; return { status: 'recorded', source: payload.source };
      case 'batch_reserve': {
        if (state.batches.length) return leaseHeld();
        // 同服务端 clued_private.ci_train_batch_members_v2（M/20261204010000_train_batch_skip_rank_v1.sql 改后）：每个成员在队、
        // 名次严格递增才收，不要求从第 1 名起；否则 ci_work_lease_stale。真库同规则：apps/clued-cloud/tests/train-executor-db.test.mjs“名次”用例。
        const ranks = payload.members.map(m => queued.findIndex(q => q.pr === m.pr && q.headSha === m.headSha && q.claimId === m.claimId));
        if (ranks.some((rank, i) => rank < 0 || i > 0 && rank <= ranks[i - 1]))
          return { status: 'rejected', error_code: 'ci_work_lease_stale', reason: 'ci_work_lease_stale' };
        const created = make(payload.baseSha, payload.members);
        state.batches.push(created);
        hold(created, true);
        effects.batches.push(payload.members.map(m => m.pr));
        return viewOf(created);
      }
      case 'batch_acquire':
        assert.ok(b, payload.batchId);
        assert.equal(payload.batchId, b.batchId);
        // A held lease runs out at its expiry (90 seconds), as the server's does.
        if (isHeld(b) && Date.parse(b.expiresAt) > Date.now()) return leaseHeld(b);
        Object.assign(b, { generation: b.generation + 1, expiresAt: iso(Date.now() + 90_000) });
        hold(b, true);
        return viewOf(b);
      case 'batch_release':
        if (!sameBatch(payload)) return view();
        hold(findBatch(payload), false);
        return view();
      case 'batch_read': return b ? viewOf(b) : view();
      case 'batch_seal':
        assert.ok(sameBatch(payload));
        Object.assign(b, { state: 'sealed', testSha: payload.testSha, treeSha: payload.treeSha, steps: payload.steps, checksPolicyVersion: payload.checksPolicyVersion });
        return viewOf(b);
      case 'staging_prepare':
        assert.ok(sameBatch(payload));
        Object.assign(b, { stagingState: 'reserved', stagingIntent: { batchId: b.batchId, generation: b.generation, baseSha: b.baseSha, testSha: b.testSha,
          generationRefOid: payload.generationRefOid, members: b.members, expiresAt: b.expiresAt, successorRefOid: payload.successorRefOid,
          stagingBeforeOid: payload.stagingBeforeOid, ...(payload.stagingRef ? { stagingRef: payload.stagingRef } : {}) } });
        return viewOf(b);
      case 'staging_send': assert.ok(sameBatch(payload)); b.stagingState = 'sent'; return viewOf(b);
      case 'staging_publish':
        assert.ok(sameBatch(payload));
        Object.assign(b, { stagingState: 'settled', state: 'waiting_checks', stagingObservation: payload.observation, requiredRuns: [], requiredRunRecovery: [] });
        return viewOf(b);
      case 'required_run_register':
        assert.ok(sameBatch(payload));
        // 同服务端（托管兜底迁移）：登记的 ref 必须是这批记下的暂存引用，缺省 clued-train/staging。
        if (payload.run?.ref !== (b.stagingIntent?.stagingRef ?? 'refs/heads/clued-train/staging'))
          return { status: 'rejected', error_code: 'CI_COMMAND_INVALID', reason: 'required_run_ref' };
        b.requiredRuns.push(payload.run);
        return { status: 'committed' };
      case 'required_run_recovery_reserve':
        assert.ok(sameBatch(payload));
        b.requiredRunRecovery.push({ runId: payload.runId, attempt: payload.attempt, actorId: payload.actorId, state: 'reserved' });
        return { status: 'committed', state: 'reserved' };
      case 'required_run_recovery_send': {
        assert.ok(sameBatch(payload));
        const repair = b.requiredRunRecovery.find(r => r.runId === payload.runId && r.attempt === payload.attempt);
        assert.ok(repair, 'recovery row');
        repair.state = 'sent';
        return { status: 'committed', state: 'sent', send_authorized: true };
      }
      case 'required_run_recovery_observe': {
        assert.ok(sameBatch(payload));
        const repair = b.requiredRunRecovery.find(r => r.runId === payload.runId && r.attempt === payload.attempt);
        assert.ok(repair, 'recovery row');
        for (const run of b.requiredRuns) if (run.runId === payload.runId) {
          run.attempt = payload.attempt;
          const job = payload.jobs.find(j => j.checkName === run.checkName);
          if (job) run.checkRunId = job.checkRunId;
        }
        repair.state = 'settled';
        return { status: 'committed', state: 'settled' };
      }
      case 'batch_bisect': {
        assert.ok(sameBatch(payload));
        effects.bisects++;
        const prefix = make(b.baseSha, b.members.slice(0, Math.ceil(b.members.length / 2)), b.batchId, true);
        clearBatch(payload);
        state.batches.push(prefix);
        hold(prefix, false);
        effects.batches.push(prefix.members.map(m => m.pr));
        let reply = viewOf(prefix);
        if (parallel && b.members.length > 1) {
          const sibling = make(b.baseSha, b.members.slice(Math.ceil(b.members.length / 2)), b.batchId, false);
          state.batches.push(sibling);
          hold(sibling, false);
          effects.batches.push(sibling.members.map(m => m.pr));
          reply = { ...reply, sibling: viewOf(sibling) };
        }
        return reply;
      }
      case 'batch_cleanup': {
        assert.ok(sameBatch(payload), payload.batchId);
        // As the server: FRONT_NEEDS_MAIN_MERGE and OWNER_REVIEW_REQUIRED return the blocked member (merge_slot_return); the others stay queued.
        effects.cleanups.push([payload.reason, payload.blockedMember?.pr ?? null]);
        // C2-c 用：记下每次 batch_cleanup 的完整入参。
        cleanupPayloads.push({ ...payload });
        // As the server: TRAIN_LANDING_CHECK_FAILED touches the single member's slot as failed, which returns it (it leaves the queue).
        if (payload.reason === 'TRAIN_LANDING_CHECK_FAILED' && b.members.length === 1) {
          effects.kicked.push(b.members[0].pr);
          settleReleased(b.members[0], payload.reason, b);
          const at = queued.findIndex(m => m.pr === b.members[0].pr);
          if (at >= 0) queued.splice(at, 1);
        }
        if (['FRONT_NEEDS_MAIN_MERGE', 'OWNER_REVIEW_REQUIRED'].includes(payload.reason)) {
          const at = queued.findIndex(m => m.pr === payload.blockedMember?.pr);
          if (at >= 0) { effects.returned.push(queued[at].pr); queued.splice(at, 1); }
          if (payload.blockedMember) settleReleased(payload.blockedMember, payload.reason, b,
            Array.isArray(payload.changedFiles) ? payload.changedFiles : []);
        }
        // As the server will (TRAIN_CHAIN_MISMATCH like RESIDENT_BASE_MOVED): the batch is voided, the members stay queued (nobody returned).
        if (payload.reason === 'RESIDENT_BASE_MOVED' && b.parentBatchId) {
          const successor = make(payload.observedBaseSha, b.members, b.parentBatchId, b.isPrefix);
          clearBatch(payload);
          state.batches.push(successor);
          hold(successor, false);
          effects.batches.push(successor.members.map(m => m.pr));
          return { ...viewOf(successor), successor: viewOf(successor) };
        }
        clearBatch(payload);
        return { state: 'invalidated' };
      }
      case 'landing_prepare': {
        assert.ok(sameBatch(payload));
        assert.equal(payload.requiredRunsSha256, runsDigest(b.requiredRuns));
        const effect_key = trainEffectKey({ ...SCOPE, action: 'landing_send', subject: [b.batchId, b.generation, payload.generationRefOid, b.baseSha, b.testSha] });
        const intent = { batchId: b.batchId, generation: b.generation, baseSha: b.baseSha, testSha: b.testSha, generationRefOid: payload.generationRefOid,
          members: b.members, expiresAt: b.expiresAt };
        b.landingIntent = { state: 'reserved', effect_key, intent, successorRefOid: payload.successorRefOid };
        return structuredClone(b.landingIntent);
      }
      case 'landing_send': assert.ok(sameBatch(payload)); b.landingIntent.state = 'sent'; return { state: 'sent', effect_key: b.landingIntent.effect_key };
      case 'landing_reconcile':
        assert.equal(payload.effect_key, b.landingIntent.effect_key);
        Object.assign(b, { state: 'landed', landingIntent: { ...b.landingIntent, state: 'settled',
          receipt_id: `00000000-0000-4000-8000-${String(effects.main.length).padStart(12, '0')}` } });
        return { state: 'settled', effect_key: payload.effect_key, receipt_id: b.landingIntent.receipt_id };
      // As the server (ci_train_batch_adopt_v2): each landed member is adopted, the front last; the front's adoption completes the
      // batch (it is no longer open) and its members leave the queue (their claims are released as merged).
      case 'claim_adopt': {
        assert.ok(sameBatch(payload));
        assert.equal(b.state, 'landed');
        assert.equal(payload.effect_key, b.landingIntent.effect_key);
        if (adoptRefused) return { status: 'rejected', error_code: 'ci_adopt_refused' };
        const completed = payload.member.pr === b.members[0].pr;
        if (completed) {
          clearBatch(payload);
          for (const member of b.members) settled.push({ pr: member.pr, headSha: member.headSha, state: 'landed', mainSha: b.testSha,
            at: iso(Date.now()), batchId: b.batchId });
          for (const member of b.members) {
            const at = queued.findIndex(m => m.pr === member.pr);
            if (at >= 0) queued.splice(at, 1);
          }
        }
        return { status: 'committed', member: payload.member, state: 'adopted', completed };
      }
      default: assert.fail(`unexpected action ${action}`);
    }
  }
  // The boarding comment port (the executor App's one comment per PR, edited in place; create: false only edits one): pr -> { body, writes }.
  // GitHub keeps one comment per marker (the port finds its own comment by its marker), so threads keys them by pr + marker.
  // 块 V1 ⑥（任务 ab7ceb75 规划 §1.2）：按真实端口（github.mjs#upsertBoardingComment）校验标记：marker 缺省为上车门标记，
  // 正文不以它开头即抛 invalid_boarding_comment。原先不看 marker，退回评论没传标记也能“写出去”。
  // 块 C（PLAN-train-f-leftovers-20261203 项 C）：入口不再写 PR 评论（上车门、退回、认领到期都只写 kooyumi-train-status）；
  // 这个端口仍交给入口，只把任何一次调用记下来，用例断言 comments 始终为空。
  const commentPort = { async upsertBoardingComment({ pr, body, create = true }) {
    const current = comments.get(pr);
    if (current?.body === body || !current && !create) return { changed: false };
    comments.set(pr, { body, writes: (current?.writes ?? 0) + 1 });
    const key = `${pr}|${String(body).split('\n')[0]}`;
    const thread = threads.get(key);
    threads.set(key, { body, writes: (thread?.writes ?? 0) + 1 });
    return { changed: true };
  } };
  // 块 V1（任务 ab7ceb75 规划 §2.1）：列车状态检查 kooyumi-train-status 的端口，照真实端口（github.mjs#readTrainStatus、
  // #upsertTrainStatus）：每个 head 上按 external_id（PR 号＋head）认本 PR 的那几条，读最新（id 最大）一条；最新一条未完成即
  // PATCH 它，已完成或没有就 POST 新的一条。failWrites > 0：下一次写抛 github_http_500（每抛一次减一）。
  const statusChecks = new Map();
  let nextStatusId = 9000;
  const statusExternalId = (pr, headSha) => `clued-train:v1:pr:${pr}:head:${headSha}`;
  const statusPort = {
    failWrites: 0, writes: 0,
    async readTrainStatus({ pr, headSha }) {
      const mine = (statusChecks.get(headSha) ?? []).filter(c => c.external_id === statusExternalId(pr, headSha)).sort((a, b) => b.id - a.id)[0];
      return mine ? structuredClone({ id: mine.id, status: mine.status, conclusion: mine.conclusion, title: mine.output.title,
        summary: mine.output.summary, text: mine.output.text, detailsUrl: mine.details_url ?? null }) : null;
    },
    async upsertTrainStatus({ pr, headSha, status, conclusion = null, title, summary, text, detailsUrl = null, current }) {
      if (statusPort.failWrites > 0) {
        statusPort.failWrites--;
        throw Object.assign(new Error('github_http_500'), { code: 'github_http_500' });
      }
      const latest = current === undefined ? await statusPort.readTrainStatus({ pr, headSha }) : current;
      const fields = { status, conclusion: status === 'completed' ? conclusion : null, details_url: detailsUrl, output: { title, summary, text } };
      statusPort.writes++;
      if (latest && latest.status !== 'completed') {
        Object.assign(statusChecks.get(headSha).find(c => c.id === latest.id), fields);
        return { changed: true, id: latest.id, method: 'PATCH' };
      }
      const created = { id: ++nextStatusId, name: 'kooyumi-train-status', head_sha: headSha, app: { id: EXECUTOR },
        external_id: statusExternalId(pr, headSha), ...fields };
      statusChecks.set(headSha, [...statusChecks.get(headSha) ?? [], created]);
      return { changed: true, id: created.id, method: 'POST' };
    },
  };
  // 读这个 head 上本 PR 的最新一条，text 解析成 json；没有则 null。
  const statusOf = (pr, headSha) => {
    const mine = (statusChecks.get(headSha) ?? []).filter(c => c.external_id === statusExternalId(pr, headSha)).sort((a, b) => b.id - a.id)[0];
    return mine ? { ...structuredClone(mine), json: JSON.parse(mine.output.text) } : null;
  };
  const flakyActions = {
    async getJson(route) {
      const runId = 1001;
      const attempt = effects.reruns > 0 ? 2 : 1;
      const success = flakyReady && attempt >= 2;
      const failLine = JSON.stringify({ v: 1, kind: 'failed', suite: 'ci-suites', file: 'scripts/ci/flaky-fixture.test.mjs',
        path: ['a flaky case'], fingerprint: '0123456789abcdef', sha: refs.staging, run_id: String(runId), run_attempt: '1',
        warning: 'failed' });
      const bytes = flakyZip([['failed.jsonl', `${failLine}\n`]]);
      const digestOf = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      if (/^\/actions\/workflows\/[^/]+\/runs\?/.test(route)) {
        const runs = /required-tests-windows/.test(route) ? [] : [{ id: runId, run_attempt: attempt, head_sha: refs.staging,
          head_branch: 'clued-train/staging', event: 'push', status: 'completed', conclusion: success ? 'success' : 'failure',
          path: TRAIN_STAGING_WORKFLOWS.linux }];
        return { total_count: runs.length, workflow_runs: runs };
      }
      if (/^\/actions\/runs\/1001\/attempts\/\d+$/.test(route)) {
        const n = Number(route.match(/attempts\/(\d+)$/)[1]);
        return { id: runId, run_attempt: n, run_started_at: iso(NOW - (n === 1 ? 600_000 : 60_000)),
          conclusion: n >= 2 ? (success ? 'success' : 'failure') : 'failure' };
      }
      if (/^\/actions\/runs\/1001\/artifacts/.test(route)) {
        const artifacts = flakyReady ? [{ id: 7001, name: 'clued-flaky-record-ci-suites-1', size_in_bytes: bytes.length, expired: false, digest: digestOf(bytes) }] : [];
        return { total_count: artifacts.length, artifacts };
      }
      return { total_count: 0, workflow_runs: [], artifacts: [] };
    },
    async download(route) {
      const failLine = JSON.stringify({ v: 1, kind: 'failed', suite: 'ci-suites', file: 'scripts/ci/flaky-fixture.test.mjs',
        path: ['a flaky case'], fingerprint: '0123456789abcdef', sha: refs.staging, run_id: '1001', run_attempt: '1',
        warning: 'failed' });
      return flakyZip([['failed.jsonl', `${failLine}\n`]]);
    },
  };
  // 块 A（PLAN-train-drift-automerge-20261203 §2）：带起用的假 GitHub（scripts/ci/clued-train-bring-up.mjs 的全部请求）、新 head 上的
  // 准入（synchronize 触发；模型同 mainMergeSource＋carry_main_merge 一跳：head 已授权，或带执行者 App 的 kooyumi-main-merge 成功、
  // 父恰为 [已授权 head, 证明里的 main]）与准入重跑（hostedRequeue 用的 Actions 端口）。
  //   updateBranch.status：update-branch 的回答（202 受理；422、403 拒）；parents：合并提交的父（缺省 [旧 head, main]）；
  //   signed：是否 GitHub 签名（web-flow、verified）；admitOnPush：新 head 出现即跑一次准入（此刻证明还没发，必失败）。
  const updateBranch = { status: 202, parents: null, signed: true, admitOnPush: true };
  const bringUps = { puts: [], checks: [], reruns: [] };
  const attested = new Map(), admissionRuns = new Map();
  const authorized = new Map(members.map(m => [m.pr, new Set([m.headSha])]));
  let bringUpKey = null, nextAdmissionRun = 7000;
  function admit(pr) {
    const head = headOf(pr);
    if (!authorized.has(pr)) authorized.set(pr, new Set([members.find(m => m.pr === pr).headSha]));
    const allowed = authorized.get(pr);
    const proof = (attested.get(head) ?? []).filter(c => c.app.id === EXECUTOR && c.status === 'completed' && c.conclusion === 'success')
      .map(c => /^main-merge:1:([1-9][0-9]*):([0-9a-f]{40}):([0-9a-f]{40})$/.exec(c.external_id))
      .find(m => m && Number(m[1]) === pr && allowed.has(m[2]) && digest(commits.get(head)?.parents) === digest([m[2], m[3]]));
    const ok = allowed.has(head) || Boolean(proof);
    const previous = admissionRuns.get(head);
    admissionRuns.set(head, { id: previous?.id ?? ++nextAdmissionRun, status: 'completed', conclusion: ok ? 'success' : 'failure',
      run_attempt: (previous?.run_attempt ?? 0) + 1 });
    const entry = boarding.get(head) ?? { runs: [boardingRun()], checks: [] };
    entry.checks.push({ id: ++nextCheck, name: 'kooyumi-admission-verified', head_sha: head, app: { id: EXECUTOR }, status: 'completed',
      conclusion: ok ? 'success' : 'failure', output: { summary: ok ? 'admitted' : 'head_authorization_required', text: '' } });
    boarding.set(head, entry);
    if (!ok || queued.some(m => m.pr === pr && m.headSha === head)) return ok;
    allowed.add(head);
    const member = Object.freeze({ ...members.find(m => m.pr === pr), headSha: head });
    members.push(member);
    queued.push(member);
    return ok;
  }
  const bringUpFetch = async (url, init = {}) => {
    const u = new URL(url), method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    const pullRoute = new RegExp(`^/repos/${REPO}/pulls/([0-9]+)(/update-branch)?$`).exec(u.pathname);
    if (u.pathname === `/repos/${REPO}/installation`) return json({ id: 7, permissions: { contents: 'write', pull_requests: 'write', checks: 'write' } });
    if (u.pathname === '/app/installations/7/access_tokens' && method === 'POST') return json({ token: 'bring-up-token' }, 201);
    if (pullRoute && !pullRoute[2] && method === 'GET') {
      const pull = pullOf(Number(pullRoute[1]));
      return json({ ...pull, base: { ...pull.base, repo: { ...pull.base.repo, default_branch: 'main' } } });
    }
    if (u.pathname === `/repos/${REPO}/branches/main`) return json({ commit: { sha: refs.main } });
    if (pullRoute?.[2] && method === 'PUT') {
      const pr = Number(pullRoute[1]), head = headOf(pr);
      bringUps.puts.push({ pr, expected_head_sha: body?.expected_head_sha });
      if (updateBranch.status !== 202) return json({ message: updateBranch.status === 422 ? 'merge conflict between base and head' : 'Resource not accessible by integration' }, updateBranch.status);
      if (body?.expected_head_sha !== head) return json({ message: 'expected head sha didn’t match current head ref.' }, 422);
      const merged = sha(`update-branch ${head} ${refs.main}`);
      commits.set(merged, { sha: merged, tree: sha('tree ' + merged), parents: updateBranch.parents ?? [head, refs.main], signed: updateBranch.signed });
      heads.set(pr, merged);
      if (updateBranch.admitOnPush) admit(pr);
      return json({ message: 'Updating pull request branch.' }, 202);
    }
    const commitRoute = new RegExp(`^/repos/${REPO}/commits/([0-9a-f]{40})$`).exec(u.pathname);
    if (commitRoute && commits.has(commitRoute[1])) {
      const c = commits.get(commitRoute[1]);
      return json({ sha: c.sha, parents: c.parents.map(p => ({ sha: p })), committer: { login: c.signed ? 'web-flow' : 'someone' },
        commit: { verification: { verified: c.signed === true } } });
    }
    if (u.pathname === `/repos/${REPO}/check-runs` && method === 'POST') {
      const check = { id: ++nextCheck, app: { id: EXECUTOR }, name: body.name, head_sha: body.head_sha, status: body.status,
        conclusion: body.conclusion, external_id: body.external_id, output: body.output };
      attested.set(body.head_sha, [...attested.get(body.head_sha) ?? [], check]);
      bringUps.checks.push(check);
      return json(check, 201);
    }
    return assert.fail(`bring-up fake: unexpected request ${method} ${url}`);
  };
  // 入口的 bringUp 端口：真实模块跑在假 GitHub 上。动态导入：模块不存在（修前）时只有用到它的用例失败。
  const bringUp = async ({ pr, headSha }) => {
    const { trainBringUp } = await import('../../../../scripts/ci/clued-train-bring-up.mjs');
    bringUpKey ??= generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    return trainBringUp({ env: { GITHUB_REPOSITORY: REPO, CLUED_ADMISSION_APP_ID: String(EXECUTOR), CLUED_ADMISSION_APP_PRIVATE_KEY: bringUpKey },
      fetchImpl: bringUpFetch, pr, head: headSha, sleep: async () => {} });
  };
  // hostedRequeue 读写的 Actions 端口：开着的 PR（当前 head）、head 上按名字的检查、准入运行、重跑准入（重跑即再判一次）。
  const prActions = {
    async getJson(route) {
      if (route === '/pulls?state=open&per_page=100') return [...new Set(members.map(m => m.pr))].map(pr => ({ number: pr, draft: drafts.has(pr), head: { sha: headOf(pr) } }));
      const listed = /^\/commits\/([0-9a-f]{40})\/check-runs\?check_name=([a-z-]+)&per_page=100$/.exec(route);
      if (listed) return { check_runs: structuredClone([...boarding.get(listed[1])?.checks ?? [], ...attested.get(listed[1]) ?? []].filter(c => c.name === listed[2])) };
      const runs = /^\/actions\/workflows\/clued-work-admission\.yml\/runs\?head_sha=([0-9a-f]{40})&per_page=[0-9]+$/.exec(route);
      if (runs) return { workflow_runs: admissionRuns.has(runs[1]) ? [structuredClone(admissionRuns.get(runs[1]))] : [] };
      return flakyActions.getJson(route);
    },
    download: route => flakyActions.download(route),
    async post(route) {
      const rerun = /^\/actions\/runs\/([0-9]+)\/rerun$/.exec(route);
      const head = rerun && [...admissionRuns].find(([, run]) => run.id === Number(rerun[1]))?.[0];
      if (!head) return assert.fail(`actions fake: unexpected post ${route}`);
      const pr = [...new Set(members.map(m => m.pr))].find(n => headOf(n) === head);
      bringUps.reruns.push({ pr, head });
      admit(pr);
      return {};
    },
  };
  return { refs, effects, hostedPushes, stagingPushes, log, server, github, landing: landingPort, updateBranch, bringUps, bringUp, prActions, admit, headOf, attested, admissionRuns, refUpdates, finish, commits, boarding, drafts, comments, threads, commentPort,
    statusPort, statusChecks, statusOf, settled, queued, stagedMembers, extended, checks, cleanupPayloads,
    recordedFlaky, flakyActions,
    get writes() { return writes; },
    get flakyReady() { return flakyReady; }, set flakyReady(v) { flakyReady = v; },
    // The S whose required runs are still going (pushed, or a failed job re-run), in push order.
    unfinished: () => [...checks].filter(([, list]) => list.some(c => c.status !== 'completed')).map(([testSha]) => testSha),
    get batch() { return state.batches[0] ?? null; }, get sibling() { return state.batches[1] ?? null; },
    openBatchCount: () => state.batches.length };
}

const trainJob = (source = SOURCE) => makeTrainRun({ ...TRAIN_RUN_SHADOW_DEFAULTS, repo: REPO, runId: 'a'.repeat(16) + '-' + 'b'.repeat(12), mode: 'on',
  onSince: iso(Date.now() - 60_000), sweep: 'off', sourceManifestSha256: source, createdAt: iso(Date.now()) });
const clock = () => Date.now();

// The node entry: stage 10 as train-maintenance.mjs#main assembles it (the resident's protected transport, its full admission for each
// member, the shared batch effects), then, for an opened front batch, stage 8 as startup.mjs assembles it.
// inspect（块 B′ ④）：把共享批效果的 inspectBatch 换成用例给的那个（读 S 裁决的形状由用例定）；facts：连同 stage 10 的 facts 一起返回。
// protectedPrs（叠批块 2 用例 4）：这些 PR 的完整准入答受保护层、带 Grant（节点路线的 verifyMember 只给 protectedLayer，不带路径数组）。
async function nodeTick(w, { inspect = null, facts = false, protectedPrs = [] } = {}) {
  const record = { config: { repository: REPO, repositoryId: REPOSITORY_ID, scope: SCOPE.contextKey, sourceManifestSha256: SOURCE,
    mergeTrainProtocolVersion: 2, mergeTrainNode: { atomicLandingQualificationRef: QUALIFICATION } } };
  const transport = protectedTrainPort(record, { nodeId: NODE, bindingGeneration: 1, scope: SCOPE, command: w.server }, () => {});
  const admission = { async evaluatePr(candidate, packet, { batchClaim }) {
    const admitted = admittedFacts(candidate, { ...batchClaim, expiresAt: iso(Date.now() + 3_600_000) }, packet,
      { observedAt: Date.now(), slotUntil: Date.now() + 600_000, batchClaim });
    if (!protectedPrs.includes(candidate.pr)) return admitted;
    const { observationSha256, ...rest } = admitted;
    const facts = { ...rest, mode: { ...rest.mode, layer: 'protected' }, ownerReview: { grantId: '00000000-0000-4000-8000-00000000' + String(candidate.pr).padStart(4, '0') } };
    return { ...facts, observationSha256: digest(facts) };
  } };
  const job = trainJob();
  const flat = createSharedTrainPorts({ transport, config: record.config, github: w.github, landing: w.landing, clock });
  const effects = sharedBatchEffects({ flat, landing: w.landing, github: w.github });
  const trainV2 = sharedTrainRuntime({ transport, batchEffects: inspect ? { ...effects, inspectBatch: inspect } : effects,
    admission, github: w.github, job, live() {} });
  const stage10 = await runTrain({ job, github: w.github, native: {}, landing: w.landing, trainV2, admission, live() {}, assertLive() {}, clock,
    trainLanding: { landing: 'push', batchMax: 4, batchChain: true, unreadable: false } });
  const front = stage10.facts.openFrontBatch;
  if (stage10.facts.decision !== 'OPEN_FRONT_BATCH')
    return { stage10: stage10.facts.decision, stage8: null, ...(facts ? { facts: stage10.facts } : {}) };
  const jobs = batchJobsV2({ repo: REPO, pr: front.pr, headSha: front.headSha, baseSha: front.baseSha, testSha: front.testSha,
    sourceManifestSha256: SOURCE, createdAt: iso(Date.now()), attempt: front.attempt });
  const shared = createSharedTrainPorts({ transport, config: record.config, github: w.github, landing: w.landing, clock });
  const publisher = createProductionControlPublisherV2({ github: w.github, journal: {}, admission: {}, assertLive() {}, record() {}, authority: {},
    batchClaim: null, trainMode: 'on', trainV2: shared, trainLanding: { landing: 'push' }, landing: w.landing, clock });
  try {
    const stage8 = await publisher.publishPair([jobs['control-admission'], jobs['control-merge-slot']], { waitUntil: Date.now() + 90_000 });
    return { stage10: stage10.facts.decision, stage8: stage8.status };
  } finally { await shared.release(); }
}

// 同拍循环是驱动层策略（块 C1，规划第 1 节第 1 条）：节点入口的一拍与托管入口的一拍用同一策略循环到无事可做，
// bothEntries 比较的才是同一拍语义下的等价（托管一拍多走的步会让逐拍 results/log 不再可比）。循环本身由 C1 用例钉住。
async function nodeBeat(w) {
  let result = null;
  for (let step = 0; step < hostedEntry.HOSTED_TICK_MAX_STEPS; step++) {
    const before = w.log.length;
    result = await nodeTick(w);
    const actions = w.log.slice(before);
    const advanced = actions.some(action => hostedEntry.HOSTED_TICK_PROGRESS_ACTIONS.includes(action)) || result.stage8 === 'SETTLED';
    if (!advanced || hostedEntry.hostedTickFailure(result) !== null) break;
  }
  return result;
}

// The hosted entry: its transport over the Clued RPC (one action of clued_work_verify_v1), then one tick.
async function hostedTick(w, rpcCalls, { strictLog = true, source = SOURCE, landing = w.landing, github = w.github, full = false,
  layerOfPaths = () => 'code', recordFlaky = true, actions = null, event = null, log = () => {}, status = null, runUrl = null, bringUp = null,
  clock: tickClock = clock, reader = null } = {}) {
  const trainRpc = async (name, input) => {
    rpcCalls.push([name, input.action]);
    assert.equal(input.repository_id, REPOSITORY_ID);
    return w.server(input.command);
  };
  const rpc = recordFlaky ? async (name, input) => {
    if (input.action === 'ci_flaky_pending') return { status: 'ok', pending: input.sources.filter(s => !w.recordedFlaky.has(s)) };
    if (input.action === 'ci_flaky_record') {
      if (input.events.length > 0) w.effects.flaky += input.events.length;
      w.recordedFlaky.add(input.source);
      return { status: 'recorded', source: input.source };
    }
    return trainRpc(name, input);
  } : trainRpc;
  const before = w.log.length;
  const transport = await openHostedTransport({ rpc, repository: REPO, repositoryId: REPOSITORY_ID, sourceManifestSha256: source });
  if (strictLog) assert.deepEqual(w.log.splice(before), ['role_probe']);
  const args = { transport, github, landing, job: trainJob(source), layerOfPaths, comments: w.commentPort, clock: tickClock, executorAppId: EXECUTOR };
  const tick = hostedEntry.hostedBeat ?? (async params => params.transport && hostedTrainTick(params));
  // 块 V1：status（列车状态检查端口）缺省不传，拍末不对账（节点入口没有这一步，bothEntries 比的是同一拍语义）；用例按需传 w.statusPort。
  const result = await tick({ ...args, actions: actions ?? w.flakyActions, rpc, repository: REPO, log, event,
    ...(status ? { status, runUrl } : {}), ...(bringUp ? { bringUp } : {}), ...(reader ? { reader } : {}) });
  return full ? result : { stage10: result.stage10, stage8: result.stage8 };
}

export { ROOT, REPO, REPOSITORY_ID, APP, ACTIONS, MAIN_RS, FF_RS, EXECUTOR, NOW, SOURCE, POLICY, TENANT, PROJECT, NODE, QUALIFICATION, SCOPE, iso, sha, flakyZip, T, G0, MEMBERS, ACTIONS_CHECKS, rulesFor, BOARDING_WF, lightJobs, boardingRun, world, trainJob, clock, nodeTick, hostedTick, nodeBeat };
