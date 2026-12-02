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
import test from 'node:test';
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
import { TRAIN_REQUIRED_RUN_FIELDS, trainBatchKey, trainEffectKey } from '../src/merge-train-v2-contract.mjs';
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
const BOARDING_WF = '.github/workflows/clued-boarding.yml', SCAFFOLD_WF = '.github/workflows/hosted-required.yml';
const lightJobs = (prefix = '', verdicts = {}) => ['gitleaks', 'trivy', 'contract-placement'].map(name => ({ name: prefix + name,
  status: verdicts[name] === 'pending' ? 'in_progress' : 'completed', conclusion: verdicts[name] === 'pending' ? null : verdicts[name] ?? 'success' }));
const boardingRun = (verdicts, runNumber = 1) => ({ path: BOARDING_WF, event: 'pull_request', runNumber, jobs: lightJobs('', verdicts) });
function world({ app = APP, members = MEMBERS, serverSource = SOURCE, paths = {}, behind = [], mainFiles = {}, headFiles = {}, parallel = false, fresh = false, refuseUpdateRefs = false,
  memberBaseSha = null, hiddenBypass = null, held: heldPrs = [], staleMerge = false, adoptRefused = false, extendRefused = false,
  // 本例（12-02 #1469）真实形状的一角：重跑失败作业那一次（attempt 2）被取消，作业没跑起来、无可观察的作业记录，
  // required_run_recovery 那行因此永远到不了 settled（observeRequiredRuns 只在作业齐了才 observe）。
  retryCancelled = false,
  // retryQueued：重跑失败作业那一次（attempt 2）刚发出、还在排队，新作业尚未出现在 S 的检查里（旧的失败检查原样留着）。
  retryQueued = false } = {}) {
  const RULES = rulesFor(app);
  const boarding = new Map(members.map(m => [m.headSha, { runs: [boardingRun()], checks: [{ id: 90 + m.pr, name: 'kooyumi-admission-verified',
    head_sha: m.headSha, app: { id: EXECUTOR }, status: 'completed', conclusion: 'success' }] }]));
  const drafts = new Set(), comments = new Map(), threads = new Map(), queued = [...members];
  // 辛① fresh：真实起点——main = T，暂存与代次引用都不存在（全零 = 引用不存在）。
  const refs = fresh ? { main: T, staging: ABSENT_OID, generation: ABSENT_OID } : { main: T, staging: sha('old staging'), generation: G0 };
  const commits = new Map([[T, { sha: T, tree: sha('tree T'), parents: [sha('root')] }]]);
  const merge = (base, head) => {
    const s = sha('merge ' + base + ' ' + head);
    commits.set(s, { sha: s, tree: sha('tree ' + s), parents: [base, head] });
    return s;
  };
  const effects = { batches: [], staging: [], main: [], bisects: 0, returned: [], cleanups: [], flaky: 0, reruns: 0, kicked: [] };
  const stagedMembers = [], extended = [];
  // C2-c 用：每次 batch_cleanup 的完整入参（新加的记录，既有字段不动）。
  const cleanupPayloads = [];
  const recordedFlaky = new Set();
  const log = [];
  const checks = new Map(), runOf = new Map(), temporary = new Map(), runAttempts = new Map();
  let nextCheck = 500, nextRun = 0, markers = 0, writes = 0;
  let queuedJobs = 0;
  let flakyReady = false;

  // GitHub Actions starts the required runs on clued-train/staging: the four project checks start in progress, one Actions run per
  // platform. Nothing of the seal's App is on S (nobody ever publishes the seal).
  function startRuns(testSha) {
    nextRun++;
    const runIds = { linux: 1000 + nextRun, windows: 2000 + nextRun };
    runAttempts.set(runIds.linux, 1);
    runAttempts.set(runIds.windows, 1);
    const list = [...ACTIONS_CHECKS.map(([name, platform]) => {
        const check = { id: ++nextCheck, name, head_sha: testSha, app: { id: ACTIONS }, status: 'in_progress', conclusion: null, platform };
        runOf.set(check.id, runIds[platform]);
        return check;
      })];
    checks.set(testSha, list);
    return runIds;
  }
  function finish(testSha, verdict) {
    for (const check of checks.get(testSha).filter(c => c.app.id === ACTIONS)) {
      const red = verdict === 'red' && check.name === 'ci-suites';
      Object.assign(check, { status: 'completed', conclusion: red ? 'failure' : 'success', completed_at: iso(NOW - 6 * 60_000),
        steps: red ? [{ name: 'Confirm merge train test failure', status: 'completed', conclusion: 'success' }] : [] });
    }
  }
  // As GitHub: an open PR's base.sha follows main's tip (the same tip its test merge is computed on).
  const pullOf = pr => {
    const member = members.find(m => m.pr === pr);
    return { number: pr, state: 'open', draft: drafts.has(pr), merged: false, mergeable: true, merge_commit_sha: merge(staleMerge ? sha('older main') : refs.main, member.headSha),
      head: { sha: member.headSha, repo: { full_name: REPO } }, base: { sha: memberBaseSha ?? refs.main, ref: 'main', repo: { full_name: REPO } } };
  };
  // A file's blob at a commit: main T has the files others changed (mainFiles), a head the files its PR changed (headFiles[pr]), a merge
  // the three-way result against the original (both changed it differently: a third blob, as git's merge of two edits).
  const original = file => 'orig:' + file;
  const blobAt = (ref, file) => {
    if (ref === T) return mainFiles[file] ?? original(file);
    const member = members.find(m => m.headSha === ref);
    if (member) return headFiles[member.pr]?.[file] ?? original(file);
    const commit = commits.get(ref);
    if (!commit || commit.parents.length !== 2) return original(file);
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
    async readGitCommit(s) { const c = commits.get(s); if (!c) throw Object.assign(new Error('404'), { code: 'github_http_404' }); return structuredClone(c); },
    readChecks: async s => ({ complete: true, checks: structuredClone([...checks.get(s) ?? [], ...boarding.get(s)?.checks ?? []]).map(({ platform, ...c }) => c) }),
    async readTrainStagingRun({ testSha, workflow }) {
      const platform = Object.keys(TRAIN_STAGING_WORKFLOWS).find(p => TRAIN_STAGING_WORKFLOWS[p] === workflow);
      return runOf.get(checks.get(testSha).find(c => c.platform === platform).id);
    },
    async readTrainRun({ runId, attempt, testSha }) {
      assert.equal(runAttempts.get(runId), attempt, `run ${runId} attempt`);
      return { actorId: 337003645, triggeringActorId: attempt >= 2 ? 41898282 : 337003645,
        status: retryQueued && attempt >= 2 ? 'queued' : 'completed', runAttempt: attempt,
        // 重跑那次被取消：attempt 2 上没有任何作业记录可观察（GitHub 记为 cancelled, unrun）。
        jobs: (retryCancelled || retryQueued) && attempt >= 2 ? [] : checks.get(testSha).filter(c => runOf.get(c.id) === runId)
          .map(c => ({ name: c.name, checkRunId: c.id, status: c.status, conclusion: c.conclusion, steps: c.steps ?? [] })) };
    },
    // As GitHub's "re-run failed jobs": the run's failed jobs start again (in progress until the next finish of their S).
    // retryCancelled：那一次重跑随即被取消，失败作业的检查停在 completed/cancelled，不再在跑。
    async rerunTrainRun({ runId }) {
      runAttempts.set(runId, 2);
      effects.reruns++;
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
    readTrainRefs: async () => ({ mainSha: refs.main, stagingSha: refs.staging, generationRefOid: refs.generation }),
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
      assert.deepEqual([refs.main, refs.staging, refs.generation], [intent.baseSha, intent.stagingBeforeOid, intent.generationRefOid]);
      Object.assign(refs, { staging: intent.testSha, generation: intent.stagedRefOid });
      effects.staging.push(intent.testSha);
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
      staging: refs.staging === ABSENT_OID ? null : { target: { oid: refs.staging } } } } });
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
        if (key === 'staging') {
          refs.staging = r.afterOid;
          effects.staging.push(r.afterOid);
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
      const at = 'refs/heads/' + body.base, s = merge(tmpTips.get(at), body.head);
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
  const leaseHeld = () => ({ status: 'rejected', error_code: 'ci_head_lease_held', reason: 'ci_head_lease_held',
    batchId: state.batches[0]?.batchId ?? null });
  const batchKey = (baseSha, members) => trainBatchKey({ ...SCOPE, baseSha, members, sourceSha256: serverSource, policyVersion: POLICY });
  const make = (baseSha, members, parentBatchId = null, isPrefix = false) => ({ batchId: batchKey(baseSha, members), baseSha, members,
    parentBatchId, isPrefix, generation: 1, expiresAt: iso(Date.now() + 90_000), state: 'forming', sourceSha256: serverSource, policyVersion: POLICY });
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
        source_manifest_sha256: payload.source_manifest_sha256, atomic_landing_qualification_ref: QUALIFICATION, tenant_id: TENANT, project_id: PROJECT };
      case 'work_pending': {
        const open = state.batches;
        const openWork = open.filter(x => !isHeld(x))
          .map(x => ({ action: 'batch_acquire', batchId: x.batchId, state: x.state, member_count: x.members.length,
            parentBatchId: x.parentBatchId ?? null, isPrefix: x.isPrefix === true }));
        return { status: 'ok', policy_version: POLICY, batch_max: BATCH_MAX_LIMIT, active_batch: open.length > 0,
          active_batch_id: open[0]?.batchId ?? null, active_batch_ids: open.map(x => x.batchId),
          work: openWork, queue: open.length ? [] : queued.map((m, i) => ({ ...m, position: i + 1, sequence: members.indexOf(m) })),
          ...(heldPrs.length ? { held: heldPrs } : {}) };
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
        if (isHeld(b) && Date.parse(b.expiresAt) > Date.now()) return leaseHeld();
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
          stagingBeforeOid: payload.stagingBeforeOid } });
        return viewOf(b);
      case 'staging_send': assert.ok(sameBatch(payload)); b.stagingState = 'sent'; return viewOf(b);
      case 'staging_publish':
        assert.ok(sameBatch(payload));
        Object.assign(b, { stagingState: 'settled', state: 'waiting_checks', stagingObservation: payload.observation, requiredRuns: [], requiredRunRecovery: [] });
        return viewOf(b);
      case 'required_run_register': assert.ok(sameBatch(payload)); b.requiredRuns.push(payload.run); return { status: 'committed' };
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
          const at = queued.findIndex(m => m.pr === b.members[0].pr);
          if (at >= 0) queued.splice(at, 1);
        }
        if (['FRONT_NEEDS_MAIN_MERGE', 'OWNER_REVIEW_REQUIRED'].includes(payload.reason)) {
          const at = queued.findIndex(m => m.pr === payload.blockedMember?.pr);
          if (at >= 0) { effects.returned.push(queued[at].pr); queued.splice(at, 1); }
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
  const commentPort = { async upsertBoardingComment({ pr, body, create = true }) {
    const current = comments.get(pr);
    if (current?.body === body || !current && !create) return { changed: false };
    comments.set(pr, { body, writes: (current?.writes ?? 0) + 1 });
    const key = `${pr}|${body.split('\n')[0]}`;
    const thread = threads.get(key);
    threads.set(key, { body, writes: (thread?.writes ?? 0) + 1 });
    return { changed: true };
  } };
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
        const runs = /clued-required-tests-windows/.test(route) ? [] : [{ id: runId, run_attempt: attempt, head_sha: refs.staging,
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
  return { refs, effects, log, server, github, landing: landingPort, refUpdates, finish, commits, boarding, drafts, comments, threads, commentPort,
    queued, stagedMembers, extended, checks, cleanupPayloads,
    recordedFlaky, flakyActions,
    get writes() { return writes; },
    get queuedJobs() { return queuedJobs; }, set queuedJobs(v) { queuedJobs = v; },
    get flakyReady() { return flakyReady; }, set flakyReady(v) { flakyReady = v; },
    jobsQueued: async () => queuedJobs,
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
async function nodeTick(w) {
  const record = { config: { repository: REPO, repositoryId: REPOSITORY_ID, scope: SCOPE.contextKey, sourceManifestSha256: SOURCE,
    mergeTrainProtocolVersion: 2, mergeTrainNode: { atomicLandingQualificationRef: QUALIFICATION } } };
  const transport = protectedTrainPort(record, { nodeId: NODE, bindingGeneration: 1, scope: SCOPE, command: w.server }, () => {});
  const admission = { async evaluatePr(candidate, packet, { batchClaim }) {
    return admittedFacts(candidate, { ...batchClaim, expiresAt: iso(Date.now() + 3_600_000) }, packet,
      { observedAt: Date.now(), slotUntil: Date.now() + 600_000, batchClaim });
  } };
  const job = trainJob();
  const flat = createSharedTrainPorts({ transport, config: record.config, github: w.github, landing: w.landing, clock });
  const trainV2 = sharedTrainRuntime({ transport, batchEffects: sharedBatchEffects({ flat, landing: w.landing, github: w.github }),
    admission, github: w.github, job, live() {} });
  const stage10 = await runTrain({ job, github: w.github, native: {}, landing: w.landing, trainV2, admission, live() {}, assertLive() {}, clock,
    trainLanding: { landing: 'push', batchMax: 4, batchChain: true, unreadable: false } });
  const front = stage10.facts.openFrontBatch;
  if (stage10.facts.decision !== 'OPEN_FRONT_BATCH') return { stage10: stage10.facts.decision, stage8: null };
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
  layerOfPaths = () => 'code', recordFlaky = true, actions = null, event = null, log = () => {} } = {}) {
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
  const args = { transport, github, landing, job: trainJob(source), layerOfPaths, comments: w.commentPort, clock, executorAppId: EXECUTOR,
    jobsQueued: w.jobsQueued };
  const tick = hostedEntry.hostedBeat ?? (async params => params.transport && hostedTrainTick(params));
  const result = await tick({ ...args, actions: actions ?? w.flakyActions, rpc, repository: REPO, log, event });
  return full ? result : { stage10: result.stage10, stage8: result.stage8 };
}

test('PR-D ① probe 答 ok 但 execution_start_error 非空：openHostedTransport 拒绝且点名该原因', async () => {
  const rpc = async (name, input) => {
    assert.equal(name, HOSTED_TRAIN_RPC);
    assert.equal(input.command.action, 'role_probe');
    return { status: 'ok', protocol_version: 2, node_id: NODE, binding_generation: 1, tenant_id: TENANT, project_id: PROJECT,
      atomic_landing_qualification_ref: QUALIFICATION, execution_start_error: 'work_claim_activation_legacy_target_unmapped' };
  };
  await assert.rejects(
    openHostedTransport({ rpc, repository: REPO, repositoryId: REPOSITORY_ID, sourceManifestSha256: SOURCE }),
    error => error?.code === 'hosted_train_execution_not_started:work_claim_activation_legacy_target_unmapped');
});

test('PR-D ② probe 答 ok 且 execution_start_error 为 null：照旧打开', async () => {
  const rpc = async (name, input) => {
    assert.equal(name, HOSTED_TRAIN_RPC);
    assert.equal(input.command.action, 'role_probe');
    return { status: 'ok', protocol_version: 2, node_id: NODE, binding_generation: 1, tenant_id: TENANT, project_id: PROJECT,
      atomic_landing_qualification_ref: QUALIFICATION, execution_start_error: null };
  };
  const transport = await openHostedTransport({ rpc, repository: REPO, repositoryId: REPOSITORY_ID, sourceManifestSha256: SOURCE });
  assert.equal(typeof transport.command, 'function');
  assert.equal(transport.config.repository, REPO);
});

async function bothEntries(t, drive) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const rpcCalls = [];
  const runs = {};
  for (const [name, tick, app] of [['node', nodeBeat, APP], ['hosted', w => hostedTick(w, rpcCalls), EXECUTOR]]) {
    const w = world({ app, parallel: true });
    runs[name] = { results: await drive(w, () => tick(w)), effects: w.effects, log: w.log.slice(), refs: { ...w.refs } };
  }
  assert.ok(rpcCalls.length > 0 && rpcCalls.every(([name, action]) => name === HOSTED_TRAIN_RPC && action === HOSTED_TRAIN_ACTION), JSON.stringify(rpcCalls));
  assert.deepEqual(runs.hosted.results, runs.node.results);
  assert.deepEqual(runs.hosted.effects, runs.node.effects);
  assert.deepEqual(runs.hosted.log, runs.node.log);
  return runs.hosted;
}

test('H7 托管入口与节点入口：两个就绪成员恰组一批、推一次暂存后退出', async t => {
  const run = await bothEntries(t, async (w, tick) => [await tick()]);
  assert.deepEqual(run.results, [{ stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null }]);
  assert.deepEqual(run.effects.batches, [[41, 42]]);
  assert.equal(run.effects.staging.length, 1);
  assert.deepEqual(run.effects.main, []);
  assert.equal(run.refs.staging, run.effects.staging[0]);
});

test('H7 托管入口与节点入口：S 上必需检查全绿，main 恰更新一次', async t => {
  const run = await bothEntries(t, async (w, tick) => {
    const first = await tick();
    w.finish(w.refs.staging, 'green');
    return [first, await tick()];
  });
  // 同拍循环（块 C1）后一拍走多步：这一拍第一步落地（stage8 SETTLED，见 log 的 landing_send 与 effects.main），
  // 第二步收尾认领、无事可做，返回的是最后一步的结论（规划第 1 节第 6 条：主字段是“在等什么”，每步做了什么在 steps）。
  assert.deepEqual(run.results.map(r => [r.stage10, r.stage8]), [['TRAIN_FRONT_BATCH_RUNNING', null], ['TRAIN_FRONT_BATCH_RUNNING', null]]);
  assert.deepEqual(run.effects.batches, [[41, 42]]);
  assert.equal(run.effects.staging.length, 1);
  assert.deepEqual(run.effects.main, run.effects.staging);
  assert.equal(run.refs.main, run.effects.staging[0]);
  assert.ok(run.log.includes('landing_send'));
});

test('H7 托管入口与节点入口：S 上一项红先重试一次，仍红再发二分，main 不动', async t => {
  const run = await bothEntries(t, async (w, tick) => {
    const first = await tick();
    w.finish(w.refs.staging, 'red');
    const retry = await tick();
    w.finish(w.refs.staging, 'red');
    return [first, retry, await tick()];
  });
  assert.deepEqual(run.results.map(r => r.stage10), ['TRAIN_FRONT_BATCH_RUNNING', 'TRAIN_FRONT_BATCH_RUNNING', 'TRAIN_FRONT_BATCH_RUNNING']);
  assert.equal(run.effects.reruns, 1);
  assert.equal(run.effects.bisects, 1);
  assert.deepEqual(run.effects.batches, [[41, 42], [41], [42]]);
  assert.deepEqual(run.effects.main, []);
  assert.equal(run.refs.main, T);
  assert.ok(!run.log.includes('landing_prepare'));
});

// 己″ (PLAN-cicd-endstate-v3-20261130 §2.2) 修前必红：批级重试＋并行二分。四个场景的断言照设计原文，不另加约束。
const FOUR = Object.freeze([41, 42, 43, 44].map((pr, i) => Object.freeze({ pr, headSha: sha('head ' + pr),
  claimId: `0000000${i + 1}-2222-4333-8444-555555555555`, fence: 3, epoch: 1 })));
// 一拍 = 托管工作流的一次运行（一次 hostedTick）：读服务端到期的批，逐个裁决、推暂存、发重跑（遇到可落地的批即转去落地，
// 本拍到此为止）。拍与拍之间，GitHub 把这一拍推上去的每个 S、重跑过的每个运行都跑完（一拍可推多个 S，各自一轮运行，互不取消）；
// verdictFor(S) 给该 S 的结论，同一 S 重跑结论不变（坏成员的红是真红）。
async function driveTicks(w, tick, verdictFor, maxTicks = 24) {
  const results = [];
  for (let n = 0; n < maxTicks; n++) {
    results.push(await tick());
    for (const s of w.unfinished()) w.finish(s, verdictFor(s, w));
  }
  return results;
}

// 同拍循环（块 C1）后“作废改基即同拍重组”“落地后同拍组下一批”，红的裁决仍先于 base 移没移（train-maintenance.mjs:707）：
// [3,4] 那一轮的红因此多走一轮重跑，暂存 5→6 次、重跑 3→4 次（每轮都是“红先重跑一次、仍红才二分/踢出”；发出重跑后本拍即停，
// 不算推进，见 clued-train-hosted.mjs HOSTED_TICK_PROGRESS_ACTIONS）。
test('己″ ① 4 成员批、第 3 个坏：暂存 6 次、重跑 4 次、main 落地 [1,2] 与 [4]、#3 被踢出', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: FOUR, parallel: true });
  const bad = s => w.stagedMembers[w.effects.staging.indexOf(s)].includes(43) ? 'red' : 'green';
  await driveTicks(w, () => hostedTick(w, []), bad);
  assert.equal(w.effects.staging.length, 6, JSON.stringify(w.effects.staging));
  assert.equal(w.effects.reruns, 4, JSON.stringify(w.effects.reruns));
  assert.equal(w.effects.main.length, 2, JSON.stringify(w.effects.main));
  assert.deepEqual(w.effects.kicked, [43], JSON.stringify(w.effects.kicked));
  assert.equal(w.openBatchCount(), 0, JSON.stringify([w.batch, w.sibling]));
});

test('己″ ② 整批第一遍红、重试绿：全部落地、记一条 flaky、重跑 1 次、不二分', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0], MEMBERS[1]] });
  await hostedTick(w, []);
  w.finish(w.refs.staging, 'red');
  await hostedTick(w, []);
  w.finish(w.refs.staging, 'green');
  w.flakyReady = true;
  await hostedTick(w, []);
  assert.equal(w.effects.reruns, 1, '重跑 1 次');
  assert.equal(w.effects.bisects, 0, '重试绿后不应二分');
  assert.deepEqual(w.effects.main, w.effects.staging, '全部落地');
  assert.equal(w.effects.flaky, 1, '记一条 flaky');
});

test('己″ ③ 两半都绿：前半落地、后半在新 main 上重新合成再验', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: FOUR, parallel: true });
  const greens = [];
  await driveTicks(w, () => hostedTick(w, []), (s, w) => {
    if (w.stagedMembers[w.effects.staging.indexOf(s)].length === 4) return 'red';
    greens.push(s);
    return 'green';
  });
  assert.equal(greens.length >= 3, true, JSON.stringify(w.effects.staging));
  assert.equal(w.effects.main.length >= 1, true, JSON.stringify(w.effects.main));
  assert.equal(w.openBatchCount(), 0, JSON.stringify([w.batch, w.sibling]));
});

test('己″ ④ 夹具里有排队中的作业：第二半不推，直到队列空', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: FOUR, parallel: true });
  w.queuedJobs = 1;
  await hostedTick(w, []);
  assert.equal(w.effects.staging.length, 1, '整批先推');
  w.finish(w.refs.staging, 'red');
  await hostedTick(w, []);
  w.finish(w.refs.staging, 'red');
  await hostedTick(w, []);
  assert.equal(w.effects.staging.length, 2, '前半已推');
  await hostedTick(w, []);
  assert.equal(w.effects.staging.length, 2, '有排队中的作业时第二半不推');
  w.queuedJobs = 0;
  await hostedTick(w, []);
  assert.equal(w.effects.staging.length, 3, '队列空后第二半才推');
});

// 12-01 #1464：封批那一拍在推暂存前断了（托管 RPC 500），留下没有父批的 sealed 批；之后每拍经 batch_acquire 重取它，服务端给的
// isPrefix 是 false，被“第二半子批让行”的排队闸拦下，只要别处有排队作业就静默跳过，批一直推不出去。让行只对二分出来的第二半。
test('己″ ⑤ 顶层批封批后那一拍断在推暂存前：下一拍重取它，有排队中的作业也照推暂存', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  const server = w.server;
  let crash = true;
  w.server = async payload => {
    if (crash && payload.action === 'staging_prepare') { crash = false; throw new Error('hosted_train_rpc_500'); }
    return server(payload);
  };
  await hostedTick(w, [], { strictLog: false }).catch(() => {});
  assert.equal(w.batch?.state, 'sealed');
  assert.equal(w.batch?.parentBatchId ?? null, null);
  assert.equal(w.effects.staging.length, 0);
  w.queuedJobs = 1;
  t.mock.timers.tick(91_000);
  await hostedTick(w, [], { strictLog: false });
  assert.equal(w.effects.staging.length, 1, '重取的顶层批不给排队让行');
  assert.equal(w.refs.staging, w.effects.staging[0]);
});

test('己″ PR-B 前绿后红：前半落地、后半拆两半，#3 被踢出、#4 改基后落地', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: FOUR, parallel: true });
  const bad = s => w.stagedMembers[w.effects.staging.indexOf(s)].includes(43) ? 'red' : 'green';
  await driveTicks(w, () => hostedTick(w, []), bad);
  assert.equal(w.effects.main.length, 2, JSON.stringify(w.effects.main));
  assert.deepEqual(w.effects.kicked, [43], JSON.stringify(w.effects.kicked));
  assert.equal(w.openBatchCount(), 0, JSON.stringify([w.batch, w.sibling]));
});

test('己″ PR-B 前红后绿：后半落地，前半拆两半后按改基收尾', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: FOUR, parallel: true });
  const bad = s => w.stagedMembers[w.effects.staging.indexOf(s)].includes(41) ? 'red' : 'green';
  await driveTicks(w, () => hostedTick(w, []), bad);
  assert.equal(w.effects.main.length, 2, JSON.stringify(w.effects.main));
  assert.deepEqual(w.effects.kicked, [41], JSON.stringify(w.effects.kicked));
  assert.equal(w.openBatchCount(), 0, JSON.stringify([w.batch, w.sibling]));
});

test('己″ PR-B 两半都红：各自拆到单成员后踢出，main 不动', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: FOUR, parallel: true });
  await driveTicks(w, () => hostedTick(w, []), () => 'red');
  assert.equal(w.effects.main.length, 0, JSON.stringify(w.effects.main));
  assert.deepEqual(w.effects.kicked, [41, 42, 43, 44], JSON.stringify(w.effects.kicked));
  assert.equal(w.openBatchCount(), 0, JSON.stringify([w.batch, w.sibling]));
});

test('己′ ① 唯一执行者：没有节点在班、心跳全停，终版规则下已过上车门的 PR 被合成，S 绿后 main 由执行者 App 快进', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  // The world has no node: only the tick talks to the server, which answers it for its executor row (M/20261130150000: on duty with
  // no readiness, heartbeat or sealed source). main's rules name the executor App alone (seal and bypass).
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  const first = await hostedTick(w, []);
  assert.deepEqual(first, { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null });
  assert.deepEqual(w.effects.batches, [[41]]);
  assert.equal(w.effects.staging.length, 1);
  w.finish(w.refs.staging, 'green');
  const second = await hostedTick(w, []);
  // 同拍循环后这一拍第一步落地（SETTLED）、第二步收尾认领后无事可做，返回的是最后一步的结论；落地证据是下面的 effects.main。
  assert.deepEqual(second, { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null });
  assert.deepEqual(w.effects.main, w.effects.staging);
  assert.equal(w.refs.main, w.effects.staging[0]);
  assert.ok(w.log.includes('landing_send') && w.log.includes('landing_reconcile'));
});

test('己′ ② 两拍同时起：只一拍动手；另一拍读到批被持有、暂存写意图未裁决即退出，不写任何东西', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  // Two ticks started together from an idle train: the server reserves one batch; the other tick's reserve is refused and it exits.
  const together = world({ app: EXECUTOR });
  const results = await Promise.all([hostedTick(together, [], { strictLog: false }), hostedTick(together, [], { strictLog: false })]);
  assert.deepEqual(results, [{ stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null }, { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null }]);
  assert.deepEqual(together.effects.batches, [[41, 42]]);
  assert.equal(together.effects.staging.length, 1);
  assert.equal(together.log.filter(a => a === 'batch_reserve').length, 2);
  assert.equal(together.log.filter(a => a === 'staging_send').length, 1);

  // One tick stopped inside its staging write (the intent is sent, not yet settled); a second tick runs from start to end meanwhile.
  const w = world({ app: EXECUTOR });
  const stage = w.landing.stageIntent;
  let entered, release;
  const inside = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  w.landing.stageIntent = async intent => { entered(); await gate; return stage(intent); };
  const first = hostedTick(w, [], { strictLog: false });
  await inside;
  assert.equal(w.batch.stagingState, 'sent');
  const before = { log: w.log.length, batches: w.effects.batches.length, refs: { ...w.refs } };
  const merges = [];
  const merge = w.landing.mergeIntoBatchTmp;
  w.landing.mergeIntoBatchTmp = async input => { merges.push(input); return merge(input); };
  const second = await hostedTick(w, [], { strictLog: false });
  assert.deepEqual(second, { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null });
  assert.deepEqual(w.log.slice(before.log), ['role_probe', 'work_pending']);
  assert.deepEqual([w.effects.batches.length, merges.length, w.effects.staging.length], [before.batches, 0, 0]);
  assert.deepEqual(w.refs, before.refs);
  release();
  assert.deepEqual(await first, { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null });
  assert.equal(w.effects.staging.length, 1);
  assert.equal(w.refs.staging, w.effects.staging[0]);
});

// GitHub's runs of clued-train-hosted.yml as the rescue reads them: newest first, filtered by status (completed, or success, which is a
// conclusion GitHub filters by), per_page honoured. The Activity API is not served: the rescue no longer reads it.
function runsApi(history) {
  return async (url, init) => {
    assert.equal(init.headers.authorization, 'Bearer run-token');
    const u = new URL(url);
    if (u.pathname !== `/repos/${REPO}/actions/workflows/clued-train-hosted.yml/runs`) return assert.fail(`unexpected request ${url}`);
    assert.equal(u.searchParams.get('branch'), 'main');
    const status = u.searchParams.get('status');
    const list = history.filter(r => (status === 'success' ? r.conclusion === 'success' : r.status === status))
      .slice(0, Number(u.searchParams.get('per_page') ?? 30));
    return new Response(JSON.stringify({ total_count: list.length, workflow_runs: list }), { status: 200 });
  };
}

test('己′ ③ 列车自救：main 上的一拍入口抛错两次，第三拍用上次落地时 main 提交上的列车代码跑通', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { rescueRef, RESCUE_AFTER_FAILURES } = await import('../../../../scripts/ci/clued-train-rescue.mjs');
  assert.equal(RESCUE_AFTER_FAILURES, 2);
  const w = world({ app: EXECUTOR });
  const LANDED = sha('main when the train last ran'), BROKEN = sha('main with a broken train');
  // The train code of each main commit: the current main's entry throws; main as it was when the tick last passed runs the tick.
  const codeAt = new Map([[BROKEN, async () => { throw new Error('broken train'); }], [LANDED, () => hostedTick(w, [])]]);
  const history = [{ id: 9000, run_number: 100, head_branch: 'main', head_sha: LANDED, status: 'completed', conclusion: 'success' }];
  const fetchImpl = runsApi(history);
  const ticks = [];
  for (let n = 1; n <= 3; n++) {
    const runId = 9000 + n;
    let failed = false, decision = null, rescued = null;
    try { await codeAt.get(BROKEN)(); } catch { failed = true; }
    if (failed) {
      decision = await rescueRef({ fetchImpl, repository: REPO, token: 'run-token', runId, headSha: BROKEN });
      if (decision.ref) rescued = await codeAt.get(decision.ref)();
    }
    // The run's conclusion is the tick on main's: it stays red while main's train code is broken, rescued or not.
    history.unshift({ id: runId, run_number: 100 + n, head_branch: 'main', head_sha: BROKEN, status: 'completed', conclusion: failed ? 'failure' : 'success' });
    ticks.push({ decision, rescued });
  }
  assert.deepEqual(ticks.map(x => x.decision), [{ ref: null, reason: 'not_consecutive' }, { ref: null, reason: 'not_consecutive' },
    { ref: LANDED, reason: 'rescue' }]);
  assert.deepEqual(ticks.map(x => x.rescued), [null, null, { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null }]);
  assert.deepEqual(w.effects.batches, [[41, 42]]);
  assert.equal(w.effects.staging.length, 1);
  // An auxiliary step: a read that fails does nothing; no successful run, or the last successful run's head being this main, neither.
  assert.deepEqual(await rescueRef({ fetchImpl: async () => { throw new Error('offline'); }, repository: REPO, token: 'run-token', runId: 9100,
    headSha: BROKEN }), { ref: null, reason: 'read_failed' });
  const failures = history.filter(r => r.conclusion === 'failure');
  assert.deepEqual(await rescueRef({ fetchImpl: runsApi(failures), repository: REPO, token: 'run-token', runId: 9100, headSha: BROKEN }),
    { ref: null, reason: 'no_success' });
  assert.deepEqual(await rescueRef({ fetchImpl, repository: REPO, token: 'run-token', runId: 9100, headSha: LANDED }), { ref: null, reason: 'same_code' });
});

test('返修 B2 自救拍先落地无关 PR A：下一拍仍选最近一次跑绿的代码，修复列车的 PR F 随后落地', async () => {
  const { rescueRef } = await import('../../../../scripts/ci/clued-train-rescue.mjs');
  const GOOD = sha('main G: the train runs');
  // main's commits and whether the train code on each runs; the executor lands each PR by pushing main (Activity API: a push).
  const runs = new Map([[GOOD, true]]);
  let main = GOOD;
  const pushes = [];
  const land = (pr, ok) => {
    const next = sha(`main after ${pr} on ${main}`);
    pushes.unshift({ activity_type: 'push', ref: 'refs/heads/main', before: main, after: next, actor: { login: 'clued-admission[bot]', type: 'Bot' } });
    runs.set(next, ok);
    main = next;
  };
  // B breaks the train; A (unrelated) and then F (which repairs the train) wait in the queue, A first.
  land('B', false);
  const queue = ['A', 'F'];
  // A tick runs the train code at ref: broken code fails; working code lands the queue's first PR (main keeps B until F lands).
  const tickWith = ref => { if (!runs.get(ref)) return false; const pr = queue.shift(); if (pr) land(pr, pr === 'F'); return true; };
  const history = [{ id: 9000, run_number: 100, head_branch: 'main', head_sha: GOOD, status: 'completed', conclusion: 'success' }];
  const runsAndActivity = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === `/repos/${REPO}/activity`) return new Response(JSON.stringify(pushes), { status: 200 });
    return runsApi(history)(url, init);
  };
  const decisions = [];
  for (let n = 1; n <= 6; n++) {
    const head = main, runId = 9000 + n;
    const ok = tickWith(head);
    let decision = null;
    if (!ok) {
      decision = await rescueRef({ fetchImpl: runsAndActivity, repository: REPO, token: 'run-token', runId, headSha: head });
      if (decision.ref) tickWith(decision.ref);
    }
    history.unshift({ id: runId, run_number: 100 + n, head_branch: 'main', head_sha: head, status: 'completed', conclusion: ok ? 'success' : 'failure' });
    decisions.push(decision);
    if (ok) break;
  }
  // Runs 1, 2: not yet two failures in a row. Run 3: rescue with G, which lands A (main still has B). Run 4: rescue with G again,
  // not with the main before A's landing (which has B), and F lands. Run 5: main's own tick passes.
  assert.deepEqual(decisions, [{ ref: null, reason: 'not_consecutive' }, { ref: null, reason: 'not_consecutive' },
    { ref: GOOD, reason: 'rescue' }, { ref: GOOD, reason: 'rescue' }, null]);
  assert.deepEqual(queue, []);
  assert.equal(runs.get(main), true);
  assert.equal(history[0].conclusion, 'success');
});

test('返修 M1 K/ 内部端口抛 TypeError：这一拍判失败（运行红、入口非零），自救选出最近跑绿的代码并跑通', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { rescueRef } = await import('../../../../scripts/ci/clued-train-rescue.mjs');
  assert.equal(typeof hostedEntry.hostedTickFailure, 'function', 'the entry judges a tick by its conclusion');
  const failure = hostedEntry.hostedTickFailure;
  // Conclusions of a working train: nothing to do, a batch running, a batch landed, the landing waiting for S's checks.
  for (const result of [{ stage10: 'NO_FRONT', stage8: null }, { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null },
    { stage10: 'OPEN_FRONT_BATCH', stage8: 'SETTLED' }, { stage10: 'OPEN_FRONT_BATCH', stage8: 'BLOCKED', reason: 'TRAIN_LANDING_CHECKS_PENDING' }])
    assert.equal(failure(result), null, JSON.stringify(result));
  // Conclusions of a broken one.
  for (const result of [{ stage10: 'TRAIN_SOURCE_UNREADABLE', stage8: null }, { stage10: 'TRAIN_STRICT_OFF', stage8: null },
    { stage10: 'OPEN_FRONT_BATCH', stage8: 'UNCERTAIN', reason: 'x' }, { stage10: 'OPEN_FRONT_BATCH', stage8: 'BLOCKED', reason: 'TRAIN_LANDING_RULES_MISSING' }])
    assert.ok(failure(result), JSON.stringify(result));

  // Two members: the batch is composed through the landing port's temporary branch (a single member is its own merge commit).
  const w = world({ app: EXECUTOR });
  const GOOD = sha('main whose tick passed'), BROKEN = sha('main whose K/ throws');
  // The broken code: a port K/ calls while composing throws a TypeError (a programming error in the train code).
  const broken = { ...w.landing, async prepareBatchTmp() { throw new TypeError("Cannot read properties of undefined (reading 'sha')"); } };
  const history = [{ id: 9000, run_number: 100, head_branch: 'main', head_sha: GOOD, status: 'completed', conclusion: 'success' }];
  const decisions = [];
  let rescued = null;
  for (let n = 1; n <= 3; n++) {
    const result = await hostedTick(w, [], { strictLog: false, landing: broken, full: true });
    const failed = failure(result);
    assert.equal(failed, 'TRAIN_SOURCE_UNREADABLE');
    const decision = await rescueRef({ fetchImpl: runsApi(history), repository: REPO, token: 'run-token', runId: 9000 + n, headSha: BROKEN });
    if (decision.ref === GOOD) rescued = await hostedTick(w, [], { strictLog: false, full: true });
    history.unshift({ id: 9000 + n, run_number: 100 + n, head_branch: 'main', head_sha: BROKEN, status: 'completed', conclusion: failed ? 'failure' : 'success' });
    decisions.push(decision);
  }
  assert.deepEqual(decisions, [{ ref: null, reason: 'not_consecutive' }, { ref: null, reason: 'not_consecutive' }, { ref: GOOD, reason: 'rescue' }]);
  assert.equal(failure(rescued), null);
  assert.equal(rescued.stage10, 'TRAIN_FRONT_BATCH_RUNNING');
  assert.equal(w.effects.staging.length, 1);
});

test('返修 M2 坏代码 reserve 后抛错：自救拍（另一份代码）在有限拍内接过这个批，修复 PR 落地', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const SEAL = 'e'.repeat(64), BAD = 'b'.repeat(64), GOOD = 'a'.repeat(64);
  // The server keys batches by its configured source (SEAL); the broken tick and the rescue tick each run other code (BAD, GOOD).
  const w = world({ app: EXECUTOR, serverSource: SEAL });
  const broken = { ...w.landing, async prepareBatchTmp() { throw new TypeError('broken train'); } };
  const bad = await hostedTick(w, [], { strictLog: false, source: BAD, landing: broken });
  assert.deepEqual(bad, { stage10: 'TRAIN_SOURCE_UNREADABLE', stage8: null });
  assert.deepEqual(w.effects.batches, [[41, 42]]);
  const results = [];
  for (let n = 0; n < 4 && w.effects.main.length === 0; n++) {
    // The next tick may come after the broken tick's lease ran out.
    t.mock.timers.tick(91_000);
    const result = await hostedTick(w, [], { strictLog: false, source: GOOD });
    results.push(result);
    if (w.effects.staging.length && w.refs.staging === w.effects.staging.at(-1)) w.finish(w.refs.staging, 'green');
  }
  // The rescue tick takes the batch the broken code reserved (no second batch), composes and stages S, and lands it once green.
  assert.deepEqual(w.effects.batches, [[41, 42]]);
  assert.equal(w.effects.staging.length, 1);
  assert.deepEqual(w.effects.main, w.effects.staging);
  // 同拍循环后落地那拍的第一步是 SETTLED、第二步收尾后无事可做，返回最后一步的结论（落地证据是上面的 effects.main）。
  assert.deepEqual(results, [{ stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null }, { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null }]);
});

// 戊′ 上车门 (v3 §2.2, §6 卡点一): six cases, each red before 戊′.
const PROTECTED_FILE = 'scripts/ci/x.mjs';
const layerByPath = paths => (paths.some(p => p.startsWith('scripts/ci/')) ? 'protected' : 'code');

test('戊′ ① head 上 gitleaks 红、准入绿：不进批，PR 上列出“gitleaks 未通过”；过渡期认脚手架 hosted-required 的同名作业', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  // #41 passed the light checks in the scaffold workflow only (v3 §4.2: a head green there before the cutover boards as it is).
  w.boarding.get(MEMBERS[0].headSha).runs = [{ path: SCAFFOLD_WF, event: 'pull_request', runNumber: 3, jobs: lightJobs('hosted-') }];
  w.boarding.get(MEMBERS[1].headSha).runs = [boardingRun({ gitleaks: 'failure' })];
  assert.deepEqual(await hostedTick(w, []), { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null });
  assert.deepEqual(w.effects.batches, [[41]]);
  assert.equal(w.effects.staging.length, 1);
  assert.match(w.comments.get(42)?.body ?? '', /gitleaks 未通过/);
  assert.doesNotMatch(w.comments.get(42).body, /trivy|contract-placement|准入/);
  assert.equal(w.comments.has(41), false, 'a member past the gate gets no comment');
});

test('戊′ ② 同时缺两项：两项一次列全在同一条评论里，队首留在队里（E2：不退队）', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  w.boarding.get(MEMBERS[0].headSha).runs = [boardingRun({ gitleaks: 'failure', trivy: 'failure' })];
  await hostedTick(w, []);
  assert.deepEqual(w.effects.batches, []);
  assert.deepEqual(w.effects.returned, [], 'E2：不调用 returnMember');
  const { body, writes } = w.comments.get(41) ?? {};
  assert.match(body ?? '', /gitleaks 未通过/);
  assert.match(body, /trivy 未通过/);
  assert.doesNotMatch(body, /contract-placement/);
  assert.match(body, /仍在队里/);
  assert.doesNotMatch(body, /已退出队列/);
  assert.equal(writes, 1);
});

test('戊′ ③ 同名检查由别的 App 或别的工作流发出：不认', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  const head = w.boarding.get(MEMBERS[0].headSha);
  head.runs = [{ ...boardingRun(), jobs: boardingRun().jobs.filter(j => j.name !== 'gitleaks') },
    { path: '.github/workflows/impostor.yml', event: 'pull_request', runNumber: 9, jobs: [{ name: 'gitleaks', status: 'completed', conclusion: 'success' }] }];
  head.checks.push({ id: 77, name: 'gitleaks', head_sha: MEMBERS[0].headSha, app: { id: 999 }, status: 'completed', conclusion: 'success' });
  await hostedTick(w, []);
  assert.deepEqual(w.effects.batches, []);
  assert.match(w.comments.get(41)?.body ?? '', /gitleaks/);
  assert.doesNotMatch(w.comments.get(41).body, /trivy|contract-placement/);
});

test('戊′ ④ 草稿 PR 不进批，转为就绪后下一拍进批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  w.drafts.add(41);
  await hostedTick(w, []);
  assert.deepEqual(w.effects.batches, []);
  assert.match(w.comments.get(41)?.body ?? '', /草稿/);
  w.drafts.delete(41);
  await hostedTick(w, []);
  assert.deepEqual(w.effects.batches, [[41]]);
  assert.equal(w.effects.staging.length, 1);
  assert.doesNotMatch(w.comments.get(41).body, /草稿/, 'the same comment, edited in place, no longer lists the draft');
  assert.equal(w.comments.get(41).writes, 2);
});

test('戊′ ⑤ 受保护路径 PR、head 不含 main 尖端：进批（合成的 S 含 main 尖端）', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], paths: { 41: [PROTECTED_FILE] }, behind: [41],
    headFiles: { 41: { [PROTECTED_FILE]: 'blob h41' } } });
  assert.deepEqual(await hostedTick(w, [], { layerOfPaths: layerByPath }), { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null });
  assert.deepEqual(w.effects.batches, [[41]]);
  assert.deepEqual(w.effects.returned, []);
  assert.equal(w.effects.staging.length, 1);
});

test('戊′ ⑥ 同一 PR、main 上同一个受保护文件已被别人改过：合成时退回并写明是哪个文件，同批其他成员同一拍内即进批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[1], MEMBERS[0]], paths: { 41: [PROTECTED_FILE] }, behind: [41],
    headFiles: { 41: { [PROTECTED_FILE]: 'blob h41' } }, mainFiles: { [PROTECTED_FILE]: 'blob changed on main' } });
  await hostedTick(w, [], { layerOfPaths: layerByPath });
  assert.deepEqual(w.effects.cleanups, [['FRONT_NEEDS_MAIN_MERGE', 41]]);
  assert.deepEqual(w.effects.returned, [41]);
  assert.match(w.comments.get(41)?.body ?? '', new RegExp(PROTECTED_FILE.replaceAll('.', '\\.')));
  // 同拍循环（块 C1）：退回后不等下一拍，同一拍里就为留下的 #42 组出新批并推了暂存（原断言是“下一拍”才组）。
  assert.deepEqual(w.effects.batches, [[42, 41], [42]]);
  assert.equal(w.effects.staging.length, 1);
  await hostedTick(w, [], { layerOfPaths: layerByPath });
  assert.deepEqual(w.effects.batches, [[42, 41], [42]], '下一拍不再多组批');
  assert.equal(w.effects.staging.length, 1);
});

test('托管列车入口：落地设置固定为推送、链式成批，源码摘要覆盖入口与 K/', () => {
  assert.deepEqual(HOSTED_TRAIN_LANDING, { landing: 'push', batchMax: BATCH_MAX_LIMIT, batchChain: true, unreadable: false });
  const source = hostedTrainSource(ROOT);
  assert.match(source, /^[0-9a-f]{64}$/);
  assert.equal(hostedTrainSource(ROOT), source);
});

test('托管执行者身份：两个端口默认仍拒托管准入 App，只有入口显式选托管执行者时放行它且仅它', () => {
  const base = { repository: REPO, repositoryId: REPOSITORY_ID, installationId: 7, privateKeyProvider: async () => 'k', fetchImpl: async () => assert.fail('no request') };
  assert.equal(HOSTED_EXECUTOR_APP_ID, 5164952);
  for (const make of [createGitHubChecksPort, createLandingPort]) {
    assert.throws(() => make({ ...base, appId: HOSTED_EXECUTOR_APP_ID }), /invalid_(checks|landing)_configuration/);
    assert.ok(make({ ...base, appId: HOSTED_EXECUTOR_APP_ID, hostedExecutor: true }));
    assert.throws(() => make({ ...base, appId: 5365273, hostedExecutor: true }), /invalid_(checks|landing)_configuration/);
    assert.throws(() => make({ ...base, appId: APP, hostedExecutor: true }), /invalid_(checks|landing)_configuration/);
    assert.throws(() => make({ ...base, appId: HOSTED_EXECUTOR_APP_ID, hostedExecutor: 'yes' }), /invalid_(checks|landing)_configuration/);
    assert.ok(make({ ...base, appId: APP }));
  }
});

test('托管列车工作流：环境 clued-admission、检出默认分支、同组一拍不取消、触发集合、自救步骤', () => {
  const text = fs.readFileSync(path.join(ROOT, '.github/workflows/clued-train-hosted.yml'), 'utf8');
  assert.match(text, /^name: clued-train-hosted$/m);
  // Triggers: the hosted admission, the boarding gate (in the cutover, the scaffold that runs the light checks: v3 §1.3), the two
  // required-test workflows (on S), main moving, and a tick every ten minutes.
  const on = text.match(/^on:\n((?: {2}.*\n|\n)+)/m)?.[1] ?? '';
  assert.deepEqual([...on.matchAll(/^ {2}([a-z_]+):/gm)].map(m => m[1]).sort(), ['push', 'schedule', 'workflow_run']);
  assert.match(on, /^ {2}schedule:\n {4}- cron: "\*\/10 \* \* \* \*"$/m);
  assert.match(on, /^ {2}push:\n {4}branches: \[main\]$/m);
  assert.match(on, /^ {2}workflow_run:\n {4}workflows: \[([^\]]+)\]\n {4}types: \[completed\]$/m);
  const listed = on.match(/workflows: \[([^\]]+)\]/)[1].split(',').map(s => s.trim());
  assert.deepEqual(listed, [...HOSTED_TRAIN_TRIGGERS]);
  const names = fs.readdirSync(path.join(ROOT, '.github/workflows')).filter(f => f.endsWith('.yml'))
    .map(f => fs.readFileSync(path.join(ROOT, '.github/workflows', f), 'utf8').match(/^name: (.+)$/m)?.[1]);
  for (const name of listed) assert.ok(names.includes(name), `${name} is no workflow's name`);
  // 戊′: the boarding gate clued-boarding; the scaffold hosted-required stays a trigger while it runs the light checks (v3 §4.2).
  assert.deepEqual([...HOSTED_TRAIN_TRIGGERS].sort(), ['clued-boarding', 'clued-required-tests', 'clued-required-tests-windows',
    'hosted-required', 'kooyumi-work-admission']);
  assert.doesNotMatch(text, /pull_request|workflow_dispatch/);
  // One tick at a time; a running one is never cancelled.
  assert.match(text, /^concurrency:\n {2}group: clued-train-hosted\n {2}cancel-in-progress: false$/m);
  // actions: write for the tick's own GITHUB_TOKEN; the rescue step also reads this workflow's own runs with it.
  assert.match(text, /^permissions:\n {2}contents: read\n {2}actions: write$/m);
  assert.equal((text.match(/^ {10}GITHUB_TOKEN: \$\{\{ github\.token \}\}$/gm) ?? []).length, 2);
  // The environment's keys only for main; the default branch is checked out, and for the rescue main as it was at the executor's last
  // landing (a commit of main's own history), both without credentials.
  assert.match(text, /^ {4}environment: clued-admission$/m);
  assert.match(text, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
  const checkouts = [...text.matchAll(/uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n {8}with:\n((?: {10}.*\n)+)/g)].map(m => m[1]);
  assert.equal(checkouts.length, 2);
  assert.match(checkouts[0], /^ {10}ref: \$\{\{ github\.event\.repository\.default_branch \|\| 'main' \}\}$/m);
  assert.match(checkouts[1], /^ {10}ref: \$\{\{ steps\.rescue\.outputs\.ref \}\}\n {10}path: train-rescue$/m);
  for (const c of checkouts) assert.match(c, /^ {10}persist-credentials: false$/m);
  assert.equal((text.match(/actions\/checkout@/g) ?? []).length, 2);
  // The steps in order: the tick on main (its failure does not stop the job), the rescue choice only after it failed, the tick with the
  // rescue code only when one was chosen, and last the tick on main's own conclusion, so the run history counts main's failures.
  const steps = text.split(/\n {6}- /).slice(1).map(step => step.split('\n')[0]);
  assert.deepEqual(steps.slice(3), ['name: Run one tick of the hosted train', 'name: Find the train code of the last landing',
    'name: Check out the train code of the last landing', 'name: Run one tick with the train code of the last landing', 'name: The tick on main failed']);
  assert.match(text, /- name: Run one tick of the hosted train\n {8}id: tick\n {8}continue-on-error: true\n/);
  assert.match(text, /^ {8}run: node scripts\/ci\/clued-train-hosted\.mjs$/m);
  assert.match(text, /- name: Find the train code of the last landing\n {8}id: rescue\n {8}if: steps\.tick\.outcome == 'failure'\n/);
  assert.match(text, /^ {8}run: node scripts\/ci\/clued-train-rescue\.mjs$/m);
  assert.match(text, /- name: Check out the train code of the last landing\n {8}if: steps\.rescue\.outputs\.ref != ''\n/);
  assert.match(text, /- name: Run one tick with the train code of the last landing\n {8}if: steps\.rescue\.outputs\.ref != ''\n {8}working-directory: train-rescue\n/);
  assert.match(text, /^ {8}run: GITHUB_WORKSPACE="\$PWD" node scripts\/ci\/clued-train-hosted\.mjs$/m);
  assert.match(text, /- name: The tick on main failed\n {8}if: steps\.tick\.outcome == 'failure'\n {8}run: exit 1\n/);
  // Both ticks hold the same three secrets; no other step does.
  assert.equal((text.match(/secrets\.CLUED_ADMISSION_APP_KEY/g) ?? []).length, 2);
});

// 庚′ 尾段（PLAN-s6v3-geng-tail-20261201 §2、§5 G1、G2）：main() 在打开托管通道之前给 S 上跑完的运行记账；记账出任何错只多一行
// {flaky:'skipped'} 日志，一拍的结论不变。一个离线世界：执行者 App 的安装令牌、S 上一个已结束的运行（无工件）、一个答复
// ci_flaky_pending／ci_flaky_record 并对探测答 ci_train_v2_not_configured（现场一拍全红的原因）的服务端。
function tickWorld({ fault = null } = {}) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const order = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const sRun = { id: 900, run_attempt: 1, head_sha: sha('S 900'), head_branch: 'clued-train/staging', event: 'push', status: 'completed',
    path: TRAIN_STAGING_WORKFLOWS.linux };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.origin === 'https://clued.example' && u.pathname === '/rest/v1/rpc/clued_work_verify_v1') {
      const input = JSON.parse(init.body).p_input;
      const action = input.action === HOSTED_TRAIN_ACTION ? input.command.action : input.action;
      order.push(action);
      if (action === 'ci_flaky_pending') return json({ status: 'ok', pending: input.sources });
      if (action === 'ci_flaky_record') return fault === 'record' ? json({ message: 'boom' }, 500) : json({ status: 'recorded', source: input.source });
      if (action === 'role_probe') return json({ status: 'rejected', error_code: 'ci_train_v2_not_configured', reason: 'ci_train_v2_not_configured' });
    }
    if (u.origin === 'https://api.github.com') {
      const route = u.pathname;
      if (route === `/repos/${REPO}/installation`) return json({ id: 7 });
      if (route === '/app') return json({ id: EXECUTOR });
      if (route === '/app/installations/7/access_tokens') return json({ token: 'installation-token', expires_at: iso(NOW + 3_600_000),
        permissions: { checks: 'write', contents: 'read', pull_requests: 'read', actions: 'read', metadata: 'read' } });
      if (route === '/installation/repositories') return json({ total_count: 1, repositories: [{ id: REPOSITORY_ID, full_name: REPO }] });
      if (/^\/repos\/[^/]+\/[^/]+\/actions\/workflows\/[^/]+\/runs$/.test(route)) {
        order.push('list runs');
        if (fault === 'github') return json({ message: 'Server Error' }, 502);
        const runs = route.includes('windows') ? [] : [sRun];
        return json({ total_count: runs.length, workflow_runs: runs });
      }
      if (route === `/repos/${REPO}/actions/runs/900/attempts/1`) return json({ id: 900, run_attempt: 1, run_started_at: iso(NOW - 600_000) });
      if (route === `/repos/${REPO}/actions/runs/900/artifacts`) return json({ total_count: 0, artifacts: [] });
    }
    return json({ message: `unexpected ${url}` }, 500);
  };
  const env = { GITHUB_REPOSITORY: REPO, GITHUB_REPOSITORY_ID: String(REPOSITORY_ID), GITHUB_WORKSPACE: ROOT, GITHUB_RUN_ID: '123',
    GITHUB_RUN_ATTEMPT: '1', GITHUB_TOKEN: 'run-token', CLUED_ADMISSION_APP_ID: String(EXECUTOR),
    CLUED_ADMISSION_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    CLUED_CONTEXT_READ_TOKEN: 'context-token', CLUED_SUPABASE_URL: 'https://clued.example', CLUED_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture' };
  return { order, run: () => hostedEntry.main({ env, fetchImpl, clock: () => NOW }) };
}
const logLines = t => {
  const lines = [];
  t.mock.method(console, 'log', (...args) => { lines.push(args.join(' ')); });
  return () => lines.map(text => { try { return JSON.parse(text); } catch { return text; } });
};

test('G1 一拍入口：服务端拒列车（ci_train_v2_not_configured）之前先给 S 上的运行记账，一拍的结论不变', async t => {
  const logs = logLines(t), w = tickWorld();
  await assert.rejects(w.run(), /hosted_train_refused:ci_train_v2_not_configured/);
  assert.deepEqual(w.order, ['list runs', 'list runs', 'ci_flaky_pending', 'ci_flaky_record', 'role_probe']);
  assert.deepEqual(logs().filter(line => line?.flaky), [{ flaky: { pending: 1, recorded: 1, replayed: 0, skipped: 0 } }]);
});

test('G2 一拍入口：记账的 RPC 500 或 GitHub 列运行失败，只多一行 flaky skipped，一拍照常往下走', async t => {
  for (const fault of ['record', 'github']) {
    const logs = logLines(t), w = tickWorld({ fault });
    await assert.rejects(w.run(), /hosted_train_refused:ci_train_v2_not_configured/, fault);
    assert.equal(w.order.at(-1), 'role_probe', `${fault}: ${w.order.join(',')}`);
    const flaky = logs().filter(line => line?.flaky);
    assert.equal(flaky.length, 1, `${fault}: ${JSON.stringify(flaky)}`);
    assert.equal(flaky[0].flaky, 'skipped', fault);
    assert.match(flaky[0].reason, fault === 'record' ? /hosted_train_rpc_500/ : /502/, fault);
    t.mock.restoreAll();
  }
});

// PLAN-train-not-configured-20261201 §2.2, T4: in the scaffold phase main's only rules are the scaffold ruleset (27843120 as it is on
// 2026-12-01: strict, seven hosted-* pinned to GitHub Actions and kooyumi-admission-verified pinned to the executor App, nobody
// bypassing). No ruleset carries the seal, so K/ parks before it forms anything (landing.route park, missing exactly
// main_ruleset_unidentified). That is the train standing by until the Owner enables the final rules, not a broken train: the tick does
// not fail and says so in one line. Any other park (the final rules without the executor App's bypass) and a
// TRAIN_SOURCE_UNREADABLE with no landing facts stay failures. Before the fix every scaffold tick is red.
const SCAFFOLD_RS = 27843120;
const SCAFFOLD_RULES = Object.freeze([
  { type: 'deletion', rulesetId: SCAFFOLD_RS, parameters: null }, { type: 'non_fast_forward', rulesetId: SCAFFOLD_RS, parameters: null },
  { type: 'required_status_checks', rulesetId: SCAFFOLD_RS, parameters: { strict_required_status_checks_policy: true, required_status_checks: [
    ...['hosted-clued-cloud-tests', 'hosted-ci-suites', 'hosted-migration-verify', 'hosted-ci-suites-windows', 'hosted-gitleaks', 'hosted-trivy',
      'hosted-contract-placement'].map(context => ({ context, integration_id: ACTIONS })),
    { context: 'kooyumi-admission-verified', integration_id: EXECUTOR }] } },
]);

test('T4 脚手架规则集下的一拍：park 且恰缺 main_ruleset_unidentified 判待命、不失败、有待命日志；其他 park 与无 landing 的不可读照样失败', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const failure = hostedEntry.hostedTickFailure;
  const scaffold = world({ app: EXECUTOR });
  const github = { ...scaffold.github, readBranchRules: async branch => ({ complete: true, branch, rules: structuredClone(SCAFFOLD_RULES) }),
    readRuleset: async id => ({ id, currentUserCanBypass: 'never' }), readRuleBypass: async () => [] };
  const standby = await hostedTick(scaffold, [], { github, full: true });
  assert.equal(standby.stage10, 'TRAIN_SOURCE_UNREADABLE');
  assert.equal(standby.stage8, null);
  assert.deepEqual([standby.facts.landing?.route, standby.facts.landing?.missing], ['park', ['main_ruleset_unidentified']]);
  // Parked before anything is formed: the queue is read, nothing is reserved, composed or pushed.
  assert.deepEqual(scaffold.log, ['work_pending']);
  assert.deepEqual(scaffold.effects, { batches: [], staging: [], main: [], bisects: 0, returned: [], cleanups: [], flaky: 0, reruns: 0, kicked: [] });
  assert.equal(failure(standby), null, '脚手架规则集下的待命被判成失败，每一拍都红');
  // The entry's closing block says so in one line (the same structure check the workflow test above uses: the file's text).
  const entry = fs.readFileSync(path.join(ROOT, 'scripts/ci/clued-train-hosted.mjs'), 'utf8');
  assert.match(entry.slice(entry.indexOf('if (import.meta.main)')), /console\.log\(['`]clued-train-hosted: train_standby:main_ruleset_unidentified['`]\)/);

  // The final rules, the executor App not bypassing the main ruleset: parked for another reason, a failure before and after.
  const final = world({ app: EXECUTOR });
  const noBypass = { ...final.github, readRuleset: async id => ({ id, currentUserCanBypass: 'never' }), readRuleBypass: async () => [] };
  const parked = await hostedTick(final, [], { github: noBypass, full: true });
  assert.equal(parked.stage10, 'TRAIN_SOURCE_UNREADABLE');
  assert.equal(parked.facts.landing?.route, 'park');
  assert.deepEqual(parked.facts.landing.missing, ['main_app_cannot_bypass']);
  assert.equal(failure(parked), 'TRAIN_SOURCE_UNREADABLE');
  // The same reason next to another one, another route, a landing with no list, no landing at all, a later stage: all failures.
  for (const result of [
    { stage10: 'TRAIN_SOURCE_UNREADABLE', stage8: null, facts: { landing: { route: 'park', missing: ['main_ruleset_unidentified', 'train_landed_check_missing'] } } },
    { stage10: 'TRAIN_SOURCE_UNREADABLE', stage8: null, facts: { landing: { route: 'park', missing: ['rules_unreadable'] } } },
    { stage10: 'TRAIN_SOURCE_UNREADABLE', stage8: null, facts: { landing: { route: 'park', missing: [] } } },
    { stage10: 'TRAIN_SOURCE_UNREADABLE', stage8: null, facts: { landing: { route: 'park' } } },
    { stage10: 'TRAIN_SOURCE_UNREADABLE', stage8: null, facts: { landing: { route: 'push', missing: ['main_ruleset_unidentified'] } } },
    { stage10: 'TRAIN_SOURCE_UNREADABLE', stage8: null, facts: {} }, { stage10: 'TRAIN_SOURCE_UNREADABLE', stage8: null },
    { stage10: 'TRAIN_STRICT_OFF', stage8: null, facts: { landing: { route: 'park', missing: ['main_ruleset_unidentified'] } } },
  ]) assert.ok(failure(result), JSON.stringify(result));
});

// PR-A（PLAN-ji2-gaps-20261201 §5.1 修前必红）：一拍取安装令牌不再向执行者 App 申请 actions；待命时还要试铸落地令牌。
// main() 这一层的离线世界：脚手架规则集（27843120）下本应待命，夹具的 GitHub 对含 actions 的令牌申请答 422。
function hostedMainWorld({ mint422OnActions = false } = {}) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const tokenReply = { token: 'installation-token', expires_at: iso(NOW + 3_600_000),
    permissions: { checks: 'write', contents: 'read', pull_requests: 'read', metadata: 'read' } };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.origin === 'https://clued.example' && u.pathname === '/rest/v1/rpc/clued_work_verify_v1') {
      const input = JSON.parse(init.body).p_input;
      const action = input.action === HOSTED_TRAIN_ACTION ? input.command.action : input.action;
      if (action === 'role_probe') return json({ status: 'ok', protocol_version: 2, on_duty: true, stop_scope: 'none', node_id: NODE,
        binding_generation: 1, source_manifest_sha256: input.command.source_manifest_sha256, atomic_landing_qualification_ref: QUALIFICATION,
        tenant_id: TENANT, project_id: PROJECT });
      if (action === 'work_pending') return json({ status: 'ok', policy_version: POLICY, batch_max: 3, active_batch: false, work: [], queue: [] });
      return json({ message: `unexpected rpc ${action}` }, 500);
    }
    if (u.origin === 'https://api.github.com') {
      const route = u.pathname;
      if (route === `/repos/${REPO}/installation`) return json({ id: 7 });
      if (route === '/app') return json({ id: EXECUTOR });
      if (route === '/app/installations/7') return json({ id: 7, permissions: { checks: 'write', contents: 'read', pull_requests: 'read', metadata: 'read' } });
      if (route === '/app/installations/7/access_tokens') {
        const body = JSON.parse(init.body);
        if (mint422OnActions && body?.permissions?.actions) return json({ message: 'unprocessable' }, 422);
        if (body?.permissions?.contents === 'write') return json({ token: 'installation-token', expires_at: iso(NOW + 3_600_000),
          permissions: { contents: 'write', workflows: 'write', metadata: 'read' },
          repositories: [{ id: REPOSITORY_ID, full_name: REPO }] }, 201);
        return json(tokenReply);
      }
      if (route === '/installation/repositories') return json({ total_count: 1, repositories: [{ id: REPOSITORY_ID, full_name: REPO }] });
      if (/^\/repos\/[^/]+\/[^/]+\/actions\/workflows\/[^/]+\/runs$/.test(route)) return json({ total_count: 0, workflow_runs: [] });
      if (route === `/repos/${REPO}/rules/branches/main`) return json(SCAFFOLD_RULES.map(({ rulesetId, ...rule }) => ({ ...rule, ruleset_id: rulesetId })));
      if (route === `/repos/${REPO}/rulesets/${SCAFFOLD_RS}`) return json({ id: SCAFFOLD_RS, current_user_can_bypass: 'never' });
    }
    return json({ message: `unexpected ${url}` }, 500);
  };
  const env = { GITHUB_REPOSITORY: REPO, GITHUB_REPOSITORY_ID: String(REPOSITORY_ID), GITHUB_WORKSPACE: ROOT, GITHUB_RUN_ID: '123',
    GITHUB_RUN_ATTEMPT: '1', GITHUB_TOKEN: 'run-token', CLUED_ADMISSION_APP_ID: String(EXECUTOR),
    CLUED_ADMISSION_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }), CLUED_CONTEXT_READ_TOKEN: 'context-token',
    CLUED_SUPABASE_URL: 'https://clued.example', CLUED_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture' };
  return { run: () => hostedEntry.main({ env, fetchImpl, clock: () => NOW }) };
}

test('PR-A ① 取安装令牌不再申请 actions：含 actions 的申请 422 修前红，修后脚手架规则集下待命不失败', async () => {
  const failure = hostedEntry.hostedTickFailure;
  const result = await hostedMainWorld({ mint422OnActions: true }).run();
  assert.equal(failure(result), null, '含 actions 的令牌申请 422 不该再发生；一拍应在脚手架规则集下待命');
  assert.equal(result.stage10, 'TRAIN_SOURCE_UNREADABLE');
  assert.deepEqual([result.facts?.landing?.route, result.facts?.landing?.missing], ['park', ['main_ruleset_unidentified']]);
});

test('PR-A ② 待命时试铸落地令牌：铸不出则这一拍失败且原因点名缺失权限', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const failure = hostedEntry.hostedTickFailure;
  const scaffold = world({ app: EXECUTOR });
  const github = { ...scaffold.github, readBranchRules: async branch => ({ complete: true, branch, rules: structuredClone(SCAFFOLD_RULES) }),
    readRuleset: async id => ({ id, currentUserCanBypass: 'never' }), readRuleBypass: async () => [] };
  const landing = { ...scaffold.landing, probe: async () => { throw Object.assign(new Error('installation_permission_missing:contents,workflows'),
    { code: 'installation_permission_missing:contents,workflows' }); } };
  const result = await hostedTick(scaffold, [], { github, landing, full: true });
  assert.equal(failure(result), 'installation_permission_missing:contents,workflows');
});

test('庚″ 列车读排队作业走工作流令牌的 actionsPort：路由不重复 repos/<仓库> 前缀，读得出数（12-01 每拍让行卡死）', async () => {
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    const ok = /^https:\/\/api\.github\.com\/repos\/o\/r\/actions\/runs(\?|\/)/.test(url);
    const body = url.includes('/jobs') ? { jobs: [{ status: 'queued' }, { status: 'in_progress' }] }
      : url.includes('status=in_progress') ? { workflow_runs: [{ id: 7, path: '.github/workflows/hosted-required.yml' },
        { id: 8, path: '.github/workflows/clued-train-hosted.yml' }] } : { workflow_runs: [] };
    return { status: ok ? 200 : 404, json: async () => body };
  };
  const actions = hostedEntry.actionsPort({ token: 't', repository: 'o/r', fetchImpl });
  assert.equal(typeof hostedEntry.trainJobsQueued, 'function');
  assert.equal(await hostedEntry.trainJobsQueued({ actions, repository: 'o/r' }), 1);
  assert.ok(urls.length === 3 && urls.every(url => !url.includes('/repos/o/r/repos/')), urls.join('\n'));
});

// 辛① (PLAN-train-generation-ref-20261202 §2.1、§4)：全新仓库起步——main = T，暂存与代次引用都不存在。首拍推暂存时用同一次
// updateRefs 原子建出两条引用，代次链从 stage 标记起头（父 = 批的 base）。修前红：暂存仍不存在，拍结论却是成功。
test('辛① 全新仓库起步：首拍原子建暂存与代次两条引用；S 绿后下一拍 main = S、代次链到 land 标记', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fresh: true });
  const first = await hostedTick(w, []);
  assert.deepEqual(first, { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null });
  // 第一拍后：暂存 = S；代次 = stage 标记，其父 = T（标记沿用 marker() 规则：消息 clued-train/2 stage <effectId>、日期 1970-01-01）。
  const S = w.refs.staging;
  assert.notEqual(S, ABSENT_OID, '第一拍后暂存引用应已建立');
  assert.deepEqual(w.effects.staging, [S]);
  const stageMarker = w.refs.generation;
  assert.notEqual(stageMarker, ABSENT_OID, '第一拍后代次引用应已建立');
  const stageCommit = w.commits.get(stageMarker);
  assert.deepEqual(stageCommit.parents, [T]);
  assert.match(stageCommit.message, /^clued-train\/2 stage [0-9a-f]{64}$/);
  assert.equal(stageCommit.author.date, '1970-01-01T00:00:00Z');
  // updateRefs 恰好一次、恰两条、原值都是全零（= 两条引用都必须不存在）。
  assert.equal(w.refUpdates.length, 1, JSON.stringify(w.refUpdates));
  assert.equal(w.refUpdates[0].length, 2);
  assert.ok(w.refUpdates[0].every(u => u.beforeOid === ABSENT_OID), JSON.stringify(w.refUpdates[0]));
  assert.deepEqual(w.refUpdates[0].map(u => u.name).sort(),
    ['refs/heads/clued-train/generation', 'refs/heads/clued-train/staging']);
  // S 绿后的下一拍：main = S；代次 = land 标记，其父 = stage 标记。
  w.finish(S, 'green');
  const second = await hostedTick(w, []);
  // 同拍循环（块 C1）：这一拍第一步落地（SETTLED）、第二步收尾认领后无事可做，返回最后一步的结论；main = S 是下面的证据。
  assert.deepEqual(second, { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null });
  assert.equal(w.refs.main, S);
  const landMarker = w.refs.generation;
  assert.notEqual(landMarker, stageMarker);
  assert.deepEqual(w.commits.get(landMarker).parents, [stageMarker]);
  assert.match(w.commits.get(landMarker).message, /^clued-train\/2 land [0-9a-f]{64}$/);
});

// 辛④ (PLAN-train-generation-ref-20261202 §3 F、§5)：updateRefs 被 GitHub 拒绝（发出后读回未生效）不再无声：这一拍抛
// TRAIN_STAGING_UNCONFIRMED:<GitHub 首条错误类型>，由 runSharedTrain 的 catch（train-maintenance.mjs:382-388）记进
// facts.reason，hostedTickFailure 判这一拍失败；引用未动。修前红：settleStage 什么也不做，拍结论 TRAIN_FRONT_BATCH_RUNNING。
test('辛④ updateRefs 被拒：这一拍失败且 reason 以 TRAIN_STAGING_UNCONFIRMED 开头，引用未动', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fresh: true, refuseUpdateRefs: true });
  const result = await hostedTick(w, [], { full: true });
  assert.notEqual(hostedEntry.hostedTickFailure(result), null, '这一拍应当失败');
  assert.match(String(result.reason), /^TRAIN_STAGING_UNCONFIRMED/);
  assert.equal(w.refs.staging, ABSENT_OID, '暂存引用未动');
  assert.equal(w.refs.generation, ABSENT_OID, '代次引用未动');
});

// 辛④′ (返修独审 F)：推暂存失败只红一拍是不够的——下一拍起批的 stagingState 已是 sent（或服务端转成 unknown），
// settleStage 的外层 if 要求 'reserved'，什么都不抛、这一拍判绿，批永远卡住。读回仍证明没生效（main、代次、暂存
// 三处都还是原值）时，每一拍都要抛 TRAIN_STAGING_UNCONFIRMED:not_applied。修前红：第二拍 hostedTickFailure 为
// null，结论是 TRAIN_FRONT_BATCH_RUNNING。
test('辛④′ updateRefs 被拒后每拍都失败：三拍 hostedTickFailure 都非空，第二、三拍 reason 以 TRAIN_STAGING_UNCONFIRMED 开头', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fresh: true, refuseUpdateRefs: true });
  const results = [];
  for (let i = 0; i < 3; i++) results.push(await hostedTick(w, [], { full: true }));
  for (const result of results) assert.notEqual(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result));
  for (const result of results.slice(1)) assert.match(String(result.reason), /^TRAIN_STAGING_UNCONFIRMED/);
  assert.equal(w.refs.staging, ABSENT_OID, '暂存引用未动');
  assert.equal(w.refs.generation, ABSENT_OID, '代次引用未动');
});

// 辛⑤ (PLAN-train-generation-ref-20261202 §3 E、§3.1 E)：单成员批推过 S 后被清理（如 60 分钟未出结论）、同一头重新成批：
// S 已在暂存上，stageBatch 不再因此返回，照常 prepare（stagingBeforeOid 记为 S），send 时端口只发代次那一条更新。
// 断言照设计原文：新批进入 waiting_checks；updateRefs 只含代次一条。修前红：新批永远停在 sealed。
test('辛⑤ 推过 S 后被清理、同一头重新成批：只推进代次，新批进入 waiting_checks', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fresh: true });
  await hostedTick(w, []);
  const S = w.refs.staging;
  assert.equal(w.batch?.state, 'waiting_checks');
  // 被清理（60 分钟未出结论那条路的 TRAIN_CHECK_UNDETERMINED；夹具没有 checksStartedAt，直接以同一原因清批）。
  const b = w.batch;
  await w.server({ action: 'batch_cleanup', reason: 'TRAIN_CHECK_UNDETERMINED', observedBaseSha: T,
    batchId: b.batchId, generation: b.generation, scope: SCOPE.contextKey, protocol_version: 2 });
  await hostedTick(w, []);
  assert.equal(w.refs.staging, S, '暂存不动');
  assert.equal(w.batch?.state, 'waiting_checks', '新批进入 waiting_checks');
  assert.equal(w.refUpdates.length, 2, JSON.stringify(w.refUpdates));
  assert.deepEqual(w.refUpdates[1].map(u => u.name), ['refs/heads/clued-train/generation'], 'updateRefs 只含代次一条');
});

// 辛⑥ (PLAN-train-generation-ref-20261202 §2.2、§4)：落地准备时读到代次引用不存在：在向服务端写任何东西之前抛
// TRAIN_GENERATION_ABSENT_AT_LANDING，不留带全零代次的半截落地意图（服务端没收到 landing_prepare）。
test('辛⑥ 落地准备时代次引用不存在：TRAIN_GENERATION_ABSENT_AT_LANDING，服务端没收到 landing_prepare', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fresh: true });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.refs.generation = ABSENT_OID; // 引用被删
  w.finish(S, 'green');
  const result = await hostedTick(w, [], { full: true });
  assert.equal(result.reason, 'TRAIN_GENERATION_ABSENT_AT_LANDING');
  assert.ok(!w.log.includes('landing_prepare'), '服务端没收到 landing_prepare');
  assert.equal(w.refs.main, T, 'main 未动');
});

// 辛②：成员 PR 的 base.sha 是在旧 main 上开 PR 时留下的旧提交（base.sha 只在 PR 头更新时才刷新），批的合成链已逐步核到 base。
// 断言照设计原文：能落地、main 前进到 S、结论不是 BLOCKED:TRAIN_BATCH_CHANGED。修前红：误判 TRAIN_BATCH_CHANGED。
test('辛② 成员 PR 的 base.sha 是旧提交：照常落地，main 前进到 S，不是 BLOCKED:TRAIN_BATCH_CHANGED', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], memberBaseSha: sha('an older main') });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.finish(S, 'green');
  const result = await hostedTick(w, [], { full: true });
  assert.notEqual(hostedEntry.hostedTickFailure(result), 'BLOCKED:TRAIN_BATCH_CHANGED', JSON.stringify(result));
  // 同拍循环（块 C1）：落地在这一拍第一步（SETTLED），返回值是最后一步的结论；main 前进到 S 是下面的证据。
  assert.equal(result.steps[0].stage8, 'SETTLED', JSON.stringify(result.steps));
  assert.deepEqual([result.stage10, result.stage8], ['TRAIN_FRONT_BATCH_RUNNING', null]);
  assert.equal(w.refs.main, S, 'main 前进到 S');
});

// 辛③：GitHub 只给能编辑规则集的调用者返回 bypass 名单，名单拿不到时回答 current_user_can_bypass。③a 名单隐藏但
// guard 为 'never'、其余为 'always'（只有执行者 App 能绕过、永远不绕过）：照常落地。
// 修前红：missing 里含 ruleset_bypass_unreadable（真实端口则 fail('invalid_ruleset_reply')）。
test('辛③a bypass 名单隐藏（guard never、其余 always）：照常落地', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], hiddenBypass: { guard: 'never', other: 'always' } });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.finish(S, 'green');
  const result = await hostedTick(w, [], { full: true });
  // 同拍循环（块 C1）：落地在这一拍第一步（SETTLED），返回值是最后一步的结论。
  assert.equal(result.steps[0].stage8, 'SETTLED', JSON.stringify(result.steps));
  assert.deepEqual([result.stage10, result.stage8], ['TRAIN_FRONT_BATCH_RUNNING', null], JSON.stringify(result.missing ?? null));
  assert.equal(w.refs.main, S, 'main 前进到 S');
});

// 辛③b 名单隐藏但 guard 为 'always'（有人能绕过快进保护）：BLOCKED:TRAIN_LANDING_RULES_MISSING，missing 点名
// independent_ruleset_bypassed:<guard 规则集>。
test('辛③b bypass 名单隐藏（guard always）：BLOCKED:TRAIN_LANDING_RULES_MISSING，missing 含 independent_ruleset_bypassed', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], hiddenBypass: { guard: 'always', other: 'always' } });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.finish(S, 'green');
  const result = await hostedTick(w, [], { full: true });
  assert.equal(hostedEntry.hostedTickFailure(result), 'BLOCKED:TRAIN_LANDING_RULES_MISSING', JSON.stringify(result));
  assert.ok(result.missing.includes(`independent_ruleset_bypassed:${FF_RS}`), JSON.stringify(result.missing));
  assert.equal(w.refs.main, T, 'main 未动');
});

// C6（PLAN-train-queue-chain-20261202 §5 C6）：定时拍补入队——准入检查因 train_not_queued 而红的开着的 PR，由定时拍重跑它的准入
// 运行（同一 head，最多 3 次）；reverify 已停用，没有别的重试来源。补入队是辅助：任何一步出错只写一行日志，绝不抛。
// 修前红：hostedRequeue 不存在（TypeError: hostedEntry.hostedRequeue is not a function）。
const requeueActions = ({ attempt = 1, summary = 'train_not_queued:executor_missing', conclusion = 'failure', draft = false,
  failGet = false } = {}) => {
  const HEAD = sha('requeue head');
  const posts = [];
  const actions = {
    async getJson(route) {
      if (failGet) throw new Error('boom');
      if (route === '/pulls?state=open&per_page=100') return [{ number: 7, draft, head: { sha: HEAD } }];
      if (route === `/commits/${HEAD}/check-runs?check_name=kooyumi-admission-verified&per_page=100`)
        return { check_runs: [{ id: 91, app: { id: EXECUTOR }, conclusion, output: { summary } }] };
      if (route === `/actions/workflows/clued-work-admission.yml/runs?head_sha=${HEAD}&per_page=1`)
        return { workflow_runs: [{ id: 555, status: 'completed', run_attempt: attempt }] };
      return assert.fail(`unexpected route ${route}`);
    },
    async post(route) { posts.push(route); return {}; },
  };
  return { actions, posts };
};

test('C6 定时拍补入队：run_attempt=1 对该准入运行发一次 rerun；run_attempt=3 或摘要不含 train_not_queued 不发', async () => {
  const one = requeueActions({ attempt: 1 });
  await hostedEntry.hostedRequeue({ actions: one.actions, log: () => {} });
  assert.deepEqual(one.posts, ['/actions/runs/555/rerun']);
  const three = requeueActions({ attempt: 3 });
  await hostedEntry.hostedRequeue({ actions: three.actions, log: () => {} });
  assert.deepEqual(three.posts, []);
  const quiet = requeueActions({ summary: 'admitted' });
  await hostedEntry.hostedRequeue({ actions: quiet.actions, log: () => {} });
  assert.deepEqual(quiet.posts, []);
  const broken = requeueActions({ failGet: true });
  await hostedEntry.hostedRequeue({ actions: broken.actions, log: () => {} });
  assert.deepEqual(broken.posts, []);
});

test('C6/T1 补入队每一拍都执行：入口不再用 GITHUB_EVENT_NAME 判断（修前：只在 schedule 的定时拍上调用）', () => {
  const entry = fs.readFileSync(path.join(ROOT, 'scripts/ci/clued-train-hosted.mjs'), 'utf8');
  assert.doesNotMatch(entry, /GITHUB_EVENT_NAME === 'schedule'[^;]*hostedRequeue/);
  assert.match(entry, /await hostedRequeue\(\{ actions, log \}\)/);
});

// S8 第 3 条（PLAN-train-queue-chain-20261202 §5 S8#3）：work_pending 的 held 放进 facts，并对每个 held 的 PR 调一次 note，
// 正文写明“认领将在 <北京时间> 到硬期限”。修前红：facts 里没有 held（assert.deepEqual 实得 undefined），PR 上也没有留言。
test('S8 held 写进 facts 并在 PR 上留言：认领将在北京时间到硬期限，列车不开批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const head = sha('held head');
  const w = world({ held: [{ pr: 7, headSha: head, hardDeadlineAt: '2026-12-02T15:06:44Z' }] });
  const result = await hostedTick(w, [], { full: true });
  assert.deepEqual(result.facts.held, [{ pr: 7, headSha: head, hardDeadlineAt: '2026-12-02T15:06:44Z' }]);
  const comment = w.comments.get(7);
  assert.ok(comment, 'PR 7 上有留言');
  assert.match(comment.body, /到硬期限/);
  assert.match(comment.body, /2026-12-02 23:06/);
  assert.equal(comment.writes, 1, '对该 PR 只留言一次');
});

// C2 (T9)：单成员批也自己合成 S：PR 的 merge_commit_sha 第一父是旧基线时，S 的第一父仍是批的 baseSha。修前红：停在 forming。
test('C2 单成员批自己合成 S：merge_commit_sha 的第一父是旧基线，一拍后批已封，S 的第一父是批的 baseSha', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], staleMerge: true });
  await hostedTick(w, []);
  assert.notEqual(w.batch?.state, 'forming', '批不停在 forming');
  assert.equal(w.batch?.steps?.length, 1);
  assert.equal(w.batch.steps[0].firstParent, w.batch.baseSha);
  assert.equal(w.commits.get(w.batch.testSha).parents[0], w.batch.baseSha);
});

// C3 (T11)：批在 landed，claim_adopt 答 rejected：这一拍判红且原因含 TRAIN_BATCH_STALLED；自救拍得同一原因、不产生别的写。
test('C3 claim_adopt 被拒：该拍 hostedTickFailure 非空且含 TRAIN_BATCH_STALLED；再跑一拍同因、无新增写', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], adoptRefused: true });
  await hostedTick(w, []);
  w.finish(w.refs.staging, 'green');
  let result = await hostedTick(w, [], { full: true });
  for (let i = 0; i < 3 && hostedEntry.hostedTickFailure(result) === null; i++) result = await hostedTick(w, [], { full: true });
  assert.notEqual(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result));
  assert.match(JSON.stringify(result), /TRAIN_BATCH_STALLED/);
  // 设计原文“world 记的写命令数不变”：用 world 的写命令计数断言，自救拍不产生任何生效的写。
  const before = w.writes;
  const rescue = await hostedTick(w, [], { full: true });
  assert.notEqual(hostedEntry.hostedTickFailure(rescue), null);
  assert.match(JSON.stringify(rescue), /TRAIN_BATCH_STALLED/);
  assert.equal(w.writes, before, 'world 记的写命令数不变（自救拍不产生别的写）');
});

// C3 (T18)：sealed 批的步骤提交被换成树不同的提交（链不符）：发 batch_cleanup TRAIN_CHAIN_MISMATCH，成员留队并重新成批。修前红：无声 false。
test('C3 链不符：发 batch_cleanup TRAIN_CHAIN_MISMATCH，成员仍在队里并重新成批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, []);
  const first = w.batch;
  Object.assign(first, { state: 'sealed', stagingState: undefined });
  w.commits.set(first.steps[0].sha, { ...w.commits.get(first.steps[0].sha), tree: sha('another tree') });
  await hostedTick(w, []);
  assert.deepEqual(w.effects.cleanups, [['TRAIN_CHAIN_MISMATCH', null]]);
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr]);
  await hostedTick(w, []);
  assert.equal(w.effects.batches.length, 2, '重新成批');
  assert.ok(w.batch, '新批在');
});

// C5 (T13)：60 分钟后四项里仍有一项在跑：不判“未定”、不发 batch_cleanup；都没有运行：照旧作废。
test('C5 等检查超过 60 分钟：仍有一项运行在跑不作废，没有任何运行才发 TRAIN_CHECK_UNDETERMINED', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 61 * 60_000);
  const list = w.checks.get(S).filter(c => c.app.id === ACTIONS);
  assert.ok(list.length >= 2, 'four required checks');
  for (const check of list.slice(1)) Object.assign(check, { status: 'completed', conclusion: 'success' });
  await hostedTick(w, []);
  assert.deepEqual(w.effects.cleanups, [], '还在跑：不作废');
  assert.equal(w.batch?.state, 'waiting_checks');
  w.checks.set(S, []);
  await hostedTick(w, []);
  assert.deepEqual(w.effects.cleanups, [['TRAIN_CHECK_UNDETERMINED', null]], '没有任何运行：作废');
});

// B1（块 B，PLAN-train-v3-converged-20261202 §1.3）：一项必需检查 completed/cancelled、其余 success、运行都已结束而没有结论：
// 不等满 60 分钟，当拍只重跑该项一次（GitHub 的 rerun-failed-jobs 也重跑 cancelled 的作业）。修前红：只把 pending 放着等 60 分钟，
// reruns 为 0。
test('B1 未定只重跑该项一次：一项 completed/cancelled、其余 success、只过 5 分钟 → 重跑一次，不作废', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 5 * 60_000);
  for (const check of w.checks.get(S)) Object.assign(check, { status: 'completed',
    conclusion: check.name === 'migration-verify' ? 'cancelled' : 'success', completed_at: iso(NOW - 30 * 60_000) });
  await hostedTick(w, []);
  assert.equal(w.effects.reruns, 1, '只重跑该项一次');
  assert.deepEqual(w.effects.cleanups, [], '不作废');
  assert.equal(w.batch?.state, 'waiting_checks', '批仍在等检查');
});

// B2（块 B，§8 块 B“再 cancelled：作废并同拍重组”）：那一次重跑也随即被取消（12-02 #1469 的形状），恢复记录到不了 settled：
// 下一拍立即作废（TRAIN_CHECK_UNDETERMINED）、成员留队，不再等满 60 分钟。修前红：不作废（cleanups 为空）。
test('B2 重跑那次也无结论：下一拍立即作废（TRAIN_CHECK_UNDETERMINED），成员留队', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], retryCancelled: true });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 5 * 60_000);
  for (const check of w.checks.get(S)) Object.assign(check, { status: 'completed',
    conclusion: check.name === 'migration-verify' ? 'cancelled' : 'success', completed_at: iso(NOW - 30 * 60_000) });
  await hostedTick(w, []);
  assert.equal(w.effects.reruns, 1, '第一拍重跑该项一次');
  assert.deepEqual(w.effects.cleanups, [], '第一拍不作废');
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  const tick = await hostedTick(w, [], { full: true });
  assert.deepEqual(w.effects.cleanups, [['TRAIN_CHECK_UNDETERMINED', null]], JSON.stringify(tick));
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr], '成员留队');
});

// B3（块 B，§1.4“删掉红后 5 分钟宽限”）：一项 failure 且终结步骤成功、注解对得上，completed_at 只过去 1 分钟：当拍就重跑一次，
// 不在 5 分钟宽限里干等。修前红：宽限内不动（reruns 为 0）。
test('B3 红没有 5 分钟宽限：终结步骤成功的 failure、completed_at 只过 1 分钟 → 当拍重跑一次', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.finish(S, 'red');
  for (const check of w.checks.get(S)) if (check.conclusion === 'failure') check.completed_at = iso(NOW - 60_000);
  await hostedTick(w, []);
  assert.equal(w.effects.reruns, 1, '当拍已发重跑');
  assert.deepEqual(w.effects.cleanups, [], '不作废、不二分');
});

// C7（任务 570c38dc；第 7 环、己″ 4：PLAN-cicd-endstate-v3-20261130 第 120、298 行）：S 上的一项必需检查停在
// completed/cancelled（运行都已结束而没有结论），没有在跑或排队的运行，checksStartedAt 已过 60 分钟 → 块 B 下第一拍先重跑
// 该项一次，重跑那次也结束而没有结论才按“未定”作废批（TRAIN_CHECK_UNDETERMINED）、成员留队。修前红：第一拍就作废。
test('C7 未定作废：一项必需检查 completed/cancelled、超 60 分钟 → 第一拍先重跑该项一次，重跑那次也无结论才作废、成员留队', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], retryCancelled: true });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 61 * 60_000);
  for (const check of w.checks.get(S)) Object.assign(check, { status: 'completed',
    conclusion: check.name === 'migration-verify' ? 'cancelled' : 'success', completed_at: iso(NOW - 30 * 60_000) });
  await hostedTick(w, []);
  assert.equal(w.effects.reruns, 1, '块 B：第一拍先重跑该项一次');
  assert.deepEqual(w.effects.cleanups, [], '第一拍不作废');
  const tick = await hostedTick(w, [], { full: true });
  assert.deepEqual(w.effects.cleanups, [['TRAIN_CHECK_UNDETERMINED', null]], JSON.stringify(tick));
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr], '成员留队');
});

// C7′ 本例真实形状（12-02 #1469）：一项红先重跑一次，那一次重跑随即被取消（迁移核对 shard 退出 75、运行被取消），
// required_run_recovery 里留下永远到不了 settled 的一行；运行都已结束而没有结论，超 60 分钟照样要按“未定”作废。
// 修前红：train-maintenance.mjs 的 `if (observed.requiredRunRecovery?.length) return false;` 挡在 60 分钟判定之前，
// 批既不作废也不判裁决（train-landing.mjs:334 同一条记录把裁决都判成 TRAIN_LANDING_CHECKS_PENDING），main 永不前进。
test('C7′ 恢复记录不到 settled：重跑被取消、运行都已结束、超 60 分钟 → TRAIN_CHECK_UNDETERMINED，成员留队', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], retryCancelled: true });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.finish(S, 'red');
  await hostedTick(w, []);
  assert.equal(w.effects.reruns, 1, '先按设计重跑一次');
  w.batch.checksStartedAt = iso(NOW - 61 * 60_000);
  assert.ok(w.batch.requiredRunRecovery?.length, '恢复记录在（到不了 settled）');
  for (const check of w.checks.get(S)) assert.equal(check.status, 'completed', check.name);
  const tick = await hostedTick(w, [], { full: true });
  assert.deepEqual(w.effects.cleanups, [['TRAIN_CHECK_UNDETERMINED', null]], JSON.stringify(tick));
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr], '成员留队');
});

// C7″（PLAN-cicd-endstate-v3-20261130 第 285 行“没有无声停住”）：运行都已结束而没有结论，但未定时钟读不出来
// （checksStartedAt 缺失），作废那一拍永远来不了 —— 这一拍既没前进也不属于等待，不许报绿。
// 修前红：hostedTickFailure 对 stage8 === null 一律返回 null（绿）。
test('C7″ 运行都已结束而没有结论、未定时钟缺失：这一拍报红（TRAIN_CHECK_UNDETERMINED_CLOCK_MISSING），不报绿', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, []);
  const S = w.refs.staging;
  assert.equal(w.batch.checksStartedAt, undefined, '夹具不写 checksStartedAt（等同服务端这一列缺失）');
  for (const check of w.checks.get(S)) Object.assign(check, { status: 'completed',
    conclusion: check.name === 'migration-verify' ? 'cancelled' : 'success', completed_at: iso(NOW - 30 * 60_000) });
  // 块 B 下“已结束无结论、原生作业对得上”的那项当拍就重跑一次（B1），这一拍有前进、不再是停住（夹具 readTrainRun 的作业记录与
  // S 的检查同源，对得上）。剩下对不上的：把那条检查的 id 换成不在 runOf 里的（等同服务端上检查与作业记录对不上），inconclusive
  // 证据为空、也没有恢复记录，无事可做；又读不出未定时钟 → 这一拍既没前进也不属于等待，必须报红。
  for (const check of w.checks.get(S)) if (check.name === 'migration-verify') check.id = 424242;
  const tick = await hostedTick(w, [], { full: true });
  assert.deepEqual(w.effects.cleanups, [], '读不出时钟就不能作废');
  assert.equal(w.effects.reruns, 0, '原生作业对不上就不重跑');
  assert.equal(hostedEntry.hostedTickFailure(tick), 'TRAIN_CHECK_UNDETERMINED_CLOCK_MISSING', JSON.stringify(tick));
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr], '成员留队');
});

// C7‴（独审 570c38dc 第 1 点）：重跑一次刚发出，新一次 attempt 还在排队、作业尚未出现在 S 的检查里（检查都 completed、
// inFlight 为 false），恢复记录停在 sent。这是“还在排队”，不是未定：超 60 分钟也不作废。
// 修前红：作废判定只看 S 上的检查，不看恢复那一次运行本身，照发 TRAIN_CHECK_UNDETERMINED。
test('C7‴ 重跑刚发出、新 attempt 还在排队：超 60 分钟不作废', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], retryQueued: true });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.finish(S, 'red');
  await hostedTick(w, []);
  assert.equal(w.effects.reruns, 1, '先按设计重跑一次');
  assert.ok(w.batch.requiredRunRecovery?.length, '恢复记录在');
  w.batch.checksStartedAt = iso(NOW - 61 * 60_000);
  for (const check of w.checks.get(S)) assert.equal(check.status, 'completed', check.name);
  const tick = await hostedTick(w, [], { full: true });
  assert.deepEqual(w.effects.cleanups, [], JSON.stringify(tick));
  assert.equal(w.batch?.state, 'waiting_checks');
  assert.equal(hostedEntry.hostedTickFailure(tick), null, '排队属于等待，不报红');
});

// C8（独审 570c38dc 第 1 点附带）：S 上一项红、尚未重跑，checksStartedAt 已过 60 分钟：照设计先重跑一次，不按“未定”作废。
// 修前红：60 分钟作废判定不排除 failed，红的裁决被当未定作废，重跑/二分都没机会。
test('C8 红的裁决超 60 分钟：先重跑一次，不按未定作废', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.finish(S, 'red');
  w.batch.checksStartedAt = iso(NOW - 61 * 60_000);
  await hostedTick(w, []);
  assert.deepEqual(w.effects.cleanups, [], JSON.stringify(w.log));
  assert.equal(w.effects.reruns, 1, '先重跑一次');
});

// C7⁗（独审 570c38dc 第 2 点）：运行都已结束而没有结论、时钟缺失，但这一拍 main 已前进：批按 RESIDENT_BASE_MOVED 回队列，
// 这一拍有前进，不报红。修前红：停住标记在裁决后立刻记下，后面前进了照样带着 reason 判红。
test('C7⁗ 时钟缺失但这一拍 base 已移、批回队列：有前进，不报红', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, []);
  const S = w.refs.staging;
  for (const check of w.checks.get(S)) Object.assign(check, { status: 'completed',
    conclusion: check.name === 'migration-verify' ? 'cancelled' : 'success', completed_at: iso(NOW - 30 * 60_000) });
  const moved = sha('main moved');
  w.commits.set(moved, { sha: moved, tree: sha('tree moved'), parents: [w.refs.main] });
  w.refs.main = moved;
  const tick = await hostedTick(w, [], { full: true });
  assert.deepEqual(w.effects.cleanups, [['RESIDENT_BASE_MOVED', null]], JSON.stringify(tick));
  assert.equal(hostedEntry.hostedTickFailure(tick), null, JSON.stringify(tick));
});

// S6 (T7 的列车侧)：一拍里对 queue 前 10 项与未结批成员依次发 queue_action_acquire(claim_lease_extend)、claim_lease_extend(120)、work_release。
test('S6 列车每拍给队列成员与在批成员续租 120 分钟；任一步被拒不影响这一拍', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: MEMBERS });
  await hostedTick(w, []);
  assert.deepEqual(w.effects.batches, [MEMBERS.map(m => m.pr)], '批照常成');
  assert.ok(w.extended.length > 0 && w.extended.every(([, minutes]) => minutes === 120), JSON.stringify(w.extended));
  assert.deepEqual([...new Set(w.extended.map(([pr]) => pr))].sort(), MEMBERS.map(m => m.pr).sort());
  const at = w.log.indexOf('claim_lease_extend');
  assert.ok(at > 0 && w.log[at + 1] === 'work_release' && w.log[at - 1] === 'queue_action_acquire', JSON.stringify(w.log));
  const refused = world({ app: EXECUTOR, members: MEMBERS, extendRefused: true });
  await hostedTick(refused, []);
  assert.deepEqual(refused.effects.batches, [MEMBERS.map(m => m.pr)], '续租被拒：这一拍照常成批');
  assert.deepEqual(refused.extended, []);
  assert.ok(refused.log.includes('work_release'), '被拒也释放');
});

// E2（PLAN-pr-to-merge-latency-20261202 §2 E2）：上车门红或还在等的成员留在队里、跳过本批，本拍不中止、不退队。
// 修前红：红的队首会 returnMember 退队并 return waiting()，等待中的队首会 break，都组不成 [B]。
test('E2 ① 队首上车门红：跳过不退队，本拍组成 [B]，A 仍在队里，未调用 returnMember', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  w.boarding.get(MEMBERS[0].headSha).runs = [boardingRun({ gitleaks: 'failure' })];
  await hostedTick(w, []);
  assert.deepEqual(w.effects.batches, [[42]], '只组已上车的 B');
  assert.deepEqual(w.effects.returned, [], '不调用 returnMember');
  assert.ok(w.queued.some(m => m.pr === 41), 'A 仍在队里');
  assert.equal(w.effects.staging.length, 1);
});

test('E2 ② 队首上车门还在等：跳过本批，本拍组成 [B]', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  w.boarding.get(MEMBERS[0].headSha).runs = [boardingRun({ gitleaks: 'pending' })];
  await hostedTick(w, []);
  assert.deepEqual(w.effects.batches, [[42]]);
  assert.deepEqual(w.effects.returned, []);
  assert.ok(w.queued.some(m => m.pr === 41), 'A 仍在队里');
});

// E2 ③（修前红：遇红返回 { reason: 'BOARDING_CHECK_FAILED' } 且评论写“已退出队列”）。
test('E2 ③ hostedBoardMember 遇红返回 ready:false 不退队，评论没有“已退出队列”', async () => {
  const head = sha('gate red head');
  const boardingList = [{ check: 'gitleaks', workflow: BOARDING_WF, job: 'gitleaks', app: ACTIONS }];
  const github = {
    readHeadWorkflowJobs: async () => ({ complete: true, runs: { [BOARDING_WF]: boardingRun({ gitleaks: 'failure' }) } }),
    readChecks: async () => ({ complete: true, checks: [{ id: 91, name: 'kooyumi-admission-verified', head_sha: head,
      app: { id: EXECUTOR }, status: 'completed', conclusion: 'success' }] }),
  };
  const bodies = [];
  const comments = { upsertBoardingComment: async ({ body }) => { bodies.push(body); return { changed: true }; } };
  const gate = await hostedBoardMember({ github, comments, boarding: boardingList, executorAppId: EXECUTOR,
    member: { pr: 41, headSha: head }, pull: { number: 41, state: 'open', draft: false, head: { sha: head } } });
  assert.equal(gate.ready, false);
  assert.equal(gate.reason, undefined, '不再用 BOARDING_CHECK_FAILED 退队');
  assert.equal(bodies.length, 1);
  assert.match(bodies[0], /gitleaks 未通过/);
  assert.match(bodies[0], /仍在队里/);
  assert.doesNotMatch(bodies[0], /已退出队列/);
});

// T1（PLAN-pr-to-merge-latency-20261202 §2 T1）：hostedRequeue 每一拍都执行，不再只在定时拍执行。
// 修前红：只有定时拍补入队，非 schedule 的拍 posts 为空。
test('T1 workflow_run 触发的一拍（非定时）也对 train_not_queued 发起准入重跑', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  const HEAD = sha('requeue head');
  const posts = [];
  const actions = {
    async getJson(route) {
      if (route === '/pulls?state=open&per_page=100') return [{ number: 7, draft: false, head: { sha: HEAD } }];
      if (route === `/commits/${HEAD}/check-runs?check_name=kooyumi-admission-verified&per_page=100`)
        return { check_runs: [{ id: 91, app: { id: EXECUTOR }, conclusion: 'failure', output: { summary: 'train_not_queued:executor_missing' } }] };
      if (route === `/actions/workflows/clued-work-admission.yml/runs?head_sha=${HEAD}&per_page=1`)
        return { workflow_runs: [{ id: 555, status: 'completed', run_attempt: 1 }] };
      return { total_count: 0, workflow_runs: [], artifacts: [] };
    },
    async post(route) { posts.push(route); return {}; },
  };
  await hostedTick(w, [], { actions, event: 'workflow_run' });
  assert.deepEqual(posts, ['/actions/runs/555/rerun']);
});

// T3（PLAN-pr-to-merge-latency-20261202 §2 T3）：定时拍推进了列车（合成或落地）说明本该触发的事件缺了，记一条 schedule_progress。
// 修前红：没有任何 schedule_progress 记录。
test('T3 定时拍推了暂存：留下 schedule_progress 记录“本该触发的事件缺了”', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  const logs = [];
  await hostedTick(w, [], { event: 'schedule', log: line => logs.push(line) });
  assert.equal(w.effects.staging.length, 1, '定时拍推进了列车（推暂存）');
  const note = logs.map(line => { try { return JSON.parse(line); } catch { return null; } })
    .find(entry => entry && typeof entry.schedule_progress === 'string');
  assert.ok(note, `没有 schedule_progress 记录：${JSON.stringify(logs)}`);
  assert.match(note.schedule_progress, /本该触发的事件缺了/);
});

// 块 C1（PLAN-train-v3-converged-20261202 第 1 节第 1、5、6 条）：一拍内循环到无事可做；退回评论用独立标记，不被上车门评论覆盖；
// 评论写失败进拍输出（commentFailures），不让这一拍变红。修前红：steps / commentFailures 不存在，退回评论与上车评论同标记互相覆盖。
const RELEASE_MARKER = '<!-- clued-train-release -->';
const BOARDING_MARKER = '<!-- clued-boarding -->';

// C1-a 同拍重组：单成员批（受保护层只组一个）一项红且已重跑过、确认红 → 踢出；同一拍里为队里的下一 PR 组出新批。
test('C1-a 一拍内循环：确认红踢出单成员批后，同一拍为队里下一 PR 组出新批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0], MEMBERS[1]], paths: { 41: [PROTECTED_FILE] } });
  await hostedTick(w, [], { layerOfPaths: layerByPath });
  assert.deepEqual(w.effects.batches, [[41]], JSON.stringify(w.effects.batches));
  w.finish(w.refs.staging, 'red');
  await hostedTick(w, [], { layerOfPaths: layerByPath });
  assert.equal(w.effects.reruns, 1, '先按设计重跑一次');
  w.finish(w.refs.staging, 'red');
  const before = w.effects.batches.length;
  const result = await hostedTick(w, [], { layerOfPaths: layerByPath, full: true });
  assert.deepEqual(w.effects.kicked, [41], JSON.stringify(w.effects));
  assert.equal(w.effects.batches.length, before + 1, JSON.stringify(w.effects.batches));
  assert.deepEqual(w.effects.batches.at(-1), [42], JSON.stringify(w.effects.batches));
  assert.ok(result.steps.length >= 2, JSON.stringify(result.steps));
});

// C1-b 不空转：队里没有 PR，一拍只走 1 步。
test('C1-b 一拍内循环：队里没有 PR 时只走 1 步', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [] });
  const result = await hostedTick(w, [], { full: true });
  assert.equal(result.stage10, 'NO_FRONT', JSON.stringify(result));
  assert.equal(result.steps.length, 1, JSON.stringify(result.steps));
});

// C1-c 退回评论用独立标记：退回后同一 PR 再触发上车门评论，两条各一条并存。
test('C1-c 退回评论不被上车门评论覆盖：两种标记各一条并存', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], paths: { 41: [PROTECTED_FILE] },
    headFiles: { 41: { [PROTECTED_FILE]: 'blob h41' } }, mainFiles: { [PROTECTED_FILE]: 'blob changed on main' } });
  await hostedTick(w, [], { layerOfPaths: layerByPath });
  assert.deepEqual(w.effects.cleanups, [['FRONT_NEEDS_MAIN_MERGE', 41]], JSON.stringify(w.effects));
  // 同一 PR 再入队、上车门不通过：上车门评论（旧标记）写在同一条 PR 上。
  w.queued.push(MEMBERS[0]);
  w.boarding.get(MEMBERS[0].headSha).runs = [boardingRun({ gitleaks: 'failure' })];
  await hostedTick(w, [], { layerOfPaths: layerByPath });
  const markers = [...w.threads.keys()].filter(key => key.startsWith('41|')).map(key => key.slice(3));
  assert.equal(markers.length, 2, JSON.stringify([...w.threads.keys()]));
  assert.ok(markers.includes(RELEASE_MARKER), JSON.stringify(markers));
  assert.ok(markers.includes(BOARDING_MARKER), JSON.stringify(markers));
});

// C1-d 合成冲突也写退回评论（新标记、写明合并冲突）。
test('C1-d 合成冲突：写退回评论（新标记），写明“合并冲突”', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  w.landing.mergeIntoBatchTmp = async () => ({ status: 409 });
  await hostedTick(w, []);
  assert.deepEqual(w.effects.cleanups, [['FRONT_NEEDS_MAIN_MERGE', 41]], JSON.stringify(w.effects));
  const release = [...w.threads.values()].map(thread => thread.body).find(body => body.startsWith(RELEASE_MARKER));
  assert.ok(release, JSON.stringify([...w.threads.values()]));
  assert.match(release, /合并冲突/);
  assert.match(release, new RegExp(`head ${MEMBERS[0].headSha.slice(0, 12)}`));
});

// C1-e 评论写失败进拍输出：退回照样发生，commentFailures 非空，这一拍不判红。
test('C1-e 评论写失败：退回照样发生、commentFailures 非空、hostedTickFailure 仍为空', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], paths: { 41: [PROTECTED_FILE] },
    headFiles: { 41: { [PROTECTED_FILE]: 'blob h41' } }, mainFiles: { [PROTECTED_FILE]: 'blob changed on main' } });
  w.commentPort.upsertBoardingComment = async () => { throw Object.assign(new Error('github_http_500'), { code: 'github_http_500' }); };
  const result = await hostedTick(w, [], { layerOfPaths: layerByPath, full: true });
  assert.deepEqual(w.effects.cleanups, [['FRONT_NEEDS_MAIN_MERGE', 41]], JSON.stringify(w.effects));
  assert.ok(Array.isArray(result.commentFailures) && result.commentFailures.length > 0, JSON.stringify(result));
  assert.ok(result.commentFailures.every(failure => typeof failure.reason === 'string' && failure.reason),
    JSON.stringify(result.commentFailures));
  assert.equal(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result));
});

// C2-c 待办行留痕（块 C2，PLAN-train-v3-converged-20261202 第 1 节第 5 条第一小点）：受保护文件漂移退回时，
// batch_cleanup 的入参带 changedFiles（漂移的受保护文件名），服务端据此写进待办行的 release_note。修前红：入参里没有 changedFiles。
test('C2-c 受保护文件漂移退回：batch_cleanup 入参带 changedFiles（漂移文件名）', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], paths: { 41: [PROTECTED_FILE] },
    headFiles: { 41: { [PROTECTED_FILE]: 'blob h41' } }, mainFiles: { [PROTECTED_FILE]: 'blob changed on main' } });
  await hostedTick(w, [], { layerOfPaths: layerByPath });
  assert.deepEqual(w.effects.cleanups, [['FRONT_NEEDS_MAIN_MERGE', 41]], JSON.stringify(w.effects));
  const cleanup = w.cleanupPayloads.find(payload => payload.reason === 'FRONT_NEEDS_MAIN_MERGE');
  assert.ok(cleanup, JSON.stringify(w.cleanupPayloads));
  assert.deepEqual(cleanup.changedFiles, [PROTECTED_FILE], JSON.stringify(cleanup));
});


