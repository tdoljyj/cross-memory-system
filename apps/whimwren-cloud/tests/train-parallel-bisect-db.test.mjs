// 己″ 服务端并行二分（迁移 20261201170000）的事实：batch_bisect 一次拆出前后两半两个子批；放开 ci_train_batches_v2_open_target
// 为“同一父批最多两个未结子批”；work_pending 带回 active_batch_ids、父批号、是否前半与 recovery_actor_id。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fromLegacy } from './legacy-name-fixture.mjs';
import { drill, batchOf, landReadyBatch } from './merge-train-rollout-db.test.mjs';
import { trainBatchKey } from '../../../work/actions-hosted-migration/independent-ci-v1/src/merge-train-v2-contract.mjs';
import { TRAIN_STAGING_WORKFLOWS } from '../../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-landing.mjs';

const leaseOf = ({ work_key, generation, lease_version }) => ({ work_key, generation, lease_version });
const membersOf = (...items) => items.map(item => ({ pr: item.pr, headSha: item.head_sha, claimId: item.claim_id,
  fence: item.claim_fence, epoch: item.execution_epoch }));

async function hostedVerify(d, item) {
  const hosted = { tokenHash: d.db.token };
  const pr = { pr_ref: `${d.repository}#${item.pr}`, head_sha: item.head_sha, base_sha: d.sha('base'), target_branch: 'main' };
  await d.legacy(hosted, { action: 'resolve_pr_claim', ...pr, read_only: false });
  return d.legacy(hosted, { claim_id: item.claim_id, ...pr });
}

async function subject(d, pr) {
  const value = d.head(pr);
  await d.authorize(value);
  const item = { pr, head_sha: value.head_sha, claim_id: value.claim_id,
    claim_fence: Number(value.claim_fence), execution_epoch: Number(value.execution_epoch) };
  const admitted = await hostedVerify(d, item);
  assert.equal(admitted.train_queue, 'queued', JSON.stringify(admitted));
  return item;
}

async function setup(t, prs) {
  const d = await drill(t);
  await d.enableV2();
  await d.hostedConnection();
  const hx = await d.hostedExecutor();
  const items = [];
  for (const pr of prs) items.push(await subject(d, pr));
  return { d, hx, items };
}

async function redBatch(d, hx, items, { baseSha = d.sha('base') } = {}) {
  const staged = await d.stage(hx, items, { baseSha });
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  const run = staged.runs[0];
  const terminal = { testSha: run.testSha, checkName: run.checkName, platform: run.platform, policyVersion: run.policyVersion,
    runId: run.runId, attempt: run.attempt, appId: run.appId, checkRunId: run.checkRunId };
  return d.command(hx, 'batch_bisect', { ...batchOf(acquired), testSha: staged.testSha,
    evidence_digest: d.digest(`red ${staged.testSha}`), requiredRunsSha256: acquired.requiredRunsSha256, terminal });
}

// 块 B（PLAN-train-missing-file-undetermined-20261203 §3）：同一（PR, head）的无结论记账与第二次收敛。
// 成批后以 TRAIN_CHECK_UNDETERMINED 作废即记一笔；批号含 base，重批须换 base 才是新批。
async function stageRound(d, hx, items, label, { runs = true } = {}) {
  const baseSha = d.sha(`base of ${label}`);
  const staged = await d.stage(hx, items, { baseSha });
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  if (!runs) await d.admin.query('delete from whimwren_private.ci_train_required_runs_v2 where batch_id=$1', [staged.batchId]);
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  return { ...acquired, staged, baseSha, testSha: staged.testSha, requiredRunsSha256: acquired.requiredRunsSha256 };
}

async function cleanupUndetermined(d, hx, handle) {
  return d.command(hx, 'batch_cleanup', { ...batchOf(handle), reason: 'TRAIN_CHECK_UNDETERMINED',
    observedBaseSha: handle.baseSha, testSha: handle.testSha });
}

async function cleanupRepeated(d, hx, handle) {
  return d.command(hx, 'batch_cleanup', { ...batchOf(handle), reason: 'TRAIN_CHECK_UNDETERMINED_REPEATED',
    observedBaseSha: handle.baseSha, testSha: handle.testSha, hard_cap_minutes: 90 });
}

async function bisectUndetermined(d, hx, handle) {
  return d.command(hx, 'batch_bisect', { ...batchOf(handle), testSha: handle.testSha,
    evidence_digest: d.digest(`undetermined ${handle.testSha}`), requiredRunsSha256: handle.requiredRunsSha256,
    undetermined: true });
}

const caught = promise => promise.then(value => value, error => ({ error_code: String(error?.message ?? error) }));

test('己″ 服务端：4 成员批一次拆出前后两半两个子批，父批作废、两半都指向父批', async t => {
  const { d, hx, items } = await setup(t, [1781, 1782, 1783, 1784]);
  const split = await redBatch(d, hx, items);
  assert.equal(split.state, 'forming', JSON.stringify(split));
  assert.deepEqual(split.members.map(m => m.pr), [1781, 1782], JSON.stringify(split));
  assert.equal(split.sibling?.state, 'forming', JSON.stringify(split));
  assert.deepEqual(split.sibling.members.map(m => m.pr), [1783, 1784], JSON.stringify(split));
  const rows = (await d.admin.query(`select batch_id,parent_batch_id,state,members from whimwren_private.ci_train_batches_v2
    where project_id=$1 and state<>'invalidated' order by batch_id`, [d.project])).rows;
  assert.equal(rows.length, 2, JSON.stringify(rows));
  for (const row of rows) {
    assert.equal(row.parent_batch_id, split.parentBatchId, JSON.stringify(row));
    assert.equal(row.state, 'forming', JSON.stringify(row));
  }
  const parent = await d.one(d.admin, 'select state,bisection from whimwren_private.ci_train_batches_v2 where batch_id=$1',
    [split.parentBatchId]);
  assert.equal(parent.state, 'invalidated', JSON.stringify(parent));
  assert.equal(parent.bisection.prefixBatchId, split.batchId, JSON.stringify(parent));
  assert.equal(parent.bisection.suffixBatchId, split.sibling.batchId, JSON.stringify(parent));
});

test('己″ 服务端：同一父批两个子批可同时未结；work_pending 带回两个未结批号并标出前半', async t => {
  const { d, hx, items } = await setup(t, [1791, 1792, 1793, 1794]);
  const split = await redBatch(d, hx, items);
  assert.equal(split.state, 'forming', JSON.stringify(split));
  await d.admin.query(`update whimwren_private.ci_train_batches_v2 set expires_at=clock_timestamp()-interval '1 second'
    where parent_batch_id=$1`, [split.parentBatchId]);
  const pending = await d.command(hx, 'work_pending');
  assert.equal(pending.status, 'ok', JSON.stringify(pending));
  assert.equal(pending.active_batch, true, JSON.stringify(pending));
  assert.deepEqual([...pending.active_batch_ids].sort(), [split.batchId, split.sibling.batchId].sort(), JSON.stringify(pending));
  const due = pending.work.filter(entry => entry.action === 'batch_acquire');
  assert.equal(due.length, 2, JSON.stringify(due));
  const byId = new Map(due.map(entry => [entry.batchId, entry]));
  assert.equal(byId.get(split.batchId)?.parentBatchId, split.parentBatchId, JSON.stringify(due));
  assert.equal(byId.get(split.batchId)?.isPrefix, true, JSON.stringify(due));
  assert.equal(byId.get(split.sibling.batchId)?.isPrefix, false, JSON.stringify(due));
  assert.equal(Object.hasOwn(pending, 'recovery_actor_id'), false, JSON.stringify(pending));
});

test('己″ 服务端：并行二分函数不对任何 API 角色开放，且批目标索引放开为同一父批两个未结子批', async t => {
  const d = await drill(t);
  const { present } = await d.one(d.admin, `select to_regprocedure(
    'whimwren_private.ci_train_batch_bisect_parallel_v1(whimwren_private.ci_nodes_v1,whimwren_private.ci_train_batches_v2,bigint,text,text,timestamptz,timestamptz,text,jsonb)'
  ) is not null present`);
  assert.equal(present, true, '并行二分函数不存在');
  for (const role of ['anon', 'authenticated', 'service_role', 'whimwren_worker_gateway']) {
    const { f } = await d.one(d.admin, `select has_function_privilege($1,
      'whimwren_private.ci_train_batch_bisect_parallel_v1(whimwren_private.ci_nodes_v1,whimwren_private.ci_train_batches_v2,bigint,text,text,timestamptz,timestamptz,text,jsonb)',
      'EXECUTE') f`, [role]);
    assert.equal(f, false, `${role} 能执行并行二分函数`);
  }
  const indexes = (await d.admin.query(`select indexname,indexdef from pg_indexes where schemaname='whimwren_private'
    and indexname in ('ci_train_batches_v2_open_target','ci_train_batches_v2_open_child_target') order by indexname`)).rows;
  assert.equal(indexes.length, 2, JSON.stringify(indexes));
  const openTarget = indexes.find(row => row.indexname === 'ci_train_batches_v2_open_target');
  const openChild = indexes.find(row => row.indexname === 'ci_train_batches_v2_open_child_target');
  assert.match(openTarget.indexdef, /parent_batch_id IS NULL/);
  assert.match(openChild.indexdef, /\(\(\(members -> 0\) ->> 'pr'::text\)\)/);
});

test('己″ 服务端：批视图带出 checksStartedAt；未定作废（TRAIN_CHECK_UNDETERMINED）可清、批上限仍为 5', async t => {
  const { d, hx, items } = await setup(t, [1811, 1812]);
  const staged = await d.stage(hx, items);
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  assert.ok(Number.isFinite(Date.parse(staged.checksStartedAt ?? '')), JSON.stringify(staged));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  const cleanup = await d.command(hx, 'batch_cleanup', { ...batchOf(acquired), reason: 'TRAIN_CHECK_UNDETERMINED',
    observedBaseSha: staged.baseSha, testSha: staged.testSha });
  assert.equal(cleanup.state, 'invalidated', JSON.stringify(cleanup));
  assert.equal((await d.command(hx, 'work_pending')).batch_max, 5, '批上限固定 5（PLAN-train-f-leftovers-20261203 D 项）');
});

test('己″ PR-B：子批 RESIDENT_BASE_MOVED 建后继（base 换当前 main），同父批未结子批仍不超过两个；有未结子批时 batch_reserve 被拒', async t => {
  const { d, hx, items } = await setup(t, [1831, 1832, 1833, 1834]);
  const split = await redBatch(d, hx, items);
  assert.equal(split.state, 'forming', JSON.stringify(split));
  // 有未结子批时，新顶层批的 batch_reserve 回到旧口径：任何未结批都挡（ci_head_lease_held）。
  const refused = await d.command(hx, 'batch_reserve', { baseSha: d.sha('new top base'), members: membersOf(items[0]) })
    .catch(error => ({ error_code: String(error?.message ?? error).includes('CI_NODE_CAPACITY_UNAVAILABLE') ? 'CI_NODE_CAPACITY_UNAVAILABLE' : String(error?.message ?? error) }));
  assert.equal(refused.error_code, 'ci_head_lease_held', JSON.stringify(refused));
  await d.admin.query(`update whimwren_private.ci_train_batches_v2 set expires_at=clock_timestamp()-interval '1 second'
    where parent_batch_id=$1`, [split.parentBatchId]);
  const acquired = await d.command(hx, 'batch_acquire', { batchId: split.batchId });
  const movedMain = d.sha('moved main after prefix landed');
  const cleanup = await d.command(hx, 'batch_cleanup', { ...batchOf(acquired), reason: 'RESIDENT_BASE_MOVED',
    observedBaseSha: movedMain });
  assert.equal(cleanup.state, 'forming', JSON.stringify(cleanup));
  assert.equal(cleanup.baseSha, movedMain, JSON.stringify(cleanup));
  assert.equal(cleanup.successor?.state, 'forming', JSON.stringify(cleanup));
  assert.equal(cleanup.successor?.baseSha, movedMain, JSON.stringify(cleanup));
  assert.equal(cleanup.successor?.parentBatchId, split.parentBatchId, JSON.stringify(cleanup));
  assert.deepEqual(cleanup.successor?.members.map(m => m.pr), [1831, 1832], JSON.stringify(cleanup));
  const open = (await d.admin.query(`select batch_id,parent_batch_id,base_sha,state from whimwren_private.ci_train_batches_v2
    where project_id=$1 and state not in ('completed','invalidated') order by batch_id`, [d.project])).rows;
  assert.equal(open.length, 2, JSON.stringify(open));
  assert.ok(open.some(row => row.batch_id === cleanup.successor.batchId && row.base_sha === movedMain && row.parent_batch_id === split.parentBatchId),
    JSON.stringify(open));
});

// 修前必红 ①：TRAIN_CHECK_UNDETERMINED 作废后，同一（PR, head）重批的批视图 priorUndetermined 为真；换 head 为假。
test('B①：无结论作废按（PR, head）记一笔：同 head 重批视图 priorUndetermined 为真，换 head 为假', async t => {
  const { d, hx, items } = await setup(t, [1881]);
  const first = await stageRound(d, hx, items, 'b1 first round');
  assert.equal((await cleanupUndetermined(d, hx, first)).state, 'invalidated');
  const again = await stageRound(d, hx, items, 'b1 same head again');
  assert.equal(again.priorUndetermined, true, JSON.stringify(again));
  assert.equal((await d.command(hx, 'batch_cleanup', { ...batchOf(again), reason: 'TRAIN_CHAIN_MISMATCH' })).state, 'invalidated');
  // 换 head 是新的一笔账（同 PR、另一个 head）。
  const other = { ...items[0], head_sha: d.sha('s7-head-1881-second') };
  await d.authorize(other);
  assert.equal((await hostedVerify(d, other)).train_queue, 'queued');
  const fresh = await stageRound(d, hx, [other], 'b1 fresh head');
  assert.equal(fresh.priorUndetermined, false, JSON.stringify(fresh));
});

// 修前必红 ②：有这一笔时普通 TRAIN_CHECK_UNDETERMINED 被拒；没有这一笔时 …_REPEATED 与无结论二分被拒。
test('B②：priorUndetermined 为真拒收普通 TRAIN_CHECK_UNDETERMINED；为假拒收无结论二分', async t => {
  const { d, hx, items } = await setup(t, [1891, 1892]);
  // 为假：无结论二分被拒（此时还没有这一笔）。
  const first = await stageRound(d, hx, items, 'b2 without prior');
  assert.equal(first.priorUndetermined, false, JSON.stringify(first));
  const bisect = await caught(bisectUndetermined(d, hx, first));
  assert.deepEqual([bisect.status, bisect.error_code], ['rejected', 'ci_effect_unknown'], JSON.stringify(bisect));
  assert.equal((await d.command(hx, 'batch_cleanup', { ...batchOf(first), reason: 'TRAIN_CHAIN_MISMATCH' })).state, 'invalidated');
  // 第一次无结论记一笔；为真后普通 TRAIN_CHECK_UNDETERMINED 被拒。
  const second = await stageRound(d, hx, items, 'b2 first undetermined');
  assert.equal((await cleanupUndetermined(d, hx, second)).state, 'invalidated');
  const again = await stageRound(d, hx, items, 'b2 same members');
  assert.equal(again.priorUndetermined, true, JSON.stringify(again));
  const refused = await cleanupUndetermined(d, hx, again);
  assert.deepEqual([refused.status, refused.error_code], ['rejected', 'ci_effect_unknown'], JSON.stringify(refused));
});

// 修前必红 ③：为真时多成员无结论二分成功，出两个子批，子批视图仍为真（无结论二分不需要终结证据）。
test('B③：为真时多成员无结论二分出两个子批，子批视图仍为真', async t => {
  const { d, hx, items } = await setup(t, [1901, 1902, 1903, 1904]);
  const first = await stageRound(d, hx, items, 'b3 first round', { runs: false });
  assert.deepEqual((await d.command(hx, 'batch_read', { batchId: first.batchId })).requiredRuns, [], 'runs_missing 形状：无已登记运行');
  assert.equal((await cleanupUndetermined(d, hx, first)).state, 'invalidated');
  const again = await stageRound(d, hx, items, 'b3 same members', { runs: false });
  assert.equal(again.priorUndetermined, true, JSON.stringify(again));
  // 返修 ② 顺手：两条拒绝用例——undetermined:false 且不带 terminal 被拒；undetermined 非布尔被拒。
  const falseFlag = await caught(d.command(hx, 'batch_bisect', { ...batchOf(again), testSha: again.testSha,
    evidence_digest: d.digest(`undetermined false ${again.testSha}`), requiredRunsSha256: again.requiredRunsSha256,
    undetermined: false }));
  assert.deepEqual([falseFlag.status, falseFlag.error_code], ['rejected', 'ci_effect_unknown'], JSON.stringify(falseFlag));
  const nonBoolean = await caught(d.command(hx, 'batch_bisect', { ...batchOf(again), testSha: again.testSha,
    evidence_digest: d.digest(`undetermined nonboolean ${again.testSha}`), requiredRunsSha256: again.requiredRunsSha256,
    undetermined: 'yes' }));
  assert.deepEqual([nonBoolean.status, nonBoolean.error_code], ['rejected', 'ci_effect_unknown'], JSON.stringify(nonBoolean));
  const split = await bisectUndetermined(d, hx, again);
  assert.equal(split.state, 'forming', JSON.stringify(split));
  assert.deepEqual(split.members.map(m => m.pr), [1901, 1902], JSON.stringify(split));
  assert.equal(split.sibling?.state, 'forming', JSON.stringify(split));
  assert.deepEqual(split.sibling.members.map(m => m.pr), [1903, 1904], JSON.stringify(split));
  assert.equal(split.priorUndetermined, true, JSON.stringify(split));
  assert.equal(split.sibling?.priorUndetermined, true, JSON.stringify(split));
});

// 修前必红 ④：为真时单成员 …_REPEATED 成功（runs_missing 形状同样走通）：成员出队、并发槽记 failed、留痕带新原因。
test('B④：单成员 TRAIN_CHECK_UNDETERMINED_REPEATED 成功：成员出队、并发槽记 failed', async t => {
  const { d, hx, items } = await setup(t, [1911]);
  const first = await stageRound(d, hx, items, 'b4 first round', { runs: false });
  // 为假时 …_REPEATED 被拒（修前红：原因不在白名单，答 ci_effect_unknown）。
  const early = await caught(cleanupRepeated(d, hx, first));
  assert.deepEqual([early.status, early.error_code], ['rejected', 'ci_work_lease_stale'], JSON.stringify(early));
  assert.equal((await cleanupUndetermined(d, hx, first)).state, 'invalidated');
  const again = await stageRound(d, hx, items, 'b4 same member', { runs: false });
  assert.equal(again.priorUndetermined, true, JSON.stringify(again));
  const kicked = await cleanupRepeated(d, hx, again);
  assert.equal(kicked.state, 'invalidated', JSON.stringify(kicked));
  assert.deepEqual((await d.command(hx, 'work_pending')).queue, [], '成员出队');
  const { joins } = { joins: (await d.admin.query(`select pr::int,state from whimwren_private.ci_train_work_v2
    where project_id=$1 and action='merge_queue_join' order by pr`, [d.project])).rows };
  assert.deepEqual(joins.map(row => [row.pr, row.state]), [[1911, 'released']], JSON.stringify(joins));
  const slot = await d.one(d.admin, `select metadata from public.whimwren_audit_receipts
    where operation='work_claim_merge_slot_return' and metadata->>'why'='ci_failed' order by created_at desc limit 1`);
  assert.equal(slot?.metadata?.ref?.head_sha, items[0].head_sha, `并发槽未记 failed ${JSON.stringify(slot)}`);
  const settled = ((await d.command(hx, 'work_pending')).settled ?? []).filter(row => row.pr === 1911);
  assert.equal(settled[0]?.reason, 'TRAIN_CHECK_UNDETERMINED_REPEATED', JSON.stringify(settled));
  // 返修 ②：清账路径断言——踢出删掉那一笔：同一 head 重新入队、重批，新批视图 priorUndetermined 为假。
  await hostedVerify(d, items[0]);
  const requeued = await stageRound(d, hx, items, 'b4 requeued after kick', { runs: false });
  assert.equal(requeued.priorUndetermined, false, JSON.stringify(requeued));
});

// 返修 ②：清账路径断言——成员随批落地（landing_reconcile 置 landed）后那一笔失效：账行被删、账表行数为 0。
test('B⑤：落地批走 landing_reconcile 后，该批成员的无结论账行被删（账表行数 0）', async t => {
  const { d, hx, items } = await setup(t, [1941]);
  const rows = async () => (await d.one(d.admin,
    `select count(*)::int n from whimwren_private.ci_train_undetermined_v1 where project_id=$1`, [d.project])).n;
  const first = await stageRound(d, hx, items, 'b5 first round');
  assert.equal((await cleanupUndetermined(d, hx, first)).state, 'invalidated');
  assert.equal(await rows(), 1, 'TRAIN_CHECK_UNDETERMINED 作废记一笔');
  const landing = await stageRound(d, hx, items, 'b5 landing round');
  assert.equal(landing.priorUndetermined, true, JSON.stringify(landing));
  await landReadyBatch(d, hx, landing, landing.staged);
  assert.equal(await rows(), 0, 'landing_reconcile 后该批成员的无结论账行未删');
});

// 返修 ①：迁移可重入——替换器“已替换过”只看替换文本（替换文本恰出现 times 次即跳过，不看锚点在不在）。
// 同一把库把迁移再执行一次，两个被替换函数的函数体必须不变。修前红：批视图、记账块、清账块三处替换文本
// 本身含锚点原文，重跑会再替换一次（重复 priorUndetermined、重复记账块、重复清账块）。
test('B⑥：迁移重入——同一库再执行一次迁移，ci_train_batch_view_v2 与 ci_train_batch_command_v2 函数体不变', async t => {
  const d = await drill(t);
  const migration = await readFile(new URL('../supabase/migrations/20261203200000_train_undetermined_cap_v1.sql',
    import.meta.url), 'utf8');
  const bodies = async () => d.one(d.admin, `select
    pg_get_functiondef('whimwren_private.ci_train_batch_view_v2(whimwren_private.ci_train_batches_v2)'::regprocedure) view_body,
    pg_get_functiondef('whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)'::regprocedure) command_body`);
  const before = await bodies();
  await d.admin.query(fromLegacy(migration));
  assert.deepEqual(await bodies(), before, '重入后函数体必须不变');
});

// 68ca9952 托管兜底（迁移 20261205100000_train_staging_hosted_v1）自身也可重入：再执行一次，它改过的批命令与运行登记函数体不变。
test('B⑥′：迁移重入——再执行一次 20261205100000_train_staging_hosted_v1，ci_train_batch_command_v2 与 ci_train_required_run_command_v2 函数体不变', async t => {
  const d = await drill(t);
  const migration = await readFile(new URL('../supabase/migrations/20261205100000_train_staging_hosted_v1.sql',
    import.meta.url), 'utf8');
  const bodies = async () => d.one(d.admin, `select
    pg_get_functiondef('whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)'::regprocedure) command_body,
    pg_get_functiondef('whimwren_private.ci_train_required_run_command_v2(whimwren_private.ci_nodes_v1,whimwren_private.ci_train_batches_v2,jsonb,jsonb)'::regprocedure) run_body`);
  const before = await bodies();
  // 20261231150000 起函数体里的暂存引用只有新名；历史迁移原文照旧，重跑时按新名代入。
  await d.admin.query(fromLegacy(migration).replaceAll('refs/heads/clued-train/', 'refs/heads/whimwren-train/'));
  assert.deepEqual(await bodies(), before, '重入后函数体必须不变');
});

// 任务 677be0ed（PLAN-train-batch-round-20261204 §3 方案 1，迁移 20261204235000_train_batch_round_v1）：批号加成批序号 round。
// 同一 base、同一组成员（含认领代次）第二次成批时，旧批号已被作废的批占用：组批、二分两半、子批改基后继三处建批点 round+1 重试到无冲突；
// 被未结批占用照旧 ci_head_lease_held，被已完成或已落地的批占用照旧 ci_head_lease_completed。批视图带出 round。
const keyOfView = (d, view, round) => trainBatchKey({ ...d.keyScope, baseSha: view.baseSha, members: view.members,
  sourceSha256: view.sourceSha256, policyVersion: view.policyVersion, round });

async function stageAt(d, hx, items, baseSha) {
  const staged = await d.stage(hx, items, { baseSha });
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  return { ...acquired, staged, baseSha, testSha: staged.testSha, requiredRunsSha256: acquired.requiredRunsSha256 };
}

// 二分出的 forming 子批走完封批、推暂存、登记运行（d.stage 在 batch_reserve 之后的同一段）。先让两个子批的持有到期再取前半
// （同一节点同时持有两个未结批会被 CI_NODE_CAPACITY_UNAVAILABLE 拒）。
async function stageChild(d, hx, child, label, runBase) {
  await d.admin.query(`update whimwren_private.ci_train_batches_v2 set expires_at=clock_timestamp()-interval '1 second'
    where parent_batch_id=$1`, [child.parentBatchId]);
  const held = await d.command(hx, 'batch_acquire', { batchId: child.batchId });
  const handle = batchOf(held);
  const testSha = d.sha(`child test ${label}`), policyVersion = held.policyVersion;
  const steps = [];
  for (const [i, member] of held.members.entries()) steps.push({ sha: i === held.members.length - 1 ? testSha : d.sha(`child step ${i} ${label}`),
    firstParent: i === 0 ? held.baseSha : steps[i - 1].sha, secondParent: member.headSha });
  assert.equal((await d.command(hx, 'batch_seal', { ...handle, testSha, treeSha: d.sha('tree'), steps, checksPolicyVersion: policyVersion })).state,
    'sealed');
  const generationRefOid = d.sha(`child marker ${label}`);
  assert.equal((await d.command(hx, 'staging_prepare', { ...handle, generationRefOid })).stagingState, 'reserved');
  assert.equal((await d.command(hx, 'staging_send', handle)).stagingState, 'sent');
  const runs = ['linux', 'windows'].map((platform, i) => ({ testSha, platform, policyVersion, runId: runBase + i,
    checkName: `fixture-${platform}`, checkRunId: runBase + 500 + i, appId: 15368, actorId: 501, attempt: 1,
    event: 'push', ref: 'refs/heads/whimwren-train/staging', workflow: TRAIN_STAGING_WORKFLOWS[platform] }));
  const observation = { testSha, generationRefOid, evidence_digest: d.digest(JSON.stringify(runs)) };
  assert.equal((await d.command(hx, 'staging_publish', { ...handle, observation })).state, 'waiting_checks');
  const again = await d.command(hx, 'batch_acquire', { batchId: child.batchId });
  for (const run of runs) assert.equal((await d.command(hx, 'required_run_register', { ...batchOf(again), run })).status, 'committed');
  const acquired = await d.command(hx, 'batch_read', { batchId: child.batchId });
  return { ...acquired, generation: again.generation, baseSha: held.baseSha, testSha, requiredRunsSha256: acquired.requiredRunsSha256 };
}

// S1（修前红：再组 [A]@X 被拒 ci_head_lease_completed）。
test('S1 单成员 [A]@X 无结论作废后再组 [A]@X：forming、round=2、priorUndetermined 真、批号等于客户端 trainBatchKey(round 2)', async t => {
  const { d, hx, items } = await setup(t, [1951]);
  const X = d.sha('s1 main X');
  const first = await stageAt(d, hx, items, X);
  assert.equal(first.round, 1, JSON.stringify(first));
  assert.equal(first.batchId, keyOfView(d, first), '第一轮批号不变（无 round）');
  assert.equal((await cleanupUndetermined(d, hx, first)).state, 'invalidated');
  // 占用者不是作废批：不加轮。第一轮那行暂改成已完成（模拟已落地的同号批）：找轮函数答 ci_head_lease_completed；
  // 组批整条命令也被拒（成员校验先于批号，答 ci_work_lease_stale），不新增批行。改回作废后再组。
  await d.admin.query(`update whimwren_private.ci_train_batches_v2 set state='completed' where batch_id=$1`, [first.batchId]);
  const probe = await d.one(d.admin, `select whimwren_private.ci_train_batch_round_v1(b) as r from whimwren_private.ci_train_batches_v2 b
    where b.batch_id=$1`, [first.batchId]);
  assert.equal(probe.r.error_code, 'ci_head_lease_completed', JSON.stringify(probe.r));
  const rows = async () => Number((await d.one(d.admin, 'select count(*) as n from whimwren_private.ci_train_batches_v2')).n);
  const before = await rows();
  const refused = await caught(d.command(hx, 'batch_reserve', { baseSha: X, members: membersOf(...items) }));
  assert.equal(refused.status, 'rejected', JSON.stringify(refused));
  assert.equal(await rows(), before);
  await d.admin.query(`update whimwren_private.ci_train_batches_v2 set state='invalidated' where batch_id=$1`, [first.batchId]);
  const again = await stageAt(d, hx, items, X);
  assert.equal(again.round, 2, JSON.stringify(again));
  assert.equal(again.priorUndetermined, true, JSON.stringify(again));
  assert.notEqual(again.batchId, first.batchId);
  assert.equal(again.batchId, keyOfView(d, again, 2));
  assert.equal((await d.one(d.admin, 'select round from whimwren_private.ci_train_batches_v2 where batch_id=$1', [again.batchId])).round, 2);
});

// S2（本次现场，修前红：无结论二分的前半 [A] 与第一轮 [A] 同批号，batch_bisect 被拒 ci_head_lease_completed）。
test('S2 [A]@X 无结论作废后组 [A,B]@X 再无结论二分：前半 [A] round 2 批号不同于第一轮，后半 [B] round 1；前半 priorUndetermined 真、后半假', async t => {
  const { d, hx, items } = await setup(t, [1961, 1962]);
  const X = d.sha('s2 main X');
  const first = await stageAt(d, hx, [items[0]], X);
  assert.equal((await cleanupUndetermined(d, hx, first)).state, 'invalidated');
  const pair = await stageAt(d, hx, items, X);
  assert.equal(pair.priorUndetermined, true, JSON.stringify(pair));
  const split = await caught(bisectUndetermined(d, hx, pair));
  assert.equal(split.state, 'forming', JSON.stringify(split));
  assert.deepEqual([split.members?.map(m => m.pr), split.round], [[1961], 2], JSON.stringify(split));
  assert.notEqual(split.batchId, first.batchId);
  assert.equal(split.batchId, keyOfView(d, split, 2));
  assert.deepEqual([split.sibling?.members?.map(m => m.pr), split.sibling?.round], [[1962], 1], JSON.stringify(split));
  assert.equal(split.sibling.batchId, keyOfView(d, split.sibling));
  assert.equal(split.priorUndetermined, true, JSON.stringify(split));
  assert.equal(split.sibling.priorUndetermined, false, JSON.stringify(split));
  const parent = await d.one(d.admin, 'select bisection from whimwren_private.ci_train_batches_v2 where batch_id=$1', [pair.batchId]);
  assert.deepEqual([parent.bisection.prefixBatchId, parent.bisection.suffixBatchId], [split.batchId, split.sibling.batchId]);
});

// S3（接 S2，修前红：S2 那一步就被拒，前半根本没有）。
test('S3 接 S2：前半 [A] 再无结论，batch_cleanup TRAIN_CHECK_UNDETERMINED_REPEATED 被接受，A 出队、并发槽记 failed', async t => {
  const { d, hx, items } = await setup(t, [1971, 1972]);
  const X = d.sha('s3 main X');
  const first = await stageAt(d, hx, [items[0]], X);
  assert.equal((await cleanupUndetermined(d, hx, first)).state, 'invalidated');
  const pair = await stageAt(d, hx, items, X);
  const split = await caught(bisectUndetermined(d, hx, pair));
  assert.equal(split.round, 2, JSON.stringify(split));
  const prefix = await stageChild(d, hx, split, 's3 prefix', 7100);
  assert.equal(prefix.priorUndetermined, true, JSON.stringify(prefix));
  const kicked = await cleanupRepeated(d, hx, prefix);
  assert.equal(kicked.state, 'invalidated', JSON.stringify(kicked));
  const joins = (await d.admin.query(`select pr::int,state from whimwren_private.ci_train_work_v2
    where project_id=$1 and action='merge_queue_join' order by pr`, [d.project])).rows;
  assert.deepEqual(joins.map(row => [row.pr, row.state]), [[1971, 'released'], [1972, 'completed']], JSON.stringify(joins));
  const slot = await d.one(d.admin, `select metadata from public.whimwren_audit_receipts
    where operation='work_claim_merge_slot_return' and metadata->>'why'='ci_failed' order by created_at desc limit 1`);
  assert.equal(slot?.metadata?.ref?.head_sha, items[0].head_sha, `并发槽未记 failed ${JSON.stringify(slot)}`);
  const settled = ((await d.command(hx, 'work_pending')).settled ?? []).filter(row => row.pr === 1971);
  assert.equal(settled[0]?.reason, 'TRAIN_CHECK_UNDETERMINED_REPEATED', JSON.stringify(settled));
});

// S4（修前红：表与视图没有 round，批号函数不认 round）。与客户端 C1（work/.../test/train-parallel-bisect.test.mjs）同一组固定输入。
test('S4 无冲突批 round=1、批号与旧公式相同（固定已知批号对照）；round=2 的批号与客户端 trainBatchKey 一致', async t => {
  const { d, hx, items } = await setup(t, [1981]);
  const fixed = { user_id: '00000000-0000-4000-8000-0000000000a1', project_id: '00000000-0000-4000-8000-0000000000a2', repository_id: 1,
    target_branch: 'main', base_sha: 'a'.repeat(40), source_manifest_sha256: 'c'.repeat(64), policy_version: 'policy-1',
    members: [{ pr: 7, headSha: 'b'.repeat(40), claimId: '00000007-2222-4333-8444-555555555555', fence: 3, epoch: 1 }] };
  const keyOf = async extra => (await d.one(d.admin, `select whimwren_private.ci_train_batch_key_v2(
    jsonb_populate_record(null::whimwren_private.ci_train_batches_v2,$1::jsonb)) k`, [JSON.stringify({ ...fixed, ...extra })])).k;
  const FIXED_BATCH_DIGEST = '02ce3bb21343c017ce1f0925f67cb0be0c99c8207fd43d89708f65c79a58077f';
  assert.equal(await keyOf({}), FIXED_BATCH_DIGEST, 'round 缺省（空）按 1');
  assert.equal(await keyOf({ round: 1 }), FIXED_BATCH_DIGEST);
  const client = { tenantId: fixed.user_id, projectId: fixed.project_id, repositoryId: 1, targetBranch: 'main', baseSha: fixed.base_sha,
    members: fixed.members, sourceSha256: fixed.source_manifest_sha256, policyVersion: fixed.policy_version };
  assert.equal(trainBatchKey(client), FIXED_BATCH_DIGEST);
  assert.equal(await keyOf({ round: 2 }), trainBatchKey({ ...client, round: 2 }));
  assert.notEqual(await keyOf({ round: 2 }), FIXED_BATCH_DIGEST);
  const staged = await stageAt(d, hx, items, d.sha('s4 main'));
  assert.equal(staged.round, 1, JSON.stringify(staged));
  assert.equal(staged.batchId, keyOfView(d, staged));
});

// 迁移可重入（锚点替换器见已替换过即跳过）：同一库再执行一次迁移，被改过的函数体都不变。
test('S5 迁移重入：再执行一次 20261204235000_train_batch_round_v1，批号、批视图、批命令、并行二分函数体不变', async t => {
  const d = await drill(t);
  const migration = await readFile(new URL('../supabase/migrations/20261204235000_train_batch_round_v1.sql', import.meta.url), 'utf8');
  const bodies = async () => d.one(d.admin, `select
    pg_get_functiondef('whimwren_private.ci_train_batch_key_v2(whimwren_private.ci_train_batches_v2)'::regprocedure) key_body,
    pg_get_functiondef('whimwren_private.ci_train_batch_view_v2(whimwren_private.ci_train_batches_v2)'::regprocedure) view_body,
    pg_get_functiondef('whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)'::regprocedure) command_body,
    pg_get_functiondef('whimwren_private.ci_train_batch_bisect_parallel_v1(whimwren_private.ci_nodes_v1,whimwren_private.ci_train_batches_v2,bigint,text,text,timestamptz,timestamptz,text,jsonb)'::regprocedure) bisect_body`);
  const before = await bodies();
  await d.admin.query(fromLegacy(migration));
  assert.deepEqual(await bodies(), before, '重入后函数体必须不变');
});
