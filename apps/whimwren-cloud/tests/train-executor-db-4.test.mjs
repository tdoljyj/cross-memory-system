// 拆自 train-executor-db.test.mjs（任务 09841669 PR-E）：用例原样搬来，共用夹具在 train-executor-db-fixtures.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import { landReadyBatch, batchOf } from './merge-train-rollout-db.test.mjs';
import { workerGatewayRpc } from './worker-gateway-caller-fixture.mjs';
import { readFile } from 'node:fs/promises';
import { fromLegacy } from './legacy-name-fixture.mjs';
import { leaseOf, membersOf, hostedVerify, subject, leaseKeys, claimed, setup, ageSlot } from './train-executor-db-fixtures.mjs';

// S6/S7 用例（PLAN-train-queue-chain-20261202 第 4 节 T7、T15；第 5 节 S6 第 1、4 条、S7）。
const bumpPolicy = (d, version) => d.admin.query(`update whimwren_private.ci_quota_counters_v1
  set policy=jsonb_set(policy,'{merge_train_v2,policy_version}',to_jsonb($2::text))
  where project_id=$1 and row_kind='pool_policy'`, [d.project, version]);

test('S6 T7（癸）：托管执行者续租三连（queue_action_acquire、claim_lease_extend、work_release）都不被拒，认领续到约 120 分钟后', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  await d.admin.query(`update whimwren_private.work_claims_v1 set expires_at=clock_timestamp()+interval '10 minutes'
    where claim_id=$1`, [item.claim_id]);
  const receipts = () => d.one(d.admin, `select count(*)::int n from public.whimwren_audit_receipts
    where operation='work_claim_lease_extend_by_ci' and object_id=$1`, [item.claim_id]);
  const before = (await receipts()).n;
  const grant = await d.command(hx, 'queue_action_acquire', { ...item, purpose: 'claim_lease_extend' });
  assert.equal(grant.status, 'leased', JSON.stringify(grant));
  const extended = await d.command(hx, 'claim_lease_extend', { ...leaseOf(grant), minutes: 120 });
  assert.notEqual(extended.status, 'rejected', JSON.stringify(extended));
  const released = await d.command(hx, 'work_release', leaseOf(grant));
  // 续租成功时服务端已把这条待办置 released（同甲′ ②），随后的 work_release 答 ci_work_lease_stale 是正常的。
  assert.ok(released.status !== 'rejected' || released.error_code === 'ci_work_lease_stale', JSON.stringify(released));
  const row = await d.one(d.admin, `select expires_at>=clock_timestamp()+interval '100 minutes' long_enough,
    expires_at<=hard_deadline_at within_hard from whimwren_private.work_claims_v1 where claim_id=$1`, [item.claim_id]);
  assert.deepEqual([row.long_enough, row.within_hard], [true, true], JSON.stringify(row));
  assert.equal((await receipts()).n, before + 1);
});

test('S7 T15（必须改 7）：换策略版本后成员仍在队里 position=1、待办行盖成新版本，能成批', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  await bumpPolicy(d, 'merge-train-v2/2');
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.position]), [[1787, 1]], JSON.stringify(pending.queue));
  const row = await d.one(d.admin, `select policy_version from whimwren_private.ci_train_work_v2
    where claim_id=$1 and action='merge_queue_join'`, [item.claim_id]);
  assert.equal(row.policy_version, 'merge-train-v2/2');
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
});

test('S7 T15b（待查并入）：换版时还有旧版本的 forming 批，下一拍该批被作废、成员留队并在新版本下重新成批', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const old = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(old.state, 'forming', JSON.stringify(old));
  await bumpPolicy(d, 'merge-train-v2/2');
  const pending = await d.command(hx, 'work_pending');
  const state = await d.one(d.admin, 'select state from whimwren_private.ci_train_batches_v2 where batch_id=$1', [old.batchId]);
  assert.equal(state.state, 'invalidated', '旧版本批没被作废：' + JSON.stringify(pending));
  assert.deepEqual(pending.queue.map(entry => entry.pr), [1787], JSON.stringify(pending.queue));
  const again = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(again.state, 'forming', JSON.stringify(again));
});

// S8/C3 用例（PLAN-train-queue-chain-20261202 第 4 节 T16；第 5 节 S8 第 1、2 条、C3 第 4 条）。
const setHardDeadline = (d, item, minutes) => d.admin.query(`update whimwren_private.work_claims_v1
  set expires_at=clock_timestamp()+interval '60 minutes',hard_deadline_at=clock_timestamp()+($2||' minutes')::interval
  where claim_id=$1`, [item.claim_id, String(minutes)]);

test('S8 T16（寅）：硬期限不足 120 分钟的成员不在队列、在 held 里且不能成批；超过 120 分钟回到队列', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  await setHardDeadline(d, item, 100);
  const short = await d.command(hx, 'work_pending');
  assert.deepEqual(short.queue, [], JSON.stringify(short.queue));
  assert.deepEqual(short.held?.map(entry => [entry.pr, entry.headSha, typeof entry.hardDeadlineAt]),
    [[1787, item.head_sha, 'string']], JSON.stringify(short.held));
  const refused = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(refused.status, 'rejected', JSON.stringify(refused));
  await setHardDeadline(d, item, 130);
  const back = await d.command(hx, 'work_pending');
  assert.deepEqual(back.queue.map(entry => [entry.pr, entry.position]), [[1787, 1]], JSON.stringify(back.queue));
  assert.deepEqual(back.held, [], JSON.stringify(back.held));
});

test('C3 第 4 条：batch_cleanup 以 TRAIN_CHAIN_MISMATCH 作废等检查的批，成员仍在 work_pending.queue 且待办行不动', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  const staged = await d.stage(hx, item);
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  const cleaned = await d.command(hx, 'batch_cleanup', { ...batchOf(acquired), reason: 'TRAIN_CHAIN_MISMATCH' });
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.position]), [[1787, 1]], JSON.stringify(pending.queue));
  assert.deepEqual((await s.joins()).map(entry => [entry.pr, entry.state]), [[1787, 'completed']]);
});

// C2 用例（块 C2，PLAN-train-v3-converged-20261202 第 1 节第 5 条第一小点、第 8 节块 C 行）：退回时待办行写处置、原因、main 提交、文件名。
// 修前红：batch_cleanup 白名单没有 changedFiles（CI_COMMAND_INVALID），release_note 列也不存在。
test('C2-a（块 C2）：带 changedFiles 的退回，待办行 release_note 记 disposition/reason/mainSha/files', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  await ageSlot(d, item.claim_id);
  const changedFiles = ['supabase/migrations/x.sql'];
  const cleaned = await d.command(hx, 'batch_cleanup', { batchId: batch.batchId, generation: batch.generation,
    reason: 'FRONT_NEEDS_MAIN_MERGE', observedBaseSha: d.sha('base'), blockedMember: membersOf(item)[0], changedFiles });
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  const row = await d.one(d.admin, `select release_note from whimwren_private.ci_train_work_v2
    where pr=1787 and action='merge_queue_join'`, []);
  const note = row.release_note;
  assert.deepEqual({ disposition: note?.disposition, reason: note?.reason, mainSha: note?.mainSha, files: note?.files },
    { disposition: 'released', reason: 'FRONT_NEEDS_MAIN_MERGE', mainSha: d.sha('base'), files: changedFiles },
    JSON.stringify(note));
});

// C2-b 不带 changedFiles 的退回（合并冲突路：train-maintenance 的合成冲突退回不带文件名）：files 为空数组、reason 照写。
test('C2-b（块 C2）：不带 changedFiles 的退回，release_note.files 为 []、reason 仍写入', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  await ageSlot(d, item.claim_id);
  const cleaned = await d.command(hx, 'batch_cleanup', { batchId: batch.batchId, generation: batch.generation,
    reason: 'FRONT_NEEDS_MAIN_MERGE', observedBaseSha: d.sha('base'), blockedMember: membersOf(item)[0] });
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  const row = await d.one(d.admin, `select release_note from whimwren_private.ci_train_work_v2
    where pr=1787 and action='merge_queue_join'`, []);
  const note = row.release_note;
  assert.deepEqual([note?.disposition, note?.reason, note?.files], ['released', 'FRONT_NEEDS_MAIN_MERGE', []], JSON.stringify(note));
  assert.equal(note?.mainSha, d.sha('base'), JSON.stringify(note));
});

// 队首名次（任务 92483ad3，PLAN-train-head-rank-stall-20261203 §2 A、§4.1）：batch_reserve 只要求成员在队、名次严格递增，
// 不要求批首是第 1 名（框架 2.4：没过上车门的队首留在原位、跳过本批）。修前红：只拿第 2 名组批回 ci_work_lease_stale。
test('名次 ①：队列 [first, second] 都在队，只拿 second 组批得 forming，first 仍是第 1 名', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  await claimed(d, 1787);
  const second = await claimed(d, 1788);
  const queue = async () => (await d.command(hx, 'work_pending')).queue.map(entry => [entry.pr, entry.position]);
  assert.deepEqual(await queue(), [[1787, 1], [1788, 2]]);
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(second) });
  assert.deepEqual([batch.state, batch.members?.map(member => member.pr)], ['forming', [1788]], JSON.stringify(batch));
  assert.deepEqual((await queue())[0], [1787, 1], '跳过的队首仍在原位');
});

// 反向（修前修后都绿）：乱序、成员不在队仍被拒。
test('名次 ① 反向：乱序 [second, first] 与不在队的成员仍被拒', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const first = await claimed(d, 1787), second = await claimed(d, 1788), third = await claimed(d, 1789);
  const disorder = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(second, first) });
  assert.deepEqual([disorder.status, disorder.error_code], ['rejected', 'ci_work_lease_stale'], JSON.stringify(disorder));
  // 硬期限不足 120 分钟：待办行还在，但不在队列里（M/20261202120000 ci_train_queue_entries_v1）。
  await setHardDeadline(d, third, 100);
  assert.deepEqual((await d.command(hx, 'work_pending')).queue.map(entry => entry.pr), [1787, 1788]);
  const outside = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(second, third) });
  assert.deepEqual([outside.status, outside.error_code], ['rejected', 'ci_work_lease_stale'], JSON.stringify(outside));
});

test('名次 ② 迁移重入：同一库再执行一次 20261204010000，ci_train_batch_members_v2 函数体不变', async t => {
  const { d } = await setup(t);
  const migration = await readFile(new URL('../supabase/migrations/20261204010000_train_batch_skip_rank_v1.sql', import.meta.url), 'utf8');
  const body = async () => (await d.one(d.admin, `select pg_get_functiondef(
    'whimwren_private.ci_train_batch_members_v2(whimwren_private.ci_train_batches_v2,text,boolean)'::regprocedure) b`)).b;
  const before = await body();
  assert.match(before, /rank is null or rank<=prior_rank then return null/);
  await d.admin.query(fromLegacy(migration));
  assert.equal(await body(), before, '重入后函数体必须不变');
});

// ---- 确切 head（任务 5f5f6ff5，PLAN-train-authz-silent-drop-20261204）：授权了新 head 但没推送，不影响队列、组批、落地 ----
// 同认领同 PR 再授权一个新 head（不撤销旧授权，与真实 agent 先授权后推送的次序一致）。
async function authorizeNewHead(d, item, head) {
  const { gateway, token, committed } = d.db;
  const { lease_version } = await d.one(d.admin, 'select lease_version from whimwren_private.work_claims_v1 where claim_id=$1', [item.claim_id]);
  const key = leaseKeys.get(item.claim_id);
  committed(await workerGatewayRpc(gateway, 'whimwren_work_renew_v1', token, { scope: d.scope, action: 'authorize_head',
    claim_id: item.claim_id, fence: item.claim_fence, lease_version: Number(lease_version), ...(key ? { lease_key: key } : {}),
    repository: d.repository, head_sha: head, target_branch: 'main', pr_number: item.pr, idempotency_key: d.uuid() }));
}

test('Q1：授权了新 head 但没推送：成员仍在队、能成批', async t => {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  await authorizeNewHead(d, item, d.sha('q1 unpushed head'));
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.headSha, entry.position]), [[1787, item.head_sha, 1]], JSON.stringify(pending.queue));
  const reserved = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(reserved.state, 'forming', JSON.stringify(reserved));
});

test('Q2：授权了新 head 但没推送：续租三连不被拒', async t => {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  await authorizeNewHead(d, item, d.sha('q2 unpushed head'));
  const grant = await d.command(hx, 'queue_action_acquire', { ...item, purpose: 'claim_lease_extend' });
  assert.equal(grant.status, 'leased', JSON.stringify(grant));
  const extended = await d.command(hx, 'claim_lease_extend', { ...leaseOf(grant), minutes: 120 });
  assert.notEqual(extended.status, 'rejected', JSON.stringify(extended));
});

test('Q3：在批成员授权了新 head（没推送）不挡落地', async t => {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  const staged = await d.stage(hx, item);
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  await authorizeNewHead(d, item, d.sha('q3 unpushed head'));
  await landReadyBatch(d, hx, acquired, staged);
  assert.equal(d.github.totals().mainUpdates, 1);
});

test('Q4：新 head 准入入队：同一 PR 的旧 head 行离队，只剩新 head 在队', async t => {
  const { d, joins } = await setup(t);
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  const newHead = d.sha('q4 pushed head');
  await authorizeNewHead(d, item, newHead);
  const fresh = { ...item, head_sha: newHead };
  assert.equal((await hostedVerify(d, fresh)).train_queue, 'queued');
  assert.deepEqual((await joins()).map(row => `${row.head_sha}:${row.state}`).sort(),
    [`${item.head_sha}:released`, `${newHead}:completed`].sort());
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.headSha, entry.position]), [[1787, newHead, 1]], JSON.stringify(pending.queue));
  assert.equal(JSON.stringify(pending.settled ?? []).includes(item.head_sha), false, '旧 head 不进 settled');
  const old = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.notEqual(old.state, 'forming', JSON.stringify(old));
});

test('Q5：迁移重入：同一库再执行一次 20261204120000，两个函数体不变，head_claim 不再比最新授权', async t => {
  const { d } = await setup(t);
  const migration = await readFile(new URL('../supabase/migrations/20261204120000_train_queue_exact_head_v1.sql', import.meta.url), 'utf8');
  const bodies = async () => (await d.admin.query(`select pg_get_functiondef(
    'whimwren_private.ci_train_head_claim_v2(whimwren_private.ci_train_work_v2,text)'::regprocedure) h,
    pg_get_functiondef('whimwren_private.ci_train_executor_enqueue_v1(text,jsonb,jsonb)'::regprocedure) e`)).rows[0];
  const before = await bodies();
  assert.equal(before.h.includes('newest<>w.head_sha'), false);
  assert.equal(before.e.includes("q.head_sha<>head and q.state='completed'"), true);
  await d.admin.query(fromLegacy(migration));
  assert.deepEqual(await bodies(), before, '重入后函数体必须不变');
});

// 68ca9952 托管兜底 7（PLAN-train-hosted-fallback-20261205 §3.2 第 7 条）；TRAIN_HOSTED_REFUSED 的两点钉子
// （PLAN-train-node-offline-park-20261205 §2.6、§3.2 第 3 条：不看 stagingRef；有 sent/unknown 恢复记录时也收）。
// 暂存引用一批定一次：staging_prepare 可选带 stagingRef（只收两条完整引用名），记进 staging_intent；运行登记按它校验。
const HOSTED_STAGING_REF = 'refs/heads/whimwren-train/staging-hosted';

const NODE_STAGING_REF = 'refs/heads/whimwren-train/staging';

const caught = promise => promise.catch(error => ({ thrown: error.message }));

const undeterminedRows = async d => (await d.one(d.admin,
  'select count(*)::int n from whimwren_private.ci_train_undetermined_v1 where project_id=$1', [d.project])).n;

// 托管执行者把一个成员推到暂存并进 waiting_checks，不登记运行。stagingRef 只在给了时带：缺省批的载荷与现在逐字相同。
// refusedRef 给了时先拿它发一次 staging_prepare，留下答复给用例断言。
async function stageRouted(d, hx, item, { stagingRef = null, refusedRef = null } = {}) {
  const baseSha = d.sha('base');
  const testSha = d.sha(`hosted fallback test of ${item.head_sha}`);
  const batch = await d.command(hx, 'batch_reserve', { baseSha, members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  const handle = batchOf(batch);
  const sealed = await d.command(hx, 'batch_seal', { ...handle, testSha, treeSha: d.sha('tree'),
    steps: [{ sha: testSha, firstParent: baseSha, secondParent: item.head_sha }], checksPolicyVersion: batch.policyVersion });
  assert.equal(sealed.state, 'sealed', JSON.stringify(sealed));
  const generationRefOid = d.sha(`hosted fallback marker ${testSha}`);
  const refused = refusedRef ? await caught(d.command(hx, 'staging_prepare', { ...handle, generationRefOid, stagingRef: refusedRef })) : null;
  const prepared = await caught(d.command(hx, 'staging_prepare', { ...handle, generationRefOid, ...(stagingRef ? { stagingRef } : {}) }));
  assert.equal(prepared.stagingState, 'reserved', '暂存准备被拒：' + JSON.stringify(prepared));
  assert.equal((await d.command(hx, 'staging_send', handle)).stagingState, 'sent');
  const published = await d.command(hx, 'staging_publish', { ...handle,
    observation: { testSha, generationRefOid, evidence_digest: d.digest(`hosted fallback staging ${testSha}`) } });
  assert.equal(published.state, 'waiting_checks', JSON.stringify(published));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: batch.batchId });
  const run = ref => ({ testSha, platform: 'linux', policyVersion: batch.policyVersion, runId: 8000 + item.pr, checkName: 'fixture-linux',
    checkRunId: 18000 + item.pr, appId: 15368, actorId: 501, attempt: 1, event: 'push', ref,
    workflow: '.github/workflows/whimwren-required-tests.yml' });
  return { batchId: batch.batchId, baseSha, testSha, handle: batchOf(acquired), prepared, refused, run };
}

test('托管兜底 7a：staging_prepare 带托管 stagingRef 记进暂存意图；带 refs/heads/main 答 CI_COMMAND_INVALID', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  // 修前红：staging_prepare 的入参白名单没有 stagingRef，托管那一次也被 ci_input_v1 拒（CI_COMMAND_INVALID）。
  const staged = await stageRouted(d, hx, await claimed(d, 1901), { stagingRef: HOSTED_STAGING_REF, refusedRef: 'refs/heads/main' });
  assert.notEqual(staged.refused.stagingState, 'reserved', JSON.stringify(staged.refused));
  assert.match(JSON.stringify(staged.refused), /CI_COMMAND_INVALID|ci_command_invalid|22023/i, JSON.stringify(staged.refused));
  assert.equal(staged.prepared.stagingIntent?.stagingRef, HOSTED_STAGING_REF, JSON.stringify(staged.prepared));
  const read = await d.command(hx, 'batch_read', { batchId: staged.batchId });
  assert.equal(read.stagingIntent?.stagingRef, HOSTED_STAGING_REF, JSON.stringify(read.stagingIntent));
});

test('托管兜底 7b：托管批的运行登记只收 staging-hosted 引用，staging 引用被拒', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const staged = await stageRouted(d, hx, await claimed(d, 1902), { stagingRef: HOSTED_STAGING_REF });
  const wrong = await caught(d.command(hx, 'required_run_register', { ...staged.handle, run: staged.run(NODE_STAGING_REF) }));
  assert.equal(wrong.status, 'rejected', '托管批收了 staging 引用的运行：' + JSON.stringify(wrong));
  // 修前红：服务端只认 refs/heads/whimwren-train/staging（且修前这一批连 staging_prepare 都过不去）。
  const right = await d.command(hx, 'required_run_register', { ...staged.handle, run: staged.run(HOSTED_STAGING_REF) });
  assert.equal(right.status, 'committed', JSON.stringify(right));
});

test('托管兜底 7b′（守卫）：缺省批（不带 stagingRef）的运行登记照旧只收 staging，staging-hosted 被拒', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const staged = await stageRouted(d, hx, await claimed(d, 1903));
  assert.equal(staged.prepared.stagingIntent?.stagingRef, undefined, JSON.stringify(staged.prepared.stagingIntent));
  const wrong = await caught(d.command(hx, 'required_run_register', { ...staged.handle, run: staged.run(HOSTED_STAGING_REF) }));
  assert.equal(wrong.status, 'rejected', '缺省批收了 staging-hosted 引用的运行：' + JSON.stringify(wrong));
  const right = await d.command(hx, 'required_run_register', { ...staged.handle, run: staged.run(NODE_STAGING_REF) });
  assert.equal(right.status, 'committed', JSON.stringify(right));
});

// TRAIN_HOSTED_REFUSED：同 TRAIN_CHAIN_MISMATCH 的处理，不带 blockedMember、成员留队、不记无结论。
async function refusedCleanup(d, hx, s, staged, pr) {
  const before = await undeterminedRows(d);
  // 修前红：batch_cleanup 在 waiting_checks 下的原因白名单没有 TRAIN_HOSTED_REFUSED，答 rejected / ci_effect_unknown。
  const cleaned = await caught(d.command(hx, 'batch_cleanup', { ...staged.handle, reason: 'TRAIN_HOSTED_REFUSED' }));
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.position]), [[pr, 1]], JSON.stringify(pending.queue));
  assert.deepEqual((await s.joins()).map(entry => [entry.pr, entry.state]), [[pr, 'completed']]);
  assert.equal(await undeterminedRows(d), before, 'TRAIN_HOSTED_REFUSED 记了无结论');
}

test('托管兜底 7c：等检查的托管批发 TRAIN_HOSTED_REFUSED → invalidated、成员仍在队、不记无结论', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1904);
  const staged = await stageRouted(d, hx, item, { stagingRef: HOSTED_STAGING_REF });
  await refusedCleanup(d, hx, s, staged, item.pr);
});

test('托管兜底 7c′：TRAIN_HOSTED_REFUSED 不看 stagingRef——缺省批（推的是 staging）、有已发出（sent）的重跑恢复记录时也收', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1905);
  const staged = await stageRouted(d, hx, item);
  const run = staged.run(NODE_STAGING_REF);
  assert.equal((await d.command(hx, 'required_run_register', { ...staged.handle, run })).status, 'committed');
  const repair = { ...staged.handle, runId: run.runId, attempt: 2, actorId: 41898282, testSha: staged.testSha };
  assert.equal((await d.command(hx, 'required_run_recovery_reserve', repair)).state, 'reserved');
  const sent = await d.command(hx, 'required_run_recovery_send', repair);
  assert.equal(sent.send_authorized, true, JSON.stringify(sent));
  await refusedCleanup(d, hx, s, staged, item.pr);
});

test('托管兜底 7c″：TRAIN_HOSTED_REFUSED 在重跑恢复记录为 unknown 时也收', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1906);
  const staged = await stageRouted(d, hx, item);
  const run = staged.run(NODE_STAGING_REF);
  assert.equal((await d.command(hx, 'required_run_register', { ...staged.handle, run })).status, 'committed');
  const repair = { ...staged.handle, runId: run.runId, attempt: 2, actorId: 41898282, testSha: staged.testSha };
  assert.equal((await d.command(hx, 'required_run_recovery_reserve', repair)).state, 'reserved');
  assert.equal((await d.command(hx, 'required_run_recovery_send', repair)).send_authorized, true);
  assert.equal((await d.command(hx, 'required_run_recovery_observe', repair)).state, 'unknown');
  await refusedCleanup(d, hx, s, staged, item.pr);
});

// 规划 §3.2 第 7 条末项：作废后同成员同 base 再 batch_reserve 要成功。TRAIN_HOSTED_REFUSED 经 batch_cleanup 作废、没有落地记录，
// 迁移 20261204235000_train_batch_round_v1 的找轮函数遇到这种占用者取 round+1（PLAN-train-hosted-fallback-rework-20261205 三 A）。
test('托管兜底 7d：TRAIN_HOSTED_REFUSED 作废后同成员同 base 再 batch_reserve 成功（不是 ci_head_lease_completed）：round 2、批号不同', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1907);
  const staged = await stageRouted(d, hx, item, { stagingRef: HOSTED_STAGING_REF });
  await refusedCleanup(d, hx, s, staged, item.pr);
  const again = await d.command(hx, 'batch_reserve', { baseSha: staged.baseSha, members: membersOf(item) });
  assert.equal(again.state, 'forming', JSON.stringify(again));
  assert.equal(again.round, 2, JSON.stringify(again));
  assert.notEqual(again.batchId, staged.batchId, '重组的批号带 round，不同于作废的那批');
});

// 任务 5a93b325 用例 3–5：辅助统计挪到最后算（③）、队列候选每条只判一次 head_claim（④）、托管队列新旧写法等价（⑤）。
const probeCalls = async (d, sql) => (await d.admin.query(sql)).rows;

test('5a93b325 ③（顺序）：work_pending 先算队列、后算 settled（settled 最后算，超时只丢它自己）', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  await claimed(d, 1787);
  await d.admin.query('create sequence public.train_order_probe');
  await d.admin.query('create table public.train_order_log (n bigint, step text)');
  await d.admin.query('alter function whimwren_private.ci_train_queue_entries_v1(boolean,uuid,uuid,bigint,text,text) rename to train_probe_queue_entries_v1');
  await d.admin.query('alter function whimwren_private.ci_train_settled_v1(uuid,uuid,bigint,text) rename to train_probe_settled_v1');
  await d.admin.query(`create function whimwren_private.ci_train_queue_entries_v1(hosted boolean,u uuid,p uuid,repo_id bigint,repo text,branch text)
    returns jsonb language plpgsql set search_path='' as $$ begin
      insert into public.train_order_log values (nextval('public.train_order_probe'),'queue');
      return whimwren_private.train_probe_queue_entries_v1(hosted,u,p,repo_id,repo,branch); end $$`);
  await d.admin.query(`create function whimwren_private.ci_train_settled_v1(u uuid,p uuid,repo_id bigint,branch text)
    returns jsonb language plpgsql set search_path='' as $$ begin
      insert into public.train_order_log values (nextval('public.train_order_probe'),'settled');
      return whimwren_private.train_probe_settled_v1(u,p,repo_id,branch); end $$`);
  const pending = await d.command(hx, 'work_pending');
  assert.equal(pending.status, 'ok', JSON.stringify(pending));
  const order = (await probeCalls(d, 'select step from public.train_order_log order by n')).map(row => row.step);
  // 修前红：settled 在主答复开头就算，顺序是 ['settled','queue']。
  assert.deepEqual(order, ['queue', 'settled'], JSON.stringify(order));
});

test('5a93b325 ④（判定次数）：托管 work_pending 里 head_claim 每个候选只判一次（3 个成员 → 3 次）', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  for (const pr of [1787, 1788, 1789]) await claimed(d, pr);
  await d.admin.query('create table public.train_head_calls (n serial primary key)');
  await d.admin.query('alter function whimwren_private.ci_train_head_claim_v2(whimwren_private.ci_train_work_v2,text) rename to train_probe_head_claim_v2');
  await d.admin.query(`create function whimwren_private.ci_train_head_claim_v2(w whimwren_private.ci_train_work_v2,repo text)
    returns timestamptz language plpgsql set search_path='' as $$ begin
      insert into public.train_head_calls default values;
      return whimwren_private.train_probe_head_claim_v2(w,repo); end $$`);
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => entry.pr), [1787, 1788, 1789], JSON.stringify(pending.queue));
  const [{ n }] = await probeCalls(d, 'select count(*)::int n from public.train_head_calls');
  // 修前红：队列子查询判一遍、命令末尾再判一遍，共 6 次。
  assert.equal(n, 3, '托管 work_pending 里 head_claim 判定次数：' + n);
});

test('5a93b325 ⑤（等价）：托管队列新旧写法逐字段相同（正常、到期、非 ACTIVE、硬期限不足、已退回、非托管、已落地、授权已撤销、换过 head）', async t => {
  const s = await setup(t, { nodes: 1 }), { d } = s;
  const hx = await d.hostedExecutor();
  const [node] = s.nodes;
  const items = {};
  for (const pr of [1787, 1788, 1789, 1790, 1791, 1792, 1793, 1794, 1795]) items[pr] = await claimed(d, pr);
  const setQueued = (pr, minutes) => d.admin.query(`update whimwren_private.ci_train_work_v2
    set queued_at=clock_timestamp()-($3||' minutes')::interval where pr=$1 and project_id=$2`, [pr, d.project, String(minutes)]);
  const setSettlement = (pr, patch) => d.admin.query(`update whimwren_private.ci_train_work_v2
    set queue_settlement=coalesce(queue_settlement,'{}'::jsonb)||$3::jsonb where pr=$1 and project_id=$2`, [pr, d.project, JSON.stringify(patch)]);
  // 正常成员：入队时刻与 PR 号顺序相反（1788 先入队，1787 后入队）。
  await setQueued(1788, 50);
  await setQueued(1787, 40);
  // 认领到期。
  await d.admin.query(`update whimwren_private.work_claims_v1 set issued_at=clock_timestamp()-interval '2 hours',
    expires_at=clock_timestamp()-interval '1 minute' where claim_id=$1`, [items[1789].claim_id]);
  // 认领非 ACTIVE。
  await d.admin.query(`update whimwren_private.work_claims_v1 set status='RELEASED' where claim_id=$1`, [items[1790].claim_id]);
  // 硬期限不足 120 分钟。
  await setHardDeadline(d, items[1791], 100);
  // 已退回（discard）。
  await setSettlement(1792, { disposition: 'discard' });
  // 非托管入队。
  await setSettlement(1793, { admitted_by: 'node' });
  // 已落地批：照 Q3 的真实路径落地 1794。
  const staged = await d.stage(hx, items[1794]);
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  await landReadyBatch(d, hx, acquired, staged);
  // 授权已撤销。
  await d.admin.query(`update whimwren_private.work_claim_head_authorizations_v1 set revoked_at=clock_timestamp() where claim_id=$1`, [items[1795].claim_id]);
  // 同一 PR 换过 head（用正常成员 1788；只有 9 个认领，避开每绑定 10 个的上限）。
  const newHead = d.sha('5a93b325 changed head 1788');
  await authorizeNewHead(d, items[1788], newHead);
  await hostedVerify(d, { ...items[1788], head_sha: newHead });

  // 旧写法：照 20261202120000 的原文，经 fromLegacy 换名，建成另一个名字的函数。
  const legacySource = (await readFile(new URL('../supabase/migrations/20261202120000_train_hosted_queue_v1.sql', import.meta.url), 'utf8'))
    .replace(/\r\n/g, '\n');
  const head = 'create or replace function clued_private.ci_train_queue_entries_v1(';
  assert.equal(legacySource.split(head).length, 2, '旧函数原文应恰好出现 1 次');
  const start = legacySource.indexOf(head);
  const end = legacySource.indexOf('end $$;', start) + 'end $$;'.length;
  const legacyDdl = fromLegacy(legacySource.slice(start, end))
    .replace('whimwren_private.ci_train_queue_entries_v1(', 'whimwren_private.ci_train_queue_entries_legacy_probe_v1(');
  await d.admin.query(legacyDdl);
  const args = [true, d.user, d.project, d.repositoryId, d.repository, 'main'];
  const value = async fn => (await d.admin.query(`select ${fn}($1,$2,$3,$4,$5,$6) v`, args)).rows[0].v;
  const legacy = await value('whimwren_private.ci_train_queue_entries_legacy_probe_v1');
  const current = await value('whimwren_private.ci_train_queue_entries_v1');
  assert.ok(legacy.length >= 2, '两边都少于 2 条，等价不成立：' + JSON.stringify(legacy));
  assert.deepEqual(current, legacy);
  // 授权已撤销的成员不在节点路的队列里（节点路保留第二遍判定）。
  const nodePending = await d.command(node, 'work_pending');
  assert.ok(!nodePending.queue.some(entry => entry.pr === 1795), JSON.stringify(nodePending.queue));
});
