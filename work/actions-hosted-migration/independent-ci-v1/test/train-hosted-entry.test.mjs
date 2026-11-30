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
// The last case holds the workflow's structure (environment, default-branch checkout, a concurrency group that never cancels,
// the trigger set), as the other workflow structure tests do: a regular expression over the file's text.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { admittedFacts } from './resident-v2-fixtures.mjs';
import { digest } from '../src/proof.mjs';
import { batchJobsV2 } from '../src/job-v2.mjs';
import { makeTrainRun, TRAIN_RUN_SHADOW_DEFAULTS } from '../src/resident-v2/train-run.mjs';
import { protectedTrainPort } from '../src/resident-v2/entry-runtime.mjs';
import { TRAIN_REQUIRED_RUN_FIELDS, trainBatchKey, trainEffectKey } from '../src/merge-train-v2-contract.mjs';
import { REQUIRED_CHECK_NAMES, TRAIN_ONLY_CHECK } from '../src/independent-control-checks-v2/train-rules.mjs';
import { BATCH_MAX_LIMIT, TRAIN_STAGING_WORKFLOWS } from '../src/independent-control-checks-v2/train-landing.mjs';
import { createLandingPort } from '../src/independent-control-checks-v2/train-landing-port.mjs';
import { createGitHubChecksPort } from '../src/github.mjs';
import { runTrain, sharedBatchEffects, sharedTrainRuntime } from '../src/independent-control-checks-v2/train-maintenance.mjs';
import { createSharedTrainPorts } from '../src/independent-control-checks-v2/train-shared-ports.mjs';
import { createProductionControlPublisherV2 } from '../src/independent-control-checks-v2/publisher.mjs';
import { HOSTED_EXECUTOR_APP_ID, HOSTED_TRAIN_ACTION, HOSTED_TRAIN_RPC, HOSTED_TRAIN_LANDING, HOSTED_TRAIN_TRIGGERS, hostedTrainSource, hostedTrainTick,
  openHostedTransport } from '../../../../scripts/ci/clued-train-hosted.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const REPO = 'tdoljyj/cross-memory-system', REPOSITORY_ID = 1334673495;
const APP = 5368905, ACTIONS = 15368, MAIN_RS = 24182890, FF_RS = 27500001;
const NOW = Date.parse('2026-11-30T04:00:00.000Z');
const SOURCE = 'c'.repeat(64), POLICY = 'policy-1';
const TENANT = '00000000-0000-4000-8000-0000000000a1', PROJECT = '00000000-0000-4000-8000-0000000000a2';
const NODE = '00000000-0000-4000-8000-0000000000a3', QUALIFICATION = '00000000-0000-4000-8000-0000000000a4';
const SCOPE = Object.freeze({ contextKey: 'project:' + PROJECT, tenantId: TENANT, projectId: PROJECT, repositoryId: REPOSITORY_ID, targetBranch: 'main' });
const iso = ms => new Date(ms).toISOString();
const sha = text => createHash('sha1').update(text).digest('hex');
const T = sha('main T'), G0 = sha('generation 0');
const MEMBERS = Object.freeze([41, 42].map((pr, i) => Object.freeze({ pr, headSha: sha('head ' + pr),
  claimId: `0000000${i + 1}-2222-4333-8444-555555555555`, fence: 3, epoch: 1 })));
const ACTIONS_CHECKS = Object.freeze([['ci-suites', 'linux'], ['clued-cloud-tests', 'linux'], ['migration-verify', 'linux'], ['ci-suites-windows', 'windows']]);
// main's rules as the GitHub port gives them: the six and kooyumi-train-landed pinned to this App, the project checks to Actions,
// strict; the guard ruleset (fast-forward only, no deletion) next to it.
const RULES = Object.freeze([
  { type: 'required_status_checks', rulesetId: MAIN_RS, parameters: { strict_required_status_checks_policy: true, required_status_checks: [
    ...REQUIRED_CHECK_NAMES.map(context => ({ context, integration_id: APP })),
    ...ACTIONS_CHECKS.map(([context]) => ({ context, integration_id: ACTIONS })), { context: TRAIN_ONLY_CHECK, integration_id: APP }] } },
  { type: 'non_fast_forward', rulesetId: FF_RS, parameters: null }, { type: 'deletion', rulesetId: FF_RS, parameters: null },
]);

function world() {
  const refs = { main: T, staging: sha('old staging'), generation: G0 };
  const commits = new Map([[T, { sha: T, tree: sha('tree T'), parents: [sha('root')] }]]);
  const merge = (base, head) => {
    const s = sha('merge ' + base + ' ' + head);
    commits.set(s, { sha: s, tree: sha('tree ' + s), parents: [base, head] });
    return s;
  };
  const effects = { batches: [], staging: [], main: [], bisects: 0 };
  const log = [];
  const checks = new Map(), runOf = new Map(), temporary = new Map();
  let nextCheck = 500, nextRun = 0, markers = 0;

  // GitHub Actions starts the required runs on clued-train/staging: the six of this App are on S (as s7Green puts them), the four
  // project checks start in progress, one Actions run per platform.
  function startRuns(testSha) {
    nextRun++;
    const runIds = { linux: 1000 + nextRun, windows: 2000 + nextRun };
    const list = [...REQUIRED_CHECK_NAMES.map(name => ({ id: ++nextCheck, name, head_sha: testSha, app: { id: APP }, status: 'completed', conclusion: 'success' })),
      ...ACTIONS_CHECKS.map(([name, platform]) => {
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
  const pullOf = pr => {
    const member = MEMBERS.find(m => m.pr === pr);
    return { number: pr, state: 'open', draft: false, merged: false, mergeable: true, merge_commit_sha: merge(refs.main, member.headSha),
      head: { sha: member.headSha, repo: { full_name: REPO } }, base: { sha: T, ref: 'main', repo: { full_name: REPO } } };
  };
  const github = {
    readBranchRules: async branch => ({ complete: true, branch, rules: structuredClone(RULES) }),
    readRuleset: async id => ({ id, currentUserCanBypass: id === MAIN_RS ? 'always' : 'never' }),
    readRuleBypass: async id => (id === FF_RS ? [] : [{ actor_id: APP, actor_type: 'Integration', bypass_mode: 'always' }]),
    readBranchHead: async name => { assert.equal(name, 'main'); return { sha: refs.main }; },
    readPullRequest: async pr => pullOf(pr),
    readChangedPaths: async job => ({ complete: true, pr: job.pr, headSha: job.headSha, baseSha: job.baseSha, paths: [`apps/clued-cloud/lib/pr-${job.pr}.ts`] }),
    readCompare: async (baseSha, headSha) => ({ baseSha, headSha, mergeBaseSha: baseSha, status: 'ahead', behindBy: 0 }),
    async readGitCommit(s) { const c = commits.get(s); if (!c) throw Object.assign(new Error('404'), { code: 'github_http_404' }); return structuredClone(c); },
    readChecks: async s => ({ complete: true, checks: structuredClone(checks.get(s) ?? []).map(({ platform, ...c }) => c) }),
    async readTrainStagingRun({ testSha, workflow }) {
      const platform = Object.keys(TRAIN_STAGING_WORKFLOWS).find(p => TRAIN_STAGING_WORKFLOWS[p] === workflow);
      return runOf.get(checks.get(testSha).find(c => c.platform === platform).id);
    },
    async readTrainRun({ runId, attempt, testSha }) {
      assert.equal(attempt, 1);
      return { actorId: 99, triggeringActorId: 99, jobs: checks.get(testSha).filter(c => runOf.get(c.id) === runId)
        .map(c => ({ name: c.name, checkRunId: c.id, status: c.status, conclusion: c.conclusion, steps: c.steps ?? [] })) };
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
      startRuns(intent.testSha);
    },
    async landIntent(intent) {
      assert.deepEqual([refs.main, refs.staging, refs.generation], [intent.baseSha, intent.testSha, intent.generationRefOid]);
      Object.assign(refs, { main: intent.testSha, generation: intent.landedRefOid });
      effects.main.push(intent.testSha);
    },
  };

  // The server's side of the batch protocol (M/ ci_train_batch_command_v2), one batch at a time; replies as the RPC returns them.
  const state = { batch: null, held: false };
  const batchKey = (baseSha, members) => trainBatchKey({ ...SCOPE, baseSha, members, sourceSha256: SOURCE, policyVersion: POLICY });
  const make = (baseSha, members, parentBatchId = null) => ({ batchId: batchKey(baseSha, members), baseSha, members, parentBatchId,
    generation: 1, expiresAt: iso(Date.now() + 90_000), state: 'forming', sourceSha256: SOURCE, policyVersion: POLICY });
  const runsDigest = runs => digest(runs.map(run => ({ ...Object.fromEntries(TRAIN_REQUIRED_RUN_FIELDS.map(f => [f, run[f]])),
    runId: run.runId, attempt: run.attempt })).sort((a, b) => Buffer.compare(Buffer.from(a.checkName), Buffer.from(b.checkName))));
  const view = () => structuredClone({ ...state.batch, ...(state.batch.requiredRuns?.length ? { requiredRunsSha256: runsDigest(state.batch.requiredRuns) } : {}) });
  const same = p => p.batchId === state.batch?.batchId && p.generation === state.batch.generation;
  async function server(payload) {
    const { action } = payload;
    log.push(action);
    assert.equal(payload.protocol_version, 2);
    if (action !== 'role_probe') assert.equal(payload.scope, SCOPE.contextKey, action);
    const b = state.batch;
    switch (action) {
      case 'role_probe': return { status: 'ok', protocol_version: 2, on_duty: true, stop_scope: 'none', node_id: NODE, binding_generation: 1,
        source_manifest_sha256: SOURCE, atomic_landing_qualification_ref: QUALIFICATION, tenant_id: TENANT, project_id: PROJECT };
      case 'work_pending': return { status: 'ok', policy_version: POLICY, batch_max: 3, active_batch: b !== null, active_batch_id: b?.batchId ?? null,
        work: b && !state.held ? [{ action: 'batch_acquire', batchId: b.batchId, state: b.state, member_count: b.members.length }] : [],
        queue: b ? [] : MEMBERS.map((m, i) => ({ ...m, position: i + 1, sequence: i })) };
      case 'batch_reserve':
        assert.equal(b, null);
        state.batch = make(payload.baseSha, payload.members);
        state.held = true;
        effects.batches.push(payload.members.map(m => m.pr));
        return view();
      case 'batch_acquire':
        assert.equal(payload.batchId, b.batchId);
        Object.assign(b, { generation: b.generation + 1, expiresAt: iso(Date.now() + 90_000) });
        state.held = true;
        return view();
      case 'batch_release': if (same(payload)) state.held = false; return view();
      case 'batch_read': return view();
      case 'batch_seal':
        assert.ok(same(payload));
        Object.assign(b, { state: 'sealed', testSha: payload.testSha, treeSha: payload.treeSha, steps: payload.steps, checksPolicyVersion: payload.checksPolicyVersion });
        return view();
      case 'staging_prepare':
        assert.ok(same(payload));
        Object.assign(b, { stagingState: 'reserved', stagingIntent: { batchId: b.batchId, generation: b.generation, baseSha: b.baseSha, testSha: b.testSha,
          generationRefOid: payload.generationRefOid, members: b.members, expiresAt: b.expiresAt, successorRefOid: payload.successorRefOid,
          stagingBeforeOid: payload.stagingBeforeOid } });
        return view();
      case 'staging_send': assert.ok(same(payload)); b.stagingState = 'sent'; return view();
      case 'staging_publish':
        assert.ok(same(payload));
        Object.assign(b, { stagingState: 'settled', state: 'waiting_checks', stagingObservation: payload.observation, requiredRuns: [], requiredRunRecovery: [] });
        return view();
      case 'required_run_register': assert.ok(same(payload)); b.requiredRuns.push(payload.run); return { status: 'ok' };
      case 'batch_bisect': {
        assert.ok(same(payload));
        effects.bisects++;
        state.batch = make(b.baseSha, b.members.slice(0, Math.ceil(b.members.length / 2)), b.batchId);
        state.held = true;
        effects.batches.push(state.batch.members.map(m => m.pr));
        return view();
      }
      case 'batch_cleanup': state.batch = null; state.held = false; return { state: 'invalidated' };
      case 'landing_prepare': {
        assert.ok(same(payload));
        assert.equal(payload.requiredRunsSha256, runsDigest(b.requiredRuns));
        const effect_key = trainEffectKey({ ...SCOPE, action: 'landing_send', subject: [b.batchId, b.generation, payload.generationRefOid, b.baseSha, b.testSha] });
        const intent = { batchId: b.batchId, generation: b.generation, baseSha: b.baseSha, testSha: b.testSha, generationRefOid: payload.generationRefOid,
          members: b.members, expiresAt: b.expiresAt };
        b.landingIntent = { state: 'reserved', effect_key, intent, successorRefOid: payload.successorRefOid };
        return structuredClone(b.landingIntent);
      }
      case 'landing_send': assert.ok(same(payload)); b.landingIntent.state = 'sent'; return { state: 'sent', effect_key: b.landingIntent.effect_key };
      case 'landing_reconcile':
        assert.equal(payload.effect_key, b.landingIntent.effect_key);
        Object.assign(b, { state: 'landed', landingIntent: { ...b.landingIntent, state: 'settled' } });
        return { state: 'settled', effect_key: payload.effect_key };
      default: assert.fail(`unexpected action ${action}`);
    }
  }
  return { refs, effects, log, server, github, landing, finish, get batch() { return state.batch; } };
}

const trainJob = () => makeTrainRun({ ...TRAIN_RUN_SHADOW_DEFAULTS, repo: REPO, runId: 'a'.repeat(16) + '-' + 'b'.repeat(12), mode: 'on',
  onSince: iso(Date.now() - 60_000), sweep: 'off', sourceManifestSha256: SOURCE, createdAt: iso(Date.now()) });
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

// The hosted entry: its transport over the Clued RPC (one action of clued_work_verify_v1), then one tick.
async function hostedTick(w, rpcCalls) {
  const rpc = async (name, input) => {
    rpcCalls.push([name, input.action]);
    assert.equal(input.repository_id, REPOSITORY_ID);
    return w.server(input.command);
  };
  const before = w.log.length;
  const transport = await openHostedTransport({ rpc, repository: REPO, repositoryId: REPOSITORY_ID, sourceManifestSha256: SOURCE });
  assert.deepEqual(w.log.splice(before), ['role_probe']);
  const result = await hostedTrainTick({ transport, github: w.github, landing: w.landing, job: trainJob(), layerOfPaths: () => 'code', clock });
  return { stage10: result.stage10, stage8: result.stage8 };
}

async function bothEntries(t, drive) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const rpcCalls = [];
  const runs = {};
  for (const [name, tick] of [['node', nodeTick], ['hosted', w => hostedTick(w, rpcCalls)]]) {
    const w = world();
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
  assert.deepEqual(run.results.map(r => [r.stage10, r.stage8]), [['TRAIN_FRONT_BATCH_RUNNING', null], ['OPEN_FRONT_BATCH', 'SETTLED']]);
  assert.deepEqual(run.effects.batches, [[41, 42]]);
  assert.equal(run.effects.staging.length, 1);
  assert.deepEqual(run.effects.main, run.effects.staging);
  assert.equal(run.refs.main, run.effects.staging[0]);
  assert.ok(run.log.includes('landing_send'));
});

test('H7 托管入口与节点入口：S 上一项红发二分，main 不动', async t => {
  const run = await bothEntries(t, async (w, tick) => {
    const first = await tick();
    w.finish(w.refs.staging, 'red');
    return [first, await tick()];
  });
  assert.deepEqual(run.results.map(r => r.stage10), ['TRAIN_FRONT_BATCH_RUNNING', 'TRAIN_FRONT_BATCH_RUNNING']);
  assert.equal(run.effects.bisects, 1);
  assert.deepEqual(run.effects.batches, [[41, 42], [41]]);
  assert.deepEqual(run.effects.main, []);
  assert.equal(run.refs.main, T);
  assert.ok(!run.log.includes('landing_prepare'));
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

test('托管列车工作流：环境 clued-admission、只检出默认分支、同组一拍不取消、触发集合', () => {
  const text = fs.readFileSync(path.join(ROOT, '.github/workflows/clued-train-hosted.yml'), 'utf8');
  assert.match(text, /^name: clued-train-hosted$/m);
  // Triggers: the hosted admission, the two required-test workflows (on PR heads and on S), main moving, and the reverify run (hourly).
  const on = text.match(/^on:\n((?: {2}.*\n|\n)+)/m)?.[1] ?? '';
  assert.deepEqual([...on.matchAll(/^ {2}([a-z_]+):/gm)].map(m => m[1]).sort(), ['push', 'workflow_run']);
  assert.match(on, /^ {2}push:\n {4}branches: \[main\]$/m);
  assert.match(on, /^ {2}workflow_run:\n {4}workflows: \[([^\]]+)\]\n {4}types: \[completed\]$/m);
  const listed = on.match(/workflows: \[([^\]]+)\]/)[1].split(',').map(s => s.trim());
  assert.deepEqual(listed, [...HOSTED_TRAIN_TRIGGERS]);
  const names = fs.readdirSync(path.join(ROOT, '.github/workflows')).filter(f => f.endsWith('.yml'))
    .map(f => fs.readFileSync(path.join(ROOT, '.github/workflows', f), 'utf8').match(/^name: (.+)$/m)?.[1]);
  for (const name of listed) assert.ok(names.includes(name), `${name} is no workflow's name`);
  assert.deepEqual([...HOSTED_TRAIN_TRIGGERS].sort(), ['clued-required-tests', 'clued-required-tests-windows', 'clued-work-admission-reverify', 'kooyumi-work-admission']);
  assert.doesNotMatch(text, /pull_request|schedule:|workflow_dispatch/);
  // One tick at a time; a running one is never cancelled.
  assert.match(text, /^concurrency:\n {2}group: clued-train-hosted\n {2}cancel-in-progress: false$/m);
  assert.match(text, /^permissions:\n {2}contents: read$/m);
  // The environment's keys only for main; only the default branch is checked out, without credentials.
  assert.match(text, /^ {4}environment: clued-admission$/m);
  assert.match(text, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
  const checkouts = [...text.matchAll(/uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n {8}with:\n((?: {10}.*\n)+)/g)].map(m => m[1]);
  assert.equal(checkouts.length, 1);
  assert.match(checkouts[0], /^ {10}ref: \$\{\{ github\.event\.repository\.default_branch \|\| 'main' \}\}$/m);
  assert.match(checkouts[0], /^ {10}persist-credentials: false$/m);
  assert.equal((text.match(/actions\/checkout@/g) ?? []).length, 1);
  assert.match(text, /^ {8}run: node scripts\/ci\/clued-train-hosted\.mjs$/m);
});
