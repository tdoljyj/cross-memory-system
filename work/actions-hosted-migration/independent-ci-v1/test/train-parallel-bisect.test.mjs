// 己″ 批级重试＋并行二分（PLAN-cicd-endstate-v3-20261130 §2.2）的 K/ 纯单元用例：拆半与二分回执校验（①）、
// 重跑登记的次序（②）、S 是本批登记的提交而非暂存引用当前尖端（⑤）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { digest } from '../src/proof.mjs';
import { trainBatchKey } from '../src/merge-train-v2-contract.mjs';
import { parallelBisectMembers, parallelBisectResult, requiredRunForRetry, recoverRequiredRun,
  sharedBatchEffects } from '../src/independent-control-checks-v2/train-maintenance.mjs';

const sha = text => createHash('sha1').update(text).digest('hex');
const SCOPE = { tenantId: '00000000-0000-4000-8000-0000000000a1', projectId: '00000000-0000-4000-8000-0000000000a2',
  repositoryId: 1, targetBranch: 'main' };
const SOURCE = 'c'.repeat(64), POLICY = 'policy-1';
const member = (pr, headSha) => ({ pr, headSha, claimId: `0000000${pr % 10}-2222-4333-8444-555555555555`, fence: 3, epoch: 1 });
const members = [1, 2, 3, 4].map(pr => member(pr, sha(`head ${pr}`)));
const batchKey = (baseSha, ms) => trainBatchKey({ ...SCOPE, baseSha, members: ms, sourceSha256: SOURCE, policyVersion: POLICY });
const baseSha = sha('main T');

test('己″ ①：成员按序拆前后两半；并行二分的服务端回执两个子批都要是本批拆出的那两半', () => {
  assert.deepEqual(parallelBisectMembers(members).prefix.map(m => m.pr), [1, 2]);
  assert.deepEqual(parallelBisectMembers(members).suffix.map(m => m.pr), [3, 4]);
  assert.deepEqual(parallelBisectMembers(members.slice(0, 3)).suffix.map(m => m.pr), [3], '奇数个：前半多一个');

  const batch = { batchId: batchKey(baseSha, members), baseSha, members, sourceSha256: SOURCE, policyVersion: POLICY };
  const prefix = { batchId: batchKey(baseSha, members.slice(0, 2)), baseSha, members: members.slice(0, 2),
    parentBatchId: batch.batchId, state: 'forming' };
  const sibling = { batchId: batchKey(baseSha, members.slice(2)), baseSha, members: members.slice(2),
    parentBatchId: batch.batchId, state: 'forming' };
  const split = { ...prefix, sibling };
  assert.deepEqual(parallelBisectResult({ split, members, baseSha, batch, batchKey }).prefix.members.map(m => m.pr), [1, 2]);
  assert.deepEqual(parallelBisectResult({ split, members, baseSha, batch, batchKey }).suffix.members.map(m => m.pr), [3, 4]);

  // 第二半推上去后第一半的结果仍被认（⑤ 的同一性质）：回执只要求两个子批是本批登记的提交，不要求任何“当前尖端”。
  const wrongSibling = { ...sibling, batchId: batchKey(baseSha, [member(9, sha('x9'))]) };
  assert.equal(parallelBisectResult({ split: { ...prefix, sibling: wrongSibling }, members, baseSha, batch, batchKey }), null);
});

test('己″ ②：只有仍在第一次尝试、还没有恢复行的红运行才重跑；重跑后按 rerun→reserve→send 登记', async () => {
  const terminal = { runId: 811, attempt: 1, checkName: 'ci-suites', platform: 'linux' };
  const runs = [{ runId: 811, attempt: 1, checkName: 'ci-suites', platform: 'linux', testSha: sha('S'), policyVersion: POLICY }];
  assert.deepEqual(requiredRunForRetry({ requiredRuns: runs, requiredRunRecovery: [], terminal }).runId, 811);
  assert.equal(requiredRunForRetry({ requiredRuns: runs, requiredRunRecovery: [{ runId: 811, attempt: 2 }], terminal }), null,
    '已有恢复行就不再重跑');
  assert.equal(requiredRunForRetry({ requiredRuns: [{ ...runs[0], attempt: 2 }], requiredRunRecovery: [], terminal: { ...terminal, attempt: 2 } }), null,
    '第二次尝试仍红直接二分，不再重跑');

  // 现行契约：先确认第一次尝试已结束，重跑后读第二次尝试的触发者，再按 reserve→send 登记（崩在中间由下一拍的未确认分支补齐）。
  const order = [];
  const handle = { batchId: 'a'.repeat(64), generation: 1 };
  const batch = { testSha: sha('S') };
  let rerun = false;
  const github = {
    async readTrainRun({ runId, attempt, testSha }) {
      order.push(`read:${runId}:${attempt}`);
      assert.equal(testSha, batch.testSha);
      return rerun ? { runAttempt: 2, status: 'queued', triggeringActorId: 5164952 }
        : { runAttempt: 1, status: 'completed', triggeringActorId: 1 };
    },
    async rerunTrainRun({ runId }) { order.push(`rerun:${runId}`); rerun = true; },
  };
  const command = async (action, payload) => { order.push(`${action}:${payload.runId}:${payload.attempt}:${payload.actorId}`); return { status: 'committed' }; };
  await recoverRequiredRun({ command, github, handle, batch, run: runs[0] });
  assert.deepEqual(order, [
    'read:811:1',
    'rerun:811',
    'read:811:2',
    'required_run_recovery_reserve:811:2:5164952',
    'required_run_recovery_send:811:2:5164952',
  ]);
});

test('己″ ⑤：S 是本批登记的提交——暂存引用已被第二半顶掉后，第一半的检查结果仍被读', async () => {
  const S = sha('prefix S'), T = baseSha, OTHER = sha('suffix S'), G = sha('prefix marker'), OTHER_G = sha('suffix marker');
  const batch = { batchId: batchKey(T, members.slice(0, 2)), baseSha: T, testSha: S, treeSha: sha('tree'), steps: [],
    policyVersion: POLICY, checksPolicyVersion: POLICY, requiredRuns: [], requiredRunRecovery: [],
    stagingObservation: { generationRefOid: G } };
  const effects = sharedBatchEffects({
    flat: { async atomicLandingQualified() { return true; } },
    landing: { async readTrainRefs() { return { mainSha: T, stagingSha: OTHER, generationRefOid: OTHER_G }; } },
    github: {
      async readBranchRules() { return { complete: true, rules: [{ type: 'required_status_checks', parameters: {
        strict_required_status_checks_policy: true,
        required_status_checks: [{ context: 'ext', integration_id: 999 }] } }] }; },
      async readChecks() { return { complete: true, checks: [{ id: 1, name: 'ext', head_sha: S, app: { id: 999 },
        status: 'completed', conclusion: 'success', completed_at: '2026-11-30T03:00:00.000Z' }] }; },
    },
  });
  assert.equal((await effects.inspectBatch(batch)).state, 'ready', 'staging 尖端是第二半，第一半仍应读自己的 S 的检查');
});

// 任务 677be0ed（PLAN-train-batch-round-20261204 §3 方案 1）：批号加成批序号 round。服务端只在 round>1 时把它接在批号输入末尾
// （ci_train_batch_key_v2），现有批号不变。这里用服务端公式本身作对照：digest(['whimwren.merge-train/2','batch',…,source,policy,round])。
const FIXED = { tenantId: '00000000-0000-4000-8000-0000000000a1', projectId: '00000000-0000-4000-8000-0000000000a2', repositoryId: 1,
  targetBranch: 'main', baseSha: 'a'.repeat(40),
  members: [{ pr: 7, headSha: 'b'.repeat(40), claimId: '00000007-2222-4333-8444-555555555555', fence: 3, epoch: 1 }],
  sourceSha256: 'c'.repeat(64), policyVersion: 'policy-1' };
// 旧公式（无 round）算出的固定批号；apps/whimwren-cloud/tests/train-parallel-bisect-db.test.mjs 的 S4 用同一组输入对照服务端。
const FIXED_BATCH_DIGEST = '02ce3bb21343c017ce1f0925f67cb0be0c99c8207fd43d89708f65c79a58077f';
const serverKey = ({ tenantId, projectId, repositoryId, targetBranch, baseSha, members: ms, sourceSha256, policyVersion }, round) =>
  digest(['whimwren.merge-train/2', 'batch', tenantId, projectId, repositoryId, targetBranch, baseSha,
    ms.map(({ pr, headSha, claimId, fence, epoch }) => [pr, headSha, claimId, fence, epoch]), sourceSha256, policyVersion,
    ...(round > 1 ? [round] : [])]);

// C1（修前红：trainBatchKey 不认 round，round=2 与旧批号相同）。
test('C1 trainBatchKey：无 round 与 round=1 等于固定旧批号；round=2 等于服务端公式且不同于旧批号；round 非正整数拒绝', () => {
  assert.equal(serverKey(FIXED, 1), FIXED_BATCH_DIGEST, '对照公式本身与旧批号一致');
  assert.equal(trainBatchKey(FIXED), FIXED_BATCH_DIGEST);
  assert.equal(trainBatchKey({ ...FIXED, round: 1 }), FIXED_BATCH_DIGEST);
  assert.equal(trainBatchKey({ ...FIXED, round: null }), FIXED_BATCH_DIGEST, '视图没有 round（旧服务端）按 1');
  assert.equal(trainBatchKey({ ...FIXED, round: 2 }), serverKey(FIXED, 2));
  assert.notEqual(trainBatchKey({ ...FIXED, round: 2 }), FIXED_BATCH_DIGEST);
  assert.notEqual(trainBatchKey({ ...FIXED, round: 3 }), trainBatchKey({ ...FIXED, round: 2 }));
  for (const round of [0, -1, 1.5, '2']) assert.throws(() => trainBatchKey({ ...FIXED, round }), TypeError, String(round));
});

// C3（修前红：parallelBisectResult 用父批核对两半，前半 round=2 的回执被当成对不上，静默返回 null）。
test('C3 并行二分回执：前半 round=2、后半 round=1 被接受；各半按自己的 round 核对，不借父批的', () => {
  const roundKey = (base, ms, batch, round = batch?.round) => trainBatchKey({ ...SCOPE, baseSha: base, members: ms,
    sourceSha256: SOURCE, policyVersion: POLICY, round });
  const oracle = (ms, round) => serverKey({ ...SCOPE, baseSha, members: ms, sourceSha256: SOURCE, policyVersion: POLICY }, round);
  const two = members.slice(0, 2);
  const batch = { batchId: oracle(two, 1), baseSha, members: two, sourceSha256: SOURCE, policyVersion: POLICY, round: 1 };
  const prefix = { batchId: oracle(two.slice(0, 1), 2), round: 2, baseSha, members: two.slice(0, 1), parentBatchId: batch.batchId, state: 'forming' };
  const sibling = { batchId: oracle(two.slice(1), 1), round: 1, baseSha, members: two.slice(1), parentBatchId: batch.batchId, state: 'forming' };
  const accepted = parallelBisectResult({ split: { ...prefix, sibling }, members: two, baseSha, batch, batchKey: roundKey });
  assert.deepEqual([accepted?.prefix.round, accepted?.suffix.round], [2, 1]);
  // 父批是第 2 轮、两半都是第 1 轮：仍按两半自己的 round 核对。
  const parent2 = { ...batch, batchId: oracle(two, 2), round: 2 };
  const fresh = { ...prefix, batchId: oracle(two.slice(0, 1), 1), round: 1, parentBatchId: parent2.batchId };
  assert.ok(parallelBisectResult({ split: { ...fresh, sibling: { ...sibling, parentBatchId: parent2.batchId } }, members: two, baseSha,
    batch: parent2, batchKey: roundKey }));
  // 回执的 round 与批号对不上：拒。
  assert.equal(parallelBisectResult({ split: { ...prefix, round: 1, sibling }, members: two, baseSha, batch, batchKey: roundKey }), null);
});
