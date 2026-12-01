// 己″ 服务端并行二分（迁移 20261201170000）的事实：batch_bisect 一次拆出前后两半两个子批；放开 ci_train_batches_v2_open_target
// 为“同一父批最多两个未结子批”；work_pending 带回 active_batch_ids、父批号、是否前半与 recovery_actor_id。
import test from 'node:test';
import assert from 'node:assert/strict';
import { drill, batchOf } from './merge-train-rollout-db.test.mjs';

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
  await d.admin.query(`insert into clued_private.ci_train_batch_limit_v1 as l
    (user_id,project_id,repository_id,target_branch,batch_max) values($1,$2,$3,'main',5)
    on conflict (user_id,project_id,repository_id,target_branch) do update set batch_max=excluded.batch_max`,
  [d.user, d.project, d.repositoryId]);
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

test('己″ 服务端：4 成员批一次拆出前后两半两个子批，父批作废、两半都指向父批', async t => {
  const { d, hx, items } = await setup(t, [1781, 1782, 1783, 1784]);
  const split = await redBatch(d, hx, items);
  assert.equal(split.state, 'forming', JSON.stringify(split));
  assert.deepEqual(split.members.map(m => m.pr), [1781, 1782], JSON.stringify(split));
  assert.equal(split.sibling?.state, 'forming', JSON.stringify(split));
  assert.deepEqual(split.sibling.members.map(m => m.pr), [1783, 1784], JSON.stringify(split));
  const rows = (await d.admin.query(`select batch_id,parent_batch_id,state,members from clued_private.ci_train_batches_v2
    where project_id=$1 and state<>'invalidated' order by batch_id`, [d.project])).rows;
  assert.equal(rows.length, 2, JSON.stringify(rows));
  for (const row of rows) {
    assert.equal(row.parent_batch_id, split.parentBatchId, JSON.stringify(row));
    assert.equal(row.state, 'forming', JSON.stringify(row));
  }
  const parent = await d.one(d.admin, 'select state,bisection from clued_private.ci_train_batches_v2 where batch_id=$1',
    [split.parentBatchId]);
  assert.equal(parent.state, 'invalidated', JSON.stringify(parent));
  assert.equal(parent.bisection.prefixBatchId, split.batchId, JSON.stringify(parent));
  assert.equal(parent.bisection.suffixBatchId, split.sibling.batchId, JSON.stringify(parent));
});

test('己″ 服务端：同一父批两个子批可同时未结；work_pending 带回两个未结批号并标出前半', async t => {
  const { d, hx, items } = await setup(t, [1791, 1792, 1793, 1794]);
  const split = await redBatch(d, hx, items);
  assert.equal(split.state, 'forming', JSON.stringify(split));
  await d.admin.query(`update clued_private.ci_train_batches_v2 set expires_at=clock_timestamp()-interval '1 second'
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
    'clued_private.ci_train_batch_bisect_parallel_v1(clued_private.ci_nodes_v1,clued_private.ci_train_batches_v2,bigint,text,text,timestamptz,timestamptz,text,jsonb)'
  ) is not null present`);
  assert.equal(present, true, '并行二分函数不存在');
  for (const role of ['anon', 'authenticated', 'service_role', 'clued_worker_gateway']) {
    const { f } = await d.one(d.admin, `select has_function_privilege($1,
      'clued_private.ci_train_batch_bisect_parallel_v1(clued_private.ci_nodes_v1,clued_private.ci_train_batches_v2,bigint,text,text,timestamptz,timestamptz,text,jsonb)',
      'EXECUTE') f`, [role]);
    assert.equal(f, false, `${role} 能执行并行二分函数`);
  }
  const indexes = (await d.admin.query(`select indexname,indexdef from pg_indexes where schemaname='clued_private'
    and indexname in ('ci_train_batches_v2_open_target','ci_train_batches_v2_open_child_target') order by indexname`)).rows;
  assert.equal(indexes.length, 2, JSON.stringify(indexes));
  const openTarget = indexes.find(row => row.indexname === 'ci_train_batches_v2_open_target');
  const openChild = indexes.find(row => row.indexname === 'ci_train_batches_v2_open_child_target');
  assert.match(openTarget.indexdef, /parent_batch_id IS NULL/);
  assert.match(openChild.indexdef, /\(\(\(members -> 0\) ->> 'pr'::text\)\)/);
});

test('己″ 服务端：批视图带出 checksStartedAt；未定作废（TRAIN_CHECK_UNDETERMINED）可清、不减批上限', async t => {
  const { d, hx, items } = await setup(t, [1811, 1812]);
  const staged = await d.stage(hx, items);
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  assert.ok(Number.isFinite(Date.parse(staged.checksStartedAt ?? '')), JSON.stringify(staged));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  const cleanup = await d.command(hx, 'batch_cleanup', { ...batchOf(acquired), reason: 'TRAIN_CHECK_UNDETERMINED',
    observedBaseSha: staged.baseSha, testSha: staged.testSha });
  assert.equal(cleanup.state, 'invalidated', JSON.stringify(cleanup));
  const { batch_max: limit } = await d.one(d.admin, `select batch_max from clued_private.ci_train_batch_limit_v1
    where user_id=$1 and project_id=$2 and repository_id=$3 and target_branch=$4`,
  [d.user, d.project, d.repositoryId, 'main']);
  assert.equal(limit, 5, '未定作废不是红，不减批上限');
});

test('己″ PR-B：子批 RESIDENT_BASE_MOVED 建后继（base 换当前 main），同父批未结子批仍不超过两个；有未结子批时 batch_reserve 被拒', async t => {
  const { d, hx, items } = await setup(t, [1831, 1832, 1833, 1834]);
  const split = await redBatch(d, hx, items);
  assert.equal(split.state, 'forming', JSON.stringify(split));
  // 有未结子批时，新顶层批的 batch_reserve 回到旧口径：任何未结批都挡（ci_head_lease_held）。
  const refused = await d.command(hx, 'batch_reserve', { baseSha: d.sha('new top base'), members: membersOf(items[0]) })
    .catch(error => ({ error_code: String(error?.message ?? error).includes('CI_NODE_CAPACITY_UNAVAILABLE') ? 'CI_NODE_CAPACITY_UNAVAILABLE' : String(error?.message ?? error) }));
  assert.equal(refused.error_code, 'ci_head_lease_held', JSON.stringify(refused));
  await d.admin.query(`update clued_private.ci_train_batches_v2 set expires_at=clock_timestamp()-interval '1 second'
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
  const open = (await d.admin.query(`select batch_id,parent_batch_id,base_sha,state from clued_private.ci_train_batches_v2
    where project_id=$1 and state not in ('completed','invalidated') order by batch_id`, [d.project])).rows;
  assert.equal(open.length, 2, JSON.stringify(open));
  assert.ok(open.some(row => row.batch_id === cleanup.successor.batchId && row.base_sha === movedMain && row.parent_batch_id === split.parentBatchId),
    JSON.stringify(open));
});
