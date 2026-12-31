// 任务 674630b7 第 1 项：执行机名额不足时列车的两条取租约入口（组批/取批、队首与队列的工作租约）不再
// raise CI_NODE_CAPACITY_UNAVAILABLE（PostgREST 映射成 HTTP 500，列车整轮 hosted_train_rpc_500），改成可重试的结构化拒绝。
// 客户端部分：把数据库的真实回复交给真正的列车代码（hostedBeat → runTrain，世界用 train-world.mjs），按“等下一拍”处理。
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, claimed, membersOf, leaseOf } from './train-executor-db-fixtures.mjs';
import { EXECUTOR, NOW, MEMBERS, world, hostedTick } from '../../../work/actions-hosted-migration/independent-ci-v1/test/train-world.mjs';
import * as hostedEntry from '../../../scripts/ci/whimwren-train-hosted.mjs';

const CODE = 'CI_NODE_CAPACITY_UNAVAILABLE';

// 一次拒绝前后逐行对照的表：批（含成员）、成员回执、工作租约，以及审计回执条数。
const written = async d => d.one(d.admin, `select
  (select jsonb_agg(to_jsonb(x) order by to_jsonb(x)::text) from whimwren_private.ci_train_batches_v2 x) batches,
  (select jsonb_agg(to_jsonb(x) order by to_jsonb(x)::text) from whimwren_private.ci_train_member_receipts_v2 x) members,
  (select jsonb_agg(to_jsonb(x) order by to_jsonb(x)::text) from whimwren_private.ci_train_work_v2 x) work,
  (select count(*)::int from public.whimwren_audit_receipts) receipts`);

// 名额不足的回复：客户端认得的可重试码在 error_code，明确原因在 reason，ci_retry_after 是挡住名额的那条租约的到期点。
async function assertCapacity(d, reply, until) {
  assert.deepEqual([reply.status, reply.error_code, reply.reason, reply.retryable],
    ['rejected', 'ci_head_lease_held', CODE, true], JSON.stringify(reply));
  assert.equal(Date.parse(reply.ci_retry_after), until.getTime(), JSON.stringify(reply));
  assert.equal(reply.batchId, undefined, JSON.stringify(reply));
}

// 把占名额的工作租约定到 4 分钟后（超过列车原地等待的 90 秒），返回它的到期点。
const hold = async (d, workKey) => (await d.one(d.admin, `update whimwren_private.ci_train_work_v2
  set expires_at=date_trunc('milliseconds',clock_timestamp())+interval '4 minutes' where work_key=$1 returning expires_at`,
[workKey])).expires_at;

test('托管执行者手上有工作租约：batch_reserve 与第二条工作租约返回可重试拒绝，什么都不写；归还后原命令成功', async t => {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  const first = await claimed(d, 1787), second = await claimed(d, 1788);
  const grant = await d.command(hx, 'queue_action_acquire', { ...first, purpose: 'claim_lease_extend' });
  assert.equal(grant.status, 'leased', JSON.stringify(grant));
  const until = await hold(d, grant.work_key);
  const before = await written(d);
  const reserve = () => d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(first, second) });
  await assertCapacity(d, await reserve(), until);
  await assertCapacity(d, await d.command(hx, 'queue_action_acquire', { ...second, purpose: 'claim_lease_extend' }), until);
  assert.deepEqual(await written(d), before);
  await d.command(hx, 'work_release', leaseOf(grant));
  const batch = await reserve();
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
});

test('已归还的批在执行者手上另有工作租约时 batch_acquire：可重试拒绝，批的代次与成员不动', async t => {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  const first = await claimed(d, 1787), second = await claimed(d, 1788);
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(first) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  await d.command(hx, 'batch_release', { batchId: batch.batchId, generation: batch.generation });
  const grant = await d.command(hx, 'queue_action_acquire', { ...second, purpose: 'claim_lease_extend' });
  assert.equal(grant.status, 'leased', JSON.stringify(grant));
  const until = await hold(d, grant.work_key);
  const before = await written(d);
  await assertCapacity(d, await d.command(hx, 'batch_acquire', { batchId: batch.batchId }), until);
  assert.deepEqual(await written(d), before);
});

test('节点签名入口：手上有租约时第二个 head_acquire 返回可重试拒绝，什么都不写', async t => {
  const { d, nodes: [node] } = await setup(t);
  const first = d.head(1787), second = d.head(1788);
  await d.authorize(first);
  const grant = await d.command(node, 'head_acquire', first);
  assert.equal(grant.status, 'leased', JSON.stringify(grant));
  const until = await hold(d, grant.work_key);
  await d.authorize(second);
  const before = await written(d);
  await assertCapacity(d, await d.command(node, 'head_acquire', second), until);
  assert.deepEqual(await written(d), before);
});

// 数据库在名额不足时给托管列车的实际结果：修后是回复本身；修前命令抛错，托管端口看到的是 HTTP 500。
// retryInMs：回复里的到期点距数据库此刻多远，搬到假时钟上用。
async function databaseReply(t) {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  const first = await claimed(d, 1787), second = await claimed(d, 1788);
  const grant = await d.command(hx, 'queue_action_acquire', { ...first, purpose: 'claim_lease_extend' });
  assert.equal(grant.status, 'leased', JSON.stringify(grant));
  await hold(d, grant.work_key);
  try {
    const { now } = await d.one(d.admin, 'select clock_timestamp() now');
    const reply = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(second) });
    return { reply, retryInMs: Date.parse(reply.ci_retry_after) - now.getTime() };
  } catch (error) {
    t.diagnostic(`database raised: ${error.code} ${error.message}`);
    return { raised: true };
  }
}
// 前 times 次 action 由数据库的回复顶替，之后放行给世界自己的服务端。
function intercept(w, action, database, { times = 1, retryInMs = database.retryInMs } = {}) {
  const server = w.server;
  let left = times;
  w.server = async payload => {
    if (payload.action !== action || left === 0) return server(payload);
    left--;
    w.log.push(`${action}:capacity`);
    if (database.raised) throw new Error('hosted_train_rpc_500');
    return { ...database.reply, ci_retry_after: new Date(Date.now() + retryInMs).toISOString() };
  };
}
// 名额不足不得引出任何清批、拆批、退成员或落地动作。
const assertUntouched = (w, result) => {
  assert.equal(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result));
  assert.notEqual(result.stage10, 'TRAIN_SOURCE_UNREADABLE', JSON.stringify(result));
  assert.deepEqual(w.log.filter(a => ['batch_cleanup', 'batch_bisect', 'merge_slot_return', 'batch_seal', 'staging_prepare'].includes(a)), []);
  assert.deepEqual(w.effects.main, []);
};

test('真正的列车代码：batch_reserve 收到名额不足的回复，本拍按等待收手，下一拍照常组批', async t => {
  const database = await databaseReply(t);
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0], MEMBERS[1]] });
  intercept(w, 'batch_reserve', database);
  const waited = await hostedTick(w, [], { strictLog: false, full: true });
  assert.ok(w.log.includes('batch_reserve:capacity'), JSON.stringify(w.log));
  assertUntouched(w, waited);
  assert.equal(w.batch ?? null, null);
  t.mock.timers.tick(30_000);
  await hostedTick(w, [], { strictLog: false, full: true });
  assert.ok(w.log.includes('staging_prepare'), JSON.stringify(w.log));
});

test('真正的列车代码：到期点在 90 秒内时本拍原地等到点、不判红，组批留给下一拍', async t => {
  const database = await databaseReply(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0], MEMBERS[1]] });
  intercept(w, 'batch_reserve', database, { retryInMs: 30_000 });
  let done = false;
  const call = hostedTick(w, [], { strictLog: false, full: true }).finally(() => { done = true; });
  for (let turns = 0; !done && turns < 400; turns++) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(1_000); }
  assert.ok(done, '这一拍不得悬着');
  const result = await call;
  assert.equal(hostedEntry.hostedTickFailure(result), null, JSON.stringify(result));
  assert.ok(Date.now() >= NOW + 30_000);
  assert.deepEqual(w.log.filter(a => ['batch_cleanup', 'batch_bisect', 'merge_slot_return'].includes(a)), []);
});

test('真正的列车代码：batch_acquire 收到名额不足的回复，批原样留着，不清批不退成员', async t => {
  const database = await databaseReply(t);
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0], MEMBERS[1]] });
  await hostedTick(w, [], { strictLog: false });
  w.finish(w.refs.staging, 'green');
  t.mock.timers.tick(30_000);
  const state = w.batch.state, generation = w.batch.generation;
  const from = w.log.length;
  intercept(w, 'batch_acquire', database, { times: Infinity });
  const waited = await hostedTick(w, [], { strictLog: false, full: true });
  const sent = w.log.slice(from);
  assert.ok(sent.includes('batch_acquire:capacity'), JSON.stringify(sent));
  assert.equal(hostedEntry.hostedTickFailure(waited), null, JSON.stringify(waited));
  assert.notEqual(waited.stage10, 'TRAIN_SOURCE_UNREADABLE', JSON.stringify(waited));
  assert.deepEqual(sent.filter(a => ['batch_cleanup', 'batch_bisect', 'merge_slot_return', 'batch_reserve'].includes(a)), []);
  assert.deepEqual([w.batch.state, w.batch.generation], [state, generation]);
  assert.deepEqual(w.effects.main, []);
});
