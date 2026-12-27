// H7 (PLAN-public-train-parallel-20261130 §8): the hosted train entry (scripts/ci/whimwren-train-hosted.mjs, one tick on a GitHub-hosted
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
// in, under the final rules (§1.3: the four project checks pinned to GitHub Actions and the seal whimwren-train-landed pinned to the
// executor App, which alone bypasses; the fast-forward-only guard next to it). Each entry runs under rules that name its own App. Three
// cases fail before 己′:
//   ① no node on duty, every heartbeat stopped: a PR past the boarding gate is still composed, and once S is green the executor App
//     fast-forwards main (before: K/ read the rules as the node App, the main ruleset was not identified, nobody composed);
//   ② two ticks at once: one acts; the other, finding the batch held with a write intent not yet settled, only reads and exits;
//   ③ the tick on the current main throws twice: the third tick runs the train code of main as it was at the last landing
//     (scripts/ci/whimwren-train-rescue.mjs; before: no such step).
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
import * as hostedEntry from '../../../../scripts/ci/whimwren-train-hosted.mjs';
import { HOSTED_EXECUTOR_APP_ID, HOSTED_TRAIN_ACTION, HOSTED_TRAIN_RPC, HOSTED_TRAIN_LANDING, HOSTED_TRAIN_TRIGGERS, hostedBoardMember,
  hostedTrainSource, hostedTrainTick, openHostedTransport } from '../../../../scripts/ci/whimwren-train-hosted.mjs';

import { ROOT, REPO, REPOSITORY_ID, APP, ACTIONS, MAIN_RS, FF_RS, EXECUTOR, NOW, SOURCE, POLICY, TENANT, PROJECT, NODE, QUALIFICATION, SCOPE, iso, sha, flakyZip, T, G0, MEMBERS, ACTIONS_CHECKS, rulesFor, BOARDING_WF, lightJobs, boardingRun, world, trainJob, clock, nodeTick, hostedTick, nodeBeat } from './train-world.mjs';
import { removeTestDirectory } from '../../../../scripts/ci/test-temp-cleanup.mjs';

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
  // 第二步收尾认领、无事可做，返回的是最后一步的结论；项 A 后最后一步按重读的待办走，队已空即 NO_FRONT（规划第 1 节第 6 条：主字段是“在等什么”，每步做了什么在 steps）。
  assert.deepEqual(run.results.map(r => [r.stage10, r.stage8]), [['TRAIN_FRONT_BATCH_RUNNING', null], ['NO_FRONT', null]]);
  assert.deepEqual(run.effects.batches, [[41, 42]]);
  assert.equal(run.effects.staging.length, 1);
  assert.deepEqual(run.effects.main, run.effects.staging);
  assert.equal(run.refs.main, run.effects.staging[0]);
  assert.ok(run.log.includes('landing_send'));
});

// R4（PLAN-train-fail-fast-20261203 第 3 节）：终结红不再批级重跑，当拍二分。
test('H7 托管入口与节点入口：S 上一项终结红当拍发二分、不重跑，main 不动', async t => {
  const run = await bothEntries(t, async (w, tick) => {
    const first = await tick();
    w.finish(w.refs.staging, 'red');
    return [first, await tick()];
  });
  assert.deepEqual(run.results.map(r => r.stage10), ['TRAIN_FRONT_BATCH_RUNNING', 'TRAIN_FRONT_BATCH_RUNNING']);
  assert.equal(run.effects.reruns, 0);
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

// R4（PLAN-train-fail-fast-20261203 第 3 节）：终结红不再批级重跑，当拍二分/踢出：[1,2,3,4] 红 → 并行 [1,2]、[3,4]；
// [3,4] 红 → 并行 [3]、[4]；共暂存 5 次、重跑 0 次（此前每轮“红先重跑一次”，[3,4] 那轮因 base 已移多一轮，6 次、4 次）。
test('己″ ① 4 成员批、第 3 个坏：暂存 5 次、不重跑、main 落地 [1,2] 与 [4]、#3 被踢出', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: FOUR, parallel: true });
  const bad = s => w.stagedMembers[w.effects.staging.indexOf(s)].includes(43) ? 'red' : 'green';
  await driveTicks(w, () => hostedTick(w, []), bad);
  assert.equal(w.effects.staging.length, 5, JSON.stringify(w.effects.staging));
  assert.equal(w.effects.reruns, 0, JSON.stringify(w.effects.reruns));
  assert.equal(w.effects.main.length, 2, JSON.stringify(w.effects.main));
  assert.deepEqual(w.effects.kicked, [43], JSON.stringify(w.effects.kicked));
  assert.equal(w.openBatchCount(), 0, JSON.stringify([w.batch, w.sibling]));
});

// R4 起终结红不再批级重跑（作业内已整条再跑确认）；批级重跑只留给无结论的红（failure 没有终结步骤），本例改用那种形状。
test('己″ ② 整批第一遍无结论红、重试绿：全部落地、记一条 flaky、重跑 1 次、不二分', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0], MEMBERS[1]] });
  await hostedTick(w, []);
  w.finish(w.refs.staging, 'unsettled');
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

// 12-01 #1464：封批那一拍在推暂存前断了（托管 RPC 500），留下没有父批的 sealed 批；之后每拍经 batch_acquire 重取它，必须照推暂存。
// 块 F（任务 1c677eab）起推暂存前不再看排队作业（“第二半子批让行”已删）。
test('己″ ⑤ 顶层批封批后那一拍断在推暂存前：下一拍重取它照推暂存', async t => {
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
  t.mock.timers.tick(91_000);
  await hostedTick(w, [], { strictLog: false });
  assert.equal(w.effects.staging.length, 1, '重取的顶层批照推暂存');
  assert.equal(w.refs.staging, w.effects.staging[0]);
});

// C10（任务 8cc0bb57）：入口级证据。推暂存已生效（S 已在暂存分支上）、批上意图已是 sent，这一拍随即抛错；
// 租约到期后下一拍完整 hostedTick 只对账：不二次推送、不再 send，批进 waiting_checks，全程无人手。
test('C10 推暂存之后这一拍被中断、意图停在 sent：租约过后下一拍只对账、不二次推送、批进 waiting_checks', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  const stage = w.landing.stageIntent;
  let pushes = 0, crash = true;
  w.landing.stageIntent = async intent => { pushes++; return stage(intent); };
  // 这一拍在推暂存生效之后、把结果写回服务端（staging_publish）之前被杀：意图停在 sent。
  const server = w.server;
  w.server = async payload => {
    if (crash && payload.action === 'staging_publish') { crash = false; throw new Error('hosted_train_rpc_500'); }
    return server(payload);
  };
  await hostedTick(w, [], { strictLog: false }).catch(() => {});
  assert.equal(pushes, 1, '第一拍推了一次');
  assert.equal(w.batch.stagingState, 'sent', '意图停在 sent');
  assert.notEqual(w.batch.state, 'waiting_checks');
  assert.equal(w.effects.staging.length, 1);
  const staged = w.refs.staging;
  const mark = w.log.length;
  t.mock.timers.tick(91_000);
  const result = await hostedTick(w, [], { strictLog: false });
  assert.equal(pushes, 1, '不二次推送');
  assert.equal(w.effects.staging.length, 1);
  assert.equal(w.refs.staging, staged);
  const after = w.log.slice(mark);
  assert.equal(after.includes('staging_send'), false, JSON.stringify(after));
  assert.equal(w.batch.stagingState, 'settled');
  assert.equal(w.batch.state, 'waiting_checks');
  assert.equal(result.stage10, 'TRAIN_FRONT_BATCH_RUNNING');
  assert.equal(w.effects.batches.length, 1, '没有第二个批');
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
  // 同拍循环后这一拍第一步落地（SETTLED）、第二步收尾认领后无事可做，返回的是最后一步的结论（项 A 后队已空即 NO_FRONT）；落地证据是下面的 effects.main。
  assert.deepEqual(second, { stage10: 'NO_FRONT', stage8: null });
  assert.deepEqual(w.effects.main, w.effects.staging);
  assert.equal(w.refs.main, w.effects.staging[0]);
  assert.ok(w.log.includes('landing_send') && w.log.includes('landing_reconcile'));
});

// PLAN-85203b96 B 项：读到被持有的批、到期点在 90 秒内的拍原地等到点再接手。这里的睡眠是 setTimeout，时钟接管：到点前它不动手，
// 本函数每让出一次事件循环拨 1 秒，直到 promise 返回。
async function pumped(t, promise) {
  let done = false;
  const out = promise.finally(() => { done = true; });
  for (let turns = 0; !done && turns < 400; turns++) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(1_000); }
  return out;
}

test('己′ ② 两拍同时起：只一拍动手；另一拍读到批被持有、暂存写意图未裁决，到点前不写任何东西', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  // Two ticks started together from an idle train: the server reserves one batch; the other tick's reserve is refused and it waits for the lease (B).
  const together = world({ app: EXECUTOR });
  const results = await pumped(t, Promise.all([hostedTick(together, [], { strictLog: false }), hostedTick(together, [], { strictLog: false })]));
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
  let secondDone = false;
  const secondCall = hostedTick(w, [], { strictLog: false }).finally(() => { secondDone = true; });
  for (let turns = 0; turns < 50 && !w.log.slice(before.log).includes('batch_read'); turns++) await new Promise(resolve => setImmediate(resolve));
  // 任务 889bc340：有批在跑的拍多一次只读 batch_read（读批视图写进 facts.wait.batch），不写任何东西。B 项：到期点在 90 秒内，本拍停在睡眠里。
  assert.equal(secondDone, false);
  assert.deepEqual(w.log.slice(before.log), ['role_probe', 'work_pending', 'batch_read']);
  assert.deepEqual([w.effects.batches.length, merges.length, w.effects.staging.length], [before.batches, 0, 0]);
  assert.deepEqual(w.refs, before.refs);
  release();
  assert.deepEqual(await first, { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null });
  // 前一拍归还后，第二拍到点接手：批已推过暂存，什么都不再写。
  assert.deepEqual(await pumped(t, secondCall), { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null });
  assert.deepEqual([w.effects.batches.length, merges.length], [before.batches, 0]);
  assert.equal(w.effects.staging.length, 1);
  assert.equal(w.refs.staging, w.effects.staging[0]);
});

// GitHub's runs of whimwren-train-hosted.yml as the rescue reads them: newest first, filtered by status (completed, or success, which is a
// conclusion GitHub filters by), per_page honoured. The Activity API is not served: the rescue no longer reads it.
function runsApi(history) {
  return async (url, init) => {
    assert.equal(init.headers.authorization, 'Bearer run-token');
    const u = new URL(url);
    if (u.pathname !== `/repos/${REPO}/actions/workflows/whimwren-train-hosted.yml/runs`) return assert.fail(`unexpected request ${url}`);
    assert.equal(u.searchParams.get('branch'), 'main');
    const status = u.searchParams.get('status');
    const list = history.filter(r => (status === 'success' ? r.conclusion === 'success' : r.status === status))
      .slice(0, Number(u.searchParams.get('per_page') ?? 30));
    return new Response(JSON.stringify({ total_count: list.length, workflow_runs: list }), { status: 200 });
  };
}

test('己′ ③ 列车自救：main 上的一拍入口抛错两次，第三拍用上次落地时 main 提交上的列车代码跑通', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { rescueRef, RESCUE_AFTER_FAILURES } = await import('../../../../scripts/ci/whimwren-train-rescue.mjs');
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
  const { rescueRef } = await import('../../../../scripts/ci/whimwren-train-rescue.mjs');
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
  const { rescueRef } = await import('../../../../scripts/ci/whimwren-train-rescue.mjs');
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
  // 同拍循环后落地那拍的第一步是 SETTLED、第二步收尾后无事可做，返回最后一步的结论（项 A 后队已空即 NO_FRONT；落地证据是上面的 effects.main）。
  assert.deepEqual(results, [{ stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null }, { stage10: 'NO_FRONT', stage8: null }]);
});

// 戊′ 上车门 (v3 §2.2, §6 卡点一): six cases, each red before 戊′.
const PROTECTED_FILE = 'scripts/ci/x.mjs';
const layerByPath = paths => (paths.some(p => p.startsWith('scripts/ci/')) ? 'protected' : 'code');

test('戊′ ① head 上 gitleaks 红、准入绿：不进批（块 C：不写 PR 评论）', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  w.boarding.get(MEMBERS[1].headSha).runs = [boardingRun({ gitleaks: 'failure' })];
  assert.deepEqual(await hostedTick(w, []), { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null });
  assert.deepEqual(w.effects.batches, [[41]]);
  assert.equal(w.effects.staging.length, 1);
  assert.deepEqual([...w.comments.keys()], [], '块 C：上车门不写 PR 评论');
});

// 癸′（v3 §4.3）：脚手架删净后上车门只认 clued-boarding.yml 的作业。轻三项只在别的工作流里以 hosted- 名绿过的 head
// （切换期脚手架的形状）不合格：缺的三项一次列全写进 whimwren-train-status，不进批。清单里不再有脚手架作业名这一条的
// 修前必红判据在 scripts/ci/merge-admission-policy-file.test.mjs（读仓库现场）。
test('癸′ 轻三项只在别的工作流里以 hosted- 名绿过：不算数，三项一次列全，不进批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  w.boarding.get(MEMBERS[0].headSha).runs = [{ path: '.github/workflows/clued-required-tests.yml', event: 'pull_request', runNumber: 3, jobs: lightJobs('hosted-') },
    { path: BOARDING_WF, event: 'pull_request', runNumber: 4, jobs: [{ name: 'affected-tests', status: 'completed', conclusion: 'success' }] }];
  await hostedTick(w, [], { status: w.statusPort });
  assert.deepEqual(w.effects.batches, []);
  const gate = w.statusOf(41, MEMBERS[0].headSha);
  assert.deepEqual([gate?.status, gate?.json.state], ['queued', 'boarding_wait'], JSON.stringify(gate));
  for (const name of ['gitleaks', 'trivy', 'contract-placement']) assert.ok(gate.output.title.includes(name), `${name}: ${gate.output.title}`);
  assert.doesNotMatch(gate.output.title, /affected-tests/);
});

// 块 C（修前必红）：上车门缺项只写进 head 上的 whimwren-train-status，不写 PR 评论。caa4e357：确定性红（两项都未通过）写
// boarding_failed（completed/failure，仍在队），不再写 boarding_wait。
test('戊′ ② 同时缺两项：两项一次列全在 whimwren-train-status 里、不写评论，队首留在队里（E2：不退队）', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  w.boarding.get(MEMBERS[0].headSha).runs = [boardingRun({ gitleaks: 'failure', trivy: 'failure' })];
  await hostedTick(w, [], { status: w.statusPort });
  assert.deepEqual(w.effects.batches, []);
  assert.deepEqual(w.effects.returned, [], 'E2：不调用 returnMember');
  const gate = w.statusOf(41, MEMBERS[0].headSha);
  assert.deepEqual([gate?.status, gate?.conclusion, gate?.json.state], ['completed', 'failure', 'boarding_failed'], JSON.stringify(gate));
  assert.match(gate.output.title, /gitleaks 未通过/);
  assert.match(gate.output.title, /trivy 未通过/);
  assert.doesNotMatch(gate.output.title, /contract-placement/);
  assert.deepEqual([...w.comments.keys()], [], '块 C：不写 PR 评论');
});

test('戊′ ③ 同名检查由别的 App 或别的工作流发出：不认', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  const head = w.boarding.get(MEMBERS[0].headSha);
  head.runs = [{ ...boardingRun(), jobs: boardingRun().jobs.filter(j => j.name !== 'gitleaks') },
    { path: '.github/workflows/impostor.yml', event: 'pull_request', runNumber: 9, jobs: [{ name: 'gitleaks', status: 'completed', conclusion: 'success' }] }];
  head.checks.push({ id: 77, name: 'gitleaks', head_sha: MEMBERS[0].headSha, app: { id: 999 }, status: 'completed', conclusion: 'success' });
  await hostedTick(w, [], { status: w.statusPort });
  assert.deepEqual(w.effects.batches, []);
  const gate = w.statusOf(41, MEMBERS[0].headSha);
  assert.match(gate?.output.title ?? '', /gitleaks/, JSON.stringify(gate));
  assert.doesNotMatch(gate.output.title, /trivy|contract-placement/);
  assert.deepEqual([...w.comments.keys()], [], '块 C：不写 PR 评论');
});

test('戊′ ④ 草稿 PR 不进批，转为就绪后下一拍进批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  w.drafts.add(41);
  await hostedTick(w, [], { status: w.statusPort });
  assert.deepEqual(w.effects.batches, []);
  assert.match(w.statusOf(41, MEMBERS[0].headSha)?.output.title ?? '', /草稿/, JSON.stringify(w.statusOf(41, MEMBERS[0].headSha)));
  w.drafts.delete(41);
  await hostedTick(w, [], { status: w.statusPort });
  assert.deepEqual(w.effects.batches, [[41]]);
  assert.equal(w.effects.staging.length, 1);
  assert.equal(w.statusOf(41, MEMBERS[0].headSha)?.json.state, 'in_batch', 'the same head, no longer waiting on the draft');
  assert.deepEqual([...w.comments.keys()], [], '块 C：不写 PR 评论');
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

// 块 C（修前必红）：退回只写 head 上的 whimwren-train-status（released，写明文件），不写 PR 评论。
test('戊′ ⑥ 同一 PR、main 上同一个受保护文件已被别人改过：合成时退回、whimwren-train-status 写明是哪个文件、不写评论，同批其他成员同一拍内即进批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[1], MEMBERS[0]], paths: { 41: [PROTECTED_FILE] }, behind: [41],
    headFiles: { 41: { [PROTECTED_FILE]: 'blob h41' } }, mainFiles: { [PROTECTED_FILE]: 'blob changed on main' } });
  await hostedTick(w, [], { layerOfPaths: layerByPath, status: w.statusPort });
  assert.deepEqual(w.effects.cleanups, [['FRONT_NEEDS_MAIN_MERGE', 41]]);
  assert.deepEqual(w.effects.returned, [41]);
  const check = w.statusOf(41, MEMBERS[0].headSha);
  assert.deepEqual([check?.status, check?.conclusion, check?.json.state, check?.json.reason],
    ['completed', 'failure', 'released', 'FRONT_NEEDS_MAIN_MERGE'], JSON.stringify(check));
  assert.match(check.json.next, new RegExp(PROTECTED_FILE.replaceAll('.', '\\.')));
  assert.deepEqual([...w.comments.keys()], [], '块 C：退回不写 PR 评论');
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

test('托管列车工作流：环境 whimwren-admission、检出默认分支、同组一拍不取消、触发集合、自救步骤', () => {
  const text = fs.readFileSync(path.join(ROOT, '.github/workflows/whimwren-train-hosted.yml'), 'utf8');
  assert.match(text, /^name: whimwren-train-hosted$/m);
  // Triggers: the hosted admission, the boarding gate (v3 §1.3), the two
  // required-test workflows (on S), main moving, and a tick every ten minutes.
  const on = text.match(/^on:\n((?: {2}.*\n|\n)+)/m)?.[1] ?? '';
  // F2（PLAN-train-fail-fast-20261203 第 3 节）：workflow_dispatch 没有输入；暂存批上终结红的汇总作业用它叫醒一拍。
  assert.deepEqual([...on.matchAll(/^ {2}([a-z_]+):/gm)].map(m => m[1]).sort(), ['push', 'schedule', 'workflow_dispatch', 'workflow_run']);
  assert.match(on, /^ {2}workflow_dispatch:\n(?! {4})/m, '派发不带输入：一拍做什么不由派发者说');
  assert.match(on, /^ {2}schedule:\n {4}- cron: "\*\/10 \* \* \* \*"$/m);
  assert.match(on, /^ {2}push:\n {4}branches: \[main\]$/m);
  assert.match(on, /^ {2}workflow_run:\n {4}workflows: \[([^\]]+)\]\n {4}types: \[completed\]$/m);
  const listed = on.match(/workflows: \[([^\]]+)\]/)[1].split(',').map(s => s.trim());
  assert.deepEqual(listed, [...HOSTED_TRAIN_TRIGGERS]);
  const names = fs.readdirSync(path.join(ROOT, '.github/workflows')).filter(f => f.endsWith('.yml'))
    .map(f => fs.readFileSync(path.join(ROOT, '.github/workflows', f), 'utf8').match(/^name: (.+)$/m)?.[1]);
  // B4 批三 PR-β：三个工作流的 name 已改为新名；旧名仍留在触发名单里（GitHub 允许列出不存在的 name），到 B8 删，此刻已没有工作流叫它们。
  // 改名 B7 第 2 步（写侧只用新名）：准入工作流已叫 whimwren-work-admission，旧名 kooyumi-work-admission 同样只留在名单里到第 3 步。
  const LEGACY_NAMES = ['clued-boarding', 'clued-required-tests', 'clued-required-tests-windows', 'kooyumi-work-admission'];
  for (const name of listed.filter(name => !LEGACY_NAMES.includes(name))) assert.ok(names.includes(name), `${name} is no workflow's name`);
  for (const name of LEGACY_NAMES) assert.ok(!names.includes(name), `${name} is still a workflow's name after PR-beta`);
  // 戊′: the boarding gate whimwren-boarding; 癸′: the scaffold is no trigger；B4 批三：新旧 name 都列，旧名到 B8 删。
  assert.deepEqual([...HOSTED_TRAIN_TRIGGERS].sort(), ['whimwren-boarding', 'whimwren-required-tests', 'whimwren-required-tests-windows',
    'whimwren-work-admission', ...LEGACY_NAMES].sort());
  assert.doesNotMatch(text, /pull_request|inputs\./);
  // 派发可以指向任何分支：拍只在 main 上跑，代码只从默认分支来。
  assert.match(text, /^ {2}tick:\n {4}name: whimwren-train-hosted\n {4}if: github\.ref == 'refs\/heads\/main'$/m);
  // One tick at a time; a running one is never cancelled.
  assert.match(text, /^concurrency:\n {2}group: whimwren-train-hosted\n {2}cancel-in-progress: false$/m);
  // actions: write for the tick's own GITHUB_TOKEN; the rescue step also reads this workflow's own runs with it.
  assert.match(text, /^permissions:\n {2}contents: read\n {2}actions: write\n {2}id-token: write$/m);
  // 任务 f6c8dcd7：撤销作业 revoke 已从本文件删除（交接当场发钥匙，不再有撤销队列的消费方）；下面逐条断言的是 tick 作业。
  // 作业集合恰为 tick（按位置切段）：多出或换序的作业都会红，不会被并进某一段而静默放过。
  const jobsAt = text.search(/^jobs:$/m);
  assert.ok(jobsAt > 0, 'jobs: 存在');
  const jobMarks = [...text.slice(jobsAt).matchAll(/^ {2}([A-Za-z0-9_-]+):$/gm)].map(m => ({ name: m[1], at: jobsAt + m.index }));
  assert.deepEqual(jobMarks.map(j => j.name), ['tick']);
  const tick = text.slice(jobMarks[0].at);
  assert.equal((tick.match(/^ {10}GITHUB_TOKEN: \$\{\{ github\.token \}\}$/gm) ?? []).length, 2);
  // The environment's keys only for main; the default branch is checked out, and for the rescue main as it was at the executor's last
  // landing (a commit of main's own history), both without credentials.
  assert.match(tick, /^ {4}environment: whimwren-admission$/m);
  assert.match(tick, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
  const checkouts = [...tick.matchAll(/uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n {8}with:\n((?: {10}.*\n)+)/g)].map(m => m[1]);
  assert.equal(checkouts.length, 2);
  assert.match(checkouts[0], /^ {10}ref: \$\{\{ github\.event\.repository\.default_branch \|\| 'main' \}\}$/m);
  assert.match(checkouts[1], /^ {10}ref: \$\{\{ steps\.rescue\.outputs\.ref \}\}\n {10}path: train-rescue$/m);
  for (const c of checkouts) assert.match(c, /^ {10}persist-credentials: false$/m);
  assert.equal((tick.match(/actions\/checkout@/g) ?? []).length, 2);
  // The steps in order: the tick on main (its failure does not stop the job), the rescue choice only after it failed, the tick with the
  // rescue code only when one was chosen, and last the tick on main's own conclusion, so the run history counts main's failures.
  const steps = tick.split(/\n {6}- /).slice(1).map(step => step.split('\n')[0]);
  assert.deepEqual(steps.slice(3), ['name: Run one tick of the hosted train', 'name: Find the train code of the last landing',
    'name: Check out the train code of the last landing', 'name: Run one tick with the train code of the last landing', 'name: The tick on main failed']);
  assert.match(tick, /- name: Run one tick of the hosted train\n {8}id: tick\n {8}continue-on-error: true\n/);
  assert.match(tick, /^ {8}run: node scripts\/ci\/whimwren-train-hosted\.mjs$/m);
  assert.match(tick, /- name: Find the train code of the last landing\n {8}id: rescue\n {8}if: steps\.tick\.outcome == 'failure'\n/);
  assert.match(tick, /^ {8}run: node scripts\/ci\/whimwren-train-rescue\.mjs$/m);
  assert.match(tick, /- name: Check out the train code of the last landing\n {8}if: steps\.rescue\.outputs\.ref != ''\n/);
  assert.match(tick, /- name: Run one tick with the train code of the last landing\n {8}if: steps\.rescue\.outputs\.ref != ''\n {8}working-directory: train-rescue\n/);
  // Whimwren 改名 B4（PR-2）：救援检出的上一次落地可能早于改名，入口先找新名、没有再用旧名。
  assert.ok(tick.includes('        run: GITHUB_WORKSPACE="$PWD" node "$(if [ -f scripts/ci/whimwren-train-hosted.mjs ]; then echo scripts/ci/whimwren-train-hosted.mjs; else echo scripts/ci/clued-train-hosted.mjs; fi)"\n'));
  assert.match(tick, /- name: The tick on main failed\n {8}if: steps\.tick\.outcome == 'failure'\n {8}run: exit 1\n/);
  // Both ticks hold the same three secrets; no other step does. Whimwren 改名 B4 过渡：每拍把私钥设在新名
  // WHIMWREN_ADMISSION_APP_PRIVATE_KEY 和旧名 CLUED_ADMISSION_APP_PRIVATE_KEY 下各一次，所以是 2 拍 × 2 个名字。
  assert.equal((tick.match(/secrets\.WHIMWREN_ADMISSION_APP_KEY/g) ?? []).length, 4);
  assert.equal((tick.match(/^ {10}WHIMWREN_ADMISSION_APP_PRIVATE_KEY: \$\{\{ secrets\.WHIMWREN_ADMISSION_APP_KEY \}\}$/gm) ?? []).length, 2);
});

// 庚′ 尾段（PLAN-s6v3-geng-tail-20261201 §2、§5 G1、G2）：main() 在打开托管通道之前给 S 上跑完的运行记账；记账出任何错只多一行
// {flaky:'skipped'} 日志，一拍的结论不变。一个离线世界：执行者 App 的安装令牌、S 上一个已结束的运行（无工件）、一个答复
// ci_flaky_pending／ci_flaky_record 并对探测答 ci_train_v2_not_configured（现场一拍全红的原因）的服务端。
function tickWorld({ fault = null, hosted = false, newAppNames = false } = {}) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const order = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const sRun = { id: 900, run_attempt: 1, head_sha: sha('S 900'), head_branch: 'clued-train/staging', event: 'push', status: 'completed',
    path: TRAIN_STAGING_WORKFLOWS.linux };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.origin === 'https://whimwren.example' && u.pathname === '/rest/v1/rpc/whimwren_work_verify_v1') {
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
    CLUED_CONTEXT_READ_TOKEN: 'context-token', CLUED_SUPABASE_URL: 'https://whimwren.example', CLUED_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture' };
  // 托管身份（任务 73ec65dd）：没有 Clued 令牌，只有 GitHub 给作业的身份变量；服务端答复与令牌路相同，走令牌路会记一笔。
  // Whimwren 改名 B4：执行者 App 只设新名 WHIMWREN_ADMISSION_APP_*（旧名为空）时入口照样认。
  if (newAppNames) {
    env.WHIMWREN_ADMISSION_APP_ID = env.CLUED_ADMISSION_APP_ID; env.WHIMWREN_ADMISSION_APP_PRIVATE_KEY = env.CLUED_ADMISSION_APP_PRIVATE_KEY;
    env.CLUED_ADMISSION_APP_ID = ''; env.CLUED_ADMISSION_APP_PRIVATE_KEY = '';
  }
  if (hosted) {
    delete env.CLUED_CONTEXT_READ_TOKEN;
    env.ACTIONS_ID_TOKEN_REQUEST_URL = 'https://run.actions.githubusercontent.com/token?v=1';
    env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = 'request-token';
  }
  const world = !hosted ? fetchImpl : async (url, init = {}) => {
    const u = new URL(url);
    if (u.origin === 'https://run.actions.githubusercontent.com')
      return json({ value: `h.${Buffer.from(JSON.stringify({ exp: 9999999999 })).toString('base64url')}.s` });
    if (u.origin === 'https://whimwren.com' && u.pathname === '/v1/ci/hosted/rpc/whimwren_work_verify_v1')
      return fetchImpl('https://whimwren.example/rest/v1/rpc/whimwren_work_verify_v1', init);
    if (u.origin === 'https://whimwren.example') order.push('token path');
    return fetchImpl(url, init);
  };
  return { order, run: () => hostedEntry.main({ env, fetchImpl: world, clock: () => NOW }) };
}
const logLines = t => {
  const lines = [];
  t.mock.method(console, 'log', (...args) => { lines.push(args.join(' ')); });
  return () => lines.map(text => { try { return JSON.parse(text); } catch { return text; } });
};

test('G1 一拍入口：服务端拒列车（ci_train_v2_not_configured）之前先给 S 上的运行记账，一拍的结论不变', async t => {
  const logs = logLines(t), w = tickWorld();
  await assert.rejects(w.run(), /hosted_train_refused:ci_train_v2_not_configured/);
  // PR-B（PLAN-merge-queue-endstate-20261204 §4.2）：被拒的一拍末尾也报一次 beat_report（本世界的服务端答 500，只记日志）。
  // B4 批三 PR-α（双认）：重套件工作流新旧两个文件名都查，各平台两条共 4 次列运行；B7-2 起新旧两条暂存分支各查一遍，共 8 次。
  assert.deepEqual(w.order, [...Array(8).fill('list runs'), 'ci_flaky_pending', 'ci_flaky_record', 'role_probe', 'beat_report']);
  assert.deepEqual(logs().filter(line => line?.flaky), [{ flaky: { pending: 1, recorded: 1, replayed: 0, skipped: 0 } }]);
});

test('Whimwren 改名 B4 一拍入口：执行者 App 只在新名 WHIMWREN_ADMISSION_APP_* 下时照样走完一拍', async t => {
  const logs = logLines(t), w = tickWorld({ newAppNames: true });
  await assert.rejects(w.run(), /hosted_train_refused:ci_train_v2_not_configured/);
  assert.deepEqual(w.order, [...Array(8).fill('list runs'), 'ci_flaky_pending', 'ci_flaky_record', 'role_probe', 'beat_report']);
  assert.deepEqual(logs().filter(line => line?.flaky), [{ flaky: { pending: 1, recorded: 1, replayed: 0, skipped: 0 } }]);
});

test('托管身份 一拍入口：没有 CLUED_CONTEXT_READ_TOKEN、有 GitHub 身份变量时照样走完一拍，全程不走令牌路', async t => {
  const logs = logLines(t), w = tickWorld({ hosted: true });
  await assert.rejects(w.run(), /hosted_train_refused:ci_train_v2_not_configured/);
  assert.deepEqual(w.order, [...Array(8).fill('list runs'), 'ci_flaky_pending', 'ci_flaky_record', 'role_probe', 'beat_report']);
  assert.deepEqual(logs().filter(line => line?.flaky), [{ flaky: { pending: 1, recorded: 1, replayed: 0, skipped: 0 } }]);
});

test('G2 一拍入口：记账的 RPC 500 或 GitHub 列运行失败，只多一行 flaky skipped，一拍照常往下走', async t => {
  for (const fault of ['record', 'github']) {
    const logs = logLines(t), w = tickWorld({ fault });
    await assert.rejects(w.run(), /hosted_train_refused:ci_train_v2_not_configured/, fault);
    assert.deepEqual(w.order.slice(-2), ['role_probe', 'beat_report'], `${fault}: ${w.order.join(',')}`);
    const flaky = logs().filter(line => line?.flaky);
    assert.equal(flaky.length, 1, `${fault}: ${JSON.stringify(flaky)}`);
    assert.equal(flaky[0].flaky, 'skipped', fault);
    assert.match(flaky[0].reason, fault === 'record' ? /hosted_train_rpc_500/ : /502/, fault);
    t.mock.restoreAll();
  }
});

// PLAN-train-not-configured-20261201 §2.2, T4: in the scaffold phase main's only rules are the scaffold ruleset (27843120 as it is on
// 2026-12-01: strict, seven hosted-* pinned to GitHub Actions and whimwren-admission-verified pinned to the executor App, nobody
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
    { context: 'whimwren-admission-verified', integration_id: EXECUTOR }] } },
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
  const entry = fs.readFileSync(path.join(ROOT, 'scripts/ci/whimwren-train-hosted.mjs'), 'utf8');
  assert.match(entry.slice(entry.indexOf('if (import.meta.main)')), /console\.log\(['`](?:whimwren|clued)-train-hosted: train_standby:main_ruleset_unidentified['`]\)/);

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
function hostedMainWorld({ mint422OnActions = false, fleet = undefined, runners = null, beat = null, stagingHostedJobs = null, env: extraEnv = {},
  settled = undefined, commentStatus = 201 } = {}) {
  const reports = [], minted = [], comments = [], checkWrites = [];
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const tokenReply = { token: 'installation-token', expires_at: iso(NOW + 3_600_000),
    permissions: { checks: 'write', contents: 'read', pull_requests: 'read', metadata: 'read' } };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.origin === 'https://whimwren.example' && u.pathname === '/rest/v1/rpc/whimwren_work_verify_v1') {
      const input = JSON.parse(init.body).p_input;
      const action = input.action === HOSTED_TRAIN_ACTION ? input.command.action : input.action;
      if (action === 'role_probe') return json({ status: 'ok', protocol_version: 2, on_duty: true, stop_scope: 'none', node_id: NODE,
        binding_generation: 1, source_manifest_sha256: input.command.source_manifest_sha256, atomic_landing_qualification_ref: QUALIFICATION,
        tenant_id: TENANT, project_id: PROJECT, ...(fleet === undefined ? {} : { fleet }) });
      if (action === 'beat_report') { reports.push(input); return beat ? json(beat) : json({ message: 'no beat table' }, 500); }
      if (action === 'work_pending') return json({ status: 'ok', policy_version: POLICY, batch_max: 3, active_batch: false, work: [], queue: [],
        ...(settled ? { settled } : {}) });
      return json({ message: `unexpected rpc ${action}` }, 500);
    }
    if (u.origin === 'https://api.github.com') {
      const route = u.pathname;
      if (route === `/repos/${REPO}/installation`) return json({ id: 7 });
      if (settled && /\/commits\/[0-9a-f]{40}\/check-runs$/.test(route)) return json({ total_count: 0, check_runs: [] });
      if (settled && /\/commits\/[0-9a-f]{40}\/status(es)?$/.test(route)) return json(route.endsWith('statuses') ? [] : { total_count: 0, statuses: [] });
      if (settled && route === `/repos/${REPO}/check-runs` && init.method === 'POST') {
        checkWrites.push(JSON.parse(init.body));
        return json({ id: 88 }, 201);
      }
      if (route === `/repos/${REPO}/issues/41/comments`) {
        if (init.method !== 'POST') return json([]);
        comments.push(JSON.parse(init.body).body);
        return json({ id: 1 }, commentStatus);
      }
      if (route === '/app') return json({ id: EXECUTOR });
      if (route === '/app/installations/7') return json({ id: 7, permissions: { checks: 'write', contents: 'read', pull_requests: 'read', metadata: 'read' } });
      if (route === '/app/installations/7/access_tokens') {
        const body = JSON.parse(init.body);
        minted.push(body?.permissions ?? null);
        if (JSON.stringify(body?.permissions) === '{"pull_requests":"write"}') return json({ token: 'comment-token' }, 201);
        if (mint422OnActions && body?.permissions?.actions) return json({ message: 'unprocessable' }, 422);
        if (body?.permissions?.administration && !runners) return json({ message: 'unprocessable' }, 422);
        if (body?.permissions?.contents === 'write') return json({ token: 'installation-token', expires_at: iso(NOW + 3_600_000),
          permissions: { contents: 'write', workflows: 'write', metadata: 'read' },
          repositories: [{ id: REPOSITORY_ID, full_name: REPO }] }, 201);
        return json(tokenReply);
      }
      if (route === '/installation/repositories') return json({ total_count: 1, repositories: [{ id: REPOSITORY_ID, full_name: REPO }] });
      if (/^\/repos\/[^/]+\/[^/]+\/actions\/workflows\/[^/]+\/runs$/.test(route)) return json({ total_count: 0, workflow_runs: [] });
      if (route === `/repos/${REPO}/rules/branches/main`) return json(SCAFFOLD_RULES.map(({ rulesetId, ...rule }) => ({ ...rule, ruleset_id: rulesetId })));
      if (route === `/repos/${REPO}/rulesets/${SCAFFOLD_RS}`) return json({ id: SCAFFOLD_RS, current_user_can_bypass: 'never' });
      if (route === `/repos/${REPO}/actions/runners` && runners) return json({ total_count: runners.length, runners });
      if (route === `/repos/${REPO}/actions/runs` && u.searchParams.get('branch') === 'clued-train/staging-hosted' && stagingHostedJobs)
        return json({ total_count: 1, workflow_runs: [{ id: 950, status: 'completed', head_branch: 'clued-train/staging-hosted' }] });
      if (route === `/repos/${REPO}/actions/runs/950/jobs` && stagingHostedJobs) return json({ total_count: stagingHostedJobs.length, jobs: stagingHostedJobs });
    }
    return json({ message: `unexpected ${url}` }, 500);
  };
  const env = { GITHUB_REPOSITORY: REPO, GITHUB_REPOSITORY_ID: String(REPOSITORY_ID), GITHUB_WORKSPACE: ROOT, GITHUB_RUN_ID: '123',
    GITHUB_RUN_ATTEMPT: '1', GITHUB_TOKEN: 'run-token', CLUED_ADMISSION_APP_ID: String(EXECUTOR),
    CLUED_ADMISSION_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }), CLUED_CONTEXT_READ_TOKEN: 'context-token',
    CLUED_SUPABASE_URL: 'https://whimwren.example', CLUED_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture', ...extraEnv };
  return { reports, minted, comments, checkWrites, run: () => hostedEntry.main({ env, fetchImpl, clock: () => NOW }) };
}

// 任务 86ff3f0b：main() 接线。服务端带回一条近 24 小时落地、head 上还没有终态检查的成员：本拍补写检查，拍末报告之后发一条评论；
// 评论发不出只记一行，一拍结论不变。
test('结果通知接线：main() 写成 landed 检查后发一条 PR 评论；发评论 403 只记 train_comment skipped，结论不变', async t => {
  const logs = logLines(t);
  const head = MEMBERS[0].headSha, mainSha = sha('landed main');
  const settled = [{ pr: 41, headSha: head, state: 'landed', mainSha }];
  for (const commentStatus of [201, 403]) {
    const w = hostedMainWorld({ settled, commentStatus });
    const result = await w.run();
    assert.equal(hostedEntry.hostedTickFailure(result), null);
    assert.equal(result.statusFailures, undefined, JSON.stringify(result.statusFailures));
    assert.equal(w.checkWrites.length, 1, JSON.stringify(result));
    assert.equal(w.comments.length, 1, JSON.stringify(logs()));
    assert.match(w.comments[0], new RegExp(`^<!-- whimwren-train-result:v1 head=${head} state=landed batch=none -->\n已合入 main。不用动手。`));
    assert.ok(w.comments[0].includes(`https://github.com/${REPO}/commit/${mainSha}`));
    assert.equal(w.minted.filter(permissions => JSON.stringify(permissions) === '{"pull_requests":"write"}').length, 1);
  }
  assert.equal(logs().filter(line => line?.train_comment === 'skipped').length, 1);
});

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

// PR-B（PLAN-merge-queue-endstate-20261204 §4.2）：每拍末报一次 beat_report，停放、待命也报。可见性取事件的 repository.visibility；
// 合格节点 runner 用 allocation.mjs 的同一判定（runner 在线、标签合格、所在主机是在班节点），落点由 placement 算；私有时读托管兜底
// 引用上的作业判兜底被拒。报告失败只记日志，这一拍的结论不变。夹具的主机取真实节点登记里第一台在役主机（不在源码里写名字）。
test('PR-B 一拍末报一次：私有待命也报，可见性取事件、合格节点 runner 与落点同一判定、兜底被拒照实报', async t => {
  const logs = logLines(t);
  const profiles = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/ci/self-hosted/node-profiles.json'), 'utf8'));
  const host = profiles.hosts.find(each => each.state === 'active' && each.windows_runner && each.linux_runner);
  const allocation = await import('../../../../scripts/ci/allocation.mjs');
  const labels = group => allocation.REQUIRED_RUNS_ON[group].node.map(name => ({ name }));
  const runners = [
    { id: 1, name: host.windows_runner.name, status: 'online', busy: false, labels: labels('windows') },
    { id: 2, name: host.linux_runner.name, status: 'online', busy: true, labels: labels('linux_docker') },
    { id: 3, name: 'not-registered', status: 'online', busy: false, labels: labels('windows') },
  ];
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? process.env.TMPDIR ?? '/tmp', 'beat-event-'));
  t.after(() => removeTestDirectory(dir));
  const event = path.join(dir, 'event.json');
  fs.writeFileSync(event, JSON.stringify({ repository: { full_name: REPO, visibility: 'private' } }));
  const w = hostedMainWorld({ fleet: [{ name: host.hostname.toUpperCase(), in_shift: true }, { name: 'elsewhere', in_shift: false }], runners,
    beat: { status: 'ok' }, stagingHostedJobs: [{ id: 1, status: 'completed', conclusion: 'failure', runner_name: null, steps: [] }],
    env: { GITHUB_EVENT_PATH: event, GITHUB_EVENT_NAME: 'workflow_run' } });
  const result = await w.run();
  assert.equal(hostedEntry.hostedTickFailure(result), null);
  assert.equal(w.reports.length, 1, '一拍恰报一次');
  const [sent] = w.reports;
  assert.deepEqual([sent.action, sent.repository, sent.repository_id, sent.command.action, sent.command.target_branch],
    [HOSTED_TRAIN_ACTION, REPO, REPOSITORY_ID, 'beat_report', 'main']);
  assert.match(sent.command.source_manifest_sha256, /^[0-9a-f]{64}$/);
  const { report } = sent.command;
  assert.equal(report.visibility, 'private');
  assert.equal(report.park, 'hostedStandby');
  assert.equal(report.outcome, 'standby');
  assert.deepEqual(report.runners.qualified, [
    { name: host.linux_runner.name, node: host.hostname.toUpperCase(), groups: ['linux', 'linux_docker'] },
    { name: host.windows_runner.name, node: host.hostname.toUpperCase(), groups: ['windows'] },
  ].sort((a, b) => a.name.localeCompare(b.name)));
  assert.deepEqual(report.placement, allocation.placement({ visibility: 'private', nodeRunnersOnline: true }));
  // 托管兜底（PLAN-train-hosted-fallback-20261205 2.4）：hosted_refused 只看本批（本拍判过的托管批），不再读兜底分支上最近一次运行；
  // 待命这一拍没有托管批，私有时报 false（分支上那条没被接走的旧运行不算）。
  assert.equal(report.hosted_refused, false);
  assert.equal(report.runners_reason, null);
  assert.ok(w.minted.some(permissions => permissions?.administration === 'read'), 'runner 列表用执行者 App 只读 administration 的令牌读');
  // 算力面板从日志读这一行（compute_panel.py#runners_seen）：只有名字、状态、忙闲。
  assert.deepEqual(logs().filter(line => line?.runners_seen).map(line => line.runners_seen),
    [{ at: iso(NOW), runners: runners.map(({ name, status, busy }) => ({ name, status, busy })) }]);
  assert.equal(w.minted.filter(permissions => permissions?.administration === 'read').length, 1, 'runner 列表一拍只读一次');
});

test('PR-B 一拍报告失败只记日志、读不到 runner 照实报原因；公开时不读兜底引用', async t => {
  const logs = logLines(t);
  const w = hostedMainWorld({ fleet: [] });
  const result = await w.run();
  assert.equal(hostedEntry.hostedTickFailure(result), null, '报告被服务端 500 拒不改这一拍的结论');
  assert.equal(w.reports.length, 1);
  const { report } = w.reports[0].command;
  assert.equal(report.visibility, null, '没有事件文件、读仓库也失败：可见性报 null（落点按公开）');
  assert.equal(report.runners, null);
  assert.match(report.runners_reason, /administration/);
  assert.equal(report.hosted_refused, null);
  assert.deepEqual(report.placement, (await import('../../../../scripts/ci/allocation.mjs')).placement({ visibility: null, nodeRunnersOnline: false }));
  assert.equal(logs().some(line => line?.runners_seen), false, '读不到 runner 列表就不写那一行');
  const skipped = logs().filter(line => line?.beat_report);
  assert.equal(skipped.length, 1, JSON.stringify(skipped));
  assert.equal(skipped[0].beat_report, 'skipped');
  assert.match(skipped[0].reason, /hosted_train_rpc_500/);
});

// 独审返修 3：role_probe 没带回节点在班状态（fleet 不是数组）时，合格节点台数读不到：runners 报 null、原因 fleet_unread，
// 页面显示“台数读不到”，不能算成 0 台。
test('PR-B fleet 读不到：runners 报 null、原因 fleet_unread，落点按没有节点 runner', async t => {
  const profiles = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/ci/self-hosted/node-profiles.json'), 'utf8'));
  const host = profiles.hosts.find(each => each.state === 'active' && each.windows_runner);
  const allocation = await import('../../../../scripts/ci/allocation.mjs');
  const runners = [{ id: 1, name: host.windows_runner.name, status: 'online', busy: false,
    labels: allocation.REQUIRED_RUNS_ON.windows.node.map(name => ({ name })) }];
  const w = hostedMainWorld({ runners, beat: { status: 'ok' } });
  const result = await w.run();
  assert.equal(hostedEntry.hostedTickFailure(result), null);
  assert.equal(w.reports.length, 1);
  const { report } = w.reports[0].command;
  assert.equal(report.runners, null, JSON.stringify(report.runners));
  assert.equal(report.runners_reason, 'fleet_unread');
  assert.deepEqual(report.placement, allocation.placement({ visibility: null, nodeRunnersOnline: false }));
});

// 辛① (PLAN-train-generation-ref-20261202 §2.1、§4)：全新仓库起步——main = T，暂存与代次引用都不存在。首拍推暂存时用同一次
// updateRefs 原子建出两条引用，代次链从 stage 标记起头（父 = 批的 base）。修前红：暂存仍不存在，拍结论却是成功。
test('辛① 全新仓库起步：首拍原子建暂存与代次两条引用；S 绿后下一拍 main = S、代次链到 land 标记', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fresh: true });
  const first = await hostedTick(w, []);
  assert.deepEqual(first, { stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null });
  // 第一拍后：暂存 = S；代次 = stage 标记，其父 = T（标记沿用 marker() 规则：消息 whimwren-train/2 stage <effectId>、日期 1970-01-01）。
  const S = w.refs.staging;
  assert.notEqual(S, ABSENT_OID, '第一拍后暂存引用应已建立');
  assert.deepEqual(w.effects.staging, [S]);
  const stageMarker = w.refs.generation;
  assert.notEqual(stageMarker, ABSENT_OID, '第一拍后代次引用应已建立');
  const stageCommit = w.commits.get(stageMarker);
  assert.deepEqual(stageCommit.parents, [T]);
  assert.match(stageCommit.message, /^whimwren-train\/2 stage [0-9a-f]{64}$/);
  assert.equal(stageCommit.author.date, '1970-01-01T00:00:00Z');
  // updateRefs 恰好一次、恰两条、原值都是全零（= 两条引用都必须不存在）。
  assert.equal(w.refUpdates.length, 1, JSON.stringify(w.refUpdates));
  assert.equal(w.refUpdates[0].length, 2);
  assert.ok(w.refUpdates[0].every(u => u.beforeOid === ABSENT_OID), JSON.stringify(w.refUpdates[0]));
  assert.deepEqual(w.refUpdates[0].map(u => u.name).sort(),
    ['refs/heads/whimwren-train/generation', 'refs/heads/whimwren-train/staging'], 'B7-1e：暂存写新名；B7-2：代次栅栏也写新名');
  // S 绿后的下一拍：main = S；代次 = land 标记，其父 = stage 标记。
  w.finish(S, 'green');
  const second = await hostedTick(w, []);
  // 同拍循环（块 C1）：这一拍第一步落地（SETTLED）、第二步收尾认领后无事可做，返回最后一步的结论（项 A 后队已空即 NO_FRONT）；main = S 是下面的证据。
  assert.deepEqual(second, { stage10: 'NO_FRONT', stage8: null });
  assert.equal(w.refs.main, S);
  const landMarker = w.refs.generation;
  assert.notEqual(landMarker, stageMarker);
  assert.deepEqual(w.commits.get(landMarker).parents, [stageMarker]);
  assert.match(w.commits.get(landMarker).message, /^whimwren-train\/2 land [0-9a-f]{64}$/);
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
// 返修（PLAN-train-hosted-fallback-rework-20261205 二、1）：同 S 只在替身里会出现（现场 S 带时间戳），本例的前提就是同 S，故用 stableMerges。
// S 已在暂存上，stageBatch 不再因此返回，照常 prepare（stagingBeforeOid 记为 S），send 时端口只发代次那一条更新。
// 断言照设计原文：新批进入 waiting_checks；updateRefs 只含代次一条。修前红：新批永远停在 sealed。
test('辛⑤ 推过 S 后被清理、同一头重新成批：只推进代次，新批进入 waiting_checks', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fresh: true, stableMerges: true });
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
  assert.deepEqual(w.refUpdates[1].map(u => u.name), ['refs/heads/whimwren-train/generation'], 'updateRefs 只含代次一条');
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
  // 同拍循环（块 C1）：落地在这一拍第一步（SETTLED），返回值是最后一步的结论（项 A 后队已空即 NO_FRONT）；main 前进到 S 是下面的证据。
  assert.equal(result.steps[0].stage8, 'SETTLED', JSON.stringify(result.steps));
  assert.deepEqual([result.stage10, result.stage8], ['NO_FRONT', null]);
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
  // 同拍循环（块 C1）：落地在这一拍第一步（SETTLED），返回值是最后一步的结论（项 A 后队已空即 NO_FRONT）。
  assert.equal(result.steps[0].stage8, 'SETTLED', JSON.stringify(result.steps));
  assert.deepEqual([result.stage10, result.stage8], ['NO_FRONT', null], JSON.stringify(result.missing ?? null));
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
// 准入运行列表按 GitHub 真实行为模拟：最新在前，per_page 截断。
const requeueRunsPage = (route, head, runs, { runsFile = 'clued-work-admission.yml', missing = [], failing = [] } = {}) => {
  // B4 批三 PR-α（双认）：准入工作流新旧两个文件名都查；新文件在用例里返回空（运行都还在旧文件名下）。
  const prefixes = ['clued-work-admission.yml', 'whimwren-work-admission.yml']
    .map(file => `/actions/workflows/${file}/runs?head_sha=${head}&per_page=`);
  const prefix = prefixes.find(candidate => route.startsWith(candidate));
  if (!prefix) return null;
  // 托管 Actions 端口的报法：不存在的文件 404、别的失败也只带 status（actionsPort 抛 actions_github_<status>）。
  const file = prefix.split('/')[3];
  if (missing.includes(file)) throw Object.assign(new Error('actions_github_404'), { status: 404 });
  if (failing.includes(file)) throw Object.assign(new Error('actions_github_500'), { status: 500 });
  const perPage = Number(route.slice(prefix.length));
  if (!Number.isSafeInteger(perPage) || perPage <= 0) return null;
  return { workflow_runs: prefix.includes(runsFile) ? runs.slice(0, perPage) : [] };
};
const requeueActions = ({ attempt = 1, summary = 'train_not_queued:executor_missing', conclusion = 'failure', draft = false,
  failGet = false, runs = [{ id: 555, status: 'completed', conclusion: 'failure', run_attempt: attempt }], listing = {} } = {}) => {
  const HEAD = sha('requeue head');
  const posts = [];
  const actions = {
    async getJson(route) {
      if (failGet) throw new Error('boom');
      if (route === '/pulls?state=open&per_page=100') return [{ number: 7, draft, head: { sha: HEAD } }];
      if (route === `/commits/${HEAD}/check-runs?check_name=whimwren-admission-verified&per_page=100`)
        return { check_runs: [{ id: 91, app: { id: EXECUTOR }, conclusion, output: { summary } }] };
      const page = requeueRunsPage(route, HEAD, runs, listing);
      if (page) return page;
      return assert.fail(`unexpected route ${route}`);
    },
    async post(route) { posts.push(route); return {}; },
  };
  return { actions, posts };
};

// 审查 M3/M4（B4 批三 PR-α 双认）：两个准入文件里不存在的那个答 404（托管端口只带 status），按没有运行跳过，另一个照常补入队；
// 非 404 的错误不吞，整条记 requeue skipped。修前红：旧文件 404 整条抛（PR-β 后每个 PR 都补不上），新文件 500 被静默吞掉。
test('双认：准入文件 404 按没有运行（新旧都一样），非 404 记 requeue skipped 不发 rerun', async () => {
  const now = requeueActions({ listing: { missing: ['whimwren-work-admission.yml'] } });
  await hostedEntry.hostedRequeue({ actions: now.actions, log: () => {} });
  assert.deepEqual(now.posts, ['/actions/runs/555/rerun'], 'PR-β 前：新文件 404，旧文件的运行照常补入队');
  const renamed = requeueActions({ listing: { runsFile: 'whimwren-work-admission.yml', missing: ['clued-work-admission.yml'] } });
  await hostedEntry.hostedRequeue({ actions: renamed.actions, log: () => {} });
  assert.deepEqual(renamed.posts, ['/actions/runs/555/rerun'], 'PR-β 后：旧文件 404，新文件的运行照常补入队');
  const lines = [];
  const broken = requeueActions({ listing: { failing: ['whimwren-work-admission.yml'] } });
  await hostedEntry.hostedRequeue({ actions: broken.actions, log: line => lines.push(line) });
  assert.deepEqual(broken.posts, [], '新文件读失败（非 404）不当没有运行');
  assert.ok(lines.some(line => /"requeue":"skipped".*actions_github_500/.test(line)), JSON.stringify(lines));
});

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

// K4 返修（REVIEW-k4 第 2 点）：K4 后改标题/正文会生成 skipped 的准入运行；重排要跳过 skipped，重跑最新一条非 skipped 的运行。
// 修前红：只取 per_page=1 的最新一条，重跑的是 skipped 的 556（按 edited 回放仍跳过，PR 永远得不到重判）。
test('K4 补入队跳过 skipped 的准入运行：最新一条 skipped、前一条 failure，重跑那条 failure', async () => {
  const mixed = requeueActions({ runs: [
    { id: 556, status: 'completed', conclusion: 'skipped', run_attempt: 1 },
    { id: 555, status: 'completed', conclusion: 'failure', run_attempt: 1 },
  ] });
  await hostedEntry.hostedRequeue({ actions: mixed.actions, log: () => {} });
  assert.deepEqual(mixed.posts, ['/actions/runs/555/rerun']);
  const onlySkipped = requeueActions({ runs: [{ id: 556, status: 'completed', conclusion: 'skipped', run_attempt: 1 }] });
  await hostedEntry.hostedRequeue({ actions: onlySkipped.actions, log: () => {} });
  assert.deepEqual(onlySkipped.posts, []);
});

test('C6/T1 补入队每一拍都执行：入口不再用 GITHUB_EVENT_NAME 判断（修前：只在 schedule 的定时拍上调用）', () => {
  const entry = fs.readFileSync(path.join(ROOT, 'scripts/ci/whimwren-train-hosted.mjs'), 'utf8');
  assert.doesNotMatch(entry, /GITHUB_EVENT_NAME === 'schedule'[^;]*hostedRequeue/);
  assert.match(entry, /await hostedRequeue\(\{ actions, rpc, repository, log \}\)/);
});

// S8 第 3 条（PLAN-train-queue-chain-20261202 §5 S8#3）：work_pending 的 held 放进 facts。块 C（修前必红）：认领到期不在 PR 上
// 留言，只写 head 上的 whimwren-train-status（boarding_wait，写明“认领将在 <北京时间> 到硬期限”）。
test('S8 held 写进 facts；认领到期只写 whimwren-train-status（北京时间硬期限），不在 PR 上留言', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const head = sha('held head');
  const w = world({ held: [{ pr: 7, headSha: head, hardDeadlineAt: '2026-12-02T15:06:44Z' }] });
  const result = await hostedTick(w, [], { full: true, status: w.statusPort });
  assert.deepEqual(result.facts.held, [{ pr: 7, headSha: head, hardDeadlineAt: '2026-12-02T15:06:44Z' }]);
  const check = w.statusOf(7, head);
  assert.equal(check?.json.state, 'boarding_wait', JSON.stringify(check));
  assert.match(check.output.title, /到硬期限/);
  assert.match(check.output.title, /2026-12-02 23:06/);
  assert.deepEqual([...w.comments.keys()], [], '块 C：认领到期不写 PR 评论');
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

// C5 (T13)：60 分钟后四项里仍有一项在跑：不判“未定”、不发 batch_cleanup（没有任何运行的那半见下面 B′ 保持绿）。
test('C5 等检查超过 60 分钟：仍有一项运行在跑不作废', async t => {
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
});

// 块 B′（PLAN-train-f-leftovers-20261203 B，保持绿）：60 分钟只留给“S 上一个必需运行都没有”（推了暂存而运行始终没创建）：
// 10 分钟时不作废、不报红（等待），过 60 分钟才 TRAIN_CHECK_UNDETERMINED，成员留队。
test('B′ 保持绿：S 上始终没有必需运行，10 分钟不作废，过 60 分钟才 TRAIN_CHECK_UNDETERMINED', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], runsNeverCreated: true });
  await hostedTick(w, []);
  assert.equal(w.batch?.state, 'waiting_checks');
  assert.deepEqual(w.batch.requiredRuns, [], '没有登记任何必需运行');
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  const early = await hostedTick(w, [], { full: true });
  assert.deepEqual(w.effects.cleanups, [], '10 分钟：不作废');
  assert.equal(hostedEntry.hostedTickFailure(early), null, '运行未创建属于等待：' + JSON.stringify(early));
  w.batch.checksStartedAt = iso(NOW - 61 * 60_000);
  await hostedTick(w, []);
  assert.deepEqual(w.effects.cleanups[0], ['TRAIN_CHECK_UNDETERMINED', null], '没有任何运行：60 分钟后作废');
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr], '成员留队');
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

// B3（块 B，§1.4“删掉红后 5 分钟宽限”）：一项 failure 且终结步骤成功、注解对得上，completed_at 只过去 1 分钟：当拍就处理，
// 不在 5 分钟宽限里干等。R4 起终结红不再批级重跑：单成员当拍踢出。
test('B3 红没有 5 分钟宽限：终结步骤成功的 failure、completed_at 只过 1 分钟 → 当拍踢出、不重跑', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.finish(S, 'red');
  for (const check of w.checks.get(S)) if (check.conclusion === 'failure') check.completed_at = iso(NOW - 60_000);
  await hostedTick(w, []);
  assert.equal(w.effects.reruns, 0, '不重跑');
  assert.deepEqual(w.effects.cleanups.map(([reason]) => reason), ['TRAIN_LANDING_CHECK_FAILED'], '当拍踢出');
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

// C7′ 本例真实形状（12-02 #1469）：一项红先重跑一次（R4 起只有无结论的红才批级重跑，夹具用无终结步骤的 failure），那一次重跑随即被取消（迁移核对 shard 退出 75、运行被取消），
// required_run_recovery 里留下永远到不了 settled 的一行；运行都已结束而没有结论，超 60 分钟照样要按“未定”作废。
// 修前红：train-maintenance.mjs 的 `if (observed.requiredRunRecovery?.length) return false;` 挡在 60 分钟判定之前，
// 批既不作废也不判裁决（train-landing.mjs:334 同一条记录把裁决都判成 TRAIN_LANDING_CHECKS_PENDING），main 永不前进。
test('C7′ 恢复记录不到 settled：重跑被取消、运行都已结束、超 60 分钟 → TRAIN_CHECK_UNDETERMINED，成员留队', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], retryCancelled: true });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.finish(S, 'unsettled');
  await hostedTick(w, []);
  assert.equal(w.effects.reruns, 1, '先按设计重跑一次');
  w.batch.checksStartedAt = iso(NOW - 61 * 60_000);
  assert.ok(w.batch.requiredRunRecovery?.length, '恢复记录在（到不了 settled）');
  for (const check of w.checks.get(S)) assert.equal(check.status, 'completed', check.name);
  const tick = await hostedTick(w, [], { full: true });
  assert.deepEqual(w.effects.cleanups, [['TRAIN_CHECK_UNDETERMINED', null]], JSON.stringify(tick));
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr], '成员留队');
});

// C7″（PLAN-cicd-endstate-v3-20261130 第 285 行“没有无声停住”）：60 分钟那条现在只兜“S 上一个必需运行都没有”（块 B′），
// 而读不出未定时钟（checksStartedAt 缺失），作废那一拍永远来不了 —— 这一拍既没前进也不属于等待，不许报绿。
// 运行都已结束而没有结论的那些不再落到这里：块 B′ 当拍重跑或作废（见 B′ ①②）。
test('C7″ S 上始终没有必需运行、未定时钟缺失：这一拍报红（TRAIN_CHECK_UNDETERMINED_CLOCK_MISSING），不报绿', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], runsNeverCreated: true });
  await hostedTick(w, []);
  assert.equal(w.batch.checksStartedAt, undefined, '夹具不写 checksStartedAt（等同服务端这一列缺失）');
  const tick = await hostedTick(w, [], { full: true });
  assert.deepEqual(w.effects.cleanups, [], '读不出时钟就不能作废');
  assert.equal(w.effects.reruns, 0, '没有运行可重跑');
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
  w.finish(S, 'unsettled');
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

// C8（独审 570c38dc 第 1 点附带）：S 上一项终结红，checksStartedAt 已过 60 分钟：按红处理，不按“未定”作废。
// 修前红：60 分钟作废判定不排除 failed，红的裁决被当未定作废，重跑/二分都没机会。R4 起终结红不再批级重跑，当拍踢出。
test('C8 终结红的裁决超 60 分钟：当拍踢出，不按未定作废', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.finish(S, 'red');
  w.batch.checksStartedAt = iso(NOW - 61 * 60_000);
  await hostedTick(w, []);
  assert.deepEqual(w.effects.cleanups.map(([reason]) => reason), ['TRAIN_LANDING_CHECK_FAILED'], JSON.stringify(w.log));
  assert.equal(w.effects.reruns, 0, '不重跑');
});

// V0（PLAN-train-verdict-on-pr-20261203 §1.3、§4 V0，12-03 #1482）：重跑 POST 成功，紧接着读第 2 次尝试时 GitHub 还没切过去，
// 抛一次 train_run_unconfirmed。修前红：这一拍红（抛在登记重跑之前），服务端没有重跑记录；此后登记的第 1 次尝试已不是当前尝试，
// 裁决一律读成 pending，第 2 次尝试红了也不对分、不退队，只能等 60 分钟按“未定”作废。
// 修后：这一拍按“等待”收住、不红；下一拍认出当前尝试是 github-actions[bot] 触发的重跑而服务端没有记录，补登记；第 2 次尝试红后
// 同一拍即退队（单成员）或对分（两成员），不等 60 分钟。
async function rerunLagCase(t, members) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members, rerunLag: true });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.finish(S, 'unsettled'); // R4 起只有无结论的红才批级重跑；第 2 次尝试终结红后照旧同拍退队/对分。
  const sent = await hostedTick(w, [], { full: true });
  assert.equal(w.effects.reruns, 1, '重跑已发出');
  assert.equal(hostedEntry.hostedTickFailure(sent), null, JSON.stringify(sent));
  await hostedTick(w, []);
  const repairs = (w.batch?.requiredRunRecovery ?? []).filter(r => r.attempt === 2);
  assert.equal(repairs.length, 1, '下一拍有重跑记录：' + JSON.stringify(w.batch?.requiredRunRecovery));
  assert.ok(w.log.includes('required_run_recovery_send'), JSON.stringify(w.log));
  w.finish(S, 'red');
  const after = await hostedTick(w, [], { full: true });
  assert.equal(hostedEntry.hostedTickFailure(after), null, JSON.stringify(after));
  assert.equal(w.effects.reruns, 1, '不再重跑');
  return w;
}

test('V0 ① 重跑发出后读不到第 2 次尝试（单成员）：这一拍不红，下一拍补登记，第 2 次尝试红后同拍退队', async t => {
  const w = await rerunLagCase(t, [MEMBERS[0]]);
  assert.deepEqual(w.effects.kicked, [41], JSON.stringify(w.effects));
  assert.deepEqual(w.effects.cleanups.map(([reason]) => reason), ['TRAIN_LANDING_CHECK_FAILED'], JSON.stringify(w.effects.cleanups));
});

test('V0 ② 重跑发出后读不到第 2 次尝试（两成员）：这一拍不红，下一拍补登记，第 2 次尝试红后同拍对分', async t => {
  const w = await rerunLagCase(t, [MEMBERS[0], MEMBERS[1]]);
  assert.equal(w.effects.bisects, 1, JSON.stringify(w.effects));
  assert.deepEqual(w.effects.cleanups, [], JSON.stringify(w.effects.cleanups));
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

// 块 B′（PLAN-train-f-leftovers-20261203 B）：运行都已结束而没有结论（inFlight === false）、没有在跑的重跑，不再等 60 分钟：
// 还没重跑过 → 当拍重跑一个终态非 success 的必需运行一次；已重跑过或无可重跑 → 当拍作废（TRAIN_CHECK_UNDETERMINED）、成员留队。
// 时钟一律只推进 10 分钟。修前红：这几种形状都落到 60 分钟那条，10 分钟时既不重跑也不作废。

// ① failure 但没有终结步骤（“Confirm merge train test failure” 没跑到，例如前面的步骤崩了）：不是可证实的红，也不是在跑。
test('B′ ① failure 无终结步骤、10 分钟：当拍重跑一次；重跑那次也结束仍无结论 → 当拍作废、成员留队', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  const noStep = () => { for (const check of w.checks.get(S)) Object.assign(check, { status: 'completed', completed_at: iso(NOW - 60_000),
    conclusion: check.name === 'ci-suites' ? 'failure' : 'success', steps: [] }); };
  noStep();
  const first = await hostedTick(w, [], { full: true });
  assert.equal(w.effects.reruns, 1, '当拍重跑一次：' + JSON.stringify(first));
  assert.deepEqual(w.effects.cleanups, [], '第一拍不作废');
  assert.equal(hostedEntry.hostedTickFailure(first), null, JSON.stringify(first));
  noStep();
  const second = await hostedTick(w, [], { full: true });
  assert.equal(w.effects.reruns, 1, '不再重跑');
  assert.deepEqual(w.effects.cleanups[0], ['TRAIN_CHECK_UNDETERMINED', null], JSON.stringify(second));
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr], '成员留队');
  assert.equal(hostedEntry.hostedTickFailure(second), null, JSON.stringify(second));
});

// ② 原生作业对不上（S 上那条检查在登记运行的作业记录里找不到）：读不出能证实的结论，同 ①。
test('B′ ② 原生作业对不上、10 分钟：当拍重跑一次；重跑那次也结束仍无结论 → 当拍作废、成员留队', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  for (const check of w.checks.get(S)) Object.assign(check, { status: 'completed',
    conclusion: check.name === 'migration-verify' ? 'cancelled' : 'success', completed_at: iso(NOW - 60_000) });
  for (const check of w.checks.get(S)) if (check.name === 'migration-verify') check.id = 424242;
  const first = await hostedTick(w, [], { full: true });
  assert.equal(w.effects.reruns, 1, '当拍重跑一次：' + JSON.stringify(first));
  assert.deepEqual(w.effects.cleanups, [], '第一拍不作废');
  const second = await hostedTick(w, [], { full: true });
  assert.equal(w.effects.reruns, 1, '不再重跑');
  assert.deepEqual(w.effects.cleanups[0], ['TRAIN_CHECK_UNDETERMINED', null], JSON.stringify(second));
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr], '成员留队');
});

// ③ 落地不合格且条件在这批里已不可能满足：批等检查时成员 PR 转回草稿（列车不合入草稿）。当拍带原因作废（PR_NOT_OPEN_OR_CHANGED，
// 点名该成员），两个成员都留队；同一拍里草稿那个在上车门被跳过，另一个单独组新批。修前红：观察成员得 ready:false 就返回，批永远停在 waiting_checks。
test('B′ ③ 批等检查时成员转回草稿、10 分钟：当拍 PR_NOT_OPEN_OR_CHANGED 作废，另一成员同拍单独成批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0], MEMBERS[1]] });
  await hostedTick(w, []);
  assert.equal(w.batch?.state, 'waiting_checks');
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  w.drafts.add(MEMBERS[1].pr);
  const tick = await hostedTick(w, [], { full: true });
  assert.deepEqual(w.effects.cleanups[0], ['PR_NOT_OPEN_OR_CHANGED', MEMBERS[1].pr], JSON.stringify(tick));
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr, MEMBERS[1].pr], '两个成员都留队');
  assert.deepEqual(w.effects.batches.at(-1), [MEMBERS[0].pr], '同拍单独组新批');
  assert.equal(hostedEntry.hostedTickFailure(tick), null, JSON.stringify(tick));
});

// ④ inspectBatch 的 pending 既不带布尔 inFlight 也不带等待原因码：读不出是在等还是已结束，不许当等待静默放过（10 分钟也不能等到
// 60 分钟那条）。这一拍判红并点名原因。修前红：当作等待，stage 10 照常报等待。
test('B′ ④ inspectBatch 的 pending 缺 inFlight 与等待原因码：这一拍判红（TRAIN_CHECK_PENDING_UNSHAPED）', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: APP, members: [MEMBERS[0]] });
  await nodeBeat(w);
  assert.equal(w.batch?.state, 'waiting_checks');
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  const tick = await nodeTick(w, { inspect: async () => ({ state: 'pending' }), facts: true });
  assert.equal(tick.facts?.reason, 'TRAIN_CHECK_PENDING_UNSHAPED', JSON.stringify(tick));
  assert.notEqual(hostedEntry.hostedTickFailure(tick), null, JSON.stringify(tick));
  assert.deepEqual(w.effects.cleanups, []);
  assert.equal(w.batch?.state, 'waiting_checks');
});

// 保持绿：时钟推进 10 分钟、仍有必需运行在跑 → 不重跑、不作废、不报红。
test('B′ 保持绿：仍有运行在跑、10 分钟：不重跑、不作废、不报红', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  for (const check of w.checks.get(S)) if (check.name !== 'ci-suites-windows') Object.assign(check, { status: 'completed',
    conclusion: check.name === 'migration-verify' ? 'cancelled' : 'success', completed_at: iso(NOW - 60_000) });
  const tick = await hostedTick(w, [], { full: true });
  assert.equal(w.effects.reruns, 0, '还有在跑的：不重跑');
  assert.deepEqual(w.effects.cleanups, [], '不作废');
  assert.equal(hostedEntry.hostedTickFailure(tick), null, JSON.stringify(tick));
});

// 块 B′ 返修 R1（独审）：生产上四个必需名都是汇总作业、needs 分片，分片跑完才建检查。整个分片阶段 S 上只有 Actions App 的
// *-shard-N 在跑、没有任何必需名的检查：这是“在跑”，不是“运行没创建”，过 60 分钟也不作废、不报红。
// 修前红：inFlight 只看必需名，判成 inFlight=false + runs_missing，61 分钟按 TRAIN_CHECK_UNDETERMINED 作废。
test('B′ R1 分片阶段 S 上只有分片在跑、超 60 分钟：不作废、不报红、批仍在等检查', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], shardsOnly: true });
  await hostedTick(w, []);
  assert.equal(w.batch?.state, 'waiting_checks');
  assert.ok(w.checks.get(w.refs.staging).every(c => c.app.id === ACTIONS && c.status === 'in_progress' && /-shard-1$/.test(c.name)));
  w.batch.checksStartedAt = iso(NOW - 61 * 60_000);
  const tick = await hostedTick(w, [], { full: true });
  assert.deepEqual(w.effects.cleanups, [], JSON.stringify(tick));
  assert.equal(hostedEntry.hostedTickFailure(tick), null, JSON.stringify(tick));
  assert.equal(w.batch?.state, 'waiting_checks');
});

// R1 的 C5 形状：Linux 三个汇总检查已绿，Windows 的必需名还没建出来、只有它的分片在跑，超 60 分钟：不作废、不重跑、不报红。
test('B′ R1 一个平台已出汇总、另一平台只有分片在跑、超 60 分钟：不作废、不重跑', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 61 * 60_000);
  for (const check of w.checks.get(S)) {
    if (check.platform === 'windows') Object.assign(check, { name: 'ci-suites-windows-shard-1', status: 'in_progress', conclusion: null });
    else Object.assign(check, { status: 'completed', conclusion: 'success', completed_at: iso(NOW - 60_000) });
  }
  const tick = await hostedTick(w, [], { full: true });
  assert.deepEqual(w.effects.cleanups, [], JSON.stringify(tick));
  assert.equal(w.effects.reruns, 0);
  assert.equal(hostedEntry.hostedTickFailure(tick), null, JSON.stringify(tick));
  assert.equal(w.batch?.state, 'waiting_checks');
});

// R1 的 C7″ 形状：分片在跑、未定时钟缺失：属于在跑，不判 TRAIN_CHECK_UNDETERMINED_CLOCK_MISSING。修前红：判成 runs_missing 而报红。
test('B′ R1 分片在跑、未定时钟缺失：不报红', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], shardsOnly: true });
  await hostedTick(w, []);
  assert.equal(w.batch.checksStartedAt, undefined);
  const tick = await hostedTick(w, [], { full: true });
  assert.deepEqual(w.effects.cleanups, []);
  assert.equal(hostedEntry.hostedTickFailure(tick), null, JSON.stringify(tick));
});

// 块 B′ 返修 R3（独审）：登记的第 1 次尝试已不是当前尝试（重跑已落地、服务端没记录），补登记时读第 2 次尝试出读错误（网络等）：
// 读出错只是“这一拍没读到”，按等待处理，不作废；只有读到了、且触发者不是 github-actions[bot] 才作废。
// 修前红：adoptLandedRerun 的 .catch(() => null) 把读失败变成 'undetermined'，当拍 TRAIN_CHECK_UNDETERMINED。
test('B′ R3 补登记时读第 2 次尝试出读错误：这一拍不作废', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], retryCancelled: true, attempt2ReadFails: true });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  for (const check of w.checks.get(S)) Object.assign(check, { status: 'completed',
    conclusion: check.name === 'migration-verify' ? 'cancelled' : 'success', completed_at: iso(NOW - 60_000) });
  const runId = await w.github.readTrainStagingRun({ testSha: S, workflow: TRAIN_STAGING_WORKFLOWS.linux, branch: 'whimwren-train/staging' });
  await w.github.rerunTrainRun({ runId });
  assert.equal(w.effects.reruns, 1, '重跑已在 GitHub 上落地（服务端没有记录）');
  const tick = await hostedTick(w, [], { full: true });
  assert.deepEqual(w.effects.cleanups, [], JSON.stringify(tick));
  assert.equal(w.effects.reruns, 1, '不再发重跑');
  assert.equal(w.batch?.state, 'waiting_checks');
});

// R4（PLAN-train-fail-fast-20261203 第 3、5 节）：作业内已整条再跑确认过的测试真红（终结步骤成功、注解对得上），不再做批级重跑，
// 当拍处理：单成员踢出（TRAIN_LANDING_CHECK_FAILED）、多成员二分，不看运行结束没有。
const terminalRed = (w, S, { others = 'in_progress' } = {}) => {
  for (const check of w.checks.get(S)) {
    if (check.name === 'ci-suites') Object.assign(check, { status: 'completed', conclusion: 'failure', completed_at: iso(NOW - 60_000),
      steps: [{ name: 'Confirm merge train test failure', status: 'completed', conclusion: 'success' }] });
    else if (others === 'in_progress') Object.assign(check, { status: 'in_progress', conclusion: null });
    else Object.assign(check, { status: 'completed', conclusion: others, completed_at: iso(NOW - 60_000) });
  }
};

test('R4 ① 单成员：ci-suites 终结红、Linux 运行仍在跑、两平台已登记 → 同一拍 TRAIN_LANDING_CHECK_FAILED，不重跑', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], runStatusFromJobs: true });
  await hostedTick(w, []);
  const S = w.refs.staging;
  assert.deepEqual([...new Set(w.batch.requiredRuns.map(r => r.platform))].sort(), ['linux', 'windows']);
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  terminalRed(w, S);
  const tick = await hostedTick(w, [], { full: true });
  assert.equal(w.effects.reruns, 0, '不做批级重跑');
  assert.deepEqual(w.effects.cleanups[0], ['TRAIN_LANDING_CHECK_FAILED', null], JSON.stringify(tick));
  assert.deepEqual(w.effects.kicked, [MEMBERS[0].pr]);
  assert.equal(hostedEntry.hostedTickFailure(tick), null, JSON.stringify(tick));
});

// K10 接线（PLAN-pr-to-merge-latency-20261202 §2 A2）：真实托管拍里单成员终结红、该成员 head 上 affected-tests 是绿的 → 日志一行 affected_escape；
// 不是绿、或读 GitHub 抛错 → 不记、本拍不红、照常踢出。
const escapeRun = async (t, { affected = 'success', broken = false, hang = null, rejected = false, probe = null, timers = false } = {}) => {
  if (!timers) t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], runStatusFromJobs: true });
  await hostedTick(w, []);
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  terminalRed(w, w.refs.staging);
  w.boarding.get(MEMBERS[0].headSha).runs = [boardingRun({ 'affected-tests': affected })];
  const lines = [];
  const never = () => new Promise(() => {});
  const github = broken ? { ...w.github, readHeadWorkflowJobs: async () => { throw new Error('github_down'); } }
    : hang === 'jobs' ? { ...w.github, readHeadWorkflowJobs: never }
    : probe ? { ...w.github, readHeadWorkflowJobs: async (...a) => { probe.n++; return w.github.readHeadWorkflowJobs(...a); } } : w.github;
  // 只有踢出之后第一次读工件（noteEscape 里的 failedCasesAt）永不返回；拍里记 flaky 用的是同一个端口，其余照常。
  let kicked = false;
  const actions = hang === 'download' ? { getJson: route => { if (kicked) { kicked = false; return never(); } return w.flakyActions.getJson(route); }, download: route => w.flakyActions.download(route) } : null;
  if (hang === 'download') { const server = w.server; w.server = async command => { if (command.action === 'batch_cleanup') kicked = true; return server(command); }; }
  if (rejected) { const server = w.server; w.server = async command => command.action === 'batch_cleanup' ? { status: 'rejected', reason: 'x' } : server(command); }
  const tick = await hostedTick(w, [], { full: true, github, ...(actions ? { actions } : {}), log: line => lines.push(line) });
  if (rejected) return lines.filter(line => line.includes('affected_escape'));
  assert.deepEqual(w.effects.cleanups[0], ['TRAIN_LANDING_CHECK_FAILED', null], JSON.stringify(tick));
  assert.equal(hostedEntry.hostedTickFailure(tick), null, JSON.stringify(tick));
  return lines.filter(line => line.includes('affected_escape'));
};

test('K10 接线 ① 单成员终结红、成员 head 上 affected-tests=success → 一行 affected_escape（含 pr、headSha、失败用例）', async t => {
  const rows = await escapeRun(t);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  const record = JSON.parse(rows[0]).affected_escape;
  assert.equal(record.pr, MEMBERS[0].pr);
  assert.equal(record.headSha, MEMBERS[0].headSha);
  assert.ok(Array.isArray(record.failed) && Array.isArray(record.files));
});

test('K10 接线 ② affected-tests=failure → 不记', async t => {
  assert.deepEqual(await escapeRun(t, { affected: 'failure' }), []);
});

test('K10 接线 ③ 读 GitHub 抛错 → 不记，本拍不红', async t => {
  assert.deepEqual(await escapeRun(t, { broken: true }), []);
});

// 时限用假定时器走：不等真 30 秒。一直 tick 到该拍结束；修前（没有总时限）永远走不完，用例按“没结束”判红。
const hangingEscape = async (t, hang) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  let result = null, failure = null;
  escapeRun(t, { hang, timers: true }).then(rows => { result = rows; }, error => { failure = error; });
  for (let i = 0; i < 300 && result === null && failure === null; i++) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(hostedEntry.ESCAPE_NOTE_TIMEOUT_MS ?? 30_000);
  }
  assert.equal(failure, null, String(failure?.stack ?? failure));
  assert.notEqual(result, null, 'noteEscape 没有在总时限内结束');
  assert.deepEqual(result, []);
};

test('K10 返修 ① noteEscape 总时限：读 head 作业永不返回 → 该拍在时限内结束、不红、没有 affected_escape', async t => {
  await hangingEscape(t, 'jobs');
});

test('K10 返修 ② noteEscape 总时限：工件 getJson/download 永不返回 → 该拍在时限内结束、不红、没有 affected_escape', async t => {
  await hangingEscape(t, 'download');
});

test('K10 返修 ③ batch_cleanup 回复 rejected → 不调 noteEscape（不读 head 作业、无 affected_escape）', async t => {
  const probe = { n: 0 };
  assert.deepEqual(await escapeRun(t, { rejected: true, probe }), []);
  assert.equal(probe.n, 0);
});

test('K10 接线 对照：回复不是 rejected → 调了 noteEscape', async t => {
  const probe = { n: 0 };
  await escapeRun(t, { probe });
  assert.ok(probe.n > 0);
});

test('R4 ② 单成员：终结红、运行都已结束 → 不重跑、同一拍踢出', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], runStatusFromJobs: true });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  terminalRed(w, S, { others: 'success' });
  const tick = await hostedTick(w, [], { full: true });
  assert.equal(w.effects.reruns, 0, '不做批级重跑');
  assert.deepEqual(w.effects.kicked, [MEMBERS[0].pr], JSON.stringify(tick));
});

test('R4 ③ 两成员：终结红、运行仍在跑 → 同一拍 batch_bisect，不重跑', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0], MEMBERS[1]], runStatusFromJobs: true });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  terminalRed(w, S);
  const tick = await hostedTick(w, [], { full: true });
  assert.equal(w.effects.reruns, 0, '不做批级重跑');
  assert.equal(w.effects.bisects, 1, JSON.stringify(tick));
  assert.equal(hostedEntry.hostedTickFailure(tick), null, JSON.stringify(tick));
});

// F2（PLAN-train-fail-fast-20261203 第 3、5 节）：平台守卫已删。服务端失败证据（ci_train_failure_evidence_v1）不再要求两个平台都已
// 登记，所以终结红出在一个平台、另一个平台只有分片在跑（必需名还没建出来、登记不上）时，也是当拍踢出或对分。
// 修前红：守卫见登记的平台不足两个就等待，这一拍什么命令都不发。
const windowsShardsOnly = (w, S) => {
  w.batch.requiredRuns = w.batch.requiredRuns.filter(r => r.platform === 'linux');
  for (const check of w.checks.get(S)) if (check.platform === 'windows')
    Object.assign(check, { name: 'ci-suites-windows-shard-1', status: 'in_progress', conclusion: null });
};

test('F2 ① 单成员：终结红、Windows 还没登记（只有分片在跑）→ 同一拍 TRAIN_LANDING_CHECK_FAILED，不重跑', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], runStatusFromJobs: true });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  terminalRed(w, S);
  windowsShardsOnly(w, S);
  const tick = await hostedTick(w, [], { full: true });
  assert.equal(w.effects.reruns, 0, '不做批级重跑');
  assert.deepEqual(w.effects.cleanups[0], ['TRAIN_LANDING_CHECK_FAILED', null], JSON.stringify(tick));
  assert.deepEqual(w.effects.kicked, [MEMBERS[0].pr]);
  assert.equal(hostedEntry.hostedTickFailure(tick), null, JSON.stringify(tick));
});

test('F2 ② 两成员：终结红、Windows 还没登记（只有分片在跑）→ 同一拍 batch_bisect，不重跑', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0], MEMBERS[1]], runStatusFromJobs: true });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  terminalRed(w, S);
  windowsShardsOnly(w, S);
  const tick = await hostedTick(w, [], { full: true });
  assert.equal(w.effects.reruns, 0, '不做批级重跑');
  assert.equal(w.effects.bisects, 1, JSON.stringify(tick));
  assert.equal(hostedEntry.hostedTickFailure(tick), null, JSON.stringify(tick));
});

test('R4 保持绿：运行在跑、没有任何红 → 不清理、不重跑', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], runStatusFromJobs: true });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  for (const check of w.checks.get(S)) if (check.name === 'ci-suites') Object.assign(check, { status: 'completed', conclusion: 'success' });
  const tick = await hostedTick(w, [], { full: true });
  assert.deepEqual(w.effects.cleanups, []);
  assert.equal(w.effects.reruns, 0);
  assert.equal(hostedEntry.hostedTickFailure(tick), null, JSON.stringify(tick));
});

test('R4 保持绿：timed_out、运行都已结束 → 重跑一次，不作废', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  for (const check of w.checks.get(S)) Object.assign(check, { status: 'completed',
    conclusion: check.name === 'clued-cloud-tests' ? 'timed_out' : 'success', completed_at: iso(NOW - 60_000) });
  await hostedTick(w, []);
  assert.equal(w.effects.reruns, 1);
  assert.deepEqual(w.effects.cleanups, []);
});

test('R4 保持绿：一项终结红、另一项无结论（cancelled）→ 终结红优先，踢出，不重跑', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, []);
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 10 * 60_000);
  terminalRed(w, S, { others: 'success' });
  for (const check of w.checks.get(S)) if (check.name === 'migration-verify') check.conclusion = 'cancelled';
  const tick = await hostedTick(w, [], { full: true });
  assert.equal(w.effects.reruns, 0);
  assert.deepEqual(w.effects.kicked, [MEMBERS[0].pr], JSON.stringify(tick));
  assert.deepEqual(w.effects.cleanups.map(([reason]) => reason), ['TRAIN_LANDING_CHECK_FAILED']);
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

// 任务 30cd4cbe：组批窗口不被没过门的成员占满。修前红：先截前 max 个再逐个过门，没过门的占着名额，窗口之外的绿成员看不到。
const manyMembers = (from, n) => Object.freeze(Array.from({ length: n }, (_, i) => Object.freeze({ pr: from + i, headSha: sha('head ' + (from + i)),
  claimId: `0000000${i + 1}-2222-4333-8444-555555555555`, fence: 3, epoch: 1 })));
const gateOf = (w, members, red, pending = []) => {
  for (const m of members) w.boarding.get(m.headSha).runs = [boardingRun(red.includes(m.pr) ? { gitleaks: 'failure' } : pending.includes(m.pr) ? { gitleaks: 'pending' } : {})];
};

test('30cd4cbe ① 窗口占满：前 5 个没过门（3 红 2 等），后 2 个过门，组成 [56, 57]，前 5 个留队', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const members = manyMembers(51, 7);
  const w = world({ app: EXECUTOR, members });
  gateOf(w, members, [51, 52, 53], [54, 55]);
  await hostedTick(w, []);
  assert.deepEqual(w.effects.batches, [[56, 57]]);
  assert.deepEqual(w.effects.returned, []);
  for (const pr of [51, 52, 53, 54, 55]) assert.ok(w.queued.some(m => m.pr === pr), `${pr} 仍在队里`);
});

test('30cd4cbe ② 部分占位：6 个成员前 3 个没过门，后 3 个过门，组成 [54, 55, 56]', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const members = manyMembers(51, 6);
  const w = world({ app: EXECUTOR, members });
  gateOf(w, members, [51, 52], [53]);
  await hostedTick(w, []);
  assert.deepEqual(w.effects.batches, [[54, 55, 56]]);
  assert.deepEqual(w.effects.returned, []);
});

test('30cd4cbe ③ 窗口之外：后 6 个都过门，只收名次最靠前的 5 个', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const members = manyMembers(51, 8);
  const w = world({ app: EXECUTOR, members });
  gateOf(w, members, [51, 52]);
  await hostedTick(w, []);
  assert.deepEqual(w.effects.batches, [[53, 54, 55, 56, 57]]);
});

test('30cd4cbe ④ 对照：队首过门时批头仍是队首，只收前 5 个', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const members = manyMembers(51, 7);
  const w = world({ app: EXECUTOR, members });
  gateOf(w, members, []);
  await hostedTick(w, []);
  assert.deepEqual(w.effects.batches, [[51, 52, 53, 54, 55]]);
});

test('30cd4cbe ⑤ 队中有一个红：跳过它，收满 5 个 [51, 52, 54, 55, 56]', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const members = manyMembers(51, 7);
  const w = world({ app: EXECUTOR, members });
  gateOf(w, members, [53]);
  await hostedTick(w, []);
  assert.deepEqual(w.effects.batches, [[51, 52, 54, 55, 56]]);
  assert.ok(w.queued.some(m => m.pr === 53), '53 仍在队里');
});

// 队首名次（任务 92483ad3，PLAN-train-head-rank-stall-20261203 §3.4、§4.4）：替身的 batch_reserve 与服务端
// clued_private.ci_train_batch_members_v2（M/20261204010000_train_batch_skip_rank_v1.sql 改后）同规则：每个成员在队、名次严格递增才收，
// 不要求从第 1 名起；乱序或不在队回 ci_work_lease_stale。真库同规则见 apps/whimwren-cloud/tests/train-executor-db.test.mjs“名次”用例。
// 修前红：替身只看有无未结批，乱序与不在队的成员照样成批。
test('名次 ① 替身自测：batch_reserve 乱序或成员不在队被拒；跳过队首、名次递增的照收', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  const reserve = members => w.server({ protocol_version: 2, scope: SCOPE.contextKey, action: 'batch_reserve', baseSha: w.refs.main,
    members });
  const stranger = { pr: 43, headSha: sha('head 43'), claimId: '00000003-2222-4333-8444-555555555555', fence: 3, epoch: 1 };
  const refused = [await reserve([MEMBERS[1], MEMBERS[0]]), await reserve([stranger]), await reserve([MEMBERS[1], stranger])];
  assert.deepEqual(refused.map(r => [r.status, r.error_code]), Array(3).fill(['rejected', 'ci_work_lease_stale']), JSON.stringify(refused));
  assert.deepEqual(w.effects.batches, []);
  const skipped = await reserve([MEMBERS[1]]);
  assert.deepEqual([skipped.state, skipped.members?.map(m => m.pr)], ['forming', [42]], JSON.stringify(skipped));
});

// 修前红（§3.1、§3.2、§4.2）：被拒的 batch_reserve 记作进展，一拍转满 8 步；回复不是 forming 时只回 waiting()，不带原因，拍报绿。
test('名次 ② batch_reserve 被拒：本拍只走 1 步，带 TRAIN_BATCH_RESERVE_REJECTED 原因，拍判红', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  const server = w.server;
  w.server = async payload => payload.action === 'batch_reserve'
    ? { status: 'rejected', error_code: 'ci_work_lease_stale', reason: 'ci_work_lease_stale' } : server(payload);
  const result = await hostedTick(w, [], { full: true });
  assert.equal(result.steps.length, 1, JSON.stringify(result.steps));
  assert.ok(result.steps[0].actions.includes('batch_reserve'), JSON.stringify(result.steps));
  assert.deepEqual(result.steps[0].rejected, ['batch_reserve'], '步记录照旧、标出被拒');
  assert.equal(result.reason, 'TRAIN_BATCH_RESERVE_REJECTED:ci_work_lease_stale', JSON.stringify(result));
  assert.equal(hostedEntry.hostedTickFailure(result), 'TRAIN_BATCH_RESERVE_REJECTED:ci_work_lease_stale');
  assert.deepEqual(w.effects.batches, []);
});

// 修前红（§3.3）：过了门却没进批的成员（这里 batch_reserve 被拒），上一条 boarding_wait 一直不刷新——入口只传 lines 非空的门结论，
// 状态计划对“只在队、上一条 boarding_wait”的成员一律跳过。
test('名次 ③ 上一拍等上车门、本拍过门但没进批：whimwren-train-status 从 boarding_wait 刷成 queued；仍在等的不改', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  for (const m of MEMBERS) w.boarding.get(m.headSha).runs = [boardingRun({ gitleaks: 'pending' })];
  await hostedTick(w, [], { status: w.statusPort });
  assert.deepEqual(MEMBERS.map(m => w.statusOf(m.pr, m.headSha)?.json.state), ['boarding_wait', 'boarding_wait']);
  w.boarding.get(MEMBERS[1].headSha).runs = [boardingRun()];
  const server = w.server;
  w.server = async payload => payload.action === 'batch_reserve'
    ? { status: 'rejected', error_code: 'ci_work_lease_stale', reason: 'ci_work_lease_stale' } : server(payload);
  await hostedTick(w, [], { status: w.statusPort });
  assert.deepEqual(w.effects.batches, []);
  assert.equal(w.statusOf(41, MEMBERS[0].headSha)?.json.state, 'boarding_wait', '41 仍在等门');
  const passed = w.statusOf(42, MEMBERS[1].headSha);
  assert.deepEqual([passed?.json.state, passed?.json.position], ['queued', 2], JSON.stringify(passed?.json));
});

// E2 ③（修前红：遇红返回 { reason: 'BOARDING_CHECK_FAILED' }）。块 C：缺项随结论带回（lines），不写评论。
test('E2 ③ hostedBoardMember 遇红返回 ready:false 不退队，缺项随 lines 带回', async () => {
  const head = sha('gate red head');
  const boardingList = [{ check: 'gitleaks', workflow: BOARDING_WF, job: 'gitleaks', app: ACTIONS }];
  const github = {
    readHeadWorkflowJobs: async () => ({ complete: true, runs: { [BOARDING_WF]: boardingRun({ gitleaks: 'failure' }) } }),
    readChecks: async () => ({ complete: true, checks: [{ id: 91, name: 'whimwren-admission-verified', head_sha: head,
      app: { id: EXECUTOR }, status: 'completed', conclusion: 'success' }] }),
  };
  const gate = await hostedBoardMember({ github, boarding: boardingList, executorAppId: EXECUTOR,
    member: { pr: 41, headSha: head }, pull: { number: 41, state: 'open', draft: false, head: { sha: head } } });
  assert.equal(gate.ready, false);
  assert.equal(gate.reason, undefined, '不再用 BOARDING_CHECK_FAILED 退队');
  assert.ok(gate.lines.some(line => /gitleaks 未通过/.test(line)), JSON.stringify(gate));
});

// T7（任务 caa4e357，D:/w/tmp/PLAN-gate-red-train-verdict-20261204.md §3.1 T7）：boardingVerdict 判红那一支把红的检查、
// 运行与作业收进 red（{ check, workflow, runId, attempt, conclusion, jobs: [{ name, url }] }），lines 文案带结论；准入未通过
// 只进 lines 不进 red。修前红：red 不存在，lines 文案没有（failure）。ready 与 lines 是否为空的判定逐例不变。
const T7_HEAD = sha('T7 gate head'), T7_JOB_URL = `https://github.com/${REPO}/actions/runs/47323013285/attempts/1/job/71`;
const t7Boarding = [{ check: 'affected-tests', workflow: BOARDING_WF, job: 'affected-tests', app: ACTIONS },
  { check: 'gitleaks', workflow: BOARDING_WF, job: 'gitleaks', app: ACTIONS }];
const t7Run = (verdicts, runId = 47323013285, attempt = 1) => ({ event: 'pull_request', runNumber: attempt, runId, runAttempt: attempt,
  jobs: t7Boarding.map(({ job: name }, i) => ({ name, id: 71 + i, url: i ? T7_JOB_URL.replace('71', '72') : T7_JOB_URL,
    status: verdicts[name] === 'pending' ? 'in_progress' : 'completed', conclusion: verdicts[name] === 'pending' ? null : verdicts[name] ?? 'success' })) });
const t7Verdict = ({ runs, checks = [], pull = {}, admission = 'success' } = {}) => hostedEntry.boardingVerdict({ boarding: t7Boarding, runs,
  executorAppId: EXECUTOR,
  checks: admission === null ? checks
    : [{ id: 91, name: 'whimwren-admission-verified', head_sha: T7_HEAD, app: { id: EXECUTOR }, status: 'completed', conclusion: admission }, ...checks],
  pull: { state: 'open', draft: false, head: { sha: T7_HEAD }, ...pull } });

test('T7 ① failure、cancelled、timed_out 三种都进 red，lines 文案带结论', () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
    const verdict = t7Verdict({ runs: { [BOARDING_WF]: t7Run({ 'affected-tests': conclusion }) } });
    assert.equal(verdict.lines[0], `affected-tests 未通过（${conclusion}）`, JSON.stringify(verdict));
    assert.equal(verdict.failed, true);
    assert.deepEqual(verdict.red, [{ check: 'affected-tests', workflow: BOARDING_WF, runId: 47323013285, attempt: 1, conclusion,
      jobs: [{ name: 'affected-tests', url: T7_JOB_URL }] }], JSON.stringify(verdict.red));
  }
});

test('T7 ② 准入未通过只进 lines 不进 red', () => {
  const verdict = t7Verdict({ runs: { [BOARDING_WF]: t7Run({}) }, admission: 'failure' });
  assert.deepEqual(verdict.lines, ['准入（whimwren-admission-verified）未通过']);
  assert.equal(verdict.failed, true);
  assert.deepEqual(verdict.red, []);
});

// 表驱动：六种输入的 lines 是否为空与 failed 值与改前逐例一致（改前实测值见报告；这两项不随本次改动变）。
test('T7 ③ 表驱动：六种输入的 lines 是否为空、failed 值改前改后一致', () => {
  const withoutAdmission = t7Run({});
  const cases = [
    ['全绿', { runs: { [BOARDING_WF]: t7Run({}) } }, { empty: true, failed: false }],
    ['某检查未完成', { runs: { [BOARDING_WF]: t7Run({ 'affected-tests': 'pending' }) } }, { empty: false, failed: false }],
    ['某检查缺失', { runs: { [BOARDING_WF]: { ...withoutAdmission, jobs: withoutAdmission.jobs.filter(job => job.name !== 'affected-tests') } } },
      { empty: false, failed: false }],
    ['某检查红', { runs: { [BOARDING_WF]: t7Run({ 'affected-tests': 'failure' }) } }, { empty: false, failed: true }],
    ['PR 草稿', { runs: { [BOARDING_WF]: t7Run({}) }, pull: { draft: true } }, { empty: false, failed: false }],
    ['准入缺失', { runs: { [BOARDING_WF]: t7Run({}) }, admission: null }, { empty: false, failed: false }],
  ];
  for (const [name, input, want] of cases) {
    const verdict = t7Verdict(input);
    assert.equal(verdict.lines.length === 0, want.empty, `${name}：lines=${JSON.stringify(verdict.lines)}`);
    assert.equal(verdict.failed, want.failed, `${name}：lines=${JSON.stringify(verdict.lines)}`);
  }
});

// 任务 9fa79920（上车门分份早红，PLAN-9fa79920 第 4 节，框架修订 33）：affected-tests 条目带 parts 前缀时，聚合作业还没完成、
// 但同一运行最新尝试里已有分份完成且非 success/skipped，就判红（行文“分份红：…”，red.jobs 列出当时所有已红分份）。修前红：判 wait。
const P_RUN = 47323013999;
const pEntries = [{ check: 'affected-tests', workflow: BOARDING_WF, job: 'affected-tests', app: ACTIONS, parts: 'affected-part-' },
  { check: 'gitleaks', workflow: BOARDING_WF, job: 'gitleaks', app: ACTIONS }];
// states: name -> 'success' | 'failure' | 'cancelled' | 'skipped' | 'pending'（未完成）
const pRun = (states, attempt = 1) => ({ event: 'pull_request', runNumber: 1, runId: P_RUN, runAttempt: attempt,
  jobs: [['gitleaks', 'success'], ...Object.entries(states)].map(([name, st], i) => ({ name, id: 500 + i,
    url: `https://github.com/${REPO}/actions/runs/${P_RUN}/attempts/${attempt}/job/${500 + i}`,
    status: st === 'pending' ? 'in_progress' : 'completed', conclusion: st === 'pending' ? null : st })) });
const pChecks = [{ id: 91, name: 'whimwren-admission-verified', head_sha: T7_HEAD, app: { id: EXECUTOR }, status: 'completed', conclusion: 'success' }];
const pVerdict = (run, boarding = pEntries) => hostedEntry.boardingVerdict({ boarding, runs: { [BOARDING_WF]: run }, executorAppId: EXECUTOR,
  checks: pChecks, pull: { state: 'open', draft: false, head: { sha: T7_HEAD } } });

test('9fa79920 ① 早红：分份 3 已红、windows 分份在跑、聚合排队 -> failed，red.jobs 含分份链接，行文“分份红”', () => {
  const v = pVerdict(pRun({ 'affected-part-1': 'success', 'affected-part-3': 'failure', 'affected-part-windows-2': 'pending', 'affected-tests': 'pending' }));
  assert.equal(v.failed, true, JSON.stringify(v));
  assert.ok(v.lines.some(line => /affected-tests/.test(line) && /分份红/.test(line)), JSON.stringify(v.lines));
  assert.equal(v.red.length, 1);
  assert.equal(v.red[0].check, 'affected-tests');
  assert.deepEqual(v.red[0].jobs.map(job => job.name), ['affected-part-3']);
  assert.match(v.red[0].jobs[0].url, /\/job\/\d+$/);
});

test('9fa79920 ② red.jobs 列出当时所有已红分份（Linux 与 Windows 都红）', () => {
  const v = pVerdict(pRun({ 'affected-part-3': 'failure', 'affected-part-windows-1': 'timed_out', 'affected-part-4': 'pending', 'affected-tests': 'pending' }));
  assert.equal(v.failed, true);
  assert.deepEqual(v.red[0].jobs.map(job => job.name).sort(), ['affected-part-3', 'affected-part-windows-1']);
});

test('9fa79920 ③ 重跑尝试：新尝试里分份 queued（旧尝试的红不在读取范围）-> 不判红，写“未完成”', () => {
  const v = pVerdict(pRun({ 'affected-part-3': 'pending', 'affected-tests': 'pending' }, 2));
  assert.equal(v.failed, false, JSON.stringify(v));
  assert.deepEqual(v.red, []);
  assert.ok(v.lines.some(line => /affected-tests 未完成/.test(line)), JSON.stringify(v.lines));
});

test('9fa79920 ④ 分份 cancelled 也判红', () => {
  const v = pVerdict(pRun({ 'affected-part-2': 'cancelled', 'affected-tests': 'pending' }));
  assert.equal(v.failed, true, JSON.stringify(v));
  assert.deepEqual(v.red[0].jobs.map(job => job.name), ['affected-part-2']);
});

test('9fa79920 ⑤ 分份全绿（含 skipped）、聚合未完成 -> 仍等，不判红', () => {
  const v = pVerdict(pRun({ 'affected-part-1': 'success', 'affected-part-windows-1': 'skipped', 'affected-part-2': 'pending', 'affected-tests': 'pending' }));
  assert.equal(v.failed, false, JSON.stringify(v));
  assert.deepEqual(v.red, []);
  const green = pVerdict(pRun({ 'affected-part-1': 'success', 'affected-part-windows-1': 'skipped', 'affected-tests': 'pending' }));
  assert.equal(green.failed, false);
  assert.ok(green.lines.some(line => /affected-tests 未完成/.test(line)));
});

test('9fa79920 ⑥ 聚合已完成且红：照旧按聚合判（不写“分份红”）；条目无 parts：分份红也不早判', () => {
  const done = pVerdict(pRun({ 'affected-part-3': 'failure', 'affected-tests': 'failure' }));
  assert.equal(done.failed, true);
  assert.ok(done.lines.some(line => /affected-tests 未通过（failure）/.test(line)), JSON.stringify(done.lines));
  const plain = pVerdict(pRun({ 'affected-part-3': 'failure', 'affected-tests': 'pending' }), pEntries.map(({ parts, ...rest }) => rest));
  assert.equal(plain.failed, false);
});

// 9fa79920 rework: multiple entries for the same check are alternatives (any one passing = pass). The early-red verdict
// must only fire when EVERY entry is definitely red. These two fixtures prove that a single incomplete entry blocks the verdict.
const pEntriesAlt = [
  { check: 'affected-tests', workflow: BOARDING_WF, job: 'affected-tests-a', app: ACTIONS, parts: 'affected-part-' },
  { check: 'affected-tests', workflow: BOARDING_WF, job: 'affected-tests-b', app: ACTIONS, parts: 'affected-alt-' },
  { check: 'gitleaks', workflow: BOARDING_WF, job: 'gitleaks', app: ACTIONS }];

test('9fa79920 ⑦ (a) entry A aggregate running with red part, entry B running -> failed:false, line says incomplete', () => {
  // Entry A's aggregate is pending but has a red part; entry B's aggregate is also pending with no red parts.
  // Since entry B is not definitely red, the check as a whole is still "incomplete".
  const run = pRun({ 'affected-part-3': 'failure', 'affected-tests-a': 'pending', 'affected-tests-b': 'pending' });
  const v = hostedEntry.boardingVerdict({ boarding: pEntriesAlt, runs: { [BOARDING_WF]: run }, executorAppId: EXECUTOR,
    checks: pChecks, pull: { state: 'open', draft: false, head: { sha: T7_HEAD } } });
  assert.equal(v.failed, false, JSON.stringify(v));
  assert.ok(v.lines.some(line => /affected-tests/.test(line) && /未完成/.test(line)), JSON.stringify(v.lines));
});

test('9fa79920 ⑧ (b) entry A aggregate red-done, entry B running -> failed:false, line says incomplete', () => {
  // Entry A's aggregate is completed with failure; entry B's aggregate is still pending with no red parts.
  // Since entry B is not definitely red, the check as a whole is still "incomplete".
  const run = pRun({ 'affected-part-3': 'failure', 'affected-tests-a': 'failure', 'affected-tests-b': 'pending' });
  const v = hostedEntry.boardingVerdict({ boarding: pEntriesAlt, runs: { [BOARDING_WF]: run }, executorAppId: EXECUTOR,
    checks: pChecks, pull: { state: 'open', draft: false, head: { sha: T7_HEAD } } });
  assert.equal(v.failed, false, JSON.stringify(v));
  assert.ok(v.lines.some(line => /affected-tests/.test(line) && /未完成/.test(line)), JSON.stringify(v.lines));
});

// 9fa79920 返修（DESK 12-12 实测，运行 48819976600）：聚合作业 affected-tests（needs 所有分份，if: always()）在分份还没跑完时
// 不在 GitHub 的作业列表里。聚合缺席 ≠ 条目缺失：带 parts 的条目聚合缺席时仍按分份判（有红分份就早红，否则“未完成”）；
// 不带 parts 的条目聚合缺席仍写“缺失”。修前红：⑨⑩ 写“affected-tests 缺失”。
test('9fa79920 ⑨ 聚合作业缺席（真实列表形状）：affected-part-2 已红 -> 仍早红，行文“分份红”，red.jobs 只列红分份', () => {
  const v = pVerdict(pRun({ 'affected-plan': 'success', 'affected-part-1': 'pending', 'affected-part-2': 'failure', 'affected-part-windows-1': 'success' }));
  assert.equal(v.failed, true, JSON.stringify(v));
  assert.ok(v.lines.some(line => /affected-tests/.test(line) && /分份红/.test(line)), JSON.stringify(v.lines));
  assert.equal(v.red.length, 1);
  assert.equal(v.red[0].check, 'affected-tests');
  assert.equal(v.red[0].conclusion, 'failure');
  assert.deepEqual(v.red[0].jobs.map(job => job.name), ['affected-part-2']);
  assert.match(v.red[0].jobs[0].url, /\/job\/\d+$/);
});

test('9fa79920 ⑩ 聚合作业缺席、分份无红（在跑/绿/跳过）-> 仍写“未完成”，不判红', () => {
  const v = pVerdict(pRun({ 'affected-plan': 'success', 'affected-part-1': 'pending', 'affected-part-2': 'success', 'affected-part-windows-1': 'skipped' }));
  assert.equal(v.failed, false, JSON.stringify(v));
  assert.deepEqual(v.red, []);
  assert.ok(v.lines.some(line => /affected-tests 未完成/.test(line)), JSON.stringify(v.lines));
});

test('9fa79920 ⑪ 聚合作业缺席且条目不带 parts（gitleaks 缺作业）-> 仍写“缺失”，行为不变', () => {
  const base = pRun({ 'affected-part-2': 'failure' });
  const run = { ...base, jobs: base.jobs.filter(job => job.name !== 'gitleaks' && job.name !== 'affected-tests') };
  const v = hostedEntry.boardingVerdict({ boarding: [{ check: 'gitleaks', workflow: BOARDING_WF, job: 'gitleaks', app: ACTIONS }],
    runs: { [BOARDING_WF]: run }, executorAppId: EXECUTOR, checks: pChecks,
    pull: { state: 'open', draft: false, head: { sha: T7_HEAD } } });
  assert.equal(v.failed, false, JSON.stringify(v));
  assert.deepEqual(v.red, []);
  assert.ok(v.lines.some(line => /gitleaks 缺失/.test(line)), JSON.stringify(v.lines));
});

// T5（任务 caa4e357，设计 §3.1 T5）端到端：上车门判红时 head 上的 whimwren-train-status 写 completed/failure（boarding_failed，
// 成员留队），重跑未完成写新的 queued“未完成”，转绿照常组批，读不全不写。运行取 clued-boarding 的第 1 / 2 次尝试
// （runId 47323013285，#1514 现场的形状：affected-part-6 与 affected-tests 失败）。
const T5_RUN = 47323013285;
const t5Run = (verdicts, attempt = 1) => ({ path: BOARDING_WF, event: 'pull_request', runNumber: attempt, runId: T5_RUN, runAttempt: attempt,
  jobs: [...lightJobs('', verdicts), ...['affected-tests', 'affected-part-6'].map((name, i) => ({ name, id: 71 + i,
    url: `https://github.com/${REPO}/actions/runs/${T5_RUN}/attempts/${attempt}/job/${71 + i}`,
    status: verdicts[name] === 'pending' ? 'in_progress' : 'completed', conclusion: verdicts[name] === 'pending' ? null : verdicts[name] ?? 'success' }))] });
const t5Red = { 'affected-part-6': 'failure', 'affected-tests': 'failure' };
const t5World = () => {
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  w.boarding.get(MEMBERS[0].headSha).runs = [t5Run(t5Red)];
  return w;
};

test('T5 ① 上车门红：head 上 whimwren-train-status 写 completed/failure，成员仍在队，无 merge_slot_return / batch_cleanup', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = t5World();
  const before = w.log.length;
  await hostedTick(w, [], { status: w.statusPort });
  const check = w.statusOf(41, MEMBERS[0].headSha);
  assert.deepEqual([check?.status, check?.conclusion], ['completed', 'failure'], JSON.stringify(check));
  assert.equal(check?.json.state, 'boarding_failed', JSON.stringify(check?.json));
  assert.ok(w.queued.some(m => m.pr === 41), '成员仍在队里');
  assert.deepEqual(w.log.slice(before).filter(action => ['merge_slot_return', 'batch_cleanup'].includes(action)), []);
  assert.deepEqual(w.effects.returned, []);
});

test('T5 ② 判红后再来一拍内容没变：写入次数不变', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = t5World();
  await hostedTick(w, [], { status: w.statusPort });
  const writes = w.statusPort.writes, id = w.statusOf(41, MEMBERS[0].headSha)?.id;
  await hostedTick(w, [], { status: w.statusPort });
  assert.equal(w.statusPort.writes, writes, '第二拍不重写');
  assert.equal(w.statusOf(41, MEMBERS[0].headSha)?.id, id);
});

test('T5 ③ 第 2 次尝试 affected-tests 在跑：新写一条 queued，title 含“未完成”', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = t5World();
  await hostedTick(w, [], { status: w.statusPort });
  const first = w.statusOf(41, MEMBERS[0].headSha);
  w.boarding.get(MEMBERS[0].headSha).runs = [t5Run({ 'affected-part-6': 'success', 'affected-tests': 'pending' }, 2)];
  await hostedTick(w, [], { status: w.statusPort });
  const second = w.statusOf(41, MEMBERS[0].headSha);
  assert.deepEqual([second?.status, second?.conclusion], ['queued', null], JSON.stringify(second));
  assert.ok(second.id > first.id, `新写一条（POST）：${first.id} → ${second.id}`);
  assert.match(second.output.title, /未完成/);
});

test('T5 ④ 转绿：照常组批（简报说“queued 并组批”，实际组批后状态是 in_batch，同戊′④，按实际写）', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = t5World();
  await hostedTick(w, [], { status: w.statusPort });
  w.boarding.get(MEMBERS[0].headSha).runs = [t5Run({}, 2)];
  await hostedTick(w, [], { status: w.statusPort });
  assert.deepEqual(w.effects.batches, [[41]], '转绿后组批');
  const check = w.statusOf(41, MEMBERS[0].headSha);
  assert.equal(check?.json.state, 'in_batch', JSON.stringify(check?.json));
  assert.deepEqual(check?.json.members, [41]);
});

test('T5 ⑤ readChecks 读不全：不写', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = t5World();
  await hostedTick(w, [], { status: w.statusPort });
  const writes = w.statusPort.writes, id = w.statusOf(41, MEMBERS[0].headSha)?.id;
  await hostedTick(w, [], { status: w.statusPort,
    github: { ...w.github, readChecks: async () => ({ complete: false, checks: [] }) } });
  assert.equal(w.statusPort.writes, writes, '读不全不写');
  assert.equal(w.statusOf(41, MEMBERS[0].headSha)?.id, id);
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
      if (route === `/commits/${HEAD}/check-runs?check_name=whimwren-admission-verified&per_page=100`)
        return { check_runs: [{ id: 91, app: { id: EXECUTOR }, conclusion: 'failure', output: { summary: 'train_not_queued:executor_missing' } }] };
      const page = requeueRunsPage(route, HEAD, [{ id: 555, status: 'completed', conclusion: 'failure', run_attempt: 1 }]);
      if (page) return page;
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

// C1-a 同拍重组：单成员批（两个 PR 改同一受保护文件，只组一个）一项终结红 → 当拍踢出（R4：不再批级重跑）；同一拍里为队里的下一 PR 组出新批。
test('C1-a 一拍内循环：确认红踢出单成员批后，同一拍为队里下一 PR 组出新批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0], MEMBERS[1]], paths: { 41: [PROTECTED_FILE], 42: [PROTECTED_FILE] } });
  await hostedTick(w, [], { layerOfPaths: layerByPath });
  assert.deepEqual(w.effects.batches, [[41]], JSON.stringify(w.effects.batches));
  w.finish(w.refs.staging, 'red');
  const before = w.effects.batches.length;
  const result = await hostedTick(w, [], { layerOfPaths: layerByPath, full: true });
  assert.equal(w.effects.reruns, 0, '不重跑');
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

// 块 C（PLAN-train-f-leftovers-20261203 项 C，修前必红）：两条退回路（受保护文件漂移、合成冲突）不再写退回评论，只写 head 上的
// whimwren-train-status（released / FRONT_NEEDS_MAIN_MERGE）；拍输出不再有 commentFailures。
test('块 C 受保护文件漂移退回：只写 whimwren-train-status（released），不写评论', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], paths: { 41: [PROTECTED_FILE] },
    headFiles: { 41: { [PROTECTED_FILE]: 'blob h41' } }, mainFiles: { [PROTECTED_FILE]: 'blob changed on main' } });
  const result = await hostedTick(w, [], { layerOfPaths: layerByPath, full: true, status: w.statusPort });
  assert.deepEqual(w.effects.cleanups, [['FRONT_NEEDS_MAIN_MERGE', 41]], JSON.stringify(w.effects));
  const check = w.statusOf(41, MEMBERS[0].headSha);
  assert.deepEqual([check?.json.state, check?.json.reason], ['released', 'FRONT_NEEDS_MAIN_MERGE'], JSON.stringify(check));
  assert.deepEqual([...w.threads.keys()], [], '块 C：退回不写 PR 评论');
  assert.equal(result.commentFailures, undefined, JSON.stringify(result.commentFailures));
});

test('块 C 合成冲突退回：只写 whimwren-train-status（released），不写评论', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  w.landing.mergeIntoBatchTmp = async () => ({ status: 409 });
  const result = await hostedTick(w, [], { full: true, status: w.statusPort });
  assert.deepEqual(w.effects.cleanups, [['FRONT_NEEDS_MAIN_MERGE', 41]], JSON.stringify(w.effects));
  const check = w.statusOf(41, MEMBERS[0].headSha);
  assert.deepEqual([check?.json.state, check?.json.reason], ['released', 'FRONT_NEEDS_MAIN_MERGE'], JSON.stringify(check));
  assert.deepEqual([...w.threads.keys()], [], '块 C：冲突不写 PR 评论');
  assert.equal(result.commentFailures, undefined, JSON.stringify(result.commentFailures));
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


// 块 V1（任务 ab7ceb75，D:/w/tmp/PLAN-train-verdict-on-pr-20261203.md §2、§4 V1 行）：列车执行者每拍末按服务端状态对账，在每个成员
// 的 PR head 上维护一条检查 whimwren-train-status（App 5164952）。六条修前必红：
//   ① 单成员批重跑后仍红：head 上 completed/failure，带失败作业链接和作者下一步；
//   ② 两成员批红：两个 head 都是 bisecting（带父批的失败作业）；之后好的 landed、坏的 released；
//   ③ 未定作废：requeued；
//   ④ 运行都结束而裁决 pending：unjudged（#1482 的形状）；
// 对齐块 B 的 R4（PLAN-train-fail-fast-20261203 §3 R4）：终结红（作业内已整条再跑确认）不再做批级重跑，当拍踢出或对分；批级重跑只
// 留给无结论的红（B′：failure 无终结步骤、cancelled 等）。故 ① 的“重跑”由无结论的红引出（再红才踢，另有 ①′ 终结红当拍踢出），
// ②③ 终结红当拍对分；④ 取 B′ 下仍会停住的形状：重跑已在 GitHub 落地、服务端没记录、读第 2 次尝试出错（B′ R3）。
//   ⑤ 写检查抛错：拍结论不变，statusFailures 有一条，下一拍补上；
//   ⑥ 夹具评论端口按真实端口校验标记后，退回评论用例先红（C1-c、C1-d 与下面 ⑥）。
// 修前：入口不认 status 端口，head 上一条检查都没有；退回评论不传标记，被真实端口（及照它校验的夹具）拒掉。
const RUN_URL = `https://github.com/${REPO}/actions/runs/777/attempts/1`;
const V1 = w => ({ status: w.statusPort, runUrl: RUN_URL });
const failedJobsOf = check => (check?.json?.runs ?? []).flatMap(run => run.failedJobs ?? []);

test('V1 ① 单成员批重跑后仍红：head 上 completed/failure，带失败作业链接与作者下一步', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [m] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [m] });
  await hostedTick(w, [], V1(w));
  assert.equal(w.statusOf(m.pr, m.headSha)?.json.state, 'in_batch', JSON.stringify(w.statusOf(m.pr, m.headSha)));
  // 第一次是无结论的红（failure 无终结步骤）：B′ 当拍重跑一次。
  w.finish(w.refs.staging, 'unsettled');
  await hostedTick(w, [], V1(w));
  assert.equal(w.effects.reruns, 1, '无结论的红先重跑一次');
  assert.equal(w.statusOf(m.pr, m.headSha)?.json.state, 'retrying', JSON.stringify(w.statusOf(m.pr, m.headSha)));
  w.finish(w.refs.staging, 'red');
  await hostedTick(w, [], V1(w));
  assert.deepEqual(w.effects.kicked, [m.pr]);
  const check = w.statusOf(m.pr, m.headSha);
  assert.equal(check?.name, 'whimwren-train-status');
  assert.equal(check.external_id, `clued-train:v1:pr:${m.pr}:head:${m.headSha}`);
  assert.deepEqual([check.status, check.conclusion], ['completed', 'failure'], JSON.stringify(check));
  assert.equal(check.json.state, 'released');
  assert.equal(check.json.reason, 'TRAIN_LANDING_CHECK_FAILED');
  assert.equal(check.json.v, 1);
  assert.equal(check.json.pr, m.pr);
  assert.equal(check.json.head, m.headSha);
  const failed = failedJobsOf(check);
  assert.ok(failed.some(job => job.name === 'ci-suites' && /^https:\/\/github\.com\//.test(job.url)), JSON.stringify(check.json));
  const run = check.json.runs.find(r => (r.failedJobs ?? []).length);
  assert.equal(run.url, `https://github.com/${REPO}/actions/runs/1001/attempts/2`, JSON.stringify(run));
  assert.equal(check.details_url, run.url);
  assert.match(check.output.summary, /ci-suites/);
  assert.ok(check.output.summary.includes(failed[0].url), check.output.summary);
  assert.match(check.json.next, /修好后推新提交/);
  assert.ok(check.output.summary.includes(check.json.next), check.output.summary);
});

// R4：终结红（作业内已整条再跑确认）不做批级重跑，同一拍踢出；head 上 released，链接指第 1 次尝试的失败作业。
test('V1 ①′ 单成员批终结红：不重跑、同一拍 released，带失败作业链接与作者下一步', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [m] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [m] });
  await hostedTick(w, [], V1(w));
  assert.equal(w.statusOf(m.pr, m.headSha)?.json.state, 'in_batch', JSON.stringify(w.statusOf(m.pr, m.headSha)));
  w.finish(w.refs.staging, 'red');
  await hostedTick(w, [], V1(w));
  assert.equal(w.effects.reruns, 0, '终结红不做批级重跑');
  assert.deepEqual(w.effects.kicked, [m.pr]);
  const check = w.statusOf(m.pr, m.headSha);
  assert.deepEqual([check?.status, check?.conclusion, check?.json.state], ['completed', 'failure', 'released'], JSON.stringify(check));
  assert.equal(check.json.reason, 'TRAIN_LANDING_CHECK_FAILED');
  const failed = failedJobsOf(check);
  assert.ok(failed.some(job => job.name === 'ci-suites' && /^https:\/\/github\.com\//.test(job.url)), JSON.stringify(check.json));
  const run = check.json.runs.find(r => (r.failedJobs ?? []).length);
  assert.equal(run.url, `https://github.com/${REPO}/actions/runs/1001/attempts/1`, JSON.stringify(run));
  assert.equal(check.details_url, run.url);
  assert.ok(check.output.summary.includes(failed[0].url), check.output.summary);
  assert.match(check.json.next, /修好后推新提交/);
  assert.ok(check.output.summary.includes(check.json.next), check.output.summary);
});

test('V1 ② 两成员批红：两个 head 都是 bisecting（带父批失败作业）；之后好的 landed、坏的 released', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [a, b] = MEMBERS;
  const w = world({ app: EXECUTOR, members: MEMBERS, parallel: true });
  await hostedTick(w, [], V1(w));
  for (const m of MEMBERS) assert.equal(w.statusOf(m.pr, m.headSha)?.json.state, 'in_batch');
  // R4：终结红同一拍对分，不做批级重跑。
  w.finish(w.refs.staging, 'red');
  await hostedTick(w, [], V1(w));
  assert.equal(w.effects.reruns, 0, '终结红不做批级重跑');
  assert.equal(w.effects.bisects, 1);
  for (const m of MEMBERS) {
    const check = w.statusOf(m.pr, m.headSha);
    assert.equal(check?.json.state, 'bisecting', JSON.stringify(check));
    assert.equal(check.status, 'in_progress');
    assert.ok(failedJobsOf(check).some(job => job.name === 'ci-suites'), JSON.stringify(check.json));
    assert.ok(typeof check.json.parentBatchId === 'string' && check.json.parentBatchId, JSON.stringify(check.json));
  }
  assert.match(w.statusOf(a.pr, a.headSha).output.title, /前半/);
  assert.match(w.statusOf(b.pr, b.headSha).output.title, /后半/);
  const bad = s => w.stagedMembers[w.effects.staging.indexOf(s)].includes(b.pr) ? 'red' : 'green';
  for (let n = 0; n < 12 && !(w.effects.kicked.includes(b.pr) && w.effects.main.length); n++) {
    for (const s of w.unfinished()) w.finish(s, bad(s));
    await hostedTick(w, [], V1(w));
  }
  assert.deepEqual(w.effects.kicked, [b.pr], JSON.stringify(w.effects));
  const good = w.statusOf(a.pr, a.headSha), kicked = w.statusOf(b.pr, b.headSha);
  assert.deepEqual([good.status, good.conclusion, good.json.state], ['completed', 'success', 'landed'], JSON.stringify(good));
  assert.match(good.output.title, new RegExp(w.effects.main[0].slice(0, 12)));
  assert.deepEqual([kicked.status, kicked.conclusion, kicked.json.state], ['completed', 'failure', 'released'], JSON.stringify(kicked));
  assert.equal(kicked.json.reason, 'TRAIN_LANDING_CHECK_FAILED');
});

test('V1 ③ 未定作废（对分后前半无运行、后半还在跑）：前半成员 requeued，后半仍 bisecting', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [a, b] = MEMBERS;
  const w = world({ app: EXECUTOR, members: MEMBERS, parallel: true });
  await hostedTick(w, [], V1(w));
  w.finish(w.refs.staging, 'red');
  await hostedTick(w, [], V1(w));
  assert.equal(w.effects.bisects, 1);
  assert.deepEqual([w.batch?.members.map(m => m.pr), w.sibling?.members.map(m => m.pr)], [[a.pr], [b.pr]]);
  // 两半都已推暂存、检查在跑；这一拍只登记运行。
  await hostedTick(w, [], V1(w));
  const prefix = w.batch;
  assert.equal(prefix.state, 'waiting_checks');
  prefix.checksStartedAt = iso(NOW - 61 * 60_000);
  w.checks.set(prefix.testSha, []);
  await hostedTick(w, [], V1(w));
  assert.deepEqual(w.effects.cleanups, [['TRAIN_CHECK_UNDETERMINED', null]], JSON.stringify(w.effects));
  const requeued = w.statusOf(a.pr, a.headSha);
  assert.deepEqual([requeued?.status, requeued?.conclusion, requeued?.json.state], ['queued', null, 'requeued'], JSON.stringify(requeued));
  assert.equal(requeued.json.reason, 'TRAIN_CHECK_UNDETERMINED');
  assert.match(requeued.output.title, /已回队：TRAIN_CHECK_UNDETERMINED/);
  assert.match(requeued.json.next, /无需动作/);
  assert.equal(w.statusOf(b.pr, b.headSha)?.json.state, 'bisecting');
});

test('V1 ④ 运行都结束而裁决 pending（#1482 的形状）：unjudged', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [m] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [m], retryCancelled: true, attempt2ReadFails: true });
  await hostedTick(w, [], V1(w));
  const S = w.refs.staging;
  w.batch.checksStartedAt = iso(NOW - 5 * 60_000);
  for (const check of w.checks.get(S)) Object.assign(check, { status: 'completed',
    conclusion: check.name === 'migration-verify' ? 'cancelled' : 'success', completed_at: iso(NOW - 3 * 60_000) });
  // #1482 的形状（同 B′ R3）：重跑已在 GitHub 上落地而服务端没有记录，补登记时读第 2 次尝试出错——列车这一拍不重跑、不作废，
  // S 的检查都已结束而批停在 waiting_checks。
  const runId = await w.github.readTrainStagingRun({ testSha: S, workflow: TRAIN_STAGING_WORKFLOWS.linux, branch: 'whimwren-train/staging' });
  await w.github.rerunTrainRun({ runId });
  assert.equal(w.effects.reruns, 1, '重跑已在 GitHub 上落地（服务端没有记录）');
  const tick = await hostedTick(w, [], { ...V1(w), full: true });
  assert.deepEqual([w.effects.reruns, w.effects.cleanups, w.batch?.state], [1, [], 'waiting_checks'], JSON.stringify(tick));
  const check = w.statusOf(m.pr, m.headSha);
  assert.deepEqual([check?.status, check?.json.state], ['in_progress', 'unjudged'], JSON.stringify(check));
  assert.match(check.output.title, /S 的检查已结束，列车未出裁决/);
  assert.equal(check.json.testSha, S);
  assert.ok(failedJobsOf(check).some(job => job.name === 'migration-verify'), JSON.stringify(check.json));
});

test('V1 ⑤ 写检查抛错：拍结论不变、statusFailures 恰一条，下一拍补上', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [m] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [m] }), twin = world({ app: EXECUTOR, members: [m] });
  w.statusPort.failWrites = 1;
  const failed = await hostedTick(w, [], { ...V1(w), full: true });
  const plain = await hostedTick(twin, [], { full: true });
  assert.deepEqual([failed.stage10, failed.stage8, failed.reason ?? null], [plain.stage10, plain.stage8, plain.reason ?? null]);
  assert.equal(hostedEntry.hostedTickFailure(failed), hostedEntry.hostedTickFailure(plain));
  assert.deepEqual(w.effects, twin.effects);
  assert.deepEqual(failed.statusFailures, [{ pr: m.pr, reason: 'github_http_500' }], JSON.stringify(failed));
  assert.equal(w.statusOf(m.pr, m.headSha), null);
  const next = await hostedTick(w, [], { ...V1(w), full: true });
  assert.equal(w.statusOf(m.pr, m.headSha)?.json.state, 'in_batch');
  assert.equal(next.statusFailures, undefined, JSON.stringify(next.statusFailures));
  // 内容没变的下一拍不再写。
  const writes = w.statusPort.writes;
  await hostedTick(w, [], V1(w));
  assert.equal(w.statusPort.writes, writes);
});

test('V1 ⑥ 合成冲突退回：不写评论（块 C），head 上 released 且写明下一步', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [m] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [m] });
  w.landing.mergeIntoBatchTmp = async () => ({ status: 409 });
  const result = await hostedTick(w, [], { ...V1(w), full: true });
  assert.deepEqual(w.effects.cleanups, [['FRONT_NEEDS_MAIN_MERGE', m.pr]], JSON.stringify(w.effects));
  assert.equal(result.commentFailures, undefined, JSON.stringify(result.commentFailures));
  assert.deepEqual([...w.threads.keys()], [], '块 C：不写 PR 评论');
  const check = w.statusOf(m.pr, m.headSha);
  assert.deepEqual([check?.status, check?.conclusion, check?.json.state, check?.json.reason],
    ['completed', 'failure', 'released', 'FRONT_NEEDS_MAIN_MERGE'], JSON.stringify(check));
  assert.match(check.json.next, /合入 main 后推新提交/);
});

// caa4e357：队首这一拍是确定性红（gitleaks 未通过）＋一项未完成，写 boarding_failed 并一次列全缺项（不是 boarding_wait）。
test('V1 上车门红：队首 boarding_failed 一次列全缺项，另一成员 in_batch', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [a, b] = MEMBERS;
  const w = world({ app: EXECUTOR });
  w.boarding.get(a.headSha).runs = [boardingRun({ gitleaks: 'failure', trivy: 'pending' })];
  await hostedTick(w, [], V1(w));
  const gate = w.statusOf(a.pr, a.headSha);
  assert.deepEqual([gate?.status, gate?.json.state], ['completed', 'boarding_failed'], JSON.stringify(gate));
  assert.match(gate.output.title, /上车门红（仍在队）：.*gitleaks 未通过.*trivy 未完成/);
  assert.equal(w.statusOf(b.pr, b.headSha)?.json.state, 'in_batch');
});

// 块 V2（任务 bd07572d，D:/w/tmp/PLAN-train-verdict-on-pr-20261203.md §2.7、§4 V2 行）：自愈。成员结清（退队、落地）那一拍写检查失败，
// 成员已离队离批，下一拍的队列与未结批里都没有它；服务端 work_pending 带回近 24 小时结清的成员（settled），拍末据此补写。
// 修前必红：下一拍 head 上没有 released/landed，仍停在上一条（retrying/in_batch）或没有。
// 判据：补写的内容与当拍应写的一致（同一世界不出错的孪生拍写出的那一条；text 里的 at 不算）。
const withoutUpdated = summary => summary.split('\n').filter(line => !line.startsWith('**最后更新**')).join('\n');
const statusContent = check => {
  if (!check) return null;
  const { at, ...json } = check.json;
  return { status: check.status, conclusion: check.conclusion ?? null, details_url: check.details_url ?? null, title: check.output.title,
    summary: withoutUpdated(check.output.summary), json };
};

test('V2 ① 退队那一拍写检查失败：下一拍 head 上出现 released，内容与当拍应写的一致；再下一拍不再写', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [m] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [m] }), twin = world({ app: EXECUTOR, members: [m] });
  for (const x of [w, twin]) await hostedTick(x, [], V1(x));
  // 对齐块 B 的 R4：终结红当拍踢出，不再先批级重跑。要让退队那一拍之前 head 上是 retrying，第一次用无结论的红（B′ 当拍重跑一次），
  // 再终结红才踢出；写失败注入在踢出的那一拍。
  for (const x of [w, twin]) { x.finish(x.refs.staging, 'unsettled'); await hostedTick(x, [], V1(x)); }
  assert.deepEqual([w.effects.reruns, twin.effects.reruns, w.effects.kicked, twin.effects.kicked], [1, 1, [], []], '无结论的红先重跑一次、未踢出');
  assert.equal(w.statusOf(m.pr, m.headSha)?.json.state, 'retrying', JSON.stringify(w.statusOf(m.pr, m.headSha)));
  for (const x of [w, twin]) x.finish(x.refs.staging, 'red');
  w.statusPort.failWrites = 1;
  const failed = await hostedTick(w, [], { ...V1(w), full: true });
  await hostedTick(twin, [], V1(twin));
  assert.deepEqual([w.effects.kicked, twin.effects.kicked], [[m.pr], [m.pr]]);
  assert.deepEqual(failed.statusFailures, [{ pr: m.pr, reason: 'github_http_500' }], JSON.stringify(failed.statusFailures));
  assert.equal(w.statusOf(m.pr, m.headSha)?.json.state, 'retrying', '退队那一拍没写成，head 上还是上一条');
  const expected = statusContent(twin.statusOf(m.pr, m.headSha));
  assert.equal(expected?.json.state, 'released', JSON.stringify(expected));
  const next = await hostedTick(w, [], { ...V1(w), full: true });
  assert.equal(next.statusFailures, undefined, JSON.stringify(next.statusFailures));
  assert.deepEqual(statusContent(w.statusOf(m.pr, m.headSha)), expected);
  const writes = w.statusPort.writes;
  await hostedTick(w, [], V1(w));
  assert.equal(w.statusPort.writes, writes, '已是 released 的不再写');
});

test('V2 ② 落地那一拍写检查失败：下一拍 head 上出现 landed，内容与当拍应写的一致', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [m] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [m] }), twin = world({ app: EXECUTOR, members: [m] });
  for (const x of [w, twin]) await hostedTick(x, [], V1(x));
  for (const x of [w, twin]) x.finish(x.refs.staging, 'green');
  w.statusPort.failWrites = 1;
  const failed = await hostedTick(w, [], { ...V1(w), full: true });
  await hostedTick(twin, [], V1(twin));
  assert.deepEqual([w.effects.main.length, twin.effects.main.length], [1, 1]);
  assert.deepEqual(failed.statusFailures, [{ pr: m.pr, reason: 'github_http_500' }], JSON.stringify(failed.statusFailures));
  assert.equal(w.statusOf(m.pr, m.headSha)?.json.state, 'in_batch');
  const expected = statusContent(twin.statusOf(m.pr, m.headSha));
  assert.equal(expected?.json.state, 'landed', JSON.stringify(expected));
  await hostedTick(w, [], V1(w));
  assert.deepEqual(statusContent(w.statusOf(m.pr, m.headSha)), expected);
});

test('V2 ③ 合成冲突退回那一拍写检查失败：下一拍 head 上出现 released（FRONT_NEEDS_MAIN_MERGE），内容与当拍应写的一致', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [m] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [m] }), twin = world({ app: EXECUTOR, members: [m] });
  for (const x of [w, twin]) x.landing.mergeIntoBatchTmp = async () => ({ status: 409 });
  w.statusPort.failWrites = 1;
  const failed = await hostedTick(w, [], { ...V1(w), full: true });
  await hostedTick(twin, [], V1(twin));
  assert.deepEqual(w.effects.cleanups, [['FRONT_NEEDS_MAIN_MERGE', m.pr]], JSON.stringify(w.effects));
  assert.deepEqual(failed.statusFailures, [{ pr: m.pr, reason: 'github_http_500' }], JSON.stringify(failed.statusFailures));
  assert.equal(w.statusOf(m.pr, m.headSha), null);
  const expected = statusContent(twin.statusOf(m.pr, m.headSha));
  assert.deepEqual([expected?.json.state, expected?.json.reason], ['released', 'FRONT_NEEDS_MAIN_MERGE'], JSON.stringify(expected));
  await hostedTick(w, [], V1(w));
  assert.deepEqual(statusContent(w.statusOf(m.pr, m.headSha)), expected);
});

// 返修 R1（V1 独立审查）：合成前就被退回的成员（托管路径 pull.mergeable === false -> train.returnMember 走 queue_action_acquire
// purpose merge_slot_return + merge_slot_return，K/ train-maintenance.mjs#observeSharedMember）。拍末读一次 PR：还开着、head 没变就是
// released / FRONT_NEEDS_MAIN_MERGE；已关或 head 已换（PR_NOT_OPEN_OR_CHANGED）不写。修前：head 上停在 queued（或一条都没有）。
test('V1 返修 R1 合成前退回（mergeable false）：head 上 released / FRONT_NEEDS_MAIN_MERGE；PR 已关的不写', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [a, b] = MEMBERS;
  const w = world({ app: EXECUTOR });
  const read = w.github.readPullRequest;
  w.github.readPullRequest = async pr => ({ ...await read(pr), ...(pr === a.pr ? { mergeable: false } : {}) });
  await hostedTick(w, [], V1(w));
  assert.ok(w.effects.returned.includes(a.pr), JSON.stringify(w.effects));
  const check = w.statusOf(a.pr, a.headSha);
  assert.deepEqual([check?.status, check?.conclusion, check?.json.state, check?.json.reason],
    ['completed', 'failure', 'released', 'FRONT_NEEDS_MAIN_MERGE'], JSON.stringify(check));
  assert.match(check.json.next, /合入 main 后推新提交/);

  const closed = world({ app: EXECUTOR });
  const readClosed = closed.github.readPullRequest;
  closed.github.readPullRequest = async pr => ({ ...await readClosed(pr), ...(pr === a.pr ? { state: 'closed' } : {}) });
  await hostedTick(closed, [], V1(closed));
  assert.ok(closed.effects.returned.includes(a.pr), JSON.stringify(closed.effects));
  assert.equal(closed.statusOf(a.pr, a.headSha), null, JSON.stringify(closed.statusOf(a.pr, a.headSha)));
  assert.notEqual(closed.statusOf(b.pr, b.headSha)?.json.state, 'released');
});

// 返修 R2（V1 独立审查，§2.1“不同才写”）：生产上每拍的运行号不同，内容没变就不重写。任务 86ff3f0b 起链接只由状态决定，不再指向本拍运行。
test('V1 返修 R2 等上车门的成员：每拍 runUrl 不同，内容没变就不重写', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [a] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [a] });
  w.boarding.get(a.headSha).runs = [boardingRun({ gitleaks: 'failure', trivy: 'pending' })];
  const beat = n => ({ status: w.statusPort, runUrl: `https://github.com/${REPO}/actions/runs/${800 + n}/attempts/1` });
  await hostedTick(w, [], beat(1));
  const first = w.statusOf(a.pr, a.headSha);
  assert.equal(first?.json.state, 'boarding_failed', JSON.stringify(first));
  const writes = w.statusPort.writes;
  await hostedTick(w, [], beat(2));
  await hostedTick(w, [], beat(3));
  assert.equal(w.statusPort.writes, writes, '只差本拍运行链接：不重写');
  assert.equal(w.statusOf(a.pr, a.headSha).details_url, `https://github.com/${REPO}/pull/${a.pr}/checks`);
});

// 任务 86ff3f0b（D:/w/tmp/PLAN-86ff3f0b-train-card-20261226.md §2.3、§2.6）：心跳与结果通知。修前红：内容不变就永不重写；
// 拍结果里没有 statusNotices；main() 不发评论。
test('心跳：内容不变，9 分钟后不写，10 分钟后只写一次时间；仍是同一条检查', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [m] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [m] });
  await hostedTick(w, [], V1(w));
  const first = w.statusOf(m.pr, m.headSha), writes = w.statusPort.writes;
  assert.equal(first?.json.state, 'in_batch', JSON.stringify(first));
  t.mock.timers.tick(9 * 60_000);
  await hostedTick(w, [], V1(w));
  assert.equal(w.statusPort.writes, writes, '9 分钟：不写');
  t.mock.timers.tick(60_000);
  await hostedTick(w, [], V1(w));
  assert.equal(w.statusPort.writes, writes + 1, '10 分钟：写一次');
  const second = w.statusOf(m.pr, m.headSha);
  assert.equal(second.id, first.id);
  assert.equal(Date.parse(second.json.at) - Date.parse(first.json.at), 600_000);
  assert.notEqual(second.output.summary, first.output.summary);
  assert.deepEqual(statusContent(second), statusContent(first));
  await hostedTick(w, [], V1(w));
  assert.equal(w.statusPort.writes, writes + 1, '紧接着的一拍不再写');
});

test('心跳：上一条是 boarding_wait、本拍没判门，满 10 分钟只更新时间', async () => {
  const [, b] = MEMBERS;
  const w = world({ app: EXECUTOR });
  // 换成改前的旧格式（没有时间行）。直接调对账、不带本拍的门（observed 缺省为空），就是“本拍没判门”。
  const summary = '**现在**：等上车门：缺 gitleaks 未完成\n\n**下一步**：等';
  const text = JSON.stringify({ v: 1, pr: b.pr, head: b.headSha, state: 'boarding_wait', at: iso(NOW) });
  await w.statusPort.upsertTrainStatus({ pr: b.pr, headSha: b.headSha, status: 'queued', title: '等上车门：缺 gitleaks 未完成', summary, text,
    detailsUrl: null });
  const before = w.statusOf(b.pr, b.headSha), writes = w.statusPort.writes;
  const transport = { command: async () => ({ status: 'ok', queue: [{ pr: b.pr, headSha: b.headSha, position: 1 }] }) };
  const reconcile = minutes => hostedEntry.reconcileTrainStatus({ transport, github: {}, status: w.statusPort, repository: REPO,
    clock: () => NOW + minutes * 60_000 });
  assert.deepEqual((await reconcile(9)).failures, []);
  assert.equal(w.statusPort.writes, writes, '9 分钟：不写');
  assert.deepEqual((await reconcile(10)).failures, []);
  assert.equal(w.statusPort.writes, writes + 1, '10 分钟：写一次');
  const after = w.statusOf(b.pr, b.headSha);
  assert.equal(after.id, before.id);
  assert.deepEqual([after.status, after.output.title, withoutUpdated(after.output.summary), after.details_url],
    ['queued', before.output.title, summary, before.details_url]);
  assert.equal(after.output.summary.split('\n')[1], '**最后更新**：2026-11-30 12:10（北京时间）。超过 30 分钟没更新就是卡住了。');
  assert.deepEqual(after.json, { ...before.json, at: iso(NOW + 600_000) });
});

test('结果通知：已合入、已退队、上车门红各产出一条 statusNotices；再跑一拍为空；检查写失败的那拍没有', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [m] = MEMBERS;
  const beat = w => hostedTick(w, [], { ...V1(w), full: true });
  const only = (result, state) => {
    assert.equal(result.statusNotices?.length, 1, JSON.stringify(result.statusNotices));
    const [notice] = result.statusNotices;
    assert.deepEqual([notice.pr, notice.headSha, notice.state], [m.pr, m.headSha, state]);
    assert.ok(notice.headline && notice.next && notice.detailsUrl.startsWith('https://github.com/'), JSON.stringify(notice));
    return notice;
  };
  for (const [verdict, state] of [['green', 'landed'], ['red', 'released']]) {
    const w = world({ app: EXECUTOR, members: [m] });
    assert.equal((await beat(w)).statusNotices, undefined, '在批不通知');
    w.finish(w.refs.staging, verdict);
    const notice = only(await beat(w), state);
    assert.equal(notice.headline, w.statusOf(m.pr, m.headSha).output.summary.split('\n')[0].replaceAll('**', ''));
    assert.equal((await beat(w)).statusNotices, undefined, state);
  }
  const red = t5World();
  only(await beat(red), 'boarding_failed');
  assert.equal((await beat(red)).statusNotices, undefined);
  const broken = t5World();
  broken.statusPort.failWrites = 1;
  const failed = await beat(broken);
  assert.deepEqual([failed.statusFailures?.length, failed.statusNotices], [1, undefined], JSON.stringify(failed));
  only(await beat(broken), 'boarding_failed');
});

// 项 A（PLAN-train-f-leftovers-20261203）：批循环后改读最后一次 work_pending（refreshed），删 progressedAny。
// 修前红：前批在这一步收尾结清（claim_adopt 完成）后，runSharedTrain 按 progressedAny 返回等待；claim_adopt 不算推进，同拍循环
// 就此停下，排队的成员要等下一个事件才组批。
test('项 A 一次 runSharedTrain 内前批结清后，同一次调用发出 batch_reserve', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [...MEMBERS] });
  const late = w.queued.splice(1, 1)[0];
  await hostedTick(w, []);
  assert.deepEqual(w.effects.batches, [[41]]);
  w.queued.push(late);
  w.finish(w.refs.staging, 'green');
  const beat = await hostedTick(w, [], { full: true });
  const adopt = beat.steps.find(step => step.actions.includes('claim_adopt'));
  assert.ok(adopt, JSON.stringify(beat.steps));
  assert.ok(adopt.actions.includes('batch_reserve'), JSON.stringify(beat.steps));
  assert.equal(w.effects.main.length, 1);
  assert.deepEqual(w.effects.batches, [[41], [42]]);
});

// 块 A（任务 3f4ec419，D:/w/tmp/PLAN-train-drift-automerge-20261203.md §2；框架修订 17）：受保护文件漂移退回（FRONT_NEEDS_MAIN_MERGE）
// 后，列车在同一拍用执行者 App 对该 PR 调 update-branch，核对合并提交，发 whimwren-main-merge 证明；之后准入、授权沿用、入队走
// 现有链路，全程没有 agent 的动作。带起模块是真实的（scripts/ci/whimwren-train-bring-up.mjs），跑在 train-world 的假 GitHub 上。
//   A① 漂移退回后同一拍发 update-branch（expected_head_sha = 旧 head），新 head 上发证明（external_id main-merge:1:<pr>:<旧 head>:<main>）；
//   A② 新 head 的父不是 [旧 head, main]，或不是 GitHub 签名：不发证明，写明原因；
//   A③ update-branch 返回 422 或 403：拍不红，成员仍是 released，写明原因，不重试；
//   A④ 准入先于证明失败：下一拍 hostedRequeue 重跑该 head 的准入（退避同 #1493）；
//   A⑤ 端到端：两个 PR 改同一受保护文件，先者落地、后者漂移，自动出新 head、沿用授权入队、下一批落地；
//   A⑥ 防误伤（修前修后都绿）：合成冲突退回不调 update-branch；带起失败不影响同拍其他成员和下一批组批。
// 修前：入口不认 bringUp 端口，漂移退回后没有任何 update-branch 调用，下一步仍是“合入 main 后推新提交”，后者停在 released。
// 并入块 C（不写 PR 评论）之后：带起结论不写评论，写在退回成员旧 head 上的 whimwren-train-status（下一步，releaseNote 读它的 summary）；
// 原来对退回评论的断言逐条改成对这条检查的同等断言，另加“不写 PR 评论”。带起的触发点改挂在合成后漂移退回的 batch_cleanup
// （FRONT_NEEDS_MAIN_MERGE 带被挡成员与 changedFiles）上，叠批块 1 的合成前漂移预判退回同样带起（A⑧）；合成冲突退回不带起。
const driftWorld = (extra = {}) => world({ app: EXECUTOR, members: [MEMBERS[0]], paths: { 41: [PROTECTED_FILE] },
  headFiles: { 41: { [PROTECTED_FILE]: 'blob h41' } }, mainFiles: { [PROTECTED_FILE]: 'blob changed on main' }, ...extra });
const driftTick = (w, extra = {}) => hostedTick(w, [], { layerOfPaths: layerByPath, bringUp: w.bringUp, full: true, ...V1(w), ...extra });
// 退回成员旧 head 上 whimwren-train-status 的 summary（现在、受保护文件、下一步）；块 C 之后带起结论只写在这里。
const releaseNote = (w, pr, headSha = MEMBERS.find(m => m.pr === pr).headSha) => {
  const check = w.statusOf(pr, headSha);
  assert.deepEqual([check?.json.state, check?.json.reason], ['released', 'FRONT_NEEDS_MAIN_MERGE'], JSON.stringify(check));
  return check.output.summary;
};

test('A① 漂移退回后同一拍：update-branch（expected_head_sha = 旧 head），新 head 上发 whimwren-main-merge 证明', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [m] = MEMBERS;
  const w = driftWorld();
  const result = await driftTick(w);
  assert.deepEqual(w.effects.cleanups, [['FRONT_NEEDS_MAIN_MERGE', m.pr]], JSON.stringify(w.effects));
  assert.deepEqual(w.bringUps.puts, [{ pr: m.pr, expected_head_sha: m.headSha }], '退回的同一拍发一次 update-branch');
  const merged = w.headOf(m.pr);
  assert.notEqual(merged, m.headSha);
  assert.deepEqual(w.commits.get(merged).parents, [m.headSha, T]);
  assert.deepEqual(w.bringUps.checks.map(c => [c.name, c.head_sha, c.status, c.conclusion, c.external_id, c.app.id]),
    [['whimwren-main-merge', merged, 'completed', 'success', `main-merge:1:${m.pr}:${m.headSha}:${T}`, EXECUTOR]]);
  assert.deepEqual(result.bringUps, [{ pr: m.pr, headSha: m.headSha, result: 'merged', mergedHeadSha: merged }], JSON.stringify(result.bringUps));
  assert.equal(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result));
  assert.match(releaseNote(w, m.pr), new RegExp(`已自动把 main 合入本 PR：新 head ${merged.slice(0, 12)}`));
  assert.match(releaseNote(w, m.pr), new RegExp(PROTECTED_FILE.replaceAll('.', '\\.')));
  assert.doesNotMatch(releaseNote(w, m.pr), /合入 main 后推新提交/);
  assert.deepEqual([...w.threads.keys()], [], '块 C：不写 PR 评论');
});

test('A② 新 head 的父不是 [旧 head, main] 或不是 GitHub 签名：不发证明，状态检查写原因', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [m] = MEMBERS;
  for (const [shape, reason] of [[{ parents: [m.headSha, sha('not main')] }, /父提交不是 \[/], [{ parents: [sha('someone else'), T] }, /父提交不是 \[/],
    [{ signed: false }, /不是 GitHub 签名的合并提交/]]) {
    const w = driftWorld();
    Object.assign(w.updateBranch, shape);
    const result = await driftTick(w);
    assert.equal(w.bringUps.puts.length, 1, JSON.stringify(shape));
    assert.deepEqual(w.bringUps.checks, [], '不发证明');
    assert.equal(result.bringUps?.[0]?.result, 'unattested', JSON.stringify(result.bringUps));
    assert.match(releaseNote(w, m.pr), /自动合入 main 未成/);
    assert.match(releaseNote(w, m.pr), reason);
    assert.equal(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result));
  }
});

test('A③ update-branch 返回 422 或 403：拍不红，成员仍是 released，状态检查写原因，不重试', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [m] = MEMBERS;
  for (const status of [422, 403]) {
    const w = driftWorld();
    w.updateBranch.status = status;
    const result = await driftTick(w, V1(w));
    assert.equal(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result));
    assert.deepEqual(w.effects.returned, [m.pr]);
    assert.equal(w.headOf(m.pr), m.headSha, 'head 没动');
    assert.deepEqual(w.bringUps.checks, []);
    assert.deepEqual(result.bringUps?.map(b => b.result), ['refused'], JSON.stringify(result.bringUps));
    const check = w.statusOf(m.pr, m.headSha);
    assert.deepEqual([check?.status, check?.conclusion, check?.json.state, check?.json.reason],
      ['completed', 'failure', 'released', 'FRONT_NEEDS_MAIN_MERGE'], JSON.stringify(check));
    assert.match(releaseNote(w, m.pr), new RegExp(`自动合入 main 未成：update-branch 返回 HTTP ${status}`));
    assert.match(releaseNote(w, m.pr), /请合入 main 后推新提交重新入队/);
    const again = await driftTick(w, V1(w));
    assert.equal(hostedEntry.hostedTickFailure(again), null, JSON.stringify(again));
    assert.equal(w.bringUps.puts.length, 1, '下一拍不重试');
  }
});

// 准入重跑的假 Actions 端口：一个开着的 PR，head 上最新一条准入检查失败（不是 train_not_queued），以及 head 上的 whimwren-main-merge。
// finishedAgo：那次准入运行结束到现在的分钟数（updated_at；时钟是 NOW）。
const proofRequeue = ({ attempt = 1, finishedAgo = 0, proofs = [{ id: 71, app: { id: EXECUTOR }, status: 'completed', conclusion: 'success' }],
  admission = { conclusion: 'failure', summary: 'head_authorization_required' } } = {}) => {
  const HEAD = sha('brought up head');
  const posts = [];
  const actions = {
    async getJson(route) {
      if (route === '/pulls?state=open&per_page=100') return [{ number: 7, draft: false, head: { sha: HEAD } }];
      if (route === `/commits/${HEAD}/check-runs?check_name=whimwren-admission-verified&per_page=100`)
        return { check_runs: [{ id: 91, app: { id: EXECUTOR }, conclusion: admission.conclusion, output: { summary: admission.summary } }] };
      // 改名 B7 第 3 步：带起证明只读新名 whimwren-main-merge。
      if (route === `/commits/${HEAD}/check-runs?check_name=whimwren-main-merge&per_page=100`)
        return { check_runs: proofs.map(proof => ({ name: 'whimwren-main-merge', head_sha: HEAD, ...proof })) };
      const page = requeueRunsPage(route, HEAD, [{ id: 555, status: 'completed', conclusion: 'failure', run_attempt: attempt,
        updated_at: iso(NOW - finishedAgo * 60_000) }]);
      if (page) return page;
      return assert.fail(`unexpected route ${route}`);
    },
    async post(route) { posts.push(route); return {}; },
  };
  return { actions, posts };
};

// 节奏与 train_not_queued 相同（#1493 requeueDue）：前 2 次即刻；第 3 次起按 10→60 分钟指数退避，之后每小时一次，直到 PR 关掉或
// head 换了（有证明而准入一直失败的 head，如 Grant 被拒、认领已失效，每小时重跑一次准入）。
test('A④ 准入先于证明失败：head 上有执行者 App 的 whimwren-main-merge 成功时，hostedRequeue 重跑该 head 的准入，退避同 #1493', async () => {
  const at = { clock: () => NOW, log: () => {} };
  const one = proofRequeue();
  await hostedEntry.hostedRequeue({ actions: one.actions, ...at });
  assert.deepEqual(one.posts, ['/actions/runs/555/rerun'], '修前：只认 train_not_queued，不重跑');
  const fresh = proofRequeue({ attempt: 3, finishedAgo: 1 });
  await hostedEntry.hostedRequeue({ actions: fresh.actions, ...at });
  assert.deepEqual(fresh.posts, [], '第 3 次尝试刚结束（退避期内）：不重跑');
  const waited = proofRequeue({ attempt: 3, finishedAgo: 11 });
  await hostedEntry.hostedRequeue({ actions: waited.actions, ...at });
  assert.deepEqual(waited.posts, ['/actions/runs/555/rerun'], '第 3 次尝试结束已超过 10 分钟：重跑一次');
  for (const proofs of [[], [{ id: 71, app: { id: ACTIONS }, status: 'completed', conclusion: 'success' }],
    [{ id: 71, app: { id: EXECUTOR }, status: 'completed', conclusion: 'failure' }]]) {
    const none = proofRequeue({ proofs });
    await hostedEntry.hostedRequeue({ actions: none.actions, log: () => {} });
    assert.deepEqual(none.posts, [], `没有执行者 App 的成功证明不重跑：${JSON.stringify(proofs)}`);
  }
  const passed = proofRequeue({ admission: { conclusion: 'success', summary: 'admitted' } });
  await hostedEntry.hostedRequeue({ actions: passed.actions, log: () => {} });
  assert.deepEqual(passed.posts, [], '准入已过不重跑');
});

test('A⑤ 端到端：两个 PR 改同一受保护文件，先者落地、后者漂移 → 自动出新 head、沿用授权入队、下一批落地，全程只有列车的拍', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [a, b] = MEMBERS;
  const w = world({ app: EXECUTOR, paths: { 41: [PROTECTED_FILE], 42: [PROTECTED_FILE] },
    headFiles: { 41: { [PROTECTED_FILE]: 'blob h41' }, 42: { [PROTECTED_FILE]: 'blob h42' } } });
  // 只有列车的拍在动：每拍之间 GitHub 把推上去的 S 跑绿；准入由 update-branch 的 synchronize 与列车自己的准入重跑触发（夹具模型）。
  const results = await driveTicks(w, () => driftTick(w, { actions: w.prActions }), () => 'green', 8);
  assert.ok(results.every(result => hostedEntry.hostedTickFailure(result) === null), JSON.stringify(results.map(r => [r.stage10, r.stage8, r.reason])));
  const merged = w.headOf(b.pr);
  assert.deepEqual(w.effects.cleanups.filter(([reason]) => reason === 'FRONT_NEEDS_MAIN_MERGE'), [['FRONT_NEEDS_MAIN_MERGE', b.pr]], JSON.stringify(w.effects));
  assert.deepEqual(w.bringUps.puts, [{ pr: b.pr, expected_head_sha: b.headSha }], '修前：后者停在 released，没有 update-branch');
  assert.notEqual(merged, b.headSha);
  const landedA = w.effects.main[0];
  assert.deepEqual(w.commits.get(merged).parents, [b.headSha, landedA], '新 head = GitHub 把落地后的 main 合进旧 head');
  assert.deepEqual(w.bringUps.checks.map(c => c.external_id), [`main-merge:1:${b.pr}:${b.headSha}:${landedA}`]);
  // 准入先于证明失败一次（新 head 出现时证明还没发），列车同一拍末重跑它：沿用旧 head 的授权，新 head 入队。
  assert.deepEqual(w.bringUps.reruns, [{ pr: b.pr, head: merged }]);
  assert.deepEqual(w.admissionRuns.get(merged), { id: w.admissionRuns.get(merged).id, status: 'completed', conclusion: 'success', run_attempt: 2 });
  assert.deepEqual(w.effects.batches, [[a.pr], [b.pr], [b.pr]], JSON.stringify(w.effects.batches));
  assert.equal(w.effects.main.length, 2, JSON.stringify(w.effects));
  assert.equal(w.refs.main, w.effects.main[1]);
  assert.deepEqual(w.commits.get(w.refs.main).parents, [landedA, merged], '第二批落地的是新 head');
  assert.equal(await w.github.readFileBlob(PROTECTED_FILE, w.refs.main), await w.github.readFileBlob(PROTECTED_FILE, merged),
    '落地内容与新 head（重新问过 Grant 的那份）一致');
  assert.deepEqual(w.queued, []);
  assert.equal(w.openBatchCount(), 0);
});

test('A⑥ 防误伤：合成冲突退回不调 update-branch；带起失败不影响同拍其他成员和下一批组批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const conflict = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  conflict.landing.mergeIntoBatchTmp = async () => ({ status: 409 });
  const first = await driftTick(conflict);
  assert.deepEqual(conflict.effects.cleanups, [['FRONT_NEEDS_MAIN_MERGE', 41]], JSON.stringify(conflict.effects));
  assert.deepEqual(conflict.bringUps.puts, [], '合成冲突不带起');
  assert.equal(first.bringUps, undefined);
  assert.match(releaseNote(conflict, 41), /冲突/);
  assert.match(releaseNote(conflict, 41), /合入 main 后推新提交/);
  assert.doesNotMatch(releaseNote(conflict, 41), /自动合入/);
  assert.deepEqual([...conflict.threads.keys()], [], '块 C：不写 PR 评论');

  // 带起失败（update-branch 422）的同一拍：留下的 #42 照样组批、推暂存；下一拍 S 绿后照样落地。
  const w = world({ app: EXECUTOR, members: [MEMBERS[1], MEMBERS[0]], paths: { 41: [PROTECTED_FILE] }, behind: [41],
    headFiles: { 41: { [PROTECTED_FILE]: 'blob h41' } }, mainFiles: { [PROTECTED_FILE]: 'blob changed on main' } });
  w.updateBranch.status = 422;
  const second = await driftTick(w);
  assert.equal(hostedEntry.hostedTickFailure(second), null, JSON.stringify(second));
  assert.deepEqual(w.effects.returned, [41]);
  assert.deepEqual(w.effects.batches, [[42, 41], [42]]);
  assert.equal(w.effects.staging.length, 1);
  w.finish(w.effects.staging[0], 'green');
  const third = await driftTick(w);
  assert.equal(hostedEntry.hostedTickFailure(third), null, JSON.stringify(third));
  assert.deepEqual(w.effects.main, [w.effects.staging[0]]);
});

// 块 A 返修（独审）：漂移退回的 batch_cleanup 被服务端接受之后，runTrain 后面再抛错（下一条服务端命令、读 GitHub），带起也必须跑到：
// 成员此时已是 released，下一拍不会再检测到漂移。修前红：带起写在 runTrain 正常返回之后，一抛就跳过（没有 update-branch、没有证明）。
// 修后：先带起，再照常抛出，这一拍照旧红；带起结论挂在抛出的错误上（bringUps），入口的拒绝分支把它打进本拍日志；旧 head 上的
// whimwren-train-status 由下一拍按 settled 补写，补写时读证明还原带起结论（A⑨；块 C 之后没有退回评论可改）。
test('A⑦ 漂移退回被接受后 runTrain 抛错：仍带起一次、发证明、结论随抛出的错误带出，这一拍照常抛出', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [m] = MEMBERS;
  const w = driftWorld();
  const server = w.server;
  let accepted = false;
  w.server = async payload => {
    const reply = await server(payload);
    if (payload.action === 'batch_cleanup' && payload.reason === 'FRONT_NEEDS_MAIN_MERGE') accepted = true;
    return reply;
  };
  // 共享列车把退回之后的服务端命令、GitHub 读失败都收成结论（runSharedTrain 的 catch），不向外抛；能让 runTrain 在退回被接受之后
  // 真抛出的只有它不兜的端口：这里用时钟（结论里的 sharedWork 要读它）。
  const clock = () => { if (accepted) throw Object.assign(new Error('hosted_tick_broken_after_cleanup'), { code: 'hosted_tick_broken_after_cleanup' }); return Date.now(); };
  let thrown = null;
  await assert.rejects(driftTick(w, { clock }), error => { thrown = error; return /hosted_tick_broken_after_cleanup/.test(error.message); });
  assert.equal(accepted, true);
  assert.deepEqual(w.effects.cleanups, [['FRONT_NEEDS_MAIN_MERGE', m.pr]], JSON.stringify(w.effects));
  assert.deepEqual(w.bringUps.puts, [{ pr: m.pr, expected_head_sha: m.headSha }], '抛错的这一拍仍发一次 update-branch');
  const merged = w.headOf(m.pr);
  assert.notEqual(merged, m.headSha);
  assert.deepEqual(w.bringUps.checks.map(c => [c.name, c.head_sha, c.external_id]),
    [['whimwren-main-merge', merged, `main-merge:1:${m.pr}:${m.headSha}:${T}`]]);
  assert.deepEqual(thrown.bringUps, [{ pr: m.pr, headSha: m.headSha, result: 'merged', mergedHeadSha: merged }], JSON.stringify(thrown.bringUps));
});

// 块 A 独审返修 1：漂移退回有两条路。有批在跑时（叠批块 1），队里的受保护成员先被预判（checkQueueBehindBatch：测试合并提交的
// 父恰为 [当前 main, head]、受保护文件与 head 不同），走 merge_slot_return 退回，到不了合成后的 batch_cleanup；前提与戊′ 相同，
// 同样带起。修前红：预判退回不带起，没有 update-branch，旧 head 上停在“合入 main 后推新提交”；对账见 PR head 已换也不往旧 head 写。
test('A⑧ 有批在跑时块 1 预判退回（受保护文件漂移）：同一拍 update-branch、新 head 上发证明，旧 head 的下一步写“已自动把 main 合入”', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [a, b] = MEMBERS;
  const w = world({ app: EXECUTOR, queueDuringBatch: true, paths: { [b.pr]: [PROTECTED_FILE] }, behind: [b.pr],
    headFiles: { [b.pr]: { [PROTECTED_FILE]: 'blob h42' } }, mainFiles: { [PROTECTED_FILE]: 'blob changed on main' } });
  w.queued.splice(1);
  await driftTick(w);
  assert.deepEqual(w.effects.batches, [[a.pr]]);
  assert.equal(w.batch.state, 'waiting_checks');
  w.queued.push(b);
  const result = await driftTick(w);
  assert.deepEqual(w.effects.returned, [b.pr], JSON.stringify(w.effects));
  assert.deepEqual(w.effects.cleanups, [], '走的是块 1 预判退回（merge_slot_return），不是合成后的 batch_cleanup');
  assert.deepEqual(w.effects.batches, [[a.pr]], '批 1 不受影响');
  assert.equal(w.batch.state, 'waiting_checks');
  assert.deepEqual(w.bringUps.puts, [{ pr: b.pr, expected_head_sha: b.headSha }], '预判退回的同一拍发一次 update-branch');
  const merged = w.headOf(b.pr);
  assert.notEqual(merged, b.headSha);
  assert.deepEqual(w.commits.get(merged).parents, [b.headSha, T]);
  assert.deepEqual(w.bringUps.checks.map(c => [c.name, c.head_sha, c.status, c.conclusion, c.external_id, c.app.id]),
    [['whimwren-main-merge', merged, 'completed', 'success', `main-merge:1:${b.pr}:${b.headSha}:${T}`, EXECUTOR]]);
  assert.deepEqual(result.bringUps, [{ pr: b.pr, headSha: b.headSha, result: 'merged', mergedHeadSha: merged }], JSON.stringify(result.bringUps));
  assert.equal(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result));
  const note = releaseNote(w, b.pr);
  assert.match(note, new RegExp(`已自动把 main 合入本 PR：新 head ${merged.slice(0, 12)}`));
  assert.match(note, new RegExp(PROTECTED_FILE.replaceAll('.', '\\.')));
  assert.doesNotMatch(note, /合入 main 后推新提交/);
  assert.deepEqual([...w.threads.keys()], [], '块 C：不写 PR 评论');
});

// 块 A 独审返修 2：漂移退回并带起的那一拍写检查失败（或 runTrain 抛错、对账整段跳过），下一拍按 settled 补写（块 V2）。补写的退回事件
// 要还原带起结论：读一次 PR，head 已换、新 head 上有执行者 App 的 whimwren-main-merge 成功（external_id 的 from 等于旧 head），就是
// 已带起。修前红：settledEvent 不带带起结论，补写出来的下一步是相反的“合入 main 后推新提交”，且之后不再改。
test('A⑨ 漂移退回并带起那一拍写检查失败：下一拍补写的下一步是“已自动把 main 合入”，内容与当拍应写的一致', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [m] = MEMBERS;
  const w = driftWorld(), twin = driftWorld();
  w.statusPort.failWrites = 1;
  const failed = await driftTick(w);
  await driftTick(twin);
  const merged = w.headOf(m.pr);
  assert.notEqual(merged, m.headSha);
  assert.deepEqual([failed.bringUps, twin.headOf(m.pr)], [[{ pr: m.pr, headSha: m.headSha, result: 'merged', mergedHeadSha: merged }], merged]);
  assert.deepEqual(failed.statusFailures, [{ pr: m.pr, reason: 'github_http_500' }], JSON.stringify(failed.statusFailures));
  assert.equal(w.statusOf(m.pr, m.headSha), null, '退回那一拍没写成');
  const expected = statusContent(twin.statusOf(m.pr, m.headSha));
  assert.match(expected?.summary ?? '', new RegExp(`已自动把 main 合入本 PR：新 head ${merged.slice(0, 12)}`), JSON.stringify(expected));
  const next = await driftTick(w);
  assert.equal(next.statusFailures, undefined, JSON.stringify(next.statusFailures));
  assert.doesNotMatch(releaseNote(w, m.pr), /合入 main 后推新提交/);
  assert.deepEqual(statusContent(w.statusOf(m.pr, m.headSha)), expected);
  const writes = w.statusPort.writes;
  await driftTick(w);
  assert.equal(w.statusPort.writes, writes, '已是 released 的不再写');
});

// 块 C（PLAN-train-missing-file-undetermined-20261203 §3 缺陷 2；服务端契约按块 B）：同一成员（PR+head）第二次“无结论”
// （批视图 priorUndetermined，布尔；旧服务端无此字段时行为与现在完全相同）不再批内重跑，直接按红收敛：多成员发带无结论
// 标记的 batch_bisect（载荷 undetermined: true），单成员发 batch_cleanup TRAIN_CHECK_UNDETERMINED_REPEATED 踢出。
// 修前（旧客户端忽略 priorUndetermined）第二轮又重跑、又回队，无限循环。
// 测试世界模拟块 B 的服务端（train-world.mjs 不动）：TRAIN_CHECK_UNDETERMINED 作废那一刻按（PR, head）记一笔；此后含这些
// 成员的批视图（batch_reserve / batch_acquire / batch_read）带 priorUndetermined: true；_REPEATED 清批照块 B 的处理
// （与 TRAIN_LANDING_CHECK_FAILED 相同）把单成员踢出队并记 released 留痕。每次清批记下清之前的恢复记录（待查项证据）。
const undeterminedServer = w => {
  const server = w.server, paid = new Set(), views = new Map(), cleanups = [];
  w.server = async payload => {
    // 块 B 服务端守卫照旧要求 batch_bisect 带 64 位十六进制 evidence_digest（无结论也不免），缺则拒。
    if (payload?.action === 'batch_bisect' && payload.undetermined === true && !/^[0-9a-f]{64}$/.test(payload.evidence_digest ?? ''))
      throw new Error('ci_effect_unknown: batch_bisect evidence_digest');
    const reply = await server(payload);
    const before = typeof payload?.batchId === 'string' ? views.get(payload.batchId) ?? null : null;
    if (payload?.action === 'batch_cleanup') {
      cleanups.push({ reason: payload.reason, recovery: before?.requiredRunRecovery ?? [] });
      if (payload.reason === 'TRAIN_CHECK_UNDETERMINED')
        for (const m of before?.members ?? []) paid.add(`${m.pr}@${m.headSha}`);
      if (payload.reason === 'TRAIN_CHECK_UNDETERMINED_REPEATED' && before?.members?.length === 1) {
        const [m] = before.members;
        w.effects.kicked.push(m.pr);
        const at = w.queued.findIndex(x => x.pr === m.pr);
        if (at >= 0) w.queued.splice(at, 1);
        w.settled.push({ pr: m.pr, headSha: m.headSha, state: 'released', reason: payload.reason, files: [], at: iso(Date.now()),
          batch: { batchId: before.batchId, baseSha: before.baseSha, testSha: before.testSha ?? null, parentBatchId: before.parentBatchId ?? null,
            members: before.members, requiredRuns: before.requiredRuns ?? [] } });
      }
      views.delete(payload.batchId);
      return reply;
    }
    if (['batch_reserve', 'batch_acquire', 'batch_read'].includes(payload?.action)
      && reply && typeof reply === 'object' && Array.isArray(reply.members)) {
      views.set(reply.batchId, reply);
      return reply.members.some(m => paid.has(`${m.pr}@${m.headSha}`)) ? { ...reply, priorUndetermined: true } : reply;
    }
    return reply;
  };
  return cleanups;
};

// 用例 1（修前必红）：同一成员、同一 base、两轮都以“failure 无确认步骤”结束。第一轮重跑 1 次后回队；第二轮零次重跑、
// 单成员被踢出（TRAIN_CHECK_UNDETERMINED_REPEATED），队列前进到下一个 PR。修前第二轮又重跑、又回队（无限循环）。
// 待查项（进 815 行时恢复记录可能仍是 sent/unknown）：第二轮收敛时本批恢复记录为空，第二轮不发任何恢复命令——用证据不假设。
test('块 C ① 连续两轮无结论：第一轮重跑 1 次后回队，第二轮零次重跑、TRAIN_CHECK_UNDETERMINED_REPEATED 踢出，队列前进', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [a, b] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [a, b], retryCancelled: true });
  w.drafts.add(b.pr); // b 不上车：第一、二轮都是 a 的单成员批
  const cleanups = undeterminedServer(w);
  await hostedTick(w, [], V1(w));
  const S1 = w.refs.staging;
  w.finish(S1, 'unsettled');
  await hostedTick(w, [], V1(w));
  w.finish(S1, 'unsettled'); // 重跑那次也随即被取消（12-02 #1469 形状），永远无结论
  await hostedTick(w, [], V1(w));
  assert.deepEqual(w.effects.cleanups, [['TRAIN_CHECK_UNDETERMINED', null]], '第一轮作废回队');
  assert.equal(w.effects.reruns, 1, '第一轮重跑 1 次');
  assert.deepEqual(w.queued.map(m => m.pr), [a.pr, b.pr], '成员留队');
  const recoveryRuns = w.log.filter(x => x.startsWith('required_run_recovery')).length;
  await hostedTick(w, [], V1(w));
  assert.equal(w.effects.staging.length, 2, '第二轮重新成批、推暂存');
  w.finish(w.refs.staging, 'unsettled');
  await hostedTick(w, [], V1(w));
  assert.deepEqual(w.effects.cleanups.map(([reason]) => reason),
    ['TRAIN_CHECK_UNDETERMINED', 'TRAIN_CHECK_UNDETERMINED_REPEATED'], JSON.stringify(w.effects.cleanups));
  assert.equal(w.effects.reruns, 1, '第二轮零次重跑');
  assert.deepEqual(w.effects.kicked, [a.pr], '单成员被踢出');
  assert.deepEqual(w.queued.map(m => m.pr), [b.pr], '队列前进到下一个 PR');
  assert.deepEqual(cleanups.at(-1).recovery, [], '待查项：第二轮收敛时本批没有恢复记录');
  assert.equal(w.log.filter(x => x.startsWith('required_run_recovery')).length, recoveryRuns, '待查项：第二轮不发恢复命令');
  // 状态：新原因显示为已退队、结论 failure、文案正确（块 C 文案），不冒充测试红。
  const check = w.statusOf(a.pr, a.headSha);
  assert.deepEqual([check?.status, check?.conclusion, check?.json.state], ['completed', 'failure', 'released'], JSON.stringify(check));
  assert.equal(check.json.reason, 'TRAIN_CHECK_UNDETERMINED_REPEATED');
  assert.match(check.output.title, /已退队：TRAIN_CHECK_UNDETERMINED_REPEATED/);
  assert.match(check.json.next, /连续两批检查无结论/);
});

// 用例 2（修前必红）：5 人批里 #43 确定性无结论。第一轮整批重跑 1 次后回队；第二轮起零次重跑、逐层二分，其余 4 个落地、
// #43 被踢出；总运行次数有上界（暂存 6 次、重跑 1 次）。修前每轮都重跑＋回队，二分与落地都到不了。
const FIVE = Object.freeze([41, 42, 43, 44, 45].map((pr, i) => Object.freeze({ pr, headSha: sha('head ' + pr),
  claimId: `0000000${i + 1}-2222-4333-8444-555555555555`, fence: 3, epoch: 1 })));
test('块 C ② 5 人批 1 个确定性无结论：第二轮起逐层二分、其余 4 个落地、坏的被踢，总运行次数有上界', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: FIVE, parallel: true });
  undeterminedServer(w);
  await hostedTick(w, []);
  w.finish(w.refs.staging, 'unsettled');
  await hostedTick(w, []);
  w.finish(w.refs.staging, 'unsettled');
  await hostedTick(w, []);
  assert.deepEqual(w.effects.cleanups, [['TRAIN_CHECK_UNDETERMINED', null]], JSON.stringify(w.effects));
  assert.equal(w.effects.reruns, 1, '第一轮重跑 1 次');
  const bad = s => w.stagedMembers[w.effects.staging.indexOf(s)].includes(43) ? 'unsettled' : 'green';
  await driveTicks(w, () => hostedTick(w, []), bad);
  assert.equal(w.effects.bisects, 2, JSON.stringify(w.effects));
  assert.equal(w.effects.reruns, 1, '第二轮起零次重跑');
  assert.deepEqual(w.effects.kicked, [43], JSON.stringify(w.effects.kicked));
  assert.equal(w.effects.main.length, 2, JSON.stringify(w.effects.main));
  assert.ok(w.effects.staging.length <= 6, '总运行次数有上界：' + JSON.stringify(w.effects.staging));
  assert.equal(w.openBatchCount(), 0, JSON.stringify([w.batch, w.sibling]));
});

// 用例 3（防误踢的保持绿）：第一轮无结论、第二轮绿：正常落地，没有人被踢（偶发不误判）。注：修前旧代码两轮下也如此
// （它只会在无结论那一轮回队），本例钉住“绿不触发收敛”。
test('块 C ③ 第一轮无结论、第二轮绿：正常落地，没有人被踢（偶发不误判）', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [a] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [a], retryCancelled: true });
  undeterminedServer(w);
  await hostedTick(w, []);
  w.finish(w.refs.staging, 'unsettled');
  await hostedTick(w, []);
  w.finish(w.refs.staging, 'unsettled');
  await hostedTick(w, []);
  assert.deepEqual(w.effects.cleanups, [['TRAIN_CHECK_UNDETERMINED', null]], JSON.stringify(w.effects));
  await hostedTick(w, []);
  w.finish(w.refs.staging, 'green');
  await hostedTick(w, []);
  assert.deepEqual(w.effects.cleanups.map(([reason]) => reason), ['TRAIN_CHECK_UNDETERMINED'], '第二轮绿不收敛');
  assert.deepEqual(w.effects.kicked, [], '没有人被踢');
  assert.equal(w.effects.main.length, 1, JSON.stringify(w.effects.main));
  assert.deepEqual(w.queued.map(m => m.pr), [], '已落地出队');
});

// 用例 4（修前必红）：runs_missing（运行始终没创建）超 60 分钟连续两轮：第二轮收敛（TRAIN_CHECK_UNDETERMINED_REPEATED），
// 不再回队。修前两轮都按 TRAIN_CHECK_UNDETERMINED 回队，无限循环。
test('块 C ④ runs_missing 超 60 分钟连续两轮：第二轮收敛，不再回队', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [a] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [a], runsNeverCreated: true });
  undeterminedServer(w);
  await hostedTick(w, []);
  w.batch.checksStartedAt = iso(NOW - 61 * 60_000);
  await hostedTick(w, []);
  assert.deepEqual(w.effects.cleanups, [['TRAIN_CHECK_UNDETERMINED', null]], '第一轮 60 分钟作废、回队');
  await hostedTick(w, []);
  w.batch.checksStartedAt = iso(NOW - 61 * 60_000);
  await hostedTick(w, []);
  assert.deepEqual(w.effects.cleanups.map(([reason]) => reason),
    ['TRAIN_CHECK_UNDETERMINED', 'TRAIN_CHECK_UNDETERMINED_REPEATED'], JSON.stringify(w.effects.cleanups));
  assert.deepEqual(w.effects.kicked, [a.pr], '第二轮收敛为踢出');
  assert.deepEqual(w.queued.map(m => m.pr), [], '不再回队');
  assert.equal(w.effects.reruns, 0, 'runs_missing 没有运行可重跑');
});

// 托管兜底（PLAN-train-hosted-fallback-20261205 第二节、3.2 第 2 条）：私有且没有合格节点 runner 时，一拍把 S 推到
// clued-train/staging-hosted，引用随暂存意图记在服务端（stagingIntent.stagingRef），下游各环按它读、登记；托管被拒（作业没被接走）
// 时批停放、不罚成员，只在定时拍作废重组。可见性、runner 列表、在班名单、节点登记都走一拍入口的同一份只读一次的读取（beatFacts）；
// 夹具的主机取真实节点登记里第一台在役主机（不在源码里写名字）。
// Whimwren 改名 B7-1e：列车写新名两条暂存引用。
const HOSTED_REF = 'refs/heads/whimwren-train/staging-hosted';
const STAGING_FULL_REF = 'refs/heads/whimwren-train/staging';
const fallbackProfiles = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/ci/self-hosted/node-profiles.json'), 'utf8'));
const fallbackHost = fallbackProfiles.hosts.find(each => each.state === 'active' && each.windows_runner && each.linux_runner);
const fallbackFleet = [{ name: fallbackHost.hostname.toUpperCase(), in_shift: true }];
async function fallbackRunners({ windows = true, linux = true } = {}) {
  const allocation = await import('../../../../scripts/ci/allocation.mjs');
  const labels = group => allocation.REQUIRED_RUNS_ON[group].node.map(name => ({ name }));
  return [
    ...(linux ? [{ id: 2, name: fallbackHost.linux_runner.name, status: 'online', busy: true, labels: labels('linux_docker') }] : []),
    ...(windows ? [{ id: 1, name: fallbackHost.windows_runner.name, status: 'online', busy: false, labels: labels('windows') }] : []),
  ];
}
// 一拍入口的只读读取：事件文件给可见性，假 GitHub 给 runner 列表（执行者 App 铸只读 administration 的令牌再读）。requests 记下它发的请求。
function fallbackReader(t, { visibility = 'private', runners = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? process.env.TMPDIR ?? '/tmp', 'beat-route-'));
  t.after(() => removeTestDirectory(dir));
  const event = path.join(dir, 'event.json');
  fs.writeFileSync(event, JSON.stringify({ repository: { full_name: REPO, visibility } }));
  const requests = [];
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    requests.push(`${init.method ?? 'GET'} ${u.pathname}`);
    if (u.pathname === '/app/installations/7/access_tokens') return reply({ token: 'runners-token' }, 201);
    if (u.pathname === `/repos/${REPO}/actions/runners`) return reply({ total_count: runners.length, runners });
    return reply({ message: `unexpected ${url}` }, 500);
  };
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const env = { GITHUB_EVENT_PATH: event, GITHUB_WORKSPACE: ROOT, GITHUB_TOKEN: 'run-token' };
  const facts = { env, fetchImpl, repository: REPO, repositoryId: REPOSITORY_ID, appId: EXECUTOR, key, installationId: 7, clock: () => NOW };
  const reader = typeof hostedEntry.beatFacts === 'function' ? hostedEntry.beatFacts(facts) : null;
  return { reader, requests, facts };
}
// 服务端收到的命令（按动作），不改回复。
function recordCommands(w) {
  const seen = [];
  const server = w.server;
  w.server = async payload => { seen.push(structuredClone(payload)); return server(payload); };
  return action => seen.filter(payload => payload.action === action);
}
// 托管兜底引用上本批 S 的运行：一个运行，作业由用例给（neverPickedUp 的即托管被拒）。
function hostedRunsActions(w, testSha, jobs) {
  return { ...w.flakyActions, async getJson(route) {
    const u = new URL(route, 'https://api.github.com');
    if (u.pathname === '/actions/runs' && u.searchParams.get('head_sha') === testSha && u.searchParams.get('branch') === 'whimwren-train/staging-hosted')
      return { total_count: 1, workflow_runs: [{ id: 950, head_sha: testSha, head_branch: 'whimwren-train/staging-hosted', event: 'push',
        status: 'completed', conclusion: 'failure' }] };
    if (u.pathname === '/actions/runs/950/jobs') return { total_count: jobs.length, jobs: structuredClone(jobs) };
    return w.flakyActions.getJson(route);
  } };
}
const PLACE_NEVER_PICKED = { id: 1, name: 'place', status: 'completed', conclusion: 'failure', runner_name: null, steps: [],
  labels: [{ name: 'ubuntu-slim' }] };

test('托管兜底②a 私有、只有 Linux 组合格 runner：本拍 updateRefs 推 clued-train/staging-hosted，staging_prepare 带这个 stagingRef', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { reader } = fallbackReader(t, { runners: await fallbackRunners({ windows: false }) });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fresh: true, fleet: fallbackFleet });
  const sent = recordCommands(w);
  const result = await hostedTick(w, [], { reader, full: true });
  assert.equal(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result.reason ?? null));
  assert.equal(w.refUpdates.length, 1, JSON.stringify(w.refUpdates));
  assert.deepEqual(w.refUpdates[0].map(u => u.name).sort(), ['refs/heads/whimwren-train/generation', HOSTED_REF], '推的是托管兜底引用');
  assert.equal(w.refs.staging, ABSENT_OID, 'clued-train/staging 不动');
  assert.notEqual(w.refs.stagingHosted, ABSENT_OID);
  const [prepare] = sent('staging_prepare');
  assert.equal(prepare.stagingRef, HOSTED_REF, 'staging_prepare 带 stagingRef');
  assert.equal(w.batch.stagingIntent.stagingRef, HOSTED_REF, '引用随暂存意图记在服务端');
});

test('托管兜底②b 守卫：三组合格 runner 齐，推 clued-train/staging，staging_prepare 载荷与不判落点时逐字相同', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { reader } = fallbackReader(t, { runners: await fallbackRunners() });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fresh: true, fleet: fallbackFleet });
  const sent = recordCommands(w);
  await hostedTick(w, [], { reader });
  assert.deepEqual(w.refUpdates[0].map(u => u.name).sort(), ['refs/heads/whimwren-train/generation', STAGING_FULL_REF]);
  const plain = world({ app: EXECUTOR, members: [MEMBERS[0]], fresh: true, fleet: fallbackFleet });
  const plainSent = recordCommands(plain);
  await hostedTick(plain, []);
  assert.deepEqual(sent('staging_prepare'), plainSent('staging_prepare'));
  assert.equal(sent('staging_prepare')[0].stagingRef, STAGING_FULL_REF, 'B7-1e：新名不是缺省，staging_prepare 一律带 stagingRef');
});

test('托管兜底②c 守卫：公开仓库、runner 列表为空，推 clued-train/staging，且不读 runner 列表', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { reader, requests } = fallbackReader(t, { visibility: 'public', runners: [] });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fresh: true, fleet: fallbackFleet });
  const sent = recordCommands(w);
  await hostedTick(w, [], { reader });
  assert.deepEqual(w.refUpdates[0].map(u => u.name).sort(), ['refs/heads/whimwren-train/generation', STAGING_FULL_REF]);
  assert.equal(sent('staging_prepare')[0].stagingRef, STAGING_FULL_REF, 'B7-1e：新名不是缺省，staging_prepare 一律带 stagingRef');
  assert.deepEqual(requests, [], '公开时不铸 runner 令牌、不读 runner 列表');
});

// 托管批推出后 S 上的运行被拒（place 没被接走就结束），批已等过 60 分钟（运行始终没建出必需名：runs_missing）。
async function refusedHostedBatch(t) {
  const { reader, facts } = fallbackReader(t, { runners: await fallbackRunners({ windows: false }) });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], runsNeverCreated: true, fleet: fallbackFleet });
  await hostedTick(w, [], { reader });
  assert.equal(w.batch?.state, 'waiting_checks');
  const S = w.refs.stagingHosted;
  w.batch.checksStartedAt = iso(NOW - 61 * 60_000);
  return { w, reader, facts, S, actions: hostedRunsActions(w, S, [PLACE_NEVER_PICKED]) };
}

test('托管兜底②d 托管被拒、事件 workflow_run：不作废、一拍不红，beat_report 停放 hosted_refused', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { w, reader, facts, S, actions } = await refusedHostedBatch(t);
  assert.notEqual(S, ABSENT_OID, 'S 推在托管兜底引用上');
  const result = await hostedTick(w, [], { reader, actions, event: 'workflow_run', full: true });
  assert.deepEqual(w.effects.cleanups, [], '被拒不作废、不罚成员');
  assert.equal(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result.reason ?? null));
  assert.equal(result.facts?.park, 'hosted_refused');
  const report = await hostedEntry.beatReport({ ...facts, actions, fleet: fallbackFleet, result, error: null, reader });
  assert.equal(report.park, 'hosted_refused');
  assert.equal(report.hosted_refused, true);
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr], '成员留队');
});

// 返修（PLAN-train-hosted-fallback-rework-20261205 三 B）：fresh 世界（真实落地端口、/merges 每次出新 sha），同一拍作废后同成员同 base
// 重组：服务端给 round 2（迁移 20261204235000，被作废且无落地记录的批占用的批号取 round+1），重组出的 S′ 是新 sha，推到托管兜底引用
// 上并起了运行。
test('托管兜底②d′ 托管被拒、定时拍：batch_cleanup TRAIN_HOSTED_REFUSED，不带 blockedMember，成员留队；同拍重组 round 2、S′ 推托管引用并起运行', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { reader } = fallbackReader(t, { runners: await fallbackRunners({ windows: false }) });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fresh: true, fleet: fallbackFleet });
  await hostedTick(w, [], { reader });
  assert.equal(w.batch?.state, 'waiting_checks');
  const S = w.refs.stagingHosted;
  assert.notEqual(S, ABSENT_OID, 'S 推在托管兜底引用上');
  const result = await hostedTick(w, [], { reader, actions: hostedRunsActions(w, S, [PLACE_NEVER_PICKED]), event: 'schedule', full: true });
  assert.equal(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result.reason ?? null));
  assert.deepEqual(w.effects.cleanups, [['TRAIN_HOSTED_REFUSED', null]], JSON.stringify(w.effects.cleanups));
  assert.equal(Object.hasOwn(w.cleanupPayloads[0], 'blockedMember'), false);
  assert.equal(w.batch?.round, 2, JSON.stringify(w.batch && { batchId: w.batch.batchId, round: w.batch.round }));
  assert.equal(w.hostedPushes.length, 2, JSON.stringify(w.hostedPushes));
  const S2 = w.hostedPushes[1];
  assert.notEqual(S2, S, '重组出的 S′ 是新 sha');
  assert.equal(w.refs.stagingHosted, S2);
  assert.ok((w.checks.get(S2) ?? []).length > 0, 'S′ 上起了运行');
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr], '成员留队');
  assert.deepEqual(w.effects.kicked, []);
});

// B4 批三 PR-α（双认）：observeRequiredRuns 登记运行写观测到的 workflow 路径（读回来的 run.path），不写平台常量。
// 修前红：register 写 TRAIN_STAGING_WORKFLOWS[platform]（旧常量），读回来的新路径被丢掉。
test('双认：required_run_register 写观测到的工作流路径（新路径）', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  const NEW_LINUX = '.github/workflows/whimwren-required-tests.yml';
  const NEW_WINDOWS = '.github/workflows/whimwren-required-tests-windows.yml';
  const github = { ...w.github, async readTrainRun(input) {
    const run = await w.github.readTrainRun(input);
    return { ...run, path: /windows/.test(input.workflow ?? '') ? NEW_WINDOWS : NEW_LINUX };
  } };
  await hostedTick(w, [], { github });
  const runs = w.batch.requiredRuns ?? [];
  assert.ok(runs.length >= 2, JSON.stringify(runs));
  assert.ok(runs.filter(r => r.platform === 'linux').length > 0 && runs.filter(r => r.platform === 'windows').length > 0);
  assert.ok(runs.filter(r => r.platform === 'linux').every(r => r.workflow === NEW_LINUX), JSON.stringify(runs));
  assert.ok(runs.filter(r => r.platform === 'windows').every(r => r.workflow === NEW_WINDOWS), JSON.stringify(runs));
});

test('托管兜底②e 托管批的运行跑完、没被拒：按 branch=clued-train/staging-hosted 查运行，登记的 ref 是 staging-hosted，S 绿后落地', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { reader } = fallbackReader(t, { runners: await fallbackRunners({ windows: false }) });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fleet: fallbackFleet });
  const sent = recordCommands(w);
  const branches = [];
  const github = { ...w.github, async readTrainStagingRun(input) { branches.push(input.branch ?? null); return w.github.readTrainStagingRun(input); } };
  await hostedTick(w, [], { reader, github });
  const S = w.refs.stagingHosted;
  assert.notEqual(S, ABSENT_OID, 'S 推在托管兜底引用上');
  w.finish(S, 'green');
  await hostedTick(w, [], { reader, github, event: 'workflow_run' });
  assert.ok(branches.length > 0 && branches.every(branch => branch === 'whimwren-train/staging-hosted'), JSON.stringify(branches));
  const registered = sent('required_run_register').map(payload => payload.run.ref);
  assert.ok(registered.length >= 2, JSON.stringify(registered));
  assert.ok(registered.every(ref => ref === HOSTED_REF), JSON.stringify(registered));
  assert.equal(w.refs.main, S, '绿后落地');
});

// 91800d9f（PLAN-train-node-offline-park-20261205 第二节、3.2 第 2 条）：私有仓库，S 已推到 clued-train/staging（节点），之后节点全部
// 掉线：S 上的作业排在节点标签上没人接。同一个 hostedRefused 端口判“本批落点上的作业没有机器接”——定时拍 TRAIN_HOSTED_REFUSED
// 作废、成员留队、不记无结论，撤掉旧 S 上排着的运行，同拍重组时重新判落点；不是定时拍停放（park = node_runners_missing）。
// 公共夹具：第一拍三组合格 runner 齐（推 staging，批不带 stagingRef），之后 runner 全部 offline、在班名单不变。
const nodeLabels = async group => (await import('../../../../scripts/ci/allocation.mjs')).REQUIRED_RUNS_ON[group].node.map(name => ({ name }));
const offlineRunners = async (options) => (await fallbackRunners(options)).map(runner => ({ ...runner, status: 'offline', busy: false }));
// S 在 clued-train/staging 上的推送运行（id 960），作业由用例给；记下列 runs 的请求与 POST（撤运行）及其发生时已有几次 cleanup。
function stagingRunsActions(w, testSha, jobs) {
  const listed = [], posts = [];
  return { listed, posts, actions: { ...w.flakyActions, async getJson(route) {
    const u = new URL(route, 'https://api.github.com');
    if (u.pathname === '/actions/runs' && u.searchParams.has('head_sha')) {
      listed.push(route);
      if (u.searchParams.get('head_sha') === testSha && u.searchParams.get('branch') === 'whimwren-train/staging')
        return { total_count: 1, workflow_runs: [{ id: 960, head_sha: testSha, head_branch: 'whimwren-train/staging', event: 'push',
          status: 'queued', conclusion: null }] };
      return { total_count: 0, workflow_runs: [] };
    }
    if (u.pathname === '/actions/runs/960/jobs') return { total_count: jobs.length, jobs: structuredClone(jobs) };
    return w.flakyActions.getJson(route);
  }, async post(route) {
    if (/^\/actions\/runs\/[0-9]+\/cancel$/.test(route)) { posts.push({ route, cleanupsBefore: w.effects.cleanups.length }); return {}; }
    return w.flakyActions.post(route);
  } } };
}
const placeQueuedOn = async group => ({ id: 61, name: 'place', status: 'queued', conclusion: null, runner_name: null, steps: [],
  labels: await nodeLabels(group) });
// 第一拍：三组齐、推 staging；返回 S。
async function stagedOnNodes(t, w) {
  const { reader } = fallbackReader(t, { runners: await fallbackRunners() });
  await hostedTick(w, [], { reader });
  assert.equal(w.batch?.state, 'waiting_checks');
  assert.equal(w.batch.stagingIntent?.stagingRef, STAGING_FULL_REF, 'B7-1e：批带新名 stagingRef（推的是 staging）');
  assert.notEqual(w.refs.staging, ABSENT_OID);
  return w.refs.staging;
}

// 返修（PLAN-train-hosted-fallback-rework-20261205 三 C）：fresh 世界（真实落地端口、/merges 每次出新 sha）；同拍重组 round 2，S′ 推在
// staging-hosted 上并起了运行。
test('节点掉线②a 定时拍：S 的 place 排在节点标签上、runner 全掉线 → TRAIN_HOSTED_REFUSED（不带 blockedMember），之后撤旧运行；重组 round 2、S′ 推托管引用', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fresh: true, fleet: fallbackFleet });
  const S = await stagedOnNodes(t, w);
  const { reader } = fallbackReader(t, { runners: await offlineRunners() });
  const { actions, posts } = stagingRunsActions(w, S, [await placeQueuedOn('linux')]);
  const result = await hostedTick(w, [], { reader, actions, event: 'schedule', full: true });
  assert.equal(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result.reason ?? null));
  assert.deepEqual(w.effects.cleanups[0], ['TRAIN_HOSTED_REFUSED', null], JSON.stringify(w.effects.cleanups));
  assert.equal(Object.hasOwn(w.cleanupPayloads[0], 'blockedMember'), false);
  assert.deepEqual(posts.map(p => p.route), ['/actions/runs/960/cancel'], '撤掉旧 S 上排着的运行');
  assert.ok(posts[0].cleanupsBefore >= 1, '先作废、后撤运行');
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr], '成员留队');
  assert.deepEqual(w.effects.kicked, []);
  // 同拍重组时重新判落点：节点没就绪 → 推 staging-hosted。
  assert.equal(w.batch?.round, 2, JSON.stringify(w.batch && { batchId: w.batch.batchId, round: w.batch.round }));
  assert.equal(w.hostedPushes.length, 1, JSON.stringify(w.hostedPushes));
  const S2 = w.hostedPushes[0];
  assert.notEqual(S2, S, '重组出的 S′ 是新 sha');
  assert.equal(w.refs.stagingHosted, S2, '重组后的 S′ 推在托管兜底引用上');
  assert.equal(w.refs.staging, S, 'clued-train/staging 不动');
  assert.ok((w.checks.get(S2) ?? []).length > 0, 'S′ 上起了运行');
});

// 返修（PLAN-train-hosted-fallback-rework-20261205 三 D）：节点回来。第 2 拍节点全掉线，S 作废、S′ 推 staging-hosted；第 3 拍 S′ 的作业
// 没被接走就结束（托管被拒），runner 全部在线 → 作废，重组时落点改回 staging：S″ 是新 sha（现场合并提交带时间戳），推到 staging 并起
// 运行，不是只推进代次（那样旧 S 的运行早已撤掉，批会等 60 分钟按无结论作废、罚 PR）。
test('节点掉线②i 节点回来：S′ 在托管引用上被拒、runner 全部在线 → 作废，S″ 推回 clued-train/staging 并起运行，不按无结论作废', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fresh: true, fleet: fallbackFleet });
  const S = await stagedOnNodes(t, w);
  const offline = fallbackReader(t, { runners: await offlineRunners() });
  const beat2 = await hostedTick(w, [], { reader: offline.reader, actions: stagingRunsActions(w, S, [await placeQueuedOn('linux')]).actions,
    event: 'schedule', full: true });
  assert.equal(hostedEntry.hostedTickFailure(beat2), null, JSON.stringify(beat2.reason ?? null));
  assert.equal(w.hostedPushes.length, 1, JSON.stringify(w.hostedPushes));
  const S2 = w.hostedPushes[0];
  assert.equal(w.batch?.stagingIntent?.stagingRef, HOSTED_REF);
  const online = fallbackReader(t, { runners: await fallbackRunners() });
  const result = await hostedTick(w, [], { reader: online.reader, actions: hostedRunsActions(w, S2, [PLACE_NEVER_PICKED]),
    event: 'schedule', full: true });
  assert.equal(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result.reason ?? null));
  assert.deepEqual(w.effects.cleanups, [['TRAIN_HOSTED_REFUSED', null], ['TRAIN_HOSTED_REFUSED', null]], JSON.stringify(w.effects.cleanups));
  assert.ok(w.effects.cleanups.every(([reason]) => !reason.startsWith('TRAIN_CHECK_UNDETERMINED')), '不按无结论作废');
  assert.equal(w.batch?.round, 3, JSON.stringify(w.batch && { batchId: w.batch.batchId, round: w.batch.round }));
  assert.ok(w.refUpdates.at(-1).map(u => u.name).includes(STAGING_FULL_REF), JSON.stringify(w.refUpdates.at(-1)));
  const S3 = w.refs.staging;
  assert.notEqual(S3, S, 'S″ 是新 sha，不是旧 S');
  assert.notEqual(S3, S2);
  assert.equal(w.effects.staging.at(-1), S3, 'S″ 推在 clued-train/staging 上');
  assert.ok((w.checks.get(S3) ?? []).length > 0, 'S″ 上起了运行');
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr], '成员留队');
  assert.deepEqual(w.effects.kicked, []);
});

test('节点掉线②b 非定时拍（workflow_run）：不作废、一拍不红，beat_report 停放 node_runners_missing', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fleet: fallbackFleet });
  const S = await stagedOnNodes(t, w);
  const { reader, facts } = fallbackReader(t, { runners: await offlineRunners() });
  const { actions, posts } = stagingRunsActions(w, S, [await placeQueuedOn('linux')]);
  const result = await hostedTick(w, [], { reader, actions, event: 'workflow_run', full: true });
  assert.deepEqual(w.effects.cleanups, [], '停放不作废');
  assert.deepEqual(posts, [], '停放不撤运行');
  assert.equal(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result.reason ?? null));
  assert.equal(result.facts?.park, 'node_runners_missing');
  const report = await hostedEntry.beatReport({ ...facts, actions, fleet: fallbackFleet, result, error: null, reader });
  assert.equal(report.park, 'node_runners_missing');
  assert.equal(report.hosted_refused, false, 'hosted_refused 只报本批的托管兜底被拒');
});

test('节点掉线②c 批视图 priorUndetermined 为真：仍发 TRAIN_HOSTED_REFUSED，不发 …_REPEATED、不二分', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [...MEMBERS], fleet: fallbackFleet });
  const S = await stagedOnNodes(t, w);
  w.batch.priorUndetermined = true;
  const { reader } = fallbackReader(t, { runners: await offlineRunners() });
  const { actions } = stagingRunsActions(w, S, [await placeQueuedOn('linux')]);
  await hostedTick(w, [], { reader, actions, event: 'schedule' });
  assert.deepEqual(w.effects.cleanups[0], ['TRAIN_HOSTED_REFUSED', null], JSON.stringify(w.effects.cleanups));
  assert.ok(!w.effects.cleanups.some(([reason]) => reason === 'TRAIN_CHECK_UNDETERMINED_REPEATED'), JSON.stringify(w.effects.cleanups));
  assert.equal(w.effects.bisects, 0, '不二分');
  assert.deepEqual(w.effects.kicked, []);
});

test('节点掉线②d place 没被接走就结束（failure、无 runner、无步骤）、已过 60 分钟：定时拍发 TRAIN_HOSTED_REFUSED，不发 TRAIN_CHECK_UNDETERMINED', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], runsNeverCreated: true, fleet: fallbackFleet });
  const S = await stagedOnNodes(t, w);
  w.batch.checksStartedAt = iso(NOW - 61 * 60_000);
  const { reader } = fallbackReader(t, { runners: await offlineRunners() });
  const ended = { ...await placeQueuedOn('linux'), status: 'completed', conclusion: 'failure' };
  const { actions } = stagingRunsActions(w, S, [ended]);
  await hostedTick(w, [], { reader, actions, event: 'schedule' });
  assert.deepEqual(w.effects.cleanups[0], ['TRAIN_HOSTED_REFUSED', null], JSON.stringify(w.effects.cleanups));
  assert.ok(!w.effects.cleanups.some(([reason]) => reason === 'TRAIN_CHECK_UNDETERMINED'), '不给成员记无结论');
});

test('节点掉线②e 有未结的重跑恢复记录（sent），重跑那次的作业排在节点标签上：定时拍发 TRAIN_HOSTED_REFUSED', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], retryQueued: true, fleet: fallbackFleet });
  const S = await stagedOnNodes(t, w);
  w.finish(S, 'unsettled');
  const { reader: online } = fallbackReader(t, { runners: await fallbackRunners() });
  await hostedTick(w, [], { reader: online });
  assert.equal(w.effects.reruns, 1, '先按设计重跑一次');
  assert.ok(w.batch.requiredRunRecovery?.some(r => r.state === 'sent'), JSON.stringify(w.batch.requiredRunRecovery));
  const { reader } = fallbackReader(t, { runners: await offlineRunners() });
  const { actions } = stagingRunsActions(w, S, [{ ...await placeQueuedOn('linux'), name: 'ci-suites-shard-1' }]);
  await hostedTick(w, [], { reader, actions, event: 'schedule' });
  assert.deepEqual(w.effects.cleanups[0], ['TRAIN_HOSTED_REFUSED', null], JSON.stringify(w.effects.cleanups));
});

test('节点掉线②f 守卫：对应组有在线（忙）的合格 runner → 不作废、不停放', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fleet: fallbackFleet });
  const S = await stagedOnNodes(t, w);
  const busy = (await fallbackRunners()).map(runner => ({ ...runner, busy: true }));
  const { reader } = fallbackReader(t, { runners: busy });
  const { actions, posts } = stagingRunsActions(w, S, [await placeQueuedOn('linux')]);
  const result = await hostedTick(w, [], { reader, actions, event: 'schedule', full: true });
  assert.deepEqual(w.effects.cleanups, []);
  assert.deepEqual(posts, []);
  assert.equal(result.facts?.park ?? null, null);
});

test('节点掉线②g 守卫：有终结红证据，同时另一组作业没人接 → 仍按红踢出（TRAIN_LANDING_CHECK_FAILED）', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fleet: fallbackFleet });
  const S = await stagedOnNodes(t, w);
  w.finish(S, 'red');
  const { reader } = fallbackReader(t, { runners: await offlineRunners() });
  const { actions } = stagingRunsActions(w, S, [await placeQueuedOn('windows')]);
  await hostedTick(w, [], { reader, actions, event: 'schedule' });
  assert.deepEqual(w.effects.cleanups.map(([reason]) => reason), ['TRAIN_LANDING_CHECK_FAILED'], JSON.stringify(w.effects.cleanups));
});

test('节点掉线②h 守卫：公开仓库、同样的排队作业 → 不读 runs 列表、不读 runner，命令序列与不判时逐字相同', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const run = async reader => {
    const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fleet: fallbackFleet });
    const sent = [];
    const server = w.server;
    w.server = async payload => { sent.push(structuredClone(payload)); return server(payload); };
    await hostedTick(w, []);
    const { actions, listed, posts } = stagingRunsActions(w, w.refs.staging, [await placeQueuedOn('linux')]);
    await hostedTick(w, [], { ...(reader ? { reader } : {}), actions, event: 'schedule' });
    return { sent, listed, posts, cleanups: w.effects.cleanups, payloads: w.cleanupPayloads };
  };
  const { reader, requests } = fallbackReader(t, { visibility: 'public', runners: [] });
  const judged = await run(reader);
  const plain = await run(null);
  assert.deepEqual(judged.listed, [], '公开时不读 runs 列表');
  assert.deepEqual(requests, [], '公开时不铸 runner 令牌、不读 runner 列表');
  assert.deepEqual(judged.posts, []);
  assert.deepEqual(judged.sent, plain.sent);
  assert.deepEqual(judged.cleanups, plain.cleanups);
  assert.deepEqual(judged.payloads, plain.payloads);
});

// 返修（PLAN-train-hosted-fallback-rework-20261205 二、1，三 E、F）：现场每次重组 S 都是新 sha（GitHub 合并提交带时间戳），fresh 世界的
// /merges 也一样。托管兜底引用上任何 S 的运行都被拒（作业没被接走就结束）时，一拍最多作废重组一次，之后停放到下一个定时拍；
// TRAIN_HOSTED_REFUSED 的作废被服务端拒（如迁移还没跑完）时这一拍判红，不撤运行。
function anyHostedRefusedActions(w) {
  const posts = [];
  return { posts, actions: { ...w.flakyActions, async getJson(route) {
    const u = new URL(route, 'https://api.github.com');
    const head = u.searchParams.get('head_sha');
    if (u.pathname === '/actions/runs' && head && u.searchParams.get('branch') === 'whimwren-train/staging-hosted')
      return { total_count: 1, workflow_runs: [{ id: 950, head_sha: head, head_branch: 'whimwren-train/staging-hosted', event: 'push',
        status: 'completed', conclusion: 'failure' }] };
    if (u.pathname === '/actions/runs/950/jobs') return { total_count: 1, jobs: [structuredClone(PLACE_NEVER_PICKED)] };
    return w.flakyActions.getJson(route);
  }, async post(route) {
    if (/^\/actions\/runs\/[0-9]+\/cancel$/.test(route)) { posts.push(route); return {}; }
    return w.flakyActions.post(route);
  } } };
}

test('托管兜底②f 定时拍、托管引用上任何 S 都被拒：一拍只作废重组一次，之后停放 hosted_refused、一拍不红', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { reader } = fallbackReader(t, { runners: await fallbackRunners({ windows: false }) });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]], fresh: true, runsNeverCreated: true, fleet: fallbackFleet });
  await hostedTick(w, [], { reader });
  const S = w.refs.stagingHosted;
  assert.notEqual(S, ABSENT_OID, 'S 推在托管兜底引用上');
  assert.equal(w.batch?.state, 'waiting_checks');
  const { actions } = anyHostedRefusedActions(w);
  const result = await hostedTick(w, [], { reader, actions, event: 'schedule', full: true });
  assert.deepEqual(w.effects.cleanups.map(([reason]) => reason), ['TRAIN_HOSTED_REFUSED'], JSON.stringify(w.effects.cleanups));
  assert.notEqual(w.refs.stagingHosted, S, '重组出的 S′ 是新 sha，推在托管兜底引用上');
  assert.equal(result.facts?.park, 'hosted_refused');
  assert.equal(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result.reason ?? null));
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr], '成员留队');
});

test('托管兜底②g 定时拍、TRAIN_HOSTED_REFUSED 的作废被服务端拒：一拍判红 TRAIN_CLEANUP_REJECTED:ci_effect_unknown，不撤运行', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { w, reader } = await refusedHostedBatch(t);
  const server = w.server;
  w.server = async payload => payload.action === 'batch_cleanup' && payload.reason === 'TRAIN_HOSTED_REFUSED'
    ? { status: 'rejected', error_code: 'ci_effect_unknown', reason: 'ci_effect_unknown' } : server(payload);
  const { actions, posts } = anyHostedRefusedActions(w);
  const result = await hostedTick(w, [], { reader, actions, event: 'schedule', full: true });
  assert.match(String(result.reason ?? ''), /^TRAIN_CLEANUP_REJECTED:ci_effect_unknown/, JSON.stringify(result.reason ?? null));
  assert.notEqual(hostedEntry.hostedTickFailure(result), null);
  assert.deepEqual(posts, [], '作废被拒不撤运行');
  assert.deepEqual(w.queued.map(m => m.pr), [MEMBERS[0].pr], '成员留队');
});

// 任务 677be0ed（PLAN-train-batch-round-20261204 §3）：同组成员第二次成批撞批号（服务端拒 ci_head_lease_completed）后列车不收敛。
// 测试世界的服务端照真服务端改后的规则给批号加成批序号 round（train-world.mjs 的 make：批号已被先前的批占用即 round+1）。
// priorServer：成员一开始就带“无结论”一笔（批视图 priorUndetermined 为真，等于此前它单独成批已无结论作废过一次——现场 #1517），
// refuse 给出要拒的命令与拒绝码，回复照服务端 ci_train_reject_v2 的形状，世界里的批不动。
const priorServer = (w, prs, refuse = {}) => {
  const server = w.server;
  w.server = async payload => {
    if (Object.hasOwn(refuse, payload?.action)) { w.log.push(payload.action); return { status: 'rejected', error_code: refuse[payload.action] }; }
    const reply = await server(payload);
    return ['batch_reserve', 'batch_acquire', 'batch_read'].includes(payload?.action) && Array.isArray(reply?.members)
      && reply.members.some(m => prs.includes(m.pr)) ? { ...reply, priorUndetermined: true } : reply;
  };
};

// C2＋C5（修前红：无结论二分被拒按“已处理”返回，不设原因，拍判绿，状态检查只显示 TRAIN_VERDICT_PENDING）。
test('C2 两成员批第二次无结论、batch_bisect 被拒 ci_head_lease_completed：拍判红 TRAIN_BISECT_REJECTED，状态检查显示该码', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [a, b] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [a, b], parallel: true });
  priorServer(w, [a.pr], { batch_bisect: 'ci_head_lease_completed' });
  await hostedTick(w, [], V1(w));
  assert.deepEqual(w.effects.batches, [[a.pr, b.pr]]);
  w.finish(w.refs.staging, 'unsettled');
  const result = await hostedTick(w, [], { ...V1(w), full: true });
  assert.ok(w.log.includes('batch_bisect'), JSON.stringify(w.log));
  assert.equal(result.reason, 'TRAIN_BISECT_REJECTED:ci_head_lease_completed', JSON.stringify(result));
  assert.equal(hostedEntry.hostedTickFailure(result), 'TRAIN_BISECT_REJECTED:ci_head_lease_completed');
  const check = w.statusOf(a.pr, a.headSha);
  assert.deepEqual([check?.json.state, check?.json.reason], ['unjudged', 'TRAIN_BISECT_REJECTED:ci_head_lease_completed'], JSON.stringify(check?.json));
  assert.match(check.output.title, /TRAIN_BISECT_REJECTED:ci_head_lease_completed/);
});

// 方案 2 其余三处（修前红，同 C2：被拒按已处理返回、拍判绿）：单成员第二次无结论踢出被拒；终结红的二分被拒；终结红的单成员踢出被拒。
for (const [name, prs, verdict, prior, refuse, reason] of [
  ['单成员第二次无结论 TRAIN_CHECK_UNDETERMINED_REPEATED 被拒', [MEMBERS[0]], 'unsettled', true, { batch_cleanup: 'ci_work_lease_stale' },
    'TRAIN_CLEANUP_REJECTED:ci_work_lease_stale'],
  ['两成员终结红 batch_bisect 被拒', MEMBERS, 'red', false, { batch_bisect: 'ci_effect_unknown' }, 'TRAIN_BISECT_REJECTED:ci_effect_unknown'],
  ['单成员终结红 TRAIN_LANDING_CHECK_FAILED 被拒', [MEMBERS[0]], 'red', false, { batch_cleanup: 'ci_work_lease_stale' },
    'TRAIN_CLEANUP_REJECTED:ci_work_lease_stale'],
]) {
  test(`C2′ ${name}：拍判红 ${reason}`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const w = world({ app: EXECUTOR, members: prs, parallel: true });
    priorServer(w, prior ? prs.map(m => m.pr) : [], refuse);
    await hostedTick(w, []);
    w.finish(w.refs.staging, verdict);
    const result = await hostedTick(w, [], { full: true });
    assert.equal(result.reason, reason, JSON.stringify(result));
    assert.equal(hostedEntry.hostedTickFailure(result), reason);
    assert.deepEqual([w.effects.kicked, w.effects.main], [[], []]);
  });
}

// C4（修前红：组批回复是第 2 轮的批号，422 行按无 round 的批号核对对不上，静默等待，永远不推暂存）。
test('C4 单成员无结论作废后同一 base 再组：回复 round=2、批号不同于第一轮，被接受并推暂存', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [a, b] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [a, b], retryCancelled: true });
  w.drafts.add(b.pr);
  const server = w.server, reserved = [];
  w.server = async payload => { const reply = await server(payload); if (payload?.action === 'batch_reserve') reserved.push(reply); return reply; };
  await hostedTick(w, []);
  w.finish(w.refs.staging, 'unsettled');
  await hostedTick(w, []);
  w.finish(w.refs.staging, 'unsettled');
  await hostedTick(w, []);
  assert.deepEqual(w.effects.cleanups, [['TRAIN_CHECK_UNDETERMINED', null]], JSON.stringify(w.effects));
  const second = await hostedTick(w, [], { full: true });
  assert.deepEqual(reserved.map(r => r.round), [1, 2], JSON.stringify(reserved));
  assert.equal(reserved[1].baseSha, reserved[0].baseSha, '同一 base');
  assert.notEqual(reserved[1].batchId, reserved[0].batchId);
  assert.equal(w.effects.staging.length, 2, '第二轮被接受、推暂存');
  assert.equal(hostedEntry.hostedTickFailure(second), null, JSON.stringify(second));
});

// 现场端到端（S=67026f439497 的形状，修前红）：[A] 单独成批无结论作废一次；[A,B] 同一 base 成批、又无结论 → 无结论二分，前半 [A]
// 与第一轮 [A] 同批号，服务端给 round 2；前半再无结论 → A 被踢出（TRAIN_CHECK_UNDETERMINED_REPEATED），后半 [B] 绿 → 落地。
// 修前：二分回复的前半 round=2 被 parallelBisectResult 当成对不上（真服务端修前则直接拒），列车原地打转，A 不出队、B 不落地。
test('现场 [A] 无结论作废后 [A,B] 同 base 再无结论：二分前半 round 2，A 被踢、B 落地，没有一拍判红', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [a, b] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [a, b], retryCancelled: true, parallel: true });
  w.drafts.add(b.pr);
  undeterminedServer(w);
  const server = w.server, splits = [];
  w.server = async payload => { const reply = await server(payload); if (payload?.action === 'batch_bisect') splits.push(reply); return reply; };
  const results = [];
  const tick = async () => { const r = await hostedTick(w, [], { full: true }); results.push(hostedEntry.hostedTickFailure(r)); return r; };
  await tick();
  w.finish(w.refs.staging, 'unsettled');
  await tick();
  w.finish(w.refs.staging, 'unsettled');
  // 这一拍作废第一轮后当拍重组：B 此时已可入批，第二轮是 [A,B]@同一 base。
  w.drafts.delete(b.pr);
  await tick();
  assert.deepEqual(w.effects.cleanups, [['TRAIN_CHECK_UNDETERMINED', null]], JSON.stringify(w.effects));
  const verdict = s => w.stagedMembers[w.effects.staging.indexOf(s)].includes(a.pr) ? 'unsettled' : 'green';
  await driveTicks(w, tick, verdict, 8);
  assert.deepEqual(splits.map(s => [s.members?.map(m => m.pr), s.round, s.sibling?.members?.map(m => m.pr), s.sibling?.round]),
    [[[a.pr], 2, [b.pr], 1]], JSON.stringify(splits));
  assert.deepEqual(w.effects.kicked, [a.pr], JSON.stringify(w.effects.kicked));
  assert.equal(w.effects.main.length, 1, JSON.stringify(w.effects.main));
  assert.deepEqual(w.queued.map(m => m.pr), [], '都已出队');
  assert.equal(w.openBatchCount(), 0);
  assert.deepEqual(results.filter(Boolean), [], JSON.stringify(results));
});
