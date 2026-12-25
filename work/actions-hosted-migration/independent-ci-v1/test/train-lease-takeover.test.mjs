// PLAN-85203b96 (lease expiry takeover): the batch lease (90 s, clued_private.ci_train_batches_v2) is the one lease on the merge path that
// another tick takes over once it runs out. Two additions, each red before it:
//   T1 drill: a member head commit with the trailer `Whimwren-Drill: batch-lease-expiry` -> the tick that acquires the batch at generation 2
//      abandons it (no batch_release, a ::notice::WHIMWREN_DRILL line, the tick counts as waiting); the lease runs out; the next tick takes it
//      over at generation 3 and lands it.
//   T2 B item: a tick that reads ci_head_lease_held with ci_retry_after at most 90 s away waits there and takes the batch over in the same call.
//   T3 regression: no trailer -> every tick releases; the next tick acquires at once.
// The clock is Date (mock timers), as the other train-world cases do; T2 also mocks setTimeout, the default sleep of runSharedTrain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NOW, EXECUTOR, MEMBERS, SCOPE, world, hostedTick } from './train-world.mjs';
import * as hostedEntry from '../../../../scripts/ci/whimwren-train-hosted.mjs';

const DRILL = 'Whimwren-Drill: batch-lease-expiry';
const two = [MEMBERS[0], MEMBERS[1]];
const captureNotices = t => {
  const lines = [];
  t.mock.method(console, 'log', (...args) => { lines.push(args.join(' ')); });
  return lines;
};
const acquires = w => w.log.filter(action => action === 'batch_acquire').length;

test('T1 演练：头提交带 trailer，代次 2 的拍放弃不归还；到期前不取得；到期后的拍取得代次 3 并落地一次', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const notices = captureNotices(t);
  const w = world({ app: EXECUTOR, members: two, headMessages: { 41: `fix: x\n\n${DRILL}\n` } });
  const first = await hostedTick(w, [], { full: true });
  const drilled = notices.filter(line => line.startsWith('::notice::WHIMWREN_DRILL batch-lease-expiry abandoned'));
  assert.equal(drilled.length, 1, JSON.stringify(notices));
  assert.match(drilled[0], /generation=2 expires_at=\d{4}-/);
  assert.equal(hostedEntry.hostedTickFailure(first), null);
  assert.equal(first.stage10, 'TRAIN_FRONT_BATCH_RUNNING');
  const releasesA = w.log.filter(action => action === 'batch_release').length;
  assert.equal(acquires(w), 1, '拍 A 内取得过代次 2');
  w.finish(w.refs.staging, 'green');
  t.mock.timers.tick(30_000);
  const pendingB = await w.server({ protocol_version: 2, action: 'work_pending', scope: SCOPE.contextKey });
  assert.ok(!pendingB.work.some(item => item.action === 'batch_acquire'), '+30 秒租约未到期：待办里没有可接的批');
  assert.ok(pendingB.active_batch, '批没有归还，仍是未结批');
  assert.deepEqual(w.effects.main, [], '到期前 main 不动');
  assert.equal(w.log.filter(action => action === 'batch_release').length, releasesA, '拍 A 没有归还');
  const acquiredBefore = acquires(w);
  t.mock.timers.tick(61_000);
  await hostedTick(w, [], { full: true });
  assert.ok(acquires(w) > acquiredBefore, '拍 C 到期后取得（代次 3）');
  assert.equal(w.effects.main.length, 1, '落地一次');
  assert.equal(w.effects.main[0], w.refs.main);
  assert.equal(notices.filter(line => line.includes('WHIMWREN_DRILL')).length, 1, '代次 3 不再放弃');
});

test('T2 B 项：读到 ci_head_lease_held 带 ci_retry_after 且 ≤90 秒，本拍原地等到点并取得代次 3', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const w = world({ app: EXECUTOR, members: two });
  const server = w.server;
  let dead = true;
  // 拍 A 死在持批中：封批后推暂存前抛错、归还也没发出（同进程被杀）。
  w.server = async payload => {
    if (dead && payload.action === 'batch_release') return {};
    if (dead && payload.action === 'staging_prepare') throw new Error('hosted_train_rpc_500');
    return server(payload);
  };
  await hostedTick(w, [], { strictLog: false }).catch(() => {});
  dead = false;
  t.mock.timers.tick(30_000);
  const before = acquires(w);
  let done = false;
  const call = hostedTick(w, [], { strictLog: false, full: true }).finally(() => { done = true; });
  // 拨时钟代替真等：每让出一次事件循环拨 1 秒，直到这一拍返回。
  for (let turns = 0; !done && turns < 400; turns++) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(1_000); }
  assert.ok(done, '这一拍不得悬着');
  await call;
  assert.ok(acquires(w) > before, '拍 B 在同一次调用里取得');
  assert.equal(w.batch.generation, 3, '拍 B 在同一次调用里等到点并取得代次 3');
  assert.ok(Date.now() >= NOW + 90_000, '到点之后才取得');
});

test('T2b B 项（回复路径）：待办列出的批 batch_acquire 答 ci_head_lease_held 带 ci_retry_after ≤90 秒：等到点后重取得到代次 3', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const w = world({ app: EXECUTOR, members: two });
  const server = w.server;
  let dead = true, listHeld = false;
  w.server = async payload => {
    if (dead && payload.action === 'batch_release') return {};
    if (dead && payload.action === 'staging_prepare') throw new Error('hosted_train_rpc_500');
    const reply = await server(payload);
    // 待办把仍被持着的批也列成可接（竞态：列出后到期点才到），取批时答 lease held。
    if (listHeld && payload.action === 'work_pending' && reply.active_batch && !reply.work.length)
      return { ...reply, work: [{ action: 'batch_acquire', batchId: reply.active_batch_id, state: 'forming', member_count: 2 }] };
    return reply;
  };
  await hostedTick(w, [], { strictLog: false }).catch(() => {});
  dead = false;
  listHeld = true;
  t.mock.timers.tick(30_000);
  const before = acquires(w);
  let done = false;
  const call = hostedTick(w, [], { strictLog: false, full: true }).finally(() => { done = true; });
  for (let turns = 0; !done && turns < 400; turns++) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(1_000); }
  assert.ok(done, '这一拍不得悬着');
  await call;
  assert.equal(w.batch.generation, 3, '第一次被拒，等到点后重取得到代次 3');
  assert.ok(Date.now() >= NOW + 90_000);
});

test('T3 回归：头提交没有 trailer，拍拍归还，下一拍立即取得', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const notices = captureNotices(t);
  const w = world({ app: EXECUTOR, members: two, headMessages: { 41: 'fix: x\n\nsome body\n' } });
  await hostedTick(w, []);
  w.finish(w.refs.staging, 'green');
  t.mock.timers.tick(30_000);
  await hostedTick(w, []);
  assert.deepEqual(notices.filter(line => line.includes('WHIMWREN_DRILL')), []);
  assert.equal(w.effects.main.length, 1, '+30 秒的下一拍就落地：上一拍已归还');
});
