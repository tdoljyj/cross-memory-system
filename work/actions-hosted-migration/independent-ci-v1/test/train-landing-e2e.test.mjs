// bors-style landing, end to end (resident ADR 0018): the real Source v2 stage 10 (runTrain), sweep store and green ledger and the
// real stage-8 control publisher, over an offline GitHub that models commits, refs, GitHub's test merges, the cumulative merges of
// POST /merges, fast-forward-only PATCH of main, PRs marked merged once main contains their head, and the GitHub Actions required
// check ci-suites on clued-train/staging; and an offline Native merge queue (one slot holder, the queue behind it, adopt and touch
// failed). The executor between stage 10 and stage 8 is a short loop here (stages 1-7 pass).
//   1. three PRs queued -> one batch -> main fast-forwarded to S -> all three marked merged and adopted;
//   2. the middle PR breaks the combination -> bisection -> the other two land, the middle one is reported failed;
//   3. someone else moves main between the check and the write -> the fast-forward is refused -> retested on the new main -> lands.
//   4. (ADR 0019) batchMax 3 as production gets it: the resident engine's stage-10 argument (push:3:chain only while its installed Source
//      and the Linux side take descriptor /4) -> the invoker's stage file -> stage 10 composes one batch of three -> the resident writes
//      descriptor /4 whose members and tree are that S's chain -> all three land in one push; without the chain fact: one PR per batch.
// Every stage 10 here reads its batch size from a stage file (trainLanding), as production does; nothing injects a batch size.
// This file imports only modules that exist without the landing (the landing port is the offline one below): before ADR 0018 nothing
// lands and every scenario fails on its first assertion.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setup, jobOf, iso, REPO, NOW, SOURCE } from './train-strict-fixtures.mjs';
import { tempDir, admittedFacts } from './resident-v2-fixtures.mjs';
import { admissionExternalIdV2, batchJobsV2, claimGeneration, makeJobV2 } from '../src/job-v2.mjs';
import { trainBatchKey, trainEffectKey, trainHeadWorkKey } from '../src/merge-train-v2-contract.mjs';
import { EffectJournal } from '../src/effect-journal.mjs';
import { digest } from '../src/proof.mjs';
import { createFixtureControlPublisherV2 } from '../src/independent-control-checks-v2/publisher.mjs';
import { runTrain } from '../src/independent-control-checks-v2/train-maintenance.mjs';
import { batchChainOk, parseStageTrainLanding, stageTrainLandingText } from '../src/independent-control-checks-v2/train-landing.mjs';
import { validateTrainFacts, REQUIRED_CHECKS_MAX_WAIT_MS } from '../src/independent-control-checks-v2/train-facts.mjs';
import { parseLandingArg, prepareStageDirectory } from '../src/resident-v2/invoke-stage.mjs';
import { readStageBatchRoute, stageBatchRouteText, STAGE_BATCH_ROUTE_FILE } from '../src/independent-control-checks-v2/batch-route.mjs';
import { makeTrainRun } from '../src/resident-v2/train-run.mjs';
import { writeOutcome } from '../src/resident-v2/stage-inputs.mjs';
import { outcomeFailureCode } from '../src/resident-v2/stage-fact.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import { createFullAdmissionPortV2 } from '../src/full-admission-v2.mjs';
import { mergeSlotState } from '../../../../scripts/ci/whimwren-work-admission.mjs';
// PR-A（task 53326f79）删掉了常驻执行器一侧：poller.mjs、engine-windows.mjs、train.mjs、admission-rerun.mjs 都不在了。
// 本文件里曾直接驱动它们的用例已逐条删除（见各处注释），其余用例只走仍在线上 Source v2 的 stage 8 / stage 10 真实现。
import { parseStatus, StatusBoard } from '../../../independent-ci-resident-v1/src/status.mjs';
import { HOSTED, SCAFFOLD_RULESET as SCAFFOLD_RS, portRules, scaffoldRules } from './s7-rules-fixture.mjs';
import { nodeProfileSha256 } from '../../../independent-ci-resident-v1/src/node-profile.mjs';
import { multiDutyGitHub } from '../../../independent-ci-resident-v1/test/multi-duty-fixture.mjs';

const APP = 5368905, ACTIONS = 15368, SCOPE = 'project:00000000-0000-4000-8000-000000000000';
const h = s => createHash('sha1').update(s).digest('hex');
const claimOf = pr => `${String(pr).padStart(8, '0')}-2222-4333-8444-555555555555`;
const body = pr => `Change.\n\nClued-Work-Claim: ${claimOf(pr)}\nClued-Work-Scope: ${SCOPE}\n`;
const healthy = { nodes: [{ node: { name: 'turing', sourceManifestSha256: SOURCE, state: 'ACTIVE', lastHeartbeatAt: iso(NOW) } }] };

// ---- the world ----
// main's rulesets (Fable 2026-11-20 三态选路, 补：bypass 名单读不到): 'push' is the state after the Owner's two steps (an independent
// fast-forward-only ruleset App 5368905 cannot bypass, and the main ruleset with whimwren-train-landed that it can always bypass); 'today'
// is production before them (the main ruleset alone holds non_fast_forward and deletion, no whimwren-train-landed, the App cannot bypass
// it). The publisher reads only current_user_can_bypass (this App's own bypass); who else is on a list it does not read.
const MAIN_RS = 24182890, FF_RS = 27500001;
const FOUR = ['ci-suites', 'whimwren-cloud-tests', 'migration-verify', 'ci-suites-windows'];
// R3 lean: the three scans, each required from this App or (not in appScans) from GitHub Actions, which then runs it on every commit.
const SCANS = Object.freeze(['gitleaks', 'trivy', 'contract-placement']);
function rulesOf(kind, appScans = SCANS) {
  const push = ruleKind(kind) === 'push';
  return [{ type: 'pull_request', rulesetId: MAIN_RS, parameters: { allowed_merge_methods: ['merge'] } },
    { type: 'non_fast_forward', rulesetId: MAIN_RS, parameters: null }, { type: 'deletion', rulesetId: MAIN_RS, parameters: null },
    ...(push ? [{ type: 'non_fast_forward', rulesetId: FF_RS, parameters: null }, { type: 'deletion', rulesetId: FF_RS, parameters: null }] : []),
    { type: 'required_status_checks', rulesetId: MAIN_RS, parameters: { strict_required_status_checks_policy: true, required_status_checks: [
      ...['whimwren-work-admission', ...appScans, 'whimwren-admission-verified', 'whimwren-merge-slot', ...(push ? ['whimwren-train-landed'] : [])]
        .map(context => ({ context, integration_id: 5368905 })),
      ...[...FOUR, ...SCANS.filter(n => !appScans.includes(n))].map(context => ({ context, integration_id: 15368 }))] } },
    ...(kind.startsWith('s7') ? portRules(scaffoldRules()) : [])];
}
// Task 04f9b91b (Fable s7-landing-gaps 11-22): the hosted trial's S7 adds the scaffold ruleset (as read back live: s7-rules-fixture.mjs).
// 's7' is S7 after both of the Owner's steps (#292 with C, the guard ruleset, the scaffold ruleset with App 5368905 on its bypass list);
// 's7-step1' is S7's first step only (#292 enabled as today, the scaffold ruleset the App can bypass, no guard ruleset yet).
const rulesetsOf = kind => new Map([...(kind === 'push' || kind === 's7'
  ? [[MAIN_RS, { id: MAIN_RS, currentUserCanBypass: 'always' }], [FF_RS, { id: FF_RS, currentUserCanBypass: 'never' }]]
  : [[MAIN_RS, { id: MAIN_RS, currentUserCanBypass: 'never' }]]),
  ...(kind.startsWith('s7') ? [[SCAFFOLD_RS, { id: SCAFFOLD_RS, currentUserCanBypass: 'always' }]] : [])]);
const ruleKind = kind => (kind === 's7' ? 'push' : kind === 's7-step1' ? 'today' : kind);

// queued false: nobody is in Native's merge queue yet (stage 8 joins it); admitted false: no stage 1 has run on any head yet; appScans: the
// scans main requires from this App (bc982192 E3: none).
async function world(t, { prs, bad = () => false, sharedClaim = false, rules = 'push', behind = 0, queued = true, admitted = true, appScans = SCANS,
  hosted = rules.startsWith('s7') }) {
  const e = await setup(t, { strict: true, fullDone: false, native: healthy, tick: 1 });
  e.claimFor = sharedClaim ? () => claimOf(prs[0]) : claimOf;
  e.native.bindings = new Map(prs.map(pr => [pr, { claimId: e.claimFor(pr), scope: SCOPE, headAuthorizationId: claimOf(pr) }]));
  const W = { commits: new Map(), content: new Map(), refs: new Map(), checks: new Map(), pulls: new Map(), nextCheck: 1000, beforeFastForward: null, pushes: [], refused: [] };
  e.W = W;
  const treeOf = set => h(`tree:${[...set].sort().join(',')}`);
  const commit = (sha, parents, content) => { if (!W.commits.has(sha)) { W.commits.set(sha, { sha, tree: treeOf(content), parents }); W.content.set(sha, new Set(content)); } return sha; };
  const ancestor = (a, b) => { const seen = new Set(), todo = [b]; while (todo.length) { const x = todo.pop(); if (x === a) return true; if (seen.has(x)) continue; seen.add(x); todo.push(...(W.commits.get(x)?.parents ?? [])); } return false; };
  // GitHub's test merge of a PR stays the same commit while base and head stay; every POST /merges makes a new commit (its own dates).
  const merge = (a, b, salt = '') => commit(h(`merge:${a}:${b}${salt}`), [a, b], [...W.content.get(a), ...W.content.get(b)]);
  let mergesMade = 0;
  W.merge = merge; W.ancestor = ancestor;
  const T0 = commit(h('T0'), [], []);
  // behind: main has moved that many commits past T0, the commit every PR head is on (nobody merged main into them), before the PRs
  // were opened.
  let tip = T0;
  for (let i = 1; i <= behind; i++) tip = commit(h(`M${i}`), [tip], Array.from({ length: i }, (_, k) => `m${k + 1}`));
  W.refs.set('heads/main', tip); W.T0 = T0;
  // GitHub Actions: the four required checks of the main ruleset, by their own names (and in the S7 fixture the scaffold's six hosted-*, as the
  // scaffold workflow ran them on pull requests and on pushes to clued-train/staging on 11-22)
  const actions = sha => {
    for (const name of [...FOUR, ...SCANS.filter(n => !appScans.includes(n)), ...(hosted ? HOSTED : [])]) {
      const id = W.nextCheck++;
      W.checks.set(id, { id, app: { id: ACTIONS }, name, head_sha: sha, status: 'completed',
        conclusion: bad(W.content.get(sha)) ? 'failure' : 'success', completed_at: iso(e.now - 5 * 60_000) });
    }
  };
  for (const pr of prs) {
    const head = commit(h(`head:${pr}`), [T0], [String(pr)]);
    // autoMerge: the author turned GitHub auto-merge on (every agent PR does, gh pr merge --auto); paths: its changed files (null: unreadable)
    // base: GitHub's base.sha, main's tip when the head was last pushed (here: when the PR was opened); it stays while main moves on
    // (PLAN-native-admission-latency §10.1), only pushHead moves it
    W.pulls.set(pr, { number: pr, head, base: W.refs.get('heads/main'), state: 'open', merged: false, updated: iso(NOW - 3_600_000 + pr), body: body(pr), autoMerge: true, paths: ['a.txt'] });
    actions(head); // the PR's own CI on its head (pull_request)
    if (!admitted) continue;
    const id = W.nextCheck++; // stage 1 admitted it: App 5368905's whimwren-work-admission on the head
    W.checks.set(id, { id, app: { id: APP }, name: 'whimwren-work-admission', head_sha: head, status: 'completed', conclusion: 'success' });
  }
  // A push of a new head to a PR: GitHub moves its base.sha to main's tip of that moment (the one place the fixture changes a head).
  W.pushHead = (pr, sha, patch = {}) => Object.assign(W.pulls.get(pr), patch, { head: sha, base: W.refs.get('heads/main') });
  W.actions = actions;
  const markMerged = () => { for (const p of W.pulls.values()) if (p.state === 'open' && ancestor(p.head, W.refs.get('heads/main'))) Object.assign(p, { state: 'closed', merged: true, mergeSha: W.refs.get('heads/main') }); };
  // GitHub (the checks port's reads, over this world)
  const gh = e.gh;
  gh.world.pulls.clear();
  Object.defineProperty(gh.world, 'main', { get: () => W.refs.get('heads/main'), set: () => {} });
  gh.readBranchHead = async () => ({ name: 'main', sha: W.refs.get('heads/main') });
  W.rules = rulesOf(rules, appScans); W.rulesets = rulesetsOf(rules);
  W.setRules = kind => { W.rules = rulesOf(kind, appScans); W.rulesets = rulesetsOf(kind); };
  gh.readBranchRules = async () => ({ complete: true, branch: 'main', rules: structuredClone(W.rules) });
  // GET /rulesets/{id} as github.mjs#readRuleset answers it: this App's own bypass of the ruleset (current_user_can_bypass)
  gh.readRuleset = async id => {
    const r = W.rulesets.get(id);
    if (!r) throw Object.assign(new Error('github_http_404'), { code: 'github_http_404' });
    return structuredClone(r);
  };
  gh.readPullRequest = async n => {
    const p = W.pulls.get(n), main = W.refs.get('heads/main');
    const testMerge = p.state === 'open' ? (ancestor(p.head, main) ? null : merge(main, p.head)) : null;
    return { number: n, state: p.state, draft: p.draft === true, merged: p.merged, mergeable: p.state === 'open', merge_commit_sha: p.merged ? p.mergeSha : testMerge, body: p.body,
      auto_merge: p.autoMerge ? { merge_method: 'merge' } : null,
      head: { sha: p.head, ref: `topic-${n}`, repo: { full_name: REPO } }, base: { ref: 'main', sha: p.base, repo: { full_name: REPO } } };
  };
  gh.readChangedPaths = async j => {
    const p = W.pulls.get(j.pr);
    if (!p || p.paths === null) throw Object.assign(new Error('github_http_502'), { code: 'github_http_502' });
    return { complete: true, pr: j.pr, headSha: j.headSha, baseSha: j.baseSha, paths: [...p.paths] };
  };
  gh.readCompare = async (base, head) => base === head ? { status: 'identical', aheadBy: 0, behindBy: 0 }
    : ancestor(base, head) ? { status: 'ahead', aheadBy: 1, behindBy: 0 } : ancestor(head, base) ? { status: 'behind', aheadBy: 0, behindBy: 1 } : { status: 'diverged', aheadBy: 1, behindBy: 1 };
  gh.readGitCommit = async s => { const c = W.commits.get(s); if (!c) throw Object.assign(new Error('github_http_404'), { code: 'github_http_404' }); return structuredClone(c); };
  const listChecks = s => [...W.checks.values(), ...[...gh.world.checks.values()]].filter(c => c.head_sha === s).map(c => structuredClone(c));
  gh.readChecks = async s => ({ complete: true, checks: listChecks(s) });
  gh.readPullsPage = async ({ state = 'all', sort = 'updated', page = 1, perPage = 100 }) => {
    let list = [...W.pulls.values()].filter(p => state === 'all' || p.state === state);
    list = sort === 'created' ? list.sort((a, b) => a.number - b.number) : list.sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated));
    const slice = list.slice((page - 1) * perPage, page * perPage);
    return { complete: true, page, pulls: slice.map(p => ({ number: p.number, state: p.state, updatedAt: p.updated, headSha: p.head, baseRef: 'main', merged: p.merged })), last: slice.length < perPage };
  };
  gh.readPullsUpdatedSince = async () => ({ complete: true, pulls: [], newest: null });
  gh.readPullCommitsBounded = async n => ({ complete: true, tooMany: false, count: 1, headSha: W.pulls.get(n).head, commits: [W.pulls.get(n).head] });
  gh.readForcePushes = async () => ({ complete: true, events: [] });
  // GitHub refuses a push to main by the rulesets as GitHub does (task 04f9b91b): every ruleset on main this App cannot always bypass
  // must hold for the pushed commit. A pull request rule never holds for a push; a required check holds when the newest run by id of its
  // pinned App on that commit is a success (non_fast_forward and deletion hold for a fast-forward).
  const refusedBy = s => {
    for (const id of [...new Set(W.rules.map(r => r.rulesetId))].sort((a, b) => a - b)) {
      if (W.rulesets.get(id)?.currentUserCanBypass === 'always') continue;
      const list = W.rules.filter(r => r.rulesetId === id);
      if (list.some(r => r.type === 'pull_request')) return id;
      for (const c of list.filter(r => r.type === 'required_status_checks').flatMap(r => r.parameters.required_status_checks)) {
        const newest = listChecks(s).filter(k => k.name === c.context && (!(c.integration_id > 0) || k.app.id === c.integration_id)).reduce((a, k) => (!a || k.id > a.id ? k : a), null);
        if (newest?.status !== 'completed' || newest.conclusion !== 'success') return id;
      }
    }
    return null;
  };
  // The landing port (refs only), as train-landing-port.mjs answers.
  e.port = {
    async fastForwardMain(s) {
      W.beforeFastForward?.(); W.beforeFastForward = null;
      W.pushes.push(s);
      if (!W.commits.has(s) || !ancestor(W.refs.get('heads/main'), s)) return { status: 422, sha: null };
      const by = refusedBy(s);
      if (by !== null) { W.refused.push([s, by]); return { status: 422, sha: null }; }
      W.refs.set('heads/main', s); markMerged();
      return { status: 200, sha: s };
    },
    async pointRef(ref, s) {
      assert.ok(['heads/whimwren-train/staging', 'heads/whimwren-train/staging.tmp'].includes(ref), ref);
      W.refs.set(ref, s);
      if (ref === 'heads/whimwren-train/staging' && !listChecks(s).some(c => c.app.id === ACTIONS)) actions(s); // the push trigger runs CI on S
      return { sha: s };
    },
    async mergeIntoTmp(head) {
      W.beforeMerge?.();
      const base = W.refs.get('heads/whimwren-train/staging.tmp');
      if (ancestor(head, base)) return { status: 204, sha: null };
      const m = merge(base, head, `:post${++mergesMade}`); W.refs.set('heads/whimwren-train/staging.tmp', m); return { status: 201, sha: m };
    },
  };
  // Native: one slot holder (the head of the queue), the rest waiting; adopt and touch failed leave the queue.
  const queue = queued ? [...prs] : [];
  let takenAt = iso(NOW - 300_000), ci = { ciState: null, ciHeadSha: null }, slotUntil = NOW + 3_600_000;
  const holder = () => {
    if (!queue.length) return null;
    const prs = queue.filter(pr => e.claimFor(pr) === e.claimFor(queue[0])).sort((a,b)=>a-b), boundPrs = prs.map(pr=>`${REPO}#${pr}`);
    return { claimId: e.claimFor(queue[0]), taskId: e.claimFor(queue[0]), boundPrs, prs,
      boundPr: prs.length === 1 ? boundPrs[0] : null, pr: prs.length === 1 ? prs[0] : null,
      mergeSlotUntil: iso(slotUntil), takenAt, ...ci, hardCapUntil: null };
  };
  const leave = pr => { const i = queue.indexOf(pr); if (i < 0) return; queue.splice(i, 1); if (i === 0) { takenAt = iso(e.now); ci = { ciState: null, ciHeadSha: null }; slotUntil = e.now + 3_600_000; } };
  e.queue = queue; e.adopted = []; e.failed = [];
  Object.assign(e.native.port, {
    async holders() { const x = holder(); return { onDuty: true, holders: x ? [x] : [] }; },
    async nodesStatus() { return { deployed: true, onDuty: true, dropped: 0, nodes: [{ node: { ...healthy.nodes[0].node, lastHeartbeatAt: iso(e.now) } }] }; },
    async keepalive() { return { onDuty: true, keptAlive: queue.map(pr => ({ claimId: e.claimFor(pr), boundPr: `${REPO}#${pr}`, expiresAt: iso(e.now + 7_200_000) })) }; },
    async touch(i) {
      if (i.ciState === 'running') { ci = { ciState: 'running', ciHeadSha: i.headSha }; slotUntil = e.now + 90 * 60_000; }
      // stage 8's touch green on the current path (publisher.mjs#touchGreen): Native's merge_slot_green_seconds (1800) from now
      if (i.ciState === 'green') { ci = { ciState: 'green', ciHeadSha: i.headSha }; slotUntil = e.now + 30 * 60_000; }
      if (i.ciState === 'failed') { e.failed.push(i.pr); leave(i.pr); return { onDuty: true, touched: true, returned: true, claims: [e.claimFor(i.pr)] }; }
      return { onDuty: true, touched: true, until: iso(slotUntil), claims: [e.claimFor(i.pr)], returned: null };
    },
    async adopt(i) { const was = queue.includes(i.pr); e.adopted.push([i.pr, i.mergeSha]); leave(i.pr); return { onDuty: true, adopted: was, returned: [] }; },
  });
  e.head = pr => W.pulls.get(pr).head;
  e.main = () => W.refs.get('heads/main');
  return e;
}

// 已删：原 «fixture (§10.4): base.sha is main at the last push of the head…» 用例经 Poller/PULLS_ROUTE 读列表，
// 两者随常驻执行器在 PR-A 删除；world 仍按同一语义造 base.sha（见 world 的 commit/pull 构造）。

// ---- stage 10, stage 8 and the loop between them ----
let runN = 0;
// The stage file stage 10 reads (invoke-stage.mjs writes it from the resident's --train-landing): push, batchMax 4, the chain installed.
const CHAIN4 = Object.freeze({ landing: 'push', batchMax: 4, batchChain: true, unreadable: false });
async function stage10(e, outcome = null) {
  e.now += 60_000;
  const runId = `${(++runN).toString(16).padStart(16, '0')}-0123456789ab`;
  const job = jobOf({ createdAt: iso(e.now), runId, sweep: 'audit', onSince: iso(NOW - 3_600_000),
    ...(outcome ? { frontPr: outcome.pr, frontHeadSha: outcome.headSha, frontTestSha: outcome.testSha, frontAttempt: outcome.attempt, frontCode: outcome.code,
      ...(Object.hasOwn(outcome, 'frontFailed') ? { frontFailed: outcome.frontFailed } : {}) } : {}) });
  return runTrain({ job, github: e.gh, native: e.native.port, ledger: e.ledger, sweepStore: e.store, publications: e.publications, clock: e.clock, sleep: e.sleep,
    claimScope: SCOPE, layerOfPaths: e.layerOfPaths ?? (() => 'code'), landing: e.port, trainLanding: e.trainLanding ?? CHAIN4,
    trainV2: e.trainV2, admission: e.sharedAdmission });
}

test('片 3：按 Native 队序立即封存落后 main 的三个已授权成员', async t => {
  const e = await sharedTrain(t);
  await stage10(e);
  assert.deepEqual(e.shared.batch?.members.map(m => m.pr), [920, 922, 921], '本轮即取 Native 队序，入队者无需另开 auto-merge');
  assert.equal(e.shared.batch.state, 'waiting_checks');
  assert.equal(e.shared.batch.baseSha, e.main());
  assert.equal(e.shared.staged.length, 1);
  assert.equal(e.W.refs.has('heads/whimwren-train/staging.tmp'), false);
});

test('丙′：服务端批上限 5 时一拍组 5 成员批；上限 4 而队里只有 2 个时当拍组 2 成员批，不等人凑批', async t => {
  const CHAIN5 = Object.freeze({ landing: 'push', batchMax: 5, batchChain: true, unreadable: false });
  const five = await sharedTrain(t, { queue: [930, 931, 932, 933, 934], batchMax: 5 });
  five.trainLanding = CHAIN5;
  await stage10(five);
  assert.deepEqual(five.shared.batch?.members.map(m => m.pr), [930, 931, 932, 933, 934], '上限 5：五个可上车成员一批');
  assert.equal(five.shared.batch.state, 'waiting_checks');
  five.shared.outcome = 'ready';
  const readyBeat = await stage10(five);
  assert.equal(readyBeat.facts.decision, 'OPEN_FRONT_BATCH', JSON.stringify(readyBeat.facts));
  assert.equal(readyBeat.facts.openFrontBatch.members.length, 5, '5 成员批到 ready 那一拍事实校验照样放行');
  const two = await sharedTrain(t, { queue: [940, 941], batchMax: 4 });
  two.trainLanding = CHAIN5;
  await stage10(two);
  assert.deepEqual(two.shared.batch?.members.map(m => m.pr), [940, 941], '组批取 min(上限, 可上车数)，当拍就开');
  assert.equal(two.shared.batch.state, 'waiting_checks');
});

test('片 3：组合红由另一台继续同一前缀，基础设施失败不拆批', async t => {
  const e = await sharedTrain(t);
  await stage10(e);
  const parent = e.shared.batch;
  assert.ok([920, 922].every(pr => !e.shared.bad(e.W.content.get(e.head(pr)))), '组成红树的两个 H 各自为绿');
  assert.equal(e.shared.bad(e.W.content.get(parent.testSha)), true);
  e.shared.outcome = 'pending';
  const waiting = await stage10(e);
  // 块 B′ 返修 R2：pending 带 inFlight:true 是“在跑”，这一拍报等检查、不带 reason；不靠形状不合的抛错路径通过。
  assert.equal(waiting.facts.decision, 'TRAIN_FRONT_BATCH_RUNNING', JSON.stringify(waiting.facts));
  assert.equal(waiting.facts.reason, undefined, JSON.stringify(waiting.facts));
  assert.deepEqual(e.shared.splits, [], '未裁决的运行不得拆批');
  e.shared.outcome = 'failed';
  e.shared.effects.arm('batch_bisect', { loseReply: true });
  await stage10(e);
  assert.deepEqual(e.shared.splits.map(b => b?.members.map(m => m.pr)), [[920, 922]], '共享账本记录红批的精确前缀');
  const prefix = e.shared.batch;
  assert.equal(prefix.parentBatchId, parent.batchId);
  e.shared.outcome = 'pending';
  e.trainV2 = e.shared.controller('B');
  await stage10(e);
  assert.equal(e.shared.batch.generation, 1, '等待原持有代次到期');
  await stage10(e);
  assert.equal(e.shared.batch.batchId, prefix.batchId);
  assert.equal(e.shared.batch.generation, 2);
  assert.equal(e.shared.batch.state, 'waiting_checks');
  assert.deepEqual(e.failed, [], '多人组合失败不应消耗单员失败预算');
});

test('片 3：首次入队按精确发布回执评估，等待后同一待办立即进入单员批', async t => {
  const e = await sharedTrain(t, { appScans: [] });
  const pr = 920, headSha = e.head(pr), baseSha = e.W.pulls.get(pr).base;
  const claim = { claimId: claimOf(pr), fence: 3, epoch: 1 };
  const job = makeJobV2({ repo: REPO, pr, headSha, baseSha, testSha: headSha, role: 'work-admission',
    sourceManifestSha256: SOURCE, createdAt: iso(NOW), attempt: 2 });
  const checkName = 'whimwren-work-admission', workKey = trainHeadWorkKey({ ...e.trainV2.scope, pr, headSha, action: 'merge_queue_join' });
  const effectKey = trainEffectKey({ ...e.trainV2.scope, action: 'publication_begin_independent', subject: [pr, headSha, APP, checkName] });
  const publication = [...e.W.checks.values()].find(check => check.head_sha === headSha && check.name === checkName);
  publication.external_id = admissionExternalIdV2('independent-ci:native-work-admission', job, claim);
  const scan = [...e.W.checks.values()].find(check => check.head_sha === headSha && check.name === 'gitleaks');
  scan.status = 'in_progress'; scan.conclusion = null;
  e.sharedAdmission = { fixture: true, async evaluatePr(job, packet) {
    return admittedFacts(job, { ...claim, expiresAt: iso(e.now + 3_600_000) }, packet,
      { domain: 'fixture', batchClaim: claim, observedAt: e.now, slotUntil: e.now + 600_000 });
  } };
  const send = e.trainV2.command;
  let joined = false, generation = 0;
  const decisions = [];
  e.trainV2.command = async input => {
    if (input.action === 'work_pending') {
      const pending = await send(input);
      return joined ? { ...pending, queue: pending.queue.slice(0, 1) } : { ...pending, queue: [], more_work: true,
        work: [{ action: 'merge_queue_join', work_key: workKey, pr, head_sha: headSha,
          claim_id: claim.claimId, claim_fence: claim.fence, execution_epoch: claim.epoch }] };
    }
    if (input.action === 'queue_acquire') {
      assert.equal(input.head_sha, headSha);
      return { status: 'leased', work_key: workKey, generation: ++generation, lease_version: 1, expires_at: iso(e.now + 90_000),
        base_sha: baseSha, effect_key: effectKey, entered: false,
        check: { appId: APP, headSha, externalId: publication.external_id, checkRunId: publication.id } };
    }
    if (input.action === 'merge_queue_join') {
      assert.equal(input.generation, generation);
      assert.equal(input.check_run_id, publication.id);
      decisions.push(input.disposition);
      joined = input.disposition === 'join';
      return { status: 'ok' };
    }
    if (input.action === 'work_release') return { status: 'released' };
    return send(input);
  };
  const waiting = await stage10(e);
  assert.deepEqual(decisions, ['wait']);
  // trainSummary/trainDue（train.mjs）随常驻执行器在 PR-A 删除：facts 自己带着同一 sharedWork.retryAt，直接读它。
  const retryAt = Date.parse(waiting.facts.sharedWork.retryAt);
  assert.equal(retryAt - e.now, 15_000);
  assert.equal(e.shared.batch, null);
  scan.status = 'completed'; scan.conclusion = 'success';
  await stage10(e);
  assert.deepEqual(decisions, ['wait', 'join']);
  assert.deepEqual(e.shared.batch?.members.map(member => member.pr), [pr]);
  assert.equal(e.shared.batch.state, 'waiting_checks');
});

test('片 3：成员关闭、换 H 或发生真实合并冲突时不封存受影响的合成树', async t => {
  for (const scenario of ['closed', 'new-head', 'conflict']) await t.test(scenario, async t => {
    const e = await sharedTrain(t);
    if (scenario === 'closed') e.W.pulls.get(922).state = 'closed';
    if (scenario === 'new-head') {
      const next = h('replacement');
      e.W.commits.set(next, { sha: next, tree: h('tree:replacement'), parents: [e.head(922)] });
      e.W.content.set(next, new Set(['922', 'replacement']));
      e.W.pushHead(922, next);
    }
    if (scenario === 'conflict') e.shared.conflict = e.head(922);
    await stage10(e);
    assert.equal(e.shared.rejected[0]?.member.pr, 922, '精确失效成员应让出位置');
    assert.equal(e.shared.staged.length, 0, '受影响的链没有暂存效果');
    assert.deepEqual(e.failed, []);
  });
});

// queue: Native 队序；batchMax: 服务端 work_pending 答的批上限（丙′：1..5 自适应）。
async function sharedTrain(t, { appScans = SCANS, queue = [920, 922, 921], batchMax = 3 } = {}) {
  const bad = set => set.has('920') && set.has('922');
  const e = await world(t, { prs: [...queue].sort((a, b) => a - b), behind: 2, bad, appScans });
  if (e.W.pulls.has(922)) e.W.pulls.get(922).autoMerge = false;
  const members = queue.map(pr => ({ pr, headSha: e.head(pr), claimId: claimOf(pr), fence: 3, epoch: 1 }));
  const s = e.shared = { batch: null, owner: null, staged: [], splits: [], rejected: [], outcome: 'pending', bad,
    effects: multiDutyGitHub({ now: e.clock }) };
  const scope = { tenantId: claimOf(20), projectId: claimOf(21), repositoryId: 1, targetBranch: 'main' };
  const batchId = (baseSha, members) => trainBatchKey({ ...scope, baseSha, members, sourceSha256: SOURCE, policyVersion: 'test-policy' });
  const make = (baseSha, members, parentBatchId = null) => ({ batchId: batchId(baseSha, members), baseSha, members, parentBatchId,
    generation: 1, expiresAt: iso(e.now + 90_000), state: 'forming' });
  const refs = new Map();
  Object.assign(e.port, {
    async prepareBatchTmp({ batchId, generation, baseSha }) {
      refs.set(`${batchId}:${generation}`, baseSha);
      return { acknowledged: true };
    },
    async mergeIntoBatchTmp({ batchId, generation, headSha }) {
      if (headSha === s.conflict) return { status: 409, sha: null };
      const key = `${batchId}:${generation}`, sha = e.W.merge(refs.get(key), headSha, key);
      refs.set(key, sha);
      return { status: 201, sha };
    },
  });
  s.controller = node => ({ protocolVersion: 2, scope,
    async command({ action, ...p }) {
      switch (action) {
        case 'work_pending': return { status: 'ok', policy_version: 'test-policy', batch_max: batchMax,
          work: s.batch && (!s.owner || Date.parse(s.batch.expiresAt) <= e.now)
            ? [{ action: 'batch_acquire', batchId: s.batch.batchId, state: s.batch.state,
            member_count: s.batch.members.length }] : [], active_batch: s.batch !== null, queue: members.map((member, i) => ({ ...member, position: i + 1, sequence: i })) };
        case 'batch_reserve': s.owner = node; s.batch = make(p.baseSha, p.members); return s.batch;
        case 'batch_acquire': s.owner = node; s.batch = { ...s.batch, generation: s.batch.generation + 1, expiresAt: iso(e.now + 90_000) }; return s.batch;
        case 'batch_seal': s.batch = { ...s.batch, state: 'sealed', testSha: p.testSha, treeSha: p.treeSha, steps: p.steps, checksPolicyVersion: p.checksPolicyVersion }; return s.batch;
        case 'batch_release':
          if (p.batchId === s.batch?.batchId && p.generation === s.batch.generation && node === s.owner) s.owner = null;
          return s.batch;
        case 'batch_cleanup':
          if (p.blockedMember) s.rejected.push({ member: p.blockedMember, reason: p.reason });
          s.owner = null; s.batch = null; return { state: 'invalidated' };
        case 'batch_bisect': return s.effects.write('batch_bisect', () => {
          s.batch = make(s.batch.baseSha, s.batch.members.slice(0, Math.ceil(s.batch.members.length / 2)), s.batch.batchId);
          s.splits.push(s.batch);
          return s.batch;
        });
        default: assert.fail(`意外动作 ${action}`);
      }
    },
    verifyMember: async () => ({ ready: true, protectedLayer: false }),
    async returnMember(input) { s.rejected.push(input); },
    async stageBatch(batch) {
      s.staged.push(batch.testSha);
      s.effects.count('stagingUpdates', batch.testSha, node);
      s.batch = { ...batch, state: 'waiting_checks', stagingState: 'settled' };
      return s.batch;
    },
    // 块 B′：pending 必须带布尔 inFlight 或等待原因码（train-maintenance.mjs#inspection）；这里的 pending 是“检查在跑”。
    async inspectBatch(batch) { return { state: s.outcome, testSha: batch.testSha, policyVersion: batch.checksPolicyVersion,
      evidenceDigest: digest(['required failure', batch.testSha]), ...(s.outcome === 'pending' ? { inFlight: true } : {}) }; },
  });
  e.trainV2 = s.controller('A');
  return e;
}
// scans: the front batch's stages 2-7 passed and published its own scans on H (gh.frontScans); false for a batch that ran none.
// batchRoute: what stage 8 read from its batch-route.json (bc982192); claimAssist: Native's claim assist (a claim joins the queue).
async function stage8(t, e, b, { trainLanding = { landing: 'push', batchMax: 4, unreadable: false }, mode = () => 'normal', scans = true, batchRoute = null, claimAssist = null,
  admission = e.admission } = {}) {
  e.now += 60_000;
  const claim = pr => e.claimGeneration ?? { claimId: e.claimFor(pr), fence: 3, epoch: 1, expiresAt: iso(e.now + 3_600_000) };
  const jobs = batchJobsV2({ repo: REPO, pr: b.pr, headSha: b.headSha, baseSha: b.baseSha, testSha: b.testSha, sourceManifestSha256: SOURCE, createdAt: iso(e.now), attempt: b.attempt });
  if (scans) e.gh.frontScans(jobs);
  e.journal ??= await EffectJournal.open(path.join(await tempDir(t), 'effects'));
  const publisher = createFixtureControlPublisherV2({ github: e.gh, journal: e.journal, trainMode: 'on', batchClaim: claimGeneration(claim(b.pr)), slotNative: e.native.port,
    sweepStore: e.store, greenLedger: e.ledger, pullsUpdatedSince: cursor => e.gh.readPullsUpdatedSince(cursor),
    admission: admission ?? { async evaluatePr(job, packet, options) {
      const front = e.queue[0] === job.pr;
      options?.scheduling?.({ mergeQueue: { entered: e.queue.includes(job.pr), state: front ? 'head' : 'waiting', position: e.queue.indexOf(job.pr) + 1 }, claimExpiresAt: iso(e.now + 3_600_000) });
      const { observationSha256, ...base } = admittedFacts(job, claim(job.pr), packet, { domain: 'fixture', mergeQueueHead: front, batchClaim: options?.batchClaim, observedAt: e.now, slotUntil: e.now + 600_000 });
      const facts = { ...base, mode: { state: mode(job.pr), layer: 'code', policyVersion: 1 } };
      return { ...facts, observationSha256: digest(facts) };
    } },
    assertLive() {}, record() {}, authority: {}, clock: e.clock, sleep: e.sleep, trainLanding, landing: e.port, batchRoute, claimAssist });
  return publisher.publishPair([jobs['control-admission'], jobs['control-merge-slot']], { waitUntil: e.now + 90_000 });
}
// The executor's part: a front batch runs (stages 1-7 pass), stage 8 answers; a final PR failure is stage 10's next frontOutcome.
// first: a front batch a stage 10 before the drive opened (bc982192 parked-front: stage 10 counts an opened batch running until the
// resident reports its end, so the resident here runs it, as the real one does, before the next stage 10).
async function drive(t, e, { until, steps = 40, opened = null, first = null }) {
  const log = [];
  let outcome = null;
  for (let i = 0; i < steps && !until(); i++) {
    let b = first;
    first = null;
    if (!b) {
      const r = await stage10(e, outcome); outcome = null;
      log.push(['10', r.facts.decision, r.facts.openFrontBatch?.pr ?? null, r.facts.landing?.adopted ?? null]);
      b = r.facts.openFrontBatch;
      if (!b) continue;
      if (opened) await opened(r, b);
    }
    const members = typeof e.store.landingBatchByTest === 'function' ? (await e.store.landingBatchByTest(b.testSha))?.members.map(m => m.pr) ?? null : null;
    const p = await stage8(t, e, b);
    log.push(['8', p.status, p.reason ?? null, members]);
    if (p.status === 'BLOCKED' && p.reason === 'TRAIN_LANDING_CHECK_FAILED') outcome = { pr: b.pr, headSha: b.headSha, testSha: b.testSha, attempt: b.attempt, code: p.reason, frontFailed: true };
  }
  return log;
}

test('push: two PRs sharing one Task current claim land in stable sequence without dropping the second PR', async t => {
  const e = await world(t, { prs: [910, 911], sharedClaim: true });
  const log = await drive(t, e, { until: () => e.queue.length === 0, steps: 8 });
  assert.deepEqual(log.filter(l => l[0] === '8').map(l => l[3]), [[910], [911]], JSON.stringify(log));
  assert.deepEqual(e.adopted.map(a => a[0]), [910, 911]);
  assert.ok(e.W.pulls.get(910).merged && e.W.pulls.get(911).merged);
});

test('push: Native rider bindings land when bodies are missing or name another claim and scope', async t => {
  const e = await world(t, { prs: [910, 911, 912] });
  e.W.pulls.get(910).body = null;
  e.W.pulls.get(911).body = 'No trailers';
  e.W.pulls.get(912).body = `Clued-Work-Claim: ${claimOf(999)}\nClued-Work-Scope: global`;
  const log = await drive(t, e, { until: () => e.queue.length === 0, steps: 6 });
  assert.deepEqual(log.filter(l => l[0] === '8').map(l => l[3]), [[910, 911, 912]], JSON.stringify(log));
  assert.equal(e.queue.length, 0);
});

test('push: an admission green and advisory trailer cannot admit an unbound rider', async t => {
  const e = await world(t, { prs: [910, 911] });
  e.native.bindings.delete(911);
  let batch;
  for (let i = 0; i < 6 && !batch; i++) batch = (await stage10(e)).facts.openFrontBatch;
  assert.ok(batch);
  assert.deepEqual((await e.store.landingBatchByTest(batch.testSha)).members.map(m => m.pr), [910]);
  assert.equal(e.W.pulls.get(911).merged, false);
});

// D6 (Fable 2026-11-19 §1 items 7, 8): the first batch stage 10 opens, as the members it recorded (front first).
async function firstBatch(e) {
  let batch;
  for (let i = 0; i < 6 && !batch; i++) batch = (await stage10(e)).facts.openFrontBatch;
  assert.ok(batch, 'a front batch opens');
  return batch;
}
async function firstBatchMembers(e) {
  return (await e.store.landingBatchByTest((await firstBatch(e)).testSha)).members.map(m => m.pr);
}
const LAYER = paths => (paths.some(p => p.startsWith('scripts/ci/')) ? 'protected' : 'code');

test('push D6 §1.7: a PR whose auto-merge is off never rides; the batch takes the next rider instead', async t => {
  const e = await world(t, { prs: [910, 911, 912] });
  e.W.pulls.get(911).autoMerge = false;
  assert.deepEqual(await firstBatchMembers(e), [910, 912]);
  assert.equal(e.W.pulls.get(911).merged, false);
});

test('push D6 §1.8: a protected-layer PR is never batched: a protected rider (or one whose paths cannot be read) is left out, a protected front goes alone', async t => {
  const rider = await world(t, { prs: [910, 911, 912, 913] });
  rider.layerOfPaths = LAYER;
  rider.W.pulls.get(911).paths = ['scripts/ci/x.mjs'];
  rider.W.pulls.get(912).paths = null; // unreadable counts as protected
  assert.deepEqual(await firstBatchMembers(rider), [910, 913], 'protected and unreadable riders stay out');
  const front = await world(t, { prs: [910, 911, 912] });
  front.layerOfPaths = LAYER;
  front.W.pulls.get(910).paths = ['a.txt', 'scripts/ci/x.mjs'];
  assert.deepEqual(await firstBatchMembers(front), [910], 'a protected front is a batch of one');
  const unread = await world(t, { prs: [910, 911] });
  unread.layerOfPaths = LAYER;
  unread.W.pulls.get(910).paths = null;
  assert.deepEqual(await firstBatchMembers(unread), [910], 'a front whose paths cannot be read is a batch of one');
});

test('push: three queued PRs -> one batch -> main fast-forwarded to the tested S -> all three marked merged and adopted', async t => {
  const e = await world(t, { prs: [910, 911, 912] });
  const log = await drive(t, e, { until: () => e.queue.length === 0, steps: 6 });
  const landings = log.filter(l => l[0] === '8');
  assert.equal(landings.length, 1, JSON.stringify(log));
  assert.deepEqual(landings[0], ['8', 'SETTLED', null, [910, 911, 912]], JSON.stringify(log));
  const S = e.W.pushes.at(-1);
  assert.equal(e.main(), S, 'main is exactly the tested S');
  assert.deepEqual(e.W.commits.get(S).parents.length, 2);
  assert.ok([910, 911, 912].every(pr => e.W.ancestor(e.head(pr), S)), 'every member head is in S');
  assert.deepEqual([910, 911, 912].map(pr => e.W.pulls.get(pr).merged), [true, true, true], 'GitHub marks all three merged');
  assert.deepEqual(e.adopted.map(a => a[0]).sort(), [910, 911, 912]);
  assert.ok(e.adopted.every(a => a[1] === S), 'adopted with S');
  assert.equal(e.adopted.at(-1)[0], 910, 'the front (slot holder) is adopted last');
  assert.equal([...e.gh.world.checks.values()].filter(c => c.name === 'whimwren-merge-slot').length, 0, 'push writes no merge-slot green');
});

test('push: the middle PR breaks the combination -> bisection -> the other two land, the middle one is reported failed', async t => {
  // 911 is fine alone (its own CI is green) but fails together with 910: a semantic conflict only the batch's S shows.
  const e = await world(t, { prs: [910, 911, 912], bad: set => set.has('910') && set.has('911') });
  const log = await drive(t, e, { until: () => e.queue.length === 0, steps: 30 });
  const batches = log.filter(l => l[0] === '8').map(l => [l[1], l[2], l[3]]);
  assert.deepEqual(batches[0], ['BLOCKED', 'TRAIN_LANDING_CHECK_FAILED', [910, 911, 912]], JSON.stringify(log));
  assert.deepEqual(batches[1], ['BLOCKED', 'TRAIN_LANDING_CHECK_FAILED', [910, 911]], 'bisection: the first half');
  assert.deepEqual(batches[2], ['SETTLED', null, [910]], JSON.stringify(log));
  assert.deepEqual(e.failed, [911], JSON.stringify(log));
  assert.deepEqual([910, 911, 912].map(pr => e.W.pulls.get(pr).merged), [true, false, true]);
  assert.ok(!e.W.ancestor(e.head(911), e.main()), '911 never reached main');
  assert.ok(e.W.ancestor(e.head(910), e.main()) && e.W.ancestor(e.head(912), e.main()));
  assert.ok(!e.W.content.get(e.main()).has('911'));
  assert.deepEqual(e.adopted.map(a => a[0]).sort(), [910, 912]);
  // every commit main ever pointed at was a tested S of a batch this node recorded
  for (const s of e.W.pushes.filter(s => e.W.ancestor(s, e.main()))) assert.ok(await e.store.landingBatchByTest?.(s), s);
});

// FABLE-r3-batch2-gate F2, F3 (修复前必红: before the fix the job refuses the field): frontOutcome carries frontFailed. true (a final
// deterministic-pr failure) or false (the batch ended clean, say TRAIN_BATCH_CHANGED at stage 8, or its row was ignored): a batch of several
// members is bisected on either, never touch failed, and its plan is no longer TRAIN_FRONT_BATCH_RUNNING. F2 changed with
// FABLE-train-property-decisions-20261124 §6 (burned passenger): before, false meant no bisection, and a rider that can never pass stage 8
// had the same members reopened every round until DAILY_BATCH_LIMIT.
for (const frontFailed of [false, true]) test(`R3 batch 2 ${frontFailed ? 'F3' : 'F2'}: a batch of three ended (frontFailed ${frontFailed}) -> bisection, no touch failed`, async t => {
  const e = await world(t, { prs: [910, 911, 912] });
  let b = null;
  for (let i = 0; i < 6 && !b; i++) b = (await stage10(e)).facts.openFrontBatch;
  assert.ok(b, 'a batch opened');
  assert.deepEqual((await e.store.landingBatchByTest(b.testSha)).members.map(m => m.pr), [910, 911, 912]);
  const code = frontFailed ? 'TRAIN_LANDING_CHECK_FAILED' : 'TRAIN_BATCH_CHANGED';
  const r = await stage10(e, { pr: b.pr, headSha: b.headSha, testSha: b.testSha, attempt: b.attempt, code, frontFailed });
  const after = await e.store.readLandingState();
  assert.deepEqual(e.failed, [], 'no touch failed for a batch of several');
  assert.notEqual(r.facts.decision, 'TRAIN_FRONT_BATCH_RUNNING', JSON.stringify(r.facts));
  assert.deepEqual(r.facts.landing?.bisect?.failed, [910, 911, 912], JSON.stringify(r.facts.landing));
  assert.deepEqual(after.suspect?.map(m => m.pr), [910, 911, 912], JSON.stringify(after));
  assert.ok(after.handled.includes(b.testSha));
});

test('push: main moved by someone else between the check and the write -> the fast-forward is refused -> retested on the new main -> lands', async t => {
  const e = await world(t, { prs: [910] });
  let other = null;
  e.W.beforeFastForward = () => {
    // another writer pushes a commit on top of T just before the train's PATCH
    other = h('other');
    e.W.commits.set(other, { sha: other, tree: h('tree:other'), parents: [e.main()] }); e.W.content.set(other, new Set(['other']));
    e.W.refs.set('heads/main', other);
  };
  const log = await drive(t, e, { until: () => e.queue.length === 0, steps: 8 });
  const tries = log.filter(l => l[0] === '8');
  assert.deepEqual(tries[0], ['8', 'BLOCKED', 'RESIDENT_BASE_MOVED', [910]], JSON.stringify(log));
  assert.equal(e.W.pushes.length, 2, JSON.stringify(log));
  assert.notEqual(e.W.pushes[0], e.W.pushes[1], 'the second S is a new test commit on the new main');
  assert.deepEqual(e.W.commits.get(e.W.pushes[1]).parents, [other, e.head(910)]);
  assert.equal(e.main(), e.W.pushes[1]);
  assert.equal(e.W.pulls.get(910).merged, true);
  assert.deepEqual(e.adopted, [[910, e.W.pushes[1]]]);
});

// ---- ADR 0019 /4 描述符：原 residentEngine/stageFileOf/residentDescriptor 直接驱动 WindowsEngine（engine-windows.mjs）与
// train.mjs 的 front 绑定，两者随常驻执行器在 PR-A 删除；这里的 /4 不再由常驻写，故三个 helper 与使用它们的用例一并删除。
// 仍留在线上的 Source 侧 /4 判定（batchChainOk、validateTrainFacts、train-landing.mjs）由其余用例覆盖。


// 已删：ADR 0019 的两条用例（batchMax 3 的 /4 链、以及退化为 /3 的 fail closed）都经 residentEngine 的
// WindowsEngine + train.mjs#openFrontBatchOf/chainOfFront 驱动，这些模块随常驻执行器在 PR-A 删除。



test('ADR 0019 train facts: openFrontBatch members must describe the batch (front first, distinct, 2..4); any other shape is refused', async t => {
  const e = await world(t, { prs: [940, 941] });
  const r = await stage10(e);
  const f = r.facts, b = f.openFrontBatch;
  assert.deepEqual(b.members, [940, 941].map(pr => ({ pr, headSha: e.head(pr) })));
  validateTrainFacts(f);
  // 常驻侧的 openFrontBatchOf 随 train.mjs 在 PR-A 删除：现在只有 Source 的 validateTrainFacts 判这个形状（下方逐条 refuse）。
  assert.equal(b.members.length, 2);
  const bads = [b.members.slice(0, 1), [...b.members].reverse(), [b.members[0], b.members[0]], [b.members[0], { ...b.members[1], pr: b.members[0].pr }],
    [b.members[0], { ...b.members[1], headSha: b.testSha }], [b.members[0], { ...b.members[1], claimId: 'x' }], [b.members[0], { pr: 941, headSha: 'z'.repeat(40) }],
    [...b.members, ...[1, 2, 3, 4].map(n => ({ pr: 950 + n, headSha: h(`x${n}`) }))], 'members'];
  for (const members of bads) {
    assert.throws(() => validateTrainFacts({ ...f, openFrontBatch: { ...b, members } }), /invalid_train_facts/, JSON.stringify(members));
  }
  // one member: no members key at all (descriptor /3)
  const one = await world(t, { prs: [960] });
  const r1 = await stage10(one);
  assert.equal(Object.hasOwn(r1.facts.openFrontBatch, 'members'), false);
});

test('ADR 0019 review 3, fail closed: staging.tmp moved by someone else between two of the train\'s merges -> no batch (never a step the train did not merge)', async t => {
  const e = await world(t, { prs: [970, 971, 972] });
  let merges = 0;
  e.W.beforeMerge = () => {
    if (++merges !== 2) return;
    // after the front's merge, another writer forces staging.tmp to E: the right shape ([T, H970]) with content nobody admitted
    const T = e.main(), E = h('evil-step');
    e.W.commits.set(E, { sha: E, tree: h('tree:evil'), parents: [T, e.head(970)] });
    e.W.content.set(E, new Set(['970', 'evil']));
    e.W.refs.set('heads/whimwren-train/staging.tmp', E);
  };
  const r = await stage10(e);
  assert.notEqual(r.facts.decision, 'OPEN_FRONT_BATCH', JSON.stringify(r.facts));
  assert.equal(r.facts.decision, 'FRONT_TEST_MERGE_NOT_READY');
  assert.equal(r.facts.openFrontBatch, null);
  assert.equal(e.W.pushes.length, 0, 'main never moves');
});

// ---- fail closed: every refusal below writes nothing to main and nothing to GitHub's checks ----
async function opened(t, prs = [910, 911, 912], o = {}) {
  const e = await world(t, { prs, ...o });
  const r = await stage10(e);
  assert.equal(r.facts.decision, 'OPEN_FRONT_BATCH', JSON.stringify(r.facts));
  return { e, b: r.facts.openFrontBatch, T: e.main() };
}
const untouched = (e, T) => {
  assert.equal(e.main(), T, 'main unchanged');
  assert.equal([...e.gh.world.checks.values()].filter(c => c.name === 'whimwren-merge-slot').length, 0, 'no merge-slot green');
};

// 已删：原 «N9 E10: the same S parks on timeout, is re-run by the lane, and lands without blaming a PR» 用例同时驱动
// AssistantRerunner/AdmissionRerunState/decide（admission-rerun.mjs）、ResidentExecutor（executor.mjs#driveReserved/resumeParked）
// 与 train.mjs#openFrontBatchOf，这些模块随常驻执行器在 PR-A 删除；N9 E11（下一条）只走 Source 侧，保留。


test('N9 E11: a real failure on S fails at once, with no grace (块 F)', async t => {
  const { e, b, T } = await opened(t);
  const check = [...e.W.checks.values()].find(c => c.head_sha === b.testSha && c.app.id === ACTIONS);
  Object.assign(check, { conclusion: 'failure', completed_at: iso(e.now) });
  const first = await stage8(t, e, b);
  assert.deepEqual([first.reason, first.sideEffects], ['TRAIN_LANDING_CHECK_FAILED', 0]);
  untouched(e, T);
});

test('push: same-tree H with missing or skipped project CI lands using the green checks on S', async t => {
  for (const headChecks of ['missing', 'skipped']) await t.test(headChecks, async t => {
    const { e, b } = await opened(t, [910]);
    assert.notEqual(b.headSha, b.testSha);
    assert.equal(e.W.commits.get(b.headSha).tree, e.W.commits.get(b.testSha).tree);
    for (const [id, c] of e.W.checks) if (c.head_sha === b.headSha && c.app.id === ACTIONS) {
      if (headChecks === 'missing') e.W.checks.delete(id);
      else c.conclusion = 'skipped';
    }
    assert.ok([...e.W.checks.values()].some(c => c.head_sha === b.testSha && c.app.id === ACTIONS && c.conclusion === 'success'));
    const p = await stage8(t, e, b, { trainLanding: { landing: 'push', batchMax: 1, unreadable: false } });
    assert.equal(p.status, 'SETTLED', JSON.stringify(p));
    assert.equal(p.landed.mainSha, b.testSha);
    assert.deepEqual(e.W.pushes, [b.testSha]);
    assert.equal(e.main(), b.testSha);
  });
});

test('push, fail closed: green checks on same-tree H cannot replace missing, pending or failed checks on S', async t => {
  for (const testChecks of ['missing', 'pending', 'failed']) await t.test(testChecks, async t => {
    const { e, b, T } = await opened(t, [910]);
    assert.equal(e.W.commits.get(b.headSha).tree, e.W.commits.get(b.testSha).tree);
    for (const [id, c] of e.W.checks) if (c.head_sha === b.testSha && c.app.id === ACTIONS) {
      if (testChecks === 'missing') e.W.checks.delete(id);
      else Object.assign(c, { status: testChecks === 'pending' ? 'in_progress' : 'completed', conclusion: testChecks === 'pending' ? null : 'failure' });
    }
    const p = await stage8(t, e, b, { trainLanding: { landing: 'push', batchMax: 1, unreadable: false } });
    assert.deepEqual([p.status, p.reason, p.sideEffects], ['BLOCKED', testChecks === 'failed' ? 'TRAIN_LANDING_CHECK_FAILED' : 'TRAIN_LANDING_CHECKS_PENDING', 0]);
    untouched(e, T);
    assert.deepEqual(e.W.pushes, []);
  });
});

test('github-merge: same-tree H keeps its publication path when project CI is missing on S', async t => {
  const { e, b, T } = await opened(t, [910]);
  assert.equal(e.W.commits.get(b.headSha).tree, e.W.commits.get(b.testSha).tree);
  for (const [id, c] of e.W.checks) if (c.head_sha === b.testSha && c.app.id === ACTIONS) e.W.checks.delete(id);
  const p = await stage8(t, e, b, { trainLanding: { landing: 'github-merge', batchMax: 1, unreadable: false } });
  assert.equal(p.status, 'SETTLED', JSON.stringify(p));
  assert.equal(e.main(), T);
  assert.deepEqual(e.W.pushes, []);
  assert.ok([...e.gh.world.checks.values()].some(c => c.head_sha === b.headSha && c.name === 'whimwren-merge-slot' && c.conclusion === 'success'));
});

test('push, fail closed: a batch of several PRs never gets a merge-slot green from a stage 8 that does not push (github-merge, or a landing file it cannot read)', async t => {
  const { e, b, T } = await opened(t);
  assert.equal((await e.store.landingBatchByTest(b.testSha)).members.length, 3);
  const merge = await stage8(t, e, b, { trainLanding: { landing: 'github-merge', batchMax: 1, unreadable: false } });
  assert.deepEqual([merge.status, merge.reason, merge.sideEffects], ['BLOCKED', 'TRAIN_BATCH_WITHOUT_PUSH', 0]);
  const broken = await stage8(t, e, b, { trainLanding: { landing: 'github-merge', batchMax: 1, unreadable: true } });
  assert.deepEqual([broken.status, broken.reason, broken.sideEffects], ['BLOCKED', 'TRAIN_MODE_UNREADABLE', 0]);
  untouched(e, T); assert.equal(e.W.pushes.length, 0);
});

test('push, fail closed: main without the fast-forward-only, no-deletion or train-only rule parks the batch (TRAIN_LANDING_RULES_MISSING), never a current-path green', async t => {
  for (const drop of ['non_fast_forward', 'deletion', 'whimwren-train-landed']) await t.test(drop, async t => {
    const { e, b, T } = await opened(t);
    const read = e.gh.readBranchRules;
    e.gh.readBranchRules = async () => {
      const r = await read();
      r.rules = r.rules.filter(x => x.type !== drop).map(x => (x.type !== 'required_status_checks' ? x
        : { ...x, parameters: { ...x.parameters, required_status_checks: x.parameters.required_status_checks.filter(c => c.context !== drop) } }));
      return r;
    };
    const p = await stage8(t, e, b);
    // 块 C: without whimwren-train-landed the route parks too (the github-merge route is gone)
    assert.deepEqual([p.status, p.reason, p.sideEffects], ['BLOCKED', 'TRAIN_LANDING_RULES_MISSING', 0]);
    untouched(e, T); assert.equal(e.W.pushes.length, 0);
  });
});

const greens = (e, sha) => [...e.gh.world.checks.values()].filter(c => c.head_sha === sha && c.name === 'whimwren-merge-slot' && c.conclusion === 'success');
const PUSH1 = Object.freeze({ landing: 'push', batchMax: 1, unreadable: false });
const TODAY_MISSING = ['independent_ruleset_missing', 'train_landed_check_missing', 'main_app_cannot_bypass'];
// Fable 11-21 open points §5: stage 10 reads the bypass states every round too, so it names what push lacks as stage 8 does
const S10_TODAY_MISSING = TODAY_MISSING;

test('three ways, today (no independent ruleset, no whimwren-train-landed, the App cannot bypass main): 块 C — no github-merge route, a push-capable package parks naming what push lacks', async t => {
  const { e, b, T } = await opened(t, [910], { rules: 'today' });
  // stage 10 still built the candidate merge commit S and pointed clued-train/staging at it: the four checks ran on S by their own names
  assert.equal(e.W.refs.get('heads/whimwren-train/staging'), b.testSha, 'the rehearsal S is on the staging ref');
  const p = await stage8(t, e, b, { trainLanding: PUSH1 });
  assert.deepEqual([p.status, p.reason, p.missing, p.sideEffects], ['BLOCKED', 'TRAIN_LANDING_RULES_MISSING', TODAY_MISSING, 0], JSON.stringify(p));
  assert.ok(p.missing.includes('train_landed_check_missing'));
  assert.deepEqual(e.W.pushes, [], 'nothing pushed to main');
  assert.equal(e.main(), T);
  assert.equal(greens(e, b.headSha).length, 0, 'no merge-slot green on H');
  const s10 = (await stage10(e)).facts;
  assert.deepEqual([s10.landing?.route, s10.landing?.missing], ['park', S10_TODAY_MISSING], JSON.stringify(s10.landing));
  assert.deepEqual(e.adopted, []);
});

// Rereview of R3, item 3 (修复前必红: stage 8's green-time check off, today's rules go green): a front batch that ran no scan (H carries none
// of this App's) while main's rules require them from this App: stage 8 writes no green and pushes nothing, the batch ends
// (TRAIN_BATCH_CHANGED); the same on push's rules.
test('R3 problem A, three ways: H without this App\'s scans -> no green on today\'s rules, no push on push\'s rules', async t => {
  for (const rules of ['today', 'push']) await t.test(rules, async t => {
    const { e, b, T } = await opened(t, [910], { rules });
    const p = await stage8(t, e, b, { trainLanding: PUSH1, scans: false });
    assert.deepEqual([p.status, p.reason, p.sideEffects], ['BLOCKED', 'TRAIN_BATCH_CHANGED', 0], JSON.stringify(p));
    assert.equal(greens(e, b.headSha).length, 0, 'no merge-slot green on H');
    assert.equal([...e.gh.world.checks.values()].filter(c => c.name === 'whimwren-admission-verified').length, 0);
    assert.deepEqual(e.W.pushes, [], 'nothing pushed to main');
    assert.equal(e.main(), T);
  });
});

// Rereview of R3, item 1 (修复前必红): push lands under the rules it read last. landOne reads the train facts (main's rules once), then
// main's rules again for the route; the scans went back from GitHub Actions to this App between those two reads (they had been pinned to
// Actions just after this stage 8 chose push). H carries this App's scans of another run (not this front's own, never reusable): the
// green-time check (any job of this App) passes; before the fix the push check took the first read's appScans ([]) and pushed S with no
// scan of this front subject. Now it checks against the second read: nothing lands, the batch ends (TRAIN_BATCH_CHANGED).
test('R3 problem A, push: scans pinned back from Actions to this App between landOne\'s two reads of the rules -> S is not pushed', async t => {
  const { e, b, T } = await opened(t, [910]);
  for (const name of ['gitleaks', 'trivy', 'contract-placement']) { const id = e.W.nextCheck++; e.W.checks.set(id, { id, app: { id: APP }, name, head_sha: b.headSha, status: 'completed', conclusion: 'success' }); }
  const toActions = rules => rules.map(r => (r.type !== 'required_status_checks' ? r : { ...r, parameters: { ...r.parameters,
    required_status_checks: r.parameters.required_status_checks.map(c => (['gitleaks', 'trivy', 'contract-placement'].includes(c.context) ? { ...c, integration_id: ACTIONS } : c)) } }));
  // phase: 'app' until the route read (its ruleset reads), then one read pinned to Actions (landOne's train facts), then this App again
  let phase = 'app';
  const read = e.gh.readBranchRules, readRuleset = e.gh.readRuleset;
  e.gh.readRuleset = async id => { if (phase === 'app') phase = 'next'; return readRuleset(id); };
  e.gh.readBranchRules = async () => {
    const r = await read();
    if (phase !== 'next') return r;
    phase = 'back';
    return { ...r, rules: toActions(r.rules) };
  };
  const p = await stage8(t, e, b, { trainLanding: PUSH1, scans: false });
  assert.equal(phase, 'back', 'landOne read the rules pinned to Actions once');
  assert.deepEqual([p.status, p.reason, p.sideEffects], ['BLOCKED', 'TRAIN_BATCH_CHANGED', 0], JSON.stringify(p));
  assert.deepEqual(p.missing, ['gitleaks', 'trivy', 'contract-placement']);
  assert.deepEqual(e.W.pushes, [], 'nothing pushed to main');
  untouched(e, T);
});

// R3 open item 2 (修复前必红): the three scans pinned to GitHub Actions with push's rules set up. Before the fix push's main ruleset was the
// one with all six pinned to this App: none, so stage 10 read park and stage 8 TRAIN_LANDING_RULES_MISSING, never landing. Now the main
// ruleset is found by the same pin rule as stages 8 and 10: stage 10 reads push with no scan required from this App, and stage 8 pushes S
// once its Actions scans passed on S (external checks); while gitleaks still runs on S it waits, a failed one fails the batch.
function scansFromActions(e) {
  e.W.rules = e.W.rules.map(r => (r.type !== 'required_status_checks' ? r : { ...r, parameters: { ...r.parameters,
    required_status_checks: r.parameters.required_status_checks.map(c => (SCANS.includes(c.context) ? { ...c, integration_id: ACTIONS } : c)) } }));
}
const actionsScanOn = (e, sha, name, o = {}) => { const id = e.W.nextCheck++; e.W.checks.set(id, { id, app: { id: ACTIONS }, name, head_sha: sha, status: 'completed', conclusion: 'success', completed_at: iso(e.now - 10 * 60_000), ...o }); return id; };
test('R3 open item 2: scans from GitHub Actions with push rules -> stage 10 reads push, stage 8 lands S once its Actions scans passed on S', async t => {
  for (const scan of ['passed', 'running', 'failed']) await t.test(scan, async t => {
    const e = await world(t, { prs: [910] });
    scansFromActions(e);
    const r = await stage10(e);
    assert.equal(r.facts.decision, 'OPEN_FRONT_BATCH', JSON.stringify(r.facts));
    assert.deepEqual([r.facts.landing?.route, r.facts.landing?.missing, r.facts.rules?.appScans], ['push', [], []], JSON.stringify([r.facts.landing, r.facts.rules]));
    const b = r.facts.openFrontBatch, T = e.main();
    for (const name of SCANS) actionsScanOn(e, b.testSha, name, name !== 'gitleaks' || scan === 'passed' ? {}
      : scan === 'running' ? { status: 'in_progress', conclusion: null, completed_at: null } : { conclusion: 'failure' });
    // the front ran no scan (none is required from this App): its stage 8 has none on H
    const p = await stage8(t, e, b, { trainLanding: PUSH1, scans: false });
    if (scan === 'passed') {
      assert.equal(p.status, 'SETTLED', JSON.stringify(p));
      assert.deepEqual(e.W.pushes, [b.testSha]);
      assert.equal(e.main(), b.testSha);
      assert.equal(greens(e, b.headSha).length, 0, 'push writes no merge-slot green');
    } else {
      assert.deepEqual([p.status, p.reason, p.sideEffects], ['BLOCKED', scan === 'running' ? 'TRAIN_LANDING_CHECKS_PENDING' : 'TRAIN_LANDING_CHECK_FAILED', 0], JSON.stringify(p));
      assert.deepEqual(e.W.pushes, []);
      untouched(e, T);
    }
  });
});

// Fable 11-21 应修 1: a merge-slot green counts only on the current path. #1192's shape on today's rules (the front alone in the queue, its
// head without ci-suites-windows): stage 8 wrote the current path's pair on H and GitHub cannot merge it. Then the Owner saves C. Before the
// fix stage 10 read the leftover green as "green, wait for merge" (no rules given on route push, so the merge slot alone was green) and
// waited for Native's hard cap; now it opens the front batch and stage 8 pushes S.
const MIN = 60_000;
function leftoverGreen(e) {
  const H = e.head(910);
  for (const [id, c] of e.W.checks) if (c.head_sha === H && c.name === 'ci-suites-windows') e.W.checks.delete(id);
  for (const name of ['gitleaks', 'trivy', 'contract-placement']) { const id = e.W.nextCheck++; e.W.checks.set(id, { id, app: { id: APP }, name, head_sha: H, status: 'completed', conclusion: 'success' }); }
  const slotCalls = [];
  e.native.port.yieldSlot = async i => { slotCalls.push(['yield', i.pr, i.reason ?? null]); return { onDuty: true, yielded: false }; };
  const returnSlot = e.native.port.returnSlot;
  e.native.port.returnSlot = async i => { slotCalls.push(['return', i.pr]); return returnSlot(i); };
  return { H, slotCalls };
}

// Fable 11-21 应修 1 (T3): the switch to C at every point of a front's way, each ending in a landing with no person and in a bounded number of
// rounds. The executor here is production's: a batch stage 10 opens goes to stage 8 at once; a park (zero effects) is tried again after
// PARK_RETRY_MS (10 minutes first); a final PR failure is the next stage 10's frontOutcome; a SETTLED current-path pair is done (GitHub
// cannot merge H: it misses ci-suites-windows, #1192's shape). Stage 10 runs every 4 minutes besides.
async function untilLanded(t, e, { batch = null, rounds = 30 } = {}) {
  const T = e.main(), log = [];
  let parked = batch ? { b: batch, at: e.now } : null, outcome = null;
  for (let i = 0; i < rounds && e.main() === T; i++) {
    if (parked && e.now >= parked.at) {
      const { b } = parked; parked = null;
      const p = await stage8(t, e, b);
      log.push(['8', p.status, p.reason ?? null]);
      if (p.status === 'BLOCKED' && p.reason === 'TRAIN_LANDING_CHECK_FAILED') outcome = { pr: b.pr, headSha: b.headSha, testSha: b.testSha, attempt: b.attempt, code: p.reason, frontFailed: true };
      else if (p.status === 'BLOCKED' && p.sideEffects === 0) parked = { b, at: e.now + 10 * MIN };
      continue;
    }
    const r = await stage10(e, outcome); outcome = null;
    log.push(['10', r.facts.decision]);
    if (r.facts.openFrontBatch) parked = { b: r.facts.openFrontBatch, at: e.now };
    else e.now += 4 * MIN;
  }
  if (e.main() !== T) { const r = await stage10(e); log.push(['10', r.facts.decision]); }
  return log;
}
test('应修 1 (T3): the switch to C at every point of the front\'s way -> no person, a bounded number of rounds, landed', async t => {
  const landed = async (t, e, slotCalls, start, log) => {
    assert.equal(e.W.pushes.at(-1), e.main(), `main is the pushed S: ${JSON.stringify(log)}`);
    assert.deepEqual(e.adopted.map(a => a[0]), [910], JSON.stringify(log));
    assert.deepEqual(slotCalls, [], `no yield, no return: ${JSON.stringify(log)}`);
    t.diagnostic(`${Math.round((e.now - start) / MIN)} minutes after the switch: ${JSON.stringify(log)}`);
  };
  await t.test('before stage 10 opens the batch', async t => {
    const e = await world(t, { prs: [910], rules: 'today' });
    const { slotCalls } = leftoverGreen(e);
    e.W.setRules('push');
    const start = e.now, log = await untilLanded(t, e);
    await landed(t, e, slotCalls, start, log);
  });
  // failS: the rehearsal S could not be built (clued-train/staging cannot be pointed), so the batch opens on GitHub's test merge, not on
  // clued-train/staging, with no landing-batch record (rehearsalOnly). park: the batch opens while the rules read back as park (the same
  // swallowed composition, Fable 11-21 open points §1's second source).
  const openedThenSwitched = async (t, { failS, park = false, rounds = 30 }) => {
    const e = await world(t, { prs: [910], rules: park ? 'push' : 'today' });
    if (park) e.W.rulesets.set(MAIN_RS, { id: MAIN_RS, currentUserCanBypass: 'never' });
    const { slotCalls } = leftoverGreen(e);
    const pointRef = e.port.pointRef;
    if (failS) e.port.pointRef = async () => { throw Object.assign(new Error('github_http_502'), { code: 'github_http_502' }); };
    const r = await stage10(e);
    assert.equal(r.facts.decision, 'OPEN_FRONT_BATCH', JSON.stringify(r.facts));
    if (park) assert.equal(r.facts.landing?.route, 'park');
    const b = r.facts.openFrontBatch;
    if (failS) {
      assert.equal(b.testSha, e.W.merge(e.main(), e.head(910)), 'GitHub\'s test merge');
      assert.notEqual(e.W.refs.get('heads/whimwren-train/staging'), b.testSha, 'S is not on clued-train/staging');
      assert.equal(await e.store.landingBatchByTest(b.testSha), null, 'no landing-batch record');
      e.port.pointRef = pointRef;
    }
    if (park) e.W.rulesets.set(MAIN_RS, { id: MAIN_RS, currentUserCanBypass: 'always' }); else e.W.setRules('push');
    const start = e.now;
    let log = [];
    if (failS) {
      // Fable 11-21 open points §1: route push, the running front batch's S not on clued-train/staging -> stage 10 attaches it this round
      const s10 = await stage10(e);
      assert.equal(s10.facts.landing?.route, 'push');
      assert.equal(s10.facts.decision, 'TRAIN_FRONT_BATCH_RUNNING', JSON.stringify(s10.facts));
      assert.equal(e.W.refs.get('heads/whimwren-train/staging'), b.testSha, 'the next stage 10 points clued-train/staging at S');
      const rec = await e.store.landingBatchByTest(b.testSha);
      assert.deepEqual(rec && [rec.frontPr, rec.frontHeadSha, rec.baseSha, rec.testTree, rec.attempt, rec.members.map(m => m.pr)],
        [910, b.headSha, b.baseSha, b.testTree, b.attempt, [910]], 'a landing-batch record of the front alone');
      log.push(['10', s10.facts.decision]);
    }
    log = [...log, ...await untilLanded(t, e, { batch: b, rounds })];
    await landed(t, e, slotCalls, start, log);
    if (failS) {
      assert.equal(e.main(), b.testSha, 'main is S');
      assert.ok(e.now - start < REQUIRED_CHECKS_MAX_WAIT_MS, `landed ${Math.round((e.now - start) / MIN)} minutes after the switch, under 60`);
    }
  };
  await t.test('after stage 10 opened on today\'s rules (S on clued-train/staging), before stage 8', t => openedThenSwitched(t, { failS: false }));
  // Review optional 6, ruled by Fable 11-21 open points §1: the rehearsal S could not be built, so the batch's S is GitHub's test merge, not
  // on clued-train/staging. Before the fix it never got its Actions checks once C was saved: stage 8 parked it on CHECKS_PENDING while stage
  // 10 read it as running up to the hard cap (about 220 minutes, then a turn_short yield). Now stage 10 attaches it to clued-train/staging.
  await t.test('after stage 10 opened on today\'s rules with S = GitHub\'s test merge (the rehearsal S could not be built), before stage 8',
    t => openedThenSwitched(t, { failS: true }));
  await t.test('park source: opened while the rules read park with S = GitHub\'s test merge, then the rules completed to push',
    t => openedThenSwitched(t, { failS: true, park: true }));
  // Not past the line: on the current path the same batch (S = GitHub's test merge) gets no ref and no landing-batch record from stage 10.
  await t.test('current path: the same running batch on GitHub\'s test merge -> stage 10 writes no ref', async t => {
    const e = await world(t, { prs: [910], rules: 'today' });
    const pointRef = e.port.pointRef, points = [];
    e.port.pointRef = async () => { throw Object.assign(new Error('github_http_502'), { code: 'github_http_502' }); };
    const r = await stage10(e);
    const b = r.facts.openFrontBatch;
    assert.equal(b.testSha, e.W.merge(e.main(), e.head(910)));
    e.port.pointRef = async (ref, s) => { points.push([ref, s]); return pointRef(ref, s); };
    for (let i = 0; i < 3; i++) {
      e.now += 4 * MIN;
      const s10 = await stage10(e);
      assert.equal(s10.facts.decision, 'TRAIN_FRONT_BATCH_RUNNING', JSON.stringify(s10.facts));
    }
    assert.deepEqual(points, [], 'no ref written');
    assert.equal(await e.store.landingBatchByTest(b.testSha), null, 'no landing-batch record');
  });
  // A merge-slot success another job left on H before C (an S = H job, or a turn H lost), H not the front yet. Two moments: the green is
  // still a success when H becomes the front (the 应修 1 state), or the sweep revoked it first (H was neither the front nor in main).
  const promoted = async (t, { revokedFirst }) => {
    const e = await world(t, { prs: [909, 910], rules: 'push' });
    e.trainLanding = { landing: 'push', batchMax: 1, batchChain: false, unreadable: false }; // 909 alone, then 910 is the front
    const { H, slotCalls } = leftoverGreen(e);
    const green = () => { const id = Math.max(100, ...e.gh.world.checks.keys()) + 1;
      e.gh.world.checks.set(id, { id, app: { id: APP }, name: 'whimwren-merge-slot', head_sha: H, status: 'completed', conclusion: 'success',
        started_at: iso(e.now - 30 * MIN), completed_at: iso(e.now - 30 * MIN) }); return id; };
    const id = revokedFirst ? green() : null;
    const start = e.now;
    const first = await untilLanded(t, e);
    assert.deepEqual(e.adopted.map(a => a[0]), [909], JSON.stringify(first));
    if (revokedFirst) assert.equal(e.gh.world.checks.get(id).conclusion, 'failure', 'the sweep revoked it while 909 was the front');
    const late = revokedFirst ? null : green();
    const log = await untilLanded(t, e);
    t.diagnostic(`${Math.round((e.now - start) / MIN)} minutes, slot calls ${JSON.stringify(slotCalls)}${late ? `, the late green ended ${e.gh.world.checks.get(late).conclusion}` : ''}: ${JSON.stringify(log)}`);
    assert.equal(e.W.pushes.at(-1), e.main(), `main is the pushed S: ${JSON.stringify(log)}`);
    assert.deepEqual(e.adopted.map(a => a[0]), [909, 910], JSON.stringify(log));
    return slotCalls;
  };
  // main unchanged since that green (the job before H left the queue without landing): the green is still a success when H is the front.
  await t.test('a merge-slot green another job left on H, main unchanged, H the front', async t => {
    const e = await world(t, { prs: [910], rules: 'push' });
    const { H, slotCalls } = leftoverGreen(e);
    const id = Math.max(100, ...e.gh.world.checks.keys()) + 1;
    e.gh.world.checks.set(id, { id, app: { id: APP }, name: 'whimwren-merge-slot', head_sha: H, status: 'completed', conclusion: 'success',
      started_at: iso(e.now - 30 * MIN), completed_at: iso(e.now - 30 * MIN) });
    const start = e.now, log = await untilLanded(t, e);
    assert.equal(e.gh.world.checks.get(id).conclusion, 'success', 'the leftover green stayed a success');
    assert.equal(log[0][1], 'OPEN_FRONT_BATCH', JSON.stringify(log));
    assert.equal(e.W.pushes.at(-1), e.main(), `main is the pushed S: ${JSON.stringify(log)}`);
    assert.deepEqual(e.adopted.map(a => a[0]), [910], JSON.stringify(log));
    assert.deepEqual(slotCalls, [], 'no yield, no return');
    t.diagnostic(`${Math.round((e.now - start) / MIN)} minutes: ${JSON.stringify(log)}`);
  });
  // main moved (909 landed) before H became the front: stage 10 revokes the front head's green in that round (main moved) and opens.
  await t.test('the same green, main moved: the front before it lands, H is the front', async t => {
    assert.deepEqual(await promoted(t, { revokedFirst: false }), [], 'no yield, no return');
  });
  // Observed, not either 应修's state (no success is involved): the revoked merge slot on H is a failed required check to landable
  // (train-rules.mjs#requiredCheckFailure), so the new front asks Native to yield once; alone in the queue Native writes nothing and it lands.
  // Reported to Fable with the T3 results.
  await t.test('the same green revoked by the sweep before H becomes the front', async t => {
    assert.deepEqual(await promoted(t, { revokedFirst: true }), [['yield', 910, null]]);
  });
});


// Fable 11-21 open points §5: the precheck's P3 reads the bypass states from state\status.json (the receipts directory is not readable
// without elevation), so stage 10 reads them every round while push is in the package and its facts' landing carries them.
test('open points §5: stage 10 (push in the package) reads both bypass states every round and its facts carry landing.bypass, today and after C', async t => {
  let e = await world(t, { prs: [910], rules: 'today' });
  let r = await stage10(e);
  assert.equal(r.facts.landing?.route, 'park');
  assert.deepEqual(r.facts.landing?.bypass, { main: 'never', independent: 'absent' }, 'today: the App cannot bypass main, no independent ruleset');
  validateTrainFacts(r.facts);
  e = await world(t, { prs: [910], rules: 'today' });
  e.W.rulesets.set(FF_RS, { id: FF_RS, currentUserCanBypass: 'never' });
  e.W.rules = [...e.W.rules, { type: 'non_fast_forward', rulesetId: FF_RS, parameters: null }, { type: 'deletion', rulesetId: FF_RS, parameters: null }];
  r = await stage10(e);
  assert.deepEqual([r.facts.landing?.route, r.facts.landing?.bypass], ['park', { main: 'never', independent: 'never' }], 'the independent ruleset created (R1): never/never');
  e = await world(t, { prs: [910], rules: 'push' });
  r = await stage10(e);
  assert.deepEqual([r.facts.landing?.route, r.facts.landing?.bypass], ['push', { main: 'always', independent: 'never' }]);
  // a facts landing.bypass of another shape is refused by the shared validator
  for (const bypass of [{ main: 'x', independent: 'never' }, { main: 'never' }, { main: 'never', independent: 'never', other: 'never' }, 'never'])
    assert.throws(() => validateTrainFacts({ ...r.facts, landing: { ...r.facts.landing, bypass } }), undefined, JSON.stringify(bypass));
});

test('three ways: the three conditions all read back -> push lands, the stage-10 facts say so', async t => {
  const { e, b } = await opened(t, [910]);
  const p = await stage8(t, e, b, { trainLanding: PUSH1 });
  assert.equal(p.status, 'SETTLED', JSON.stringify(p));
  assert.deepEqual(e.W.pushes, [b.testSha]);
  assert.equal(greens(e, b.headSha).length, 0);
  const s10 = (await stage10(e)).facts;
  assert.deepEqual([s10.landing?.route, s10.landing?.missing], ['push', []], JSON.stringify(s10.landing));
});

test('three ways, fail closed: rules that cannot be read, or read only in part, park with the missing item named; no check, no push', async t => {
  const cases = {
    'rules reply incomplete': e => { e.gh.readBranchRules = async () => ({ complete: false, branch: 'main', rules: [] }); },
    'rule without its ruleset': e => { const r = e.gh.readBranchRules; e.gh.readBranchRules = async () => { const x = await r(); delete x.rules[0].rulesetId; return x; }; },
  };
  for (const [name, breakIt] of Object.entries(cases)) for (const kind of ['today', 'push']) await t.test(`${name} (${kind})`, async t => {
    const { e, b, T } = await opened(t, [910], { rules: kind });
    breakIt(e);
    const p = await stage8(t, e, b, { trainLanding: PUSH1 });
    assert.equal(p.status, 'BLOCKED', JSON.stringify(p));
    assert.equal(p.sideEffects, 0);
    // task bd07449b: a reply not given whole is a failed read (RULESET_READ_FAILED); rules read whole and not understood stay RULESET_UNREADABLE
    assert.ok(['TRAIN_LANDING_RULES_MISSING', name === 'rules reply incomplete' ? 'RULESET_READ_FAILED' : 'RULESET_UNREADABLE'].includes(p.reason), JSON.stringify(p));
    if (p.reason === 'TRAIN_LANDING_RULES_MISSING') assert.ok(Array.isArray(p.missing) && p.missing.length > 0 && p.missing.every(m => /unreadable/.test(m)), JSON.stringify(p.missing));
    untouched(e, T); assert.deepEqual(e.W.pushes, []);
  });
});

test('three ways, fail closed: whimwren-train-landed read while the rest is not complete -> no current-path green, no push, parked with what is missing', async t => {
  const cases = {
    // the main ruleset holds non_fast_forward and deletion itself (the App bypasses it): not the independent ruleset push relies on
    'no independent ruleset': W => { W.rules = W.rules.filter(r => r.rulesetId !== FF_RS); W.rulesets.delete(FF_RS); },
    // the App could force-push or delete main through it: the price of its bypass of the main ruleset is not paid
    'the App can bypass the independent ruleset': W => { W.rulesets.get(FF_RS).currentUserCanBypass = 'always'; },
    'the App cannot bypass main': W => { W.rulesets.get(MAIN_RS).currentUserCanBypass = 'never'; },
    'the App bypasses main for pull requests only': W => { W.rulesets.get(MAIN_RS).currentUserCanBypass = 'pull_requests_only'; },
    'train-landed pinned to another App': W => { W.rules.find(r => r.type === 'required_status_checks').parameters.required_status_checks.find(x => x.context === 'whimwren-train-landed').integration_id = 1; },
  };
  const expected = { 'no independent ruleset': 'independent_ruleset_missing', 'the App can bypass the independent ruleset': 'independent_ruleset_app_can_bypass',
    'the App cannot bypass main': 'main_app_cannot_bypass', 'the App bypasses main for pull requests only': 'main_app_bypass_not_always', 'train-landed pinned to another App': 'train_landed_check_missing' };
  for (const [name, change] of Object.entries(cases)) await t.test(name, async t => {
    const { e, b, T } = await opened(t, [910]);
    change(e.W);
    const p = await stage8(t, e, b, { trainLanding: PUSH1 });
    // whimwren-train-landed pinned to another App is that App's required check to the queue head's gate (train-rules.mjs, task 04f9b91b:
    // read from its runs, absent is no failure), so landingRoute answers for it: train_landed_check_missing
    assert.deepEqual([p.status, p.reason, p.sideEffects, p.missing], ['BLOCKED', 'TRAIN_LANDING_RULES_MISSING', 0, [expected[name]]], JSON.stringify(p));
    untouched(e, T); assert.deepEqual(e.W.pushes, []);
  });
});

// B7-3 前置（task 6e111142）: main 的规则集日后把封条 whimwren-train-landed 换名为 whimwren-train-landed；列车新旧双认。
const SEAL_NAMES = ['whimwren-train-landed', 'whimwren-train-landed'];
const seal = (context, integration_id = APP) => ({ context, integration_id });
const withSeals = (e, seals) => {
  e.W.rules = e.W.rules.map(r => (r.type !== 'required_status_checks' ? r : { ...r, parameters: { ...r.parameters,
    required_status_checks: [...r.parameters.required_status_checks.filter(c => !SEAL_NAMES.includes(c.context)), ...seals] } }));
};

test('B7-3 前置: 规则集里只有新名 whimwren-train-landed（钉本 App）→ 照旧能推', async t => {
  const e = await world(t, { prs: [910] });
  withSeals(e, [seal('whimwren-train-landed')]);
  const r = await stage10(e);
  assert.equal(r.facts.decision, 'OPEN_FRONT_BATCH', JSON.stringify(r.facts));
  assert.deepEqual([r.facts.landing?.route, r.facts.landing?.missing], ['push', []], JSON.stringify(r.facts.landing));
  const b = r.facts.openFrontBatch;
  const p = await stage8(t, e, b, { trainLanding: PUSH1 });
  assert.equal(p.status, 'SETTLED', JSON.stringify(p));
  assert.deepEqual(e.W.pushes, [b.testSha]);
  assert.equal(e.main(), b.testSha);
});

// 别的名字的封条钉在本 App：不是封条，而是本 App 不发的必需检查，第 8 段在写任何东西之前按读不出拒（REQUIRED_CHECKS_UNREADABLE）。
test('B7 第 3 步: 规则集只有别名封条 other-train-landed（钉本 App）→ 不算封条，park（train_landed_check_missing），第 8 段不写不推', async t => {
  const e = await world(t, { prs: [910] });
  withSeals(e, [seal('other-train-landed')]);
  const r = await stage10(e);
  assert.equal(r.facts.decision, 'OPEN_FRONT_BATCH', JSON.stringify(r.facts));
  assert.equal(r.facts.landing?.route, 'park', JSON.stringify(r.facts.landing));
  assert.ok(r.facts.landing?.missing.includes('train_landed_check_missing'), JSON.stringify(r.facts.landing));
  const b = r.facts.openFrontBatch, T = e.main();
  const p = await stage8(t, e, b, { trainLanding: PUSH1 });
  assert.deepEqual([p.status, p.reason, p.sideEffects], ['BLOCKED', 'REQUIRED_CHECKS_UNREADABLE', 0], JSON.stringify(p));
  untouched(e, T);
  assert.deepEqual(e.W.pushes, []);
});

test('B7-3 前置: 规则集只有新名但钉在别的 App → park（train_landed_check_missing）', async t => {
  const e = await world(t, { prs: [910] });
  withSeals(e, [seal('whimwren-train-landed', 1)]);
  const r = await stage10(e);
  assert.equal(r.facts.decision, 'OPEN_FRONT_BATCH', JSON.stringify(r.facts));
  assert.deepEqual([r.facts.landing?.route, r.facts.landing?.missing], ['park', ['train_landed_check_missing']], JSON.stringify(r.facts.landing));
  const b = r.facts.openFrontBatch, T = e.main();
  const p = await stage8(t, e, b, { trainLanding: PUSH1 });
  assert.deepEqual([p.status, p.reason, p.sideEffects, p.missing], ['BLOCKED', 'TRAIN_LANDING_RULES_MISSING', 0, ['train_landed_check_missing']], JSON.stringify(p));
  untouched(e, T);
  assert.deepEqual(e.W.pushes, []);
});

test('three ways, H1: whimwren-train-landed and a bypass state that cannot be read -> parked, the unreadable ruleset named; no check, no push', async t => {
  const cases = {
    'field absent on both': [e => { for (const r of e.W.rulesets.values()) r.currentUserCanBypass = null; }, [`ruleset_can_bypass_unreadable:${FF_RS}`, `ruleset_can_bypass_unreadable:${MAIN_RS}`]],
    'field absent on main': [e => { e.W.rulesets.get(MAIN_RS).currentUserCanBypass = null; }, [`ruleset_can_bypass_unreadable:${MAIN_RS}`]],
    'independent read fails': [e => { const read = e.gh.readRuleset; e.gh.readRuleset = async id => { if (id === FF_RS) throw Object.assign(new Error('github_http_502'), { code: 'github_http_502' }); return read(id); }; },
      [`ruleset_can_bypass_unreadable:${FF_RS}`]],
  };
  for (const [name, [breakIt, missing]] of Object.entries(cases)) await t.test(name, async t => {
    const { e, b, T } = await opened(t, [910]);
    breakIt(e);
    const p = await stage8(t, e, b, { trainLanding: PUSH1 });
    assert.deepEqual([p.status, p.reason, p.sideEffects, p.missing], ['BLOCKED', 'TRAIN_LANDING_RULES_MISSING', 0, missing], JSON.stringify(p));
    untouched(e, T); assert.deepEqual(e.W.pushes, []);
  });
});

test('three ways, M1: stage 8\'s outcome on disk carries the missing items of a park, and reads back', async t => {
  const root = await tempDir(t);
  const plan = { stage: 8, entryRole: 'control-checks' };
  const write = async (nonce, result) => { await writeOutcome({ receiptsRoot: root, nonce, plan, jobIds: [], result }); return JSON.parse(await fs.readFile(path.join(root, `outcome-${nonce}.json`), 'utf8')); };
  // a park on main's rules
  const half = await opened(t, [910]);
  half.e.W.rules = half.e.W.rules.filter(r => r.rulesetId !== FF_RS); half.e.W.rulesets.delete(FF_RS);
  const q = await stage8(t, half.e, half.b, { trainLanding: PUSH1 });
  const parked = await write('b'.repeat(32), q);
  assert.deepEqual([parked.status, parked.reason, parked.landingMissing], ['BLOCKED', 'TRAIN_LANDING_RULES_MISSING', ['independent_ruleset_missing']]);
  assert.ok(!('rehearsal' in parked));
});

test('three ways: the bypass lists are not the publisher\'s to read: who else is on them changes no route (checked by an administrator when the Owner saves)', async t => {
  await t.test('push state, other actors on both lists -> push', async t => {
    const { e, b } = await opened(t, [910]);
    for (const r of e.W.rulesets.values()) r.bypassActors = [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }];
    const p = await stage8(t, e, b, { trainLanding: PUSH1 });
    assert.equal(p.status, 'SETTLED', JSON.stringify(p)); assert.deepEqual(e.W.pushes, [b.testSha]);
  });
});

test('three ways, fail closed: a batch of several members on today\'s rules parks (块 C: no current path), no green, no push', async t => {
  const { e, b, T } = await opened(t);
  assert.equal((await e.store.landingBatchByTest(b.testSha)).members.length, 3);
  e.W.setRules('today');
  const p = await stage8(t, e, b);
  assert.deepEqual([p.status, p.reason, p.sideEffects], ['BLOCKED', 'TRAIN_LANDING_RULES_MISSING', 0], JSON.stringify(p));
  assert.equal(greens(e, b.headSha).length, 0);
  untouched(e, T); assert.deepEqual(e.W.pushes, []);
});

test('push, fail closed: a rider that is frozen, left the queue, moved to a new head or closed ends the batch (TRAIN_BATCH_CHANGED)', async t => {
  for (const change of ['frozen', 'queue', 'head', 'closed']) await t.test(change, async t => {
    const { e, b, T } = await opened(t);
    let mode = () => 'normal';
    if (change === 'frozen') mode = pr => (pr === 912 ? 'frozen' : 'normal');
    if (change === 'queue') e.queue.splice(e.queue.indexOf(912), 1);
    if (change === 'head') {
      const n = h('new-head-911');
      e.W.commits.set(n, { sha: n, tree: h('tree:n'), parents: [e.head(911)] }); e.W.content.set(n, new Set(['911', 'n'])); e.W.pushHead(911, n);
    }
    if (change === 'closed') e.W.pulls.get(912).state = 'closed';
    const p = await stage8(t, e, b, { mode });
    assert.deepEqual([p.status, p.reason, p.sideEffects], ['BLOCKED', 'TRAIN_BATCH_CHANGED', 0], change);
    untouched(e, T); assert.equal(e.W.pushes.length, 0);
  });
});

test('push, fail closed: a frozen front, a required check still running on S, or a refused fast-forward write nothing; a lost answer is uncertain', async t => {
  await t.test('frozen front', async t => {
    const { e, b, T } = await opened(t);
    const p = await stage8(t, e, b, { mode: () => 'frozen' });
    assert.equal(p.status, 'BLOCKED'); assert.equal(p.sideEffects, 0); untouched(e, T); assert.equal(e.W.pushes.length, 0);
  });
  await t.test('checks pending', async t => {
    const { e, b, T } = await opened(t);
    for (const c of e.W.checks.values()) if (c.head_sha === b.testSha) Object.assign(c, { status: 'in_progress', conclusion: null });
    const p = await stage8(t, e, b);
    assert.deepEqual([p.status, p.reason, p.sideEffects], ['BLOCKED', 'TRAIN_LANDING_CHECKS_PENDING', 0]); untouched(e, T);
  });
  await t.test('refused while main is still T', async t => {
    const { e, b, T } = await opened(t);
    e.port.fastForwardMain = async s => { e.W.pushes.push(s); return { status: 422, sha: null }; };
    const p = await stage8(t, e, b);
    assert.deepEqual([p.status, p.reason, p.sideEffects], ['BLOCKED', 'TRAIN_LANDING_REFUSED', 0]); untouched(e, T);
  });
  await t.test('answer lost, main not moved: uncertain, never sent again blindly', async t => {
    const { e, b, T } = await opened(t);
    e.port.fastForwardMain = async s => { e.W.pushes.push(s); return { status: 502, sha: null }; };
    const p = await stage8(t, e, b);
    assert.deepEqual([p.status, p.reason, p.sideEffects], ['UNCERTAIN', 'TRAIN_LANDING_UNCONFIRMED', 1]); untouched(e, T);
    assert.equal(e.W.pushes.length, 1);
    const again = await stage8(t, e, b);
    assert.equal(again.status, 'RECONCILIATION_REQUIRED');
    assert.equal(e.W.pushes.length, 1);
  });
});

test('push: GitHub marks the PRs merged late; stage 10 still adopts each member at its landed head (riders first) and lists the unmarked ones', async t => {
  const { e, b } = await opened(t);
  const ff = e.port.fastForwardMain;
  e.port.fastForwardMain = async s => { const r = await ff(s); for (const p of e.W.pulls.values()) Object.assign(p, { state: 'open', merged: false }); return r; };
  const p = await stage8(t, e, b);
  assert.equal(p.status, 'SETTLED', JSON.stringify(p));
  const r = await stage10(e);
  assert.equal(r.facts.decision, 'FRONT_ADOPTED');
  assert.deepEqual([...r.facts.landing.notMarkedMerged].sort(), [910, 911, 912]);
  assert.deepEqual(e.adopted.map(a => a[0]), [911, 912, 910]);
});

test('push: a member that moved to a new head after its batch landed is not adopted (its claim goes on with the new head)', async t => {
  const { e, b } = await opened(t);
  const ff = e.port.fastForwardMain;
  e.port.fastForwardMain = async s => {
    const r = await ff(s);
    const n = h('later-912'); e.W.commits.set(n, { sha: n, tree: h('tree:l'), parents: [e.head(912)] }); e.W.content.set(n, new Set(['912', 'l']));
    e.W.pushHead(912, n, { state: 'open', merged: false });
    return r;
  };
  assert.equal((await stage8(t, e, b)).status, 'SETTLED');
  await stage10(e);
  assert.deepEqual(e.adopted.map(a => a[0]).sort(), [910, 911]);
});

// Field 2026-11-13: a PR the holder merged (or closed) itself was never adopted and its binding stayed active for good (25 such rows
// were cleared by hand at 07:06Z). FABLE 11-19 L2: stage 10 reconciles every binding Native still holds open with GitHub, so the
// holder's bound PRs GitHub has ended are reported (merged with the merge commit, closed) and the open one stays front.
test('field 2026-11-13: bound PRs merged or closed outside the train are reported by stage 10, the open one stays front', async t => {
  const e = await world(t, { prs: [910, 911, 912], sharedClaim: true });
  const reported = [];
  e.native.port.lifecycleReport = async ({ prs }) => {
    for (const p of prs) { reported.push([p.pr, p.state, p.mergeSha]); e.queue.splice(e.queue.indexOf(p.pr), 1); }
    return { onDuty: true, deployed: true, tracked: [...e.queue] };
  };
  e.native.port.returnSlot = async () => assert.fail('giving back a slot ends no binding');
  const W = e.W, M = W.merge(e.main(), e.head(910), ':holder');
  W.refs.set('heads/main', M);
  Object.assign(W.pulls.get(910), { state: 'closed', merged: true, mergeSha: M });
  Object.assign(W.pulls.get(912), { state: 'closed', merged: false });
  let batch = null;
  for (let i = 0; i < 6 && !batch; i++) batch = (await stage10(e)).facts.openFrontBatch;
  assert.deepEqual(reported, [[912, 'closed', null], [910, 'merged', M]]);
  assert.deepEqual(e.adopted, []);
  assert.deepEqual(e.queue, [911]);
  assert.equal(batch?.pr, 911);
});

// FABLE 11-19 §4.1 (7): stage 10 asks Native which bindings are still open (tracked), reads only those GitHub no longer lists as
// open and reports what GitHub says, merged with its merge commit or closed, in one call; an open PR is never reported. D merged
// after its holder had released the claim itself (#1173): it is reported like C, whatever the claim.
test('pr lifecycle reconcile: one report per round names B closed, C and D merged with their merge commits, never the open A', async t => {
  const e = await world(t, { prs: [910, 911, 912, 913] });
  e.queue.splice(1);
  const W = e.W, MC = W.merge(e.main(), e.head(912), ':c'), MD = W.merge(e.main(), e.head(913), ':d');
  Object.assign(W.pulls.get(911), { state: 'closed', merged: false });
  Object.assign(W.pulls.get(912), { state: 'closed', merged: true, mergeSha: MC });
  Object.assign(W.pulls.get(913), { state: 'closed', merged: true, mergeSha: MD });
  const reports = [], reads = [];
  let tracked = [910, 911, 912, 913];
  e.native.port.lifecycleReport = async ({ prs }) => {
    reports.push(prs); tracked = tracked.filter(n => !prs.some(p => p.pr === n));
    return { onDuty: true, deployed: true, tracked: [...tracked] };
  };
  const read = e.gh.readPullRequest, page = e.gh.readPullsPage, pages = [];
  e.gh.readPullRequest = async (n, o) => { reads.push(n); return read(n, o); };
  e.gh.readPullsPage = async o => { pages.push(o); return page(o); };
  await stage10(e);
  assert.deepEqual(reports, [[], [{ pr: 913, state: 'merged', mergeSha: MD }, { pr: 912, state: 'merged', mergeSha: MC }, { pr: 911, state: 'closed', mergeSha: null }]]);
  assert.deepEqual(reads.filter(n => n !== 910).sort(), [911, 912, 913]);
  // Review 4: the round's own open list (fewer than a page) is complete; the reconcile reads no page of its own.
  const ownPages = () => pages.filter(o => o?.state === 'open' && o?.sort === 'created').length;
  assert.equal(ownPages(), 0);
  // Steady state: every tracked binding is open on GitHub, so a round asks once and reads no PR for it.
  reports.length = 0; reads.length = 0; pages.length = 0;
  await stage10(e);
  assert.deepEqual(reports, [[]]);
  assert.deepEqual(reads.filter(n => n !== 910), []);
  assert.equal(ownPages(), 0);
});

// Review 3: closed is reported only when GitHub says merged false and no merged_at; a reply without them is no fact this round.
test('pr lifecycle reconcile reports closed only on merged === false and no merged_at', async t => {
  const e = await world(t, { prs: [910, 914, 915] });
  e.queue.splice(1);
  Object.assign(e.W.pulls.get(914), { state: 'closed', merged: undefined });
  Object.assign(e.W.pulls.get(915), { state: 'closed', merged: false });
  const read = e.gh.readPullRequest;
  e.gh.readPullRequest = async (n, o) => { const p = await read(n, o); return n === 915 ? { ...p, merged_at: '2026-11-19T00:00:00Z' } : p; };
  const reports = [];
  e.native.port.lifecycleReport = async ({ prs }) => { reports.push(prs); return { onDuty: true, deployed: true, tracked: [914, 915] }; };
  await stage10(e);
  assert.deepEqual(reports, [[]]);
});

// Review B1: the reconcile is never on the train's path. It runs after the front's adopt/return/touch, the front bind and the front
// batch, inside the round's budget, every read with the round's deadline and the clock checked before each read; GitHub reads that
// take long change neither the decision nor the front batch: the reconcile only does less (and reports what it already has).
test('pr lifecycle reconcile is bounded and after the front: slow GitHub reads change no decision and no front batch', async t => {
  const ended = Array.from({ length: 30 }, (_, i) => 920 + i), SLOW = 200_000;
  const round = async slow => {
    const e = await world(t, { prs: [910, ...ended] });
    e.queue.splice(1);
    for (const n of ended) Object.assign(e.W.pulls.get(n), { state: 'closed', merged: false });
    const reported = [];
    e.native.port.lifecycleReport = async ({ prs }) => {
      reported.push(...prs.map(p => p.pr));
      return { onDuty: true, deployed: true, tracked: slow ? [910, ...ended].filter(n => !reported.includes(n)) : [] };
    };
    if (slow) {
      const read = e.gh.readPullRequest, page = e.gh.readPullsPage;
      e.gh.readPullRequest = async (n, o) => { if (ended.includes(n)) e.now += SLOW; return read(n, o); };
      e.gh.readPullsPage = async o => { if (o?.state === 'open' && o?.sort === 'created') e.now += SLOW; return page(o); };
    }
    const before = e.now;
    const r = await stage10(e);
    return { facts: [r.facts.decision, r.facts.requestPause, r.facts.openFrontBatch?.pr ?? null, r.facts.openFrontBatch?.headSha ?? null],
      reported, spent: e.now - before - 60_000 };
  };
  const quick = await round(false), slow = await round(true);
  assert.deepEqual(slow.facts, quick.facts);
  assert.ok(slow.reported.length > 0 && slow.reported.length < 25, `the reconcile did less: ${slow.reported.length}`);
  assert.ok(slow.spent <= 250_000 + SLOW, `the round stayed in its budget: ${slow.spent}`);
});

// FABLE 11-19 §4.1 (9): the reconcile is auxiliary. An RPC that is not deployed (PGRST202), a GitHub read that throws or a reply that
// cannot be read only means no reconcile this round: the round decides as it would without it and never asks for a pause.
test('pr lifecycle reconcile is auxiliary: not deployed, a failed GitHub read or an unreadable reply skips it and changes no decision', async t => {
  const unreadable = () => Object.assign(new Error('MERGE_TRAIN_NATIVE_UNREADABLE'), { code: 'MERGE_TRAIN_NATIVE_UNREADABLE' });
  const round = async patch => {
    const e = await world(t, { prs: [910, 911] });
    e.queue.splice(1);
    Object.assign(e.W.pulls.get(911), { state: 'closed', merged: false });
    e.asked = [];
    patch(e);
    const r = await stage10(e);
    return { e, facts: [r.facts.decision, r.facts.requestPause, r.facts.openFrontBatch?.pr ?? null] };
  };
  const answer = (e, reply) => { e.native.port.lifecycleReport = async ({ prs }) => { e.asked.push(prs); return reply(prs); }; };
  const baseline = await round(e => answer(e, () => ({ onDuty: true, deployed: true, tracked: [] })));
  assert.deepEqual(baseline.e.asked, [[]]);
  assert.equal(baseline.facts[1], null);
  const cases = {
    'not deployed': e => answer(e, () => ({ onDuty: null, deployed: false, tracked: null })),
    'first reply unreadable': e => answer(e, () => { throw unreadable(); }),
    'github read throws': e => {
      answer(e, () => ({ onDuty: true, deployed: true, tracked: [911] }));
      const read = e.gh.readPullRequest;
      e.gh.readPullRequest = async n => { if (n === 911) throw Object.assign(new Error('github_http_502'), { code: 'github_http_502' }); return read(n); };
    },
    'report reply unreadable': e => answer(e, prs => { if (prs.length) throw unreadable(); return { onDuty: true, deployed: true, tracked: [911] }; }),
    'tracked malformed': e => answer(e, () => ({ onDuty: true, deployed: true, tracked: 'all' })),
  };
  for (const [name, patch] of Object.entries(cases)) {
    const r = await round(patch);
    assert.ok(r.e.asked.length >= 1, `${name}: the reconcile was tried`);
    assert.deepEqual(r.facts, baseline.facts, name);
  }
  assert.deepEqual((await round(cases['github read throws'])).e.asked, [[]], 'nothing readable from GitHub: no report');
});

// Field 2026-11-13 (#1087): the holder's CI head is a head its PR no longer has (the author pushed). No bound PR matches it, which
// left no front at all (FRONT_NOT_BOUND) for good; the front is then the lowest bound PR, as when there is no CI head.
test('field 2026-11-13: a Task whose CI head was replaced by a push still gets its front, the lowest bound PR', async t => {
  const e = await world(t, { prs: [910, 911], sharedClaim: true });
  let first = null;
  for (let i = 0; i < 6 && !first; i++) first = (await stage10(e)).facts.openFrontBatch;
  assert.equal(first?.pr, 910);
  const W = e.W, pushed = W.merge(e.head(910), e.main(), ':push');
  W.pushHead(910, pushed);
  for (const [app, name] of [[ACTIONS, 'ci-suites'], [APP, 'whimwren-work-admission']]) {
    const id = W.nextCheck++; W.checks.set(id, { id, app: { id: app }, name, head_sha: pushed, status: 'completed', conclusion: 'success' });
  }
  let next = null, decisions = [];
  for (let i = 0; i < 6 && !next; i++) { const r = await stage10(e); decisions.push(r.facts.decision); next = r.facts.openFrontBatch; }
  assert.deepEqual([next?.pr, next?.headSha], [910, pushed], JSON.stringify(decisions));
});

// ---- D6 §8.4 (field 2026-11-19, DIAG-train-sweep-incomplete-20261119): a landing state the validator refuses ----
// DESK's store held a landing-state-* record the current validator refuses, so every push round refused the front in composeBatch
// (as TRAIN_SWEEP_INCOMPLETE) and nothing ever wrote a valid state. The real file has not been seen yet (landing-dump/out.txt was not
// produced): this fixture is generation 1's record (before f5dde69d1: the seven fields plus terminalScan), 待真实文件核对.
import { canonical } from '../src/proof.mjs';
import { validateLandingState, LANDING_STATE_CONTRACT, TrainSweepStore } from '../src/independent-control-checks-v2/train-sweep-store.mjs';
// trainSummary/withTrainLine（train.mjs）随常驻执行器在 PR-A 删除，对应的 D6 §8.4 (b) 用例也已删除（见下）。

const LEGACY_RUN = '0000b59a89ac0000-000000000001';
async function legacyLandingState(e, ms) {
  const record = { contract: LANDING_STATE_CONTRACT, writtenAt: iso(ms), runId: LEGACY_RUN, bad: [], suspect: null, adopted: [], handled: [],
    terminalScan: { nextKind: 'landing-batch', front: { name: `front-${String(ms - 60_000).padStart(13, '0')}-${LEGACY_RUN}-0000aaaa.json`, recordSha256: 'a'.repeat(64) }, landing: null } };
  assert.throws(() => validateLandingState(record), { code: 'invalid_train_landing_state' }, 'the validator stays strict: the old field is refused');
  const name = `landing-state-${String(ms).padStart(13, '0')}-${LEGACY_RUN}-0000bbbb.json`;
  await fs.writeFile(path.join(e.store.directory, name), canonical(record));
  return name;
}

test('D6 §8.4 (a): a landing state the validator refuses and no landing batch -> read as empty, a valid state written, the first push round opens the batch', async t => {
  const e = await world(t, { prs: [910, 911] });
  const legacy = await legacyLandingState(e, NOW - 6 * 86_400_000);
  await assert.rejects(e.store.readLandingState(), { code: 'TRAIN_LANDING_STATE_UNREADABLE' }, 'the store refuses it as before');
  const r = await stage10(e);
  assert.equal(r.facts.decision, 'OPEN_FRONT_BATCH', JSON.stringify(r.facts));
  assert.equal(r.facts.landing?.error, undefined, JSON.stringify(r.facts.landing));
  assert.deepEqual((await e.store.landingBatchByTest(r.facts.openFrontBatch.testSha)).members.map(m => m.pr), [910, 911]);
  assert.ok(e.W.refs.has('heads/whimwren-train/staging'), 'S pushed to staging');
  const names = await fs.readdir(e.store.directory);
  assert.ok(names.includes(legacy), 'the refused record is left as it is');
  assert.equal(names.filter(n => n.startsWith('landing-state-')).length, 2, 'one valid state written in that round');
  // a fresh reader (the next round's store) reads the written state, not the refused one
  assert.deepEqual(await (await TrainSweepStore.open(e.store.directory)).readLandingState(), { bad: [], suspect: null, adopted: [], handled: [] });
  const log = await drive(t, e, { until: () => e.queue.length === 0, steps: 6, first: r.facts.openFrontBatch });
  assert.equal(e.queue.length, 0, JSON.stringify(log));
  assert.deepEqual([910, 911].map(pr => e.W.pulls.get(pr).merged), [true, true]);
});

// 已删：原 «D6 §8.4 (b): the same refused state beside a landing batch …» 用例读 trainSummary/withTrainLine/
// TRAIN_OWNER_NOTICE_DECISIONS（train.mjs）把 landing.error 送进状态与 PR 行；该模块随常驻执行器在 PR-A 删除，
// Source 侧同一条 TRAIN_LANDING_STATE_UNREADABLE 仍由 (a) 与其后的推送用例覆盖。

// ---- bc982192 (replan §3.3, cause 甲) ---- 
// 已删：这一节的 reach/mergeBaseOf/pollerRun/realAdmission/stageOneAll/pollOnce 与三条 C3 用例（push C3 cause 甲、github-merge
// 回归、protected layer 回归）都以真实 Poller（poller.mjs）与常驻的落地点为驱动，Poller 随常驻执行器在 PR-A 删除；
// 与之等价、只走 Source 侧的落批行为由下面 C3 rider rule 及其后的 stage 8 / stage 10 用例覆盖。


// (cause 甲 的 realAdmission/stageOneAll/pollOnce 与三条用例（push C3 cause 甲、github-merge 回归、protected layer 回归）
// 都以 Poller 为驱动，随 poller.mjs 在 PR-A 一并删除；只走 Source 侧的落批由下面的 C3 rider rule 及其后用例覆盖。)


test('C3 rider rule: a PR whose head has a failed required check never rides; the batch lands the others in one push', async t => {
  const prs = [1321, 1322, 1323];
  const e = await world(t, { prs, bad: content => content.has('1322') });
  const first = await firstBatch(e);
  assert.deepEqual((await e.store.landingBatchByTest(first.testSha)).members.map(m => m.pr), [1321, 1323]);
  const log = await drive(t, e, { until: () => e.W.pulls.get(1321).merged && e.W.pulls.get(1323).merged, first });
  assert.ok(e.W.pulls.get(1321).merged && e.W.pulls.get(1323).merged, JSON.stringify(log));
  assert.equal(e.W.pulls.get(1321).mergeSha, e.W.pulls.get(1323).mergeSha, 'one batch');
  assert.equal(e.W.pulls.get(1322).merged, false);
});

// 已删：原 «C3 descriptor: the resident writes baseRule on-main …» 用例用 residentEngine 的 WindowsEngine#derive 检验常驻
// 写出的 baseRule；WindowsEngine 随常驻执行器在 PR-A 删除，baseRule 的消费端（build-bundle.ps1）也不再由常驻驱动。

// ---- bc982192 (C3 rework, plan 戊) ----
// 已删：residentOver/fakeEngine/fakeCompanion/executorFixture 与 stageRoute 这一整套“常驻执行器夹在 poller 与 stage 之间”的
// 驱动（ResidentExecutor、WindowsEngine#derive/stageArgs、pollerLandingOf、admission-rerun 的补跑车道）都随 PR-A 删除；
// 依赖它的 E3/E8/E9/E10a/E10b、parked-front T2/T3、burned passenger、N1/N2（push 端到端）用例一并删除。
// 只走 Source 侧、不需要常驻的 parked-front T1/T1b/T1c、N1/N2（stage 10 一侧）与叠批块用例保留在下方。


// (residentOver 的余下主体与 E1/E2/E3 用例：仍以 Poller + ResidentExecutor + WindowsEngine 驱动，随 PR-A 删除。)


// 已删：E6（batch-route.json 坏字节）、E8（出生后改路由）与 flakyRules/restampedOf/terminalCodes/diagOf 这些常驻侧检查，
// 都经 residentEngine/stageRoute/residentOver 的 WindowsEngine 与 ResidentExecutor 驱动；随 PR-A 删除。


// 已删：E9/E10a/E10b（常驻在两次 stage 10 之间重打 batchRoute 的补丁）都经 residentOver 的 ResidentExecutor 驱动，
// 随 PR-A 删除；Source 侧的 stamp 与重打回执不再由常驻产生。


// ---- Task 04f9b91b (Fable s7-landing-gaps 11-22): S7, #292 and the scaffold ruleset both on main ----
// Pushing main must pass every ruleset on main (改动 1). A guard ruleset (deletion and non_fast_forward only) a fast-forward passes; every
// other ruleset but the main one this App must always bypass, or GitHub refuses the push (the world above refuses as GitHub does). The
// scaffold ruleset (27843120, as read back live: deletion, non_fast_forward, a pull request, six hosted-* and whimwren-work-admission pinned
// to this App) is not the guard ruleset.
const S7_SAVE_MISSING = ['train_landed_check_missing', 'main_app_cannot_bypass'];
test('S7 E1 (stay green): #292 with C, the guard ruleset, the scaffold ruleset the App always bypasses -> three PRs land in one batch, no write refused', async t => {
  const e = await world(t, { prs: [910, 911, 912], rules: 's7' });
  const log = await drive(t, e, { until: () => e.queue.length === 0, steps: 6 });
  const landings = log.filter(l => l[0] === '8');
  assert.deepEqual(landings, [['8', 'SETTLED', null, [910, 911, 912]]], JSON.stringify(log));
  const S = e.W.pushes.at(-1);
  assert.equal(e.main(), S, 'main is exactly the tested S');
  assert.deepEqual([910, 911, 912].map(pr => e.W.pulls.get(pr).merged), [true, true, true]);
  assert.deepEqual(e.W.refused, [], 'no push GitHub refused');
  assert.ok(HOSTED.every(n => [...e.W.checks.values()].some(c => c.head_sha === S && c.name === n && c.conclusion === 'success')), 'the hosted-* ran on S');
});

test('S7 E2 (must-red): the scaffold ruleset the App cannot bypass -> park naming it, nothing written to main; App 5368905 added to its bypass list -> lands, no write ever refused', async t => {
  const e = await world(t, { prs: [910], rules: 's7' });
  e.W.rulesets.get(SCAFFOLD_RS).currentUserCanBypass = 'never';
  const T = e.main();
  const s10 = await stage10(e);
  assert.deepEqual([s10.facts.landing?.route, s10.facts.landing?.missing], ['park', [`ruleset_app_cannot_bypass:${SCAFFOLD_RS}`]], JSON.stringify(s10.facts.landing));
  assert.deepEqual(s10.facts.landing?.bypass, { main: 'always', independent: 'never' }, 'the guard ruleset alone is the independent one');
  assert.equal(s10.facts.decision, 'OPEN_FRONT_BATCH', JSON.stringify(s10.facts.decision));
  const b = s10.facts.openFrontBatch;
  const p = await stage8(t, e, b);
  assert.deepEqual([p.status, p.reason, p.missing, p.sideEffects], ['BLOCKED', 'TRAIN_LANDING_RULES_MISSING', [`ruleset_app_cannot_bypass:${SCAFFOLD_RS}`], 0], JSON.stringify(p));
  assert.deepEqual([e.W.pushes, e.W.refused, e.main()], [[], [], T], 'never a write GitHub refuses');
  untouched(e, T);
  e.W.rulesets.get(SCAFFOLD_RS).currentUserCanBypass = 'always';
  e.now += 10 * MIN;
  const again = await stage8(t, e, b);
  assert.equal(again.status, 'SETTLED', JSON.stringify(again));
  assert.deepEqual([e.main(), e.W.pushes, e.W.refused], [b.testSha, [b.testSha], []]);
});

test('S7 E4: S7 step 1 (#292 as today, the scaffold ruleset, no guard ruleset yet) parks naming what push lacks (块 C: no github-merge route); the guard ruleset created -> never, push lacks only what the save adds', async t => {
  let e = await world(t, { prs: [910], rules: 's7-step1' });
  const T = e.main();
  let r = await stage10(e);
  assert.deepEqual([r.facts.landing?.route, r.facts.landing?.missing, r.facts.landing?.bypass],
    ['park', ['independent_ruleset_missing', ...S7_SAVE_MISSING], { main: 'never', independent: 'absent' }], JSON.stringify(r.facts.landing));
  assert.equal(r.facts.decision, 'OPEN_FRONT_BATCH', JSON.stringify(r.facts.decision));
  const b = r.facts.openFrontBatch;
  const p = await stage8(t, e, b, { trainLanding: PUSH1 });
  assert.deepEqual([p.status, p.reason, p.missing, p.sideEffects], ['BLOCKED', 'TRAIN_LANDING_RULES_MISSING', ['independent_ruleset_missing', ...S7_SAVE_MISSING], 0], JSON.stringify(p));
  assert.deepEqual([e.W.pushes, e.W.refused, e.main()], [[], [], T]);
  assert.equal(greens(e, b.headSha).length, 0, 'no merge-slot green');
  // the Owner's step 1 included the guard ruleset ("main 只许快进"): the App cannot bypass it
  e = await world(t, { prs: [910], rules: 's7-step1' });
  e.W.rulesets.set(FF_RS, { id: FF_RS, currentUserCanBypass: 'never' });
  e.W.rules = [...e.W.rules, { type: 'non_fast_forward', rulesetId: FF_RS, parameters: null }, { type: 'deletion', rulesetId: FF_RS, parameters: null }];
  r = await stage10(e);
  assert.deepEqual([r.facts.landing?.route, r.facts.landing?.missing, r.facts.landing?.bypass],
    ['park', S7_SAVE_MISSING, { main: 'never', independent: 'never' }], 'push lacks exactly what the save of C adds');
  validateTrainFacts(r.facts);
});

test('S7 (stay green): green hosted-* on same-tree H cannot replace missing, pending or failed hosted-* on S', async t => {
  for (const testChecks of ['missing', 'pending', 'failed']) await t.test(testChecks, async t => {
    const { e, b, T } = await opened(t, [910], { rules: 's7' });
    assert.equal(e.W.commits.get(b.headSha).tree, e.W.commits.get(b.testSha).tree);
    for (const [id, c] of e.W.checks) if (c.head_sha === b.testSha && HOSTED.includes(c.name)) {
      if (testChecks === 'missing') e.W.checks.delete(id);
      else Object.assign(c, { status: testChecks === 'pending' ? 'in_progress' : 'completed', conclusion: testChecks === 'pending' ? null : 'failure' });
    }
    const p = await stage8(t, e, b, { trainLanding: PUSH1 });
    assert.deepEqual([p.status, p.reason, p.sideEffects], ['BLOCKED', testChecks === 'failed' ? 'TRAIN_LANDING_CHECK_FAILED' : 'TRAIN_LANDING_CHECKS_PENDING', 0]);
    untouched(e, T);
    assert.deepEqual(e.W.pushes, []);
  });
});

// ---- bc982192 parked-front, redone on frontFailed (D:/w/tmp/FABLE-parked-front-vs-frontfailed-20261123.md §1 items 1, 5; §3) ----
// T1: stage 10's "this head's front batch is still running" is one fact (§1 item 1). A batch of two members is opened and nothing reports
// it ended: every later round says TRAIN_FRONT_BATCH_RUNNING and clued-train/staging stays at S1. Before the fix the guard compared the
// running S with GitHub's test merge of the front alone, which a batch of two never equals: every round opened a new S.
test('parked-front T1: a running front batch of two members is not opened again (one OPEN_FRONT_BATCH in 8 rounds, staging stays at S1)', async t => {
  const e = await world(t, { prs: [910, 911] });
  const seen = [];
  let first = null;
  for (let i = 0; i < 8; i++) {
    const r = await stage10(e);
    const o = r.facts.openFrontBatch;
    seen.push([r.facts.decision, o ? [o.testSha.slice(0, 7), (o.members ?? []).map(m => m.pr)] : null, e.W.refs.get('heads/whimwren-train/staging')?.slice(0, 7) ?? null]);
    if (o && !first) first = o;
    e.now += 3 * 60_000;
  }
  const diag = JSON.stringify(seen);
  assert.ok(first, diag);
  assert.equal(first.members?.length, 2, diag);
  assert.equal(seen.filter(s => s[0] === 'OPEN_FRONT_BATCH').length, 1, diag);
  assert.deepEqual(seen.slice(1).map(s => s[0]), Array(7).fill('TRAIN_FRONT_BATCH_RUNNING'), diag);
  assert.equal(e.W.refs.get('heads/whimwren-train/staging'), first.testSha, diag);
  assert.equal((await e.store.frontBatches({ pr: 910, headSha: e.head(910) })).length, 1, diag);
});

// T1b: the executor reports a front batch of two that ended without the PR failing (frontFailed false): stage 10 counts it ended, bisects
// it and opens the first half (the front alone) in that very round; no touch failed; the outcome carried once more changes nothing.
// (That the next round then sees the new batch running is T1's.) Changed with FABLE-train-property-decisions-20261124 §6: before, the same
// two members were opened again, which looped until DAILY_BATCH_LIMIT when the rider could never pass stage 8.
test('parked-front T1b: a front batch of two ended with frontFailed false is bisected at once: the front alone opens next, no touch failed', async t => {
  const e = await world(t, { prs: [910, 911] });
  const r1 = await stage10(e);
  const b = r1.facts.openFrontBatch;
  assert.ok(b && b.members?.length === 2, r1.facts.decision);
  const ended = { pr: b.pr, headSha: b.headSha, testSha: b.testSha, attempt: b.attempt, code: 'TRAIN_BATCH_CHANGED', frontFailed: false };
  const r2 = await stage10(e, ended);
  assert.equal(r2.facts.decision, 'OPEN_FRONT_BATCH', r2.facts.decision);
  const o = r2.facts.openFrontBatch;
  assert.notEqual(o.testSha, b.testSha);
  assert.ok(o.pr === 910 && !(o.members?.length > 1), JSON.stringify(o));
  assert.deepEqual(r2.facts.landing?.bisect?.failed, [910, 911], JSON.stringify(r2.facts.landing));
  assert.deepEqual(e.failed, []);
  const after = await e.store.readLandingState();
  assert.deepEqual(after.suspect?.map(m => m.pr), [910, 911], JSON.stringify(after));
  assert.ok(after.handled.includes(b.testSha));
  await stage10(e, ended);
  assert.deepEqual(e.failed, []);
  const again = await e.store.readLandingState();
  assert.deepEqual([again.suspect, again.bad, again.handled], [after.suspect, after.bad, after.handled]);
});

// T1c (review of §6, must-fix 1; 修复前必红): a batch of two ended (frontFailed false) and, meanwhile, its front became a PR that cannot
// land as it stands (draft), was closed, or was merged by GitHub with S's tree. No new batch opens, so the executor carries the same
// ended report into every round (it drops one only on failedReported, a new front or head, a new batch of that head, or its hard cap).
// After the first round bisected it (handled), the report must not keep the multi-member branch: the next round yields the slot, gives
// it back, or adopts the front. Before the fix every later round did nothing there and the front held the slot while others waited.
for (const [kind, call] of [['draft', 'yield'], ['closed', 'return'], ['merged', 'adopt']]) test(`parked-front T1c: a batch of two ended (frontFailed false), the front then ${kind}, the report carried -> the next round ${call}s, the slot is not held`, async t => {
  const e = await world(t, { prs: [910, 911] });
  const slotCalls = [];
  e.native.port.yieldSlot = async i => { slotCalls.push(['yield', i.pr]); return { onDuty: true, yielded: true }; };
  e.native.port.returnSlot = async i => { slotCalls.push(['return', i.pr]); return { onDuty: true, returned: true }; };
  const adopt = e.native.port.adopt;
  e.native.port.adopt = async i => { slotCalls.push(['adopt', i.pr]); return adopt(i); };
  const r1 = await stage10(e);
  const b = r1.facts.openFrontBatch;
  assert.ok(b && b.members?.length === 2, r1.facts.decision);
  const p = e.W.pulls.get(910);
  if (kind === 'draft') p.draft = true;
  if (kind === 'closed') p.state = 'closed';
  if (kind === 'merged') {
    // GitHub merged H as [T, H] with S's tree (the §41.4 adopt condition), from this node's front batch record
    const record = (await e.store.frontBatches({ pr: 910, headSha: b.headSha }))[0];
    const m = h('github-merge-910');
    e.W.commits.set(m, { sha: m, tree: record.testTree, parents: [record.baseSha, b.headSha] }); e.W.content.set(m, new Set(['910', '911']));
    e.W.refs.set('heads/main', m);
    Object.assign(p, { state: 'closed', merged: true, mergeSha: m });
  }
  const ended = { pr: b.pr, headSha: b.headSha, testSha: b.testSha, attempt: b.attempt, code: 'TRAIN_BATCH_CHANGED', frontFailed: false };
  const seen = [];
  for (let i = 0; i < 3 && !slotCalls.length; i++) {
    const r = await stage10(e, ended);
    seen.push([r.facts.decision, r.facts.openFrontBatch?.pr ?? null, r.facts.landing?.bisect?.suspect ?? null]);
    if (r.facts.openFrontBatch) break; // a new batch of this head: the executor drops the report (not this case)
  }
  const diag = JSON.stringify({ seen, slotCalls });
  assert.ok(!seen.some(s => s[1] !== null), `no batch opens for this front: ${diag}`);
  assert.deepEqual(slotCalls.map(c => c[0]), [call], diag);
  assert.equal(slotCalls[0][1], 910, diag);
  assert.ok((await e.store.readLandingState()).handled.includes(b.testSha), diag);
  assert.deepEqual(e.failed, [], diag);
});

// T2 (end to end, the real stage 8 answer codes): three PRs, batchMax 3; GitHub Actions takes 25 minutes on every new S before its
// required checks are green, so a front batch rests at B (TRAIN_LANDING_CHECKS_PENDING) across several stage-10 rounds. The first front
// (1481) opens alone (the others have not run their own batches yet) and lands; then 1482 opens with 1483 riding. One front batch per
// head (before the fix the batch of two was opened again every round), all three land in two pushes, and after no tick does the row
// run an S other than the one stage 10 last opened for that PR.
// 已删：parked-front T2/T3 与 burned passenger 都经 residentOver（ResidentExecutor + fakeEngine + Poller）跑端到端，
// 随 PR-A 删除；同一 stage 10 决策在 T1/T1b/T1c 与 N1/N2（stage 10 一侧）里仍以 Source 侧真实现覆盖。


// ---- bc982192 parked-front v2 rework (D:/w/tmp/FABLE-parked-front-attempt2-number-20261123.md §4 N1, N2) ----
// The executor reports the end of its automatic attempt 2 of a front batch with front number 2; stage 10 recorded that batch as its own
// number (1). Stage 10 knows its batch by (PR, head, S) alone (§2.2 A): the report names the batch, whatever the number says.
// N1, stage 10's side (the review's own case, must-fix 1): a batch of two, reported ended (frontFailed false) by attempt 2.
test('parked-front N1 (stage 10): a batch of two reported ended by its automatic attempt 2 is opened again', async t => {
  const e = await world(t, { prs: [910, 911] });
  const r1 = await stage10(e);
  const b = r1.facts.openFrontBatch;
  assert.ok(b && b.members?.length === 2 && b.attempt === 1, JSON.stringify(b));
  const ended = { pr: b.pr, headSha: b.headSha, testSha: b.testSha, attempt: 2, code: 'BRIDGE_TRANSPORT_TIMEOUT', frontFailed: false };
  const r2 = await stage10(e, ended);
  assert.equal(r2.facts.decision, 'OPEN_FRONT_BATCH', r2.facts.decision);
  assert.notEqual(r2.facts.openFrontBatch.testSha, b.testSha);
  assert.deepEqual(e.failed, []);
});

// N2, stage 10's side: the front alone (S = GitHub's test merge). Attempt 2's end opens stage 10's own number 2 of the same S; the
// executor answers it ended too (it ran that (S, 2) already: TRAIN_FRONT_ATTEMPTS_USED), and the next round says the attempts are used.
test('parked-front N2 (stage 10): the front alone reported ended by its automatic attempt 2 -> number 2 of the same S, then TRAIN_FRONT_ATTEMPTS_USED', async t => {
  const e = await world(t, { prs: [920] });
  const r1 = await stage10(e);
  const b = r1.facts.openFrontBatch;
  assert.ok(b && !(b.members?.length > 1) && b.attempt === 1, JSON.stringify(b));
  const r2 = await stage10(e, { pr: b.pr, headSha: b.headSha, testSha: b.testSha, attempt: 2, code: 'BRIDGE_TRANSPORT_TIMEOUT', frontFailed: false });
  assert.equal(r2.facts.decision, 'OPEN_FRONT_BATCH', r2.facts.decision);
  assert.deepEqual([r2.facts.openFrontBatch.testSha, r2.facts.openFrontBatch.attempt], [b.testSha, 2]);
  const r3 = await stage10(e, { pr: b.pr, headSha: b.headSha, testSha: b.testSha, attempt: 2, code: 'TRAIN_FRONT_ATTEMPTS_USED', frontFailed: false });
  assert.equal(r3.facts.decision, 'TRAIN_FRONT_ATTEMPTS_USED', r3.facts.decision);
  assert.deepEqual(e.failed, []);
});

// End to end over the real resident: stage 1 of a front batch fails transiently (BRIDGE_TRANSPORT_TIMEOUT: failure table transient,
// retry attempt2; attempts.mjs ATTEMPT2_STAGES 0-2) in attempt 1 and again in its automatic attempt 2 (which gets none of its own). Stage
// 1, not 2: in this world a push-mode front batch runs no stage 2-7 (its scans are GitHub Actions', appScans []). opens / reports: each
// stage-10 round's openFrontBatch and the frontOutcome its input carried.
// 已删：attempt2Scene 与 N1/N2 的 push 端到端用例都经 residentOver（ResidentExecutor + fakeEngine + Poller）驱动，
// 随 PR-A 删除；同名的 N1/N2（stage 10 一侧）用例仍保留（只走 Source 侧 runTrain）。


// 叠批块 2（PLAN-train-overlap-batch-20261203 §3，丙）：受保护层成员不再一进批就截断。托管路线（观察结果带受保护路径数组）同批内
// 受保护路径不相交就继续收，相交的留队、不退回；节点路线（不带路径数组）照旧截断。合成后的逐文件核对兜底不变。
// 这几条在托管入口与节点入口共用的离线世界（train-world.mjs）上跑真实的一拍。
import { world as trainWorld, hostedTick as trainHostedTick, nodeTick as trainNodeTick, MEMBERS as TRAIN_MEMBERS, EXECUTOR as TRAIN_EXECUTOR,
  NOW as TRAIN_NOW } from './train-world.mjs';
const PROTECTED_X = 'scripts/ci/x.mjs', PROTECTED_Y = 'scripts/ci/y.mjs';
const trainLayer = paths => (paths.some(p => p.startsWith('scripts/ci/')) ? 'protected' : 'code');

test('叠批块 2 ①：两个受保护 PR 路径不相交 -> 一拍成 2 成员批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: TRAIN_NOW });
  const w = trainWorld({ app: TRAIN_EXECUTOR, paths: { 41: [PROTECTED_X], 42: [PROTECTED_Y, 'apps/whimwren-cloud/lib/pr-42.ts'] },
    headFiles: { 41: { [PROTECTED_X]: 'blob h41' }, 42: { [PROTECTED_Y]: 'blob h42' } } });
  assert.deepEqual(await trainHostedTick(w, [], { layerOfPaths: trainLayer }), { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null });
  assert.deepEqual(w.effects.batches, [[41, 42]]);
  assert.deepEqual(w.stagedMembers, [[41, 42]]);
  assert.deepEqual(w.effects.returned, []);
  assert.deepEqual(w.effects.cleanups, []);
});

test('叠批块 2 ②：两个受保护 PR 改同一受保护文件 -> 批里只有第一个，第二个留队不退回', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: TRAIN_NOW });
  const w = trainWorld({ app: TRAIN_EXECUTOR, paths: { 41: [PROTECTED_X], 42: [PROTECTED_Y, PROTECTED_X] },
    headFiles: { 41: { [PROTECTED_X]: 'blob h41' }, 42: { [PROTECTED_X]: 'blob h42', [PROTECTED_Y]: 'blob h42 y' } } });
  await trainHostedTick(w, [], { layerOfPaths: trainLayer });
  assert.deepEqual(w.effects.batches, [[41]]);
  assert.deepEqual(w.stagedMembers, [[41]]);
  assert.deepEqual(w.effects.returned, [], '相交的成员不退回');
  assert.deepEqual(w.effects.cleanups, []);
  assert.deepEqual(w.queued.map(m => m.pr), [41, 42], '第二个留在队里');
  assert.equal(w.comments.has(42), false);
});

test('叠批块 2 ②b：相交的留队，排在它后面、路径不相交的受保护 PR 照样进同一批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: TRAIN_NOW });
  const third = Object.freeze({ ...TRAIN_MEMBERS[1], pr: 43, headSha: createHash('sha1').update('head 43').digest('hex'),
    claimId: '00000003-2222-4333-8444-555555555555' });
  const w = trainWorld({ app: TRAIN_EXECUTOR, members: [...TRAIN_MEMBERS, third],
    paths: { 41: [PROTECTED_X], 42: [PROTECTED_X], 43: [PROTECTED_Y] },
    headFiles: { 41: { [PROTECTED_X]: 'blob h41' }, 42: { [PROTECTED_X]: 'blob h42' }, 43: { [PROTECTED_Y]: 'blob h43' } } });
  await trainHostedTick(w, [], { layerOfPaths: trainLayer });
  assert.deepEqual(w.effects.batches, [[41, 43]]);
  assert.deepEqual(w.effects.returned, []);
  assert.deepEqual(w.queued.map(m => m.pr), [41, 42, 43]);
});

test('叠批块 2 ③：2 成员批合成后某成员的受保护文件与其 head 不同 -> 照旧清理并退回该成员，写明文件；另一个留队重组', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: TRAIN_NOW });
  const w = trainWorld({ app: TRAIN_EXECUTOR, paths: { 41: [PROTECTED_X], 42: [PROTECTED_Y] }, behind: [42],
    headFiles: { 41: { [PROTECTED_X]: 'blob h41' }, 42: { [PROTECTED_Y]: 'blob h42' } }, mainFiles: { [PROTECTED_Y]: 'blob changed on main' } });
  await trainHostedTick(w, [], { layerOfPaths: trainLayer, status: w.statusPort });
  assert.deepEqual(w.effects.cleanups, [['FRONT_NEEDS_MAIN_MERGE', 42]]);
  assert.deepEqual(w.effects.returned, [42]);
  assert.deepEqual(w.cleanupPayloads[0].changedFiles, [PROTECTED_Y]);
  const drifted = w.statusOf(42, TRAIN_MEMBERS[1].headSha);
  assert.deepEqual([drifted?.json.state, drifted?.json.reason], ['released', 'FRONT_NEEDS_MAIN_MERGE'], JSON.stringify(drifted));
  assert.match(drifted.json.next, /scripts\/ci\/y\.mjs/);
  assert.deepEqual(w.effects.batches, [[41, 42], [41]]);
  assert.deepEqual(w.stagedMembers, [[41]], '漂移的 S 没有推上暂存');
});

test('叠批块 2 ④：节点路线（观察结果不带受保护路径）行为不变，受保护成员进批即截断', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: TRAIN_NOW });
  const w = trainWorld({ paths: { 41: [PROTECTED_X], 42: [PROTECTED_Y] } });
  await trainNodeTick(w, { protectedPrs: [41, 42] });
  assert.deepEqual(w.effects.batches, [[41]]);
  assert.deepEqual(w.effects.returned, []);
  // 对照：同一世界里两个都不是受保护层时，节点路线一拍成 2 成员批（证明上面的 1 成员批是截断造成的）。
  const plain = trainWorld();
  await trainNodeTick(plain);
  assert.deepEqual(plain.effects.batches, [[41, 42]]);
});

test('叠批块 2 ⑤：相交留队的 PR 不会一直被挡：前一个的单成员批确认红踢出后，同一拍就为它组出新批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: TRAIN_NOW });
  const w = trainWorld({ app: TRAIN_EXECUTOR, paths: { 41: [PROTECTED_X], 42: [PROTECTED_X] } });
  await trainHostedTick(w, [], { layerOfPaths: trainLayer });
  assert.deepEqual(w.effects.batches, [[41]]);
  w.finish(w.refs.staging, 'red');
  await trainHostedTick(w, [], { layerOfPaths: trainLayer });
  assert.deepEqual(w.effects.kicked, [41]);
  assert.deepEqual(w.effects.batches, [[41], [42]]);
  assert.deepEqual(w.effects.returned, []);
});

import { boardingRun as trainBoardingRun } from './train-world.mjs';

// 叠批块 1（PLAN-train-overlap-batch-20261203 §3，乙′）：有批在跑时也逐个核队里的成员（上车门、PR 状态、受保护文件漂移），但不组批
// （不调 batch_reserve）。漂移预判用 PR 的测试合并提交（merge_commit_sha），先核它的第一父等于当前 main，不等就不预判。
// 场景：批 1（#41）已推暂存、等检查；#42 此后入队。world 的 queueDuringBatch 同服务端：有未结批时 work_pending 照样带回队列。
async function batchOneRunning(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: TRAIN_NOW });
  const w = trainWorld({ app: TRAIN_EXECUTOR, queueDuringBatch: true, ...options });
  w.queued.splice(1);
  await trainHostedTick(w, [], { layerOfPaths: trainLayer, status: w.statusPort });
  assert.deepEqual(w.effects.batches, [[41]]);
  assert.equal(w.batch.state, 'waiting_checks');
  w.queued.push(TRAIN_MEMBERS[1]);
  const before = w.log.length;
  await trainHostedTick(w, [], { layerOfPaths: trainLayer, strictLog: false, status: w.statusPort });
  const actions = w.log.slice(before);
  // 批 1 不受影响：还是那一批、还在等检查，没有清理，没有新批。
  assert.deepEqual(w.effects.batches, [[41]]);
  assert.equal(w.batch.state, 'waiting_checks');
  assert.deepEqual(w.effects.cleanups, []);
  assert.equal(w.effects.staging.length, 1);
  assert.equal(actions.includes('batch_reserve'), false, '有批在跑时不调 batch_reserve');
  return { w, actions };
}

test('叠批块 1 ①：批 1 等检查中，队里受保护 PR 落后 main 且同一文件已被改 -> 当拍退回，head 上写明“请合 main”，批 1 不受影响', async t => {
  const { w } = await batchOneRunning(t, { paths: { 42: [PROTECTED_X] }, behind: [42],
    headFiles: { 42: { [PROTECTED_X]: 'blob h42' } }, mainFiles: { [PROTECTED_X]: 'blob changed on main' } });
  assert.deepEqual(w.effects.returned, [42]);
  assert.deepEqual(w.queued.map(m => m.pr), [41]);
  const check = w.statusOf(42, TRAIN_MEMBERS[1].headSha);
  assert.deepEqual([check?.status, check?.conclusion, check?.json.state, check?.json.reason],
    ['completed', 'failure', 'released', 'FRONT_NEEDS_MAIN_MERGE'], JSON.stringify(check));
  // 修前红：漂移预判退回走 merge_slot_return（请求里只有摘要），文件清单到不了拍末对账，next 里没有文件名。
  assert.ok(check.json.next.includes(PROTECTED_X), `next 列出 main 上被改过的受保护文件：${check.json.next}`);
  assert.equal(w.statusOf(41, TRAIN_MEMBERS[0].headSha)?.json.state === 'released', false, '批 1 的成员没有被写成退回');
});

test('叠批块 1 ②：批 1 等检查中，队里 PR 上车门不过 -> 当拍在 head 上写明缺哪项（留队，同 E2），批 1 不受影响', async t => {
  const { w } = await batchOneRunning(t);
  assert.notEqual(w.statusOf(42, TRAIN_MEMBERS[1].headSha)?.json.state, 'boarding_wait', '门过的成员不写缺项');
  w.boarding.get(TRAIN_MEMBERS[1].headSha).runs = [trainBoardingRun({ gitleaks: 'failure' })];
  await trainHostedTick(w, [], { layerOfPaths: trainLayer, strictLog: false, status: w.statusPort });
  const gate = w.statusOf(42, TRAIN_MEMBERS[1].headSha);
  assert.deepEqual([gate?.status, gate?.json.state], ['completed', 'boarding_failed'], JSON.stringify(gate));
  assert.match(gate.output.title, /gitleaks 未通过/);
  assert.deepEqual(w.effects.returned, []);
  assert.deepEqual(w.effects.batches, [[41]]);
  assert.equal(w.batch.state, 'waiting_checks');
});

test('叠批块 1 ②b：批 1 等检查中，队里 PR 已关闭或换了 head -> 当拍退回，批 1 不受影响', async t => {
  const { w } = await batchOneRunning(t);
  const read = w.github.readPullRequest;
  w.github.readPullRequest = async pr => (pr === 42 ? { ...await read(pr), state: 'closed' } : read(pr));
  await trainHostedTick(w, [], { layerOfPaths: trainLayer, strictLog: false });
  assert.deepEqual(w.effects.returned, [42]);
  assert.deepEqual(w.effects.batches, [[41]]);
  assert.equal(w.batch.state, 'waiting_checks');
  assert.deepEqual(w.effects.cleanups, []);
});

test('叠批块 1 ③：批 1 等检查中，队里 PR 一切正常 -> 留队，不调 batch_reserve，不退回、不留言；批成员自己不被当队员核', async t => {
  const { w } = await batchOneRunning(t, { paths: { 42: [PROTECTED_X] }, headFiles: { 42: { [PROTECTED_X]: 'blob h42' } } });
  assert.deepEqual(w.effects.returned, []);
  assert.deepEqual(w.queued.map(m => m.pr), [41, 42]);
  assert.equal(w.comments.size, 0);
  // 批 1 落地后下一拍 #42 照常成批。
  w.finish(w.refs.staging, 'green');
  await trainHostedTick(w, [], { layerOfPaths: trainLayer, strictLog: false });
  assert.equal(w.effects.main.length, 1);
});

test('叠批块 1 ④：测试合并提交的第一父不是当前 main -> 不预判，留队', async t => {
  // 旧 main 上那个文件被改过（按旧的测试合并提交看是“漂移”），当前 main 上没有：只有核过第一父才不会误退。
  const { w } = await batchOneRunning(t, { paths: { 42: [PROTECTED_X] }, staleMergeOf: [42],
    headFiles: { 42: { [PROTECTED_X]: 'blob h42' } }, olderMainFiles: { [PROTECTED_X]: 'blob on older main' } });
  assert.deepEqual(w.effects.returned, []);
  assert.deepEqual(w.queued.map(m => m.pr), [41, 42]);
  assert.equal(w.comments.has(42), false);
});
