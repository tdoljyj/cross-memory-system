// 块 E 永久演练器的测试（PLAN-train-v3-20261202.md §7 块 E）：judge 的四条判据，与一次小规模的端到端演练。
// 演练器把真实列车代码放在虚拟时钟上跑，本文件不碰真实时钟（scripts/ci/train-rehearsal.mjs 自己覆写并还原）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { judge, rehearse } from '../../../../scripts/ci/train-rehearsal.mjs';
import { EXECUTOR, SCOPE, sha, world } from './train-world.mjs';

// 一个全达标的汇总（附录 B 的字段 + mergesPerDay、waitingPrevBatchShare）。
const good = {
  scen: 'cron', seed: 7, n: 2, landed: 2, kicked: 0, notLanded: 0,
  p50: 12, p90: 25, max: 30, mainStall: 40, ticks: 20, calls: 30,
  src: { cron: 20 }, dec: { 等待: 25, 落地: 2 }, staged: 2, runnerMin: 120,
  checksRunning: 25, workNothingRunning: 2, noProgress3: 0,
  mergesPerDay: 2, waitingPrevBatchShare: 0.12,
};
const APPENDIX_FIELDS = ['scen', 'seed', 'n', 'landed', 'kicked', 'notLanded', 'p50', 'p90', 'max', 'mainStall', 'ticks', 'calls',
  'src', 'dec', 'staged', 'runnerMin', 'checksRunning', 'workNothingRunning', 'noProgress3'];
const EXTRA_FIELDS = ['mergesPerDay', 'waitingPrevBatchShare'];

test('judge：全部达标返回 ok', () => {
  assert.deepEqual(judge(good), { ok: true, failed: [] });
});

test('judge：noProgress3 为 1 时点名 noProgress3', () => {
  const verdict = judge({ ...good, noProgress3: 1 });
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.failed, ['noProgress3']);
});

test('judge：p90 为 31 时点名 p90', () => {
  const verdict = judge({ ...good, p90: 31 });
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.failed, ['p90']);
});

test('judge：多项不符一次列全', () => {
  const verdict = judge({ ...good, notLanded: 1, noProgress3: 2, p90: 40, mainStall: 80 });
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.failed, ['notLanded', 'noProgress3', 'p90', 'mainStall']);
});

test('端到端：两个到达、event 拍、种子 7、纯虚拟时钟跑完并给出汇总', async () => {
  const summary = await rehearse({ arrivals: [0, 3], ticks: 'event', seed: 7, scale: 0 });
  for (const key of [...APPENDIX_FIELDS, ...EXTRA_FIELDS]) assert.ok(key in summary, `汇总缺字段 ${key}`);
  assert.equal(summary.landed + summary.kicked + summary.notLanded, 2);
  assert.equal(summary.n, 2);
  assert.equal(summary.scen, 'event');
  assert.equal(summary.seed, 7);
});

// E-a 夹具队列截到 10（块 E 要做 1）：服务端 ready_queue 是 order by rank,q.pr limit 10
// （merge_train_control_v2.sql:1287），夹具 work_pending 的 queue 同样只回前 10 个。
test('E-a 夹具 work_pending 的队列只回前 10 个排队成员', async () => {
  const members = Array.from({ length: 12 }, (_, i) => ({ pr: 100 + i, headSha: sha('head ' + (100 + i)),
    claimId: String(100 + i).padStart(8, '0') + '-2222-4333-8444-555555555555', fence: 3, epoch: 1 }));
  const w = world({ app: EXECUTOR, members });
  const pending = await w.server({ action: 'work_pending', scope: SCOPE.contextKey, protocol_version: 2 });
  assert.equal(pending.queue.length, 10);
  assert.deepEqual(pending.queue.map((m) => m.pr), members.slice(0, 10).map((m) => m.pr));
  assert.deepEqual(pending.queue.map((m) => m.position), Array.from({ length: 10 }, (_, i) => i + 1));
});

// E-b 漂移场景端到端（块 E 要做 2/3）：默认 29 个到达、种子 7、纯虚拟时钟。每次退回都有评论，判据全过。
test('E-b 漂移场景：退回都有评论、judge 全过', async () => {
  const s = await rehearse({ scenario: 'drift', seed: 7, scale: 0 });
  console.log('E-b drift 汇总 ' + JSON.stringify(s));
  assert.ok(s.returned > 0, JSON.stringify(s));
  assert.equal(s.withComment, s.returned, JSON.stringify(s));
  assert.equal(judge(s).ok, true, JSON.stringify(judge(s)) + ' ' + JSON.stringify(s));
});

// E-c 丢拍场景端到端：dead 窗口连丢 35 分钟 + 事件丢 1/281，仍全部落地、最长无声不超 35 分钟。
test('E-c 丢拍场景：全部落地、最长无声不超 35 分钟、judge 全过', async () => {
  const s = await rehearse({ scenario: 'loss', seed: 7, scale: 0 });
  console.log('E-c loss 汇总 ' + JSON.stringify(s));
  assert.equal(s.notLanded, 0, JSON.stringify(s));
  assert.ok(s.idleMaxMin <= 35, JSON.stringify(s));
  assert.equal(judge(s).ok, true, JSON.stringify(judge(s)) + ' ' + JSON.stringify(s));
});

// E-d judge 按 scenario 判：drift 的退回评论与漂移 P90，loss 的最长无声，多项一次列全。
test('E-d judge：drift 的 driftComment/driftP90 与 loss 的 silence', () => {
  const drift = judge({ ...good, scenario: 'drift', drift: 1, returned: 2, withComment: 1, driftP90: 90, lostEv: 0, idleMaxMin: 10 });
  assert.equal(drift.ok, false);
  assert.deepEqual(drift.failed, ['driftComment', 'driftP90']);
  const loss = judge({ ...good, scenario: 'loss', drift: 0, returned: 0, withComment: 0, driftP90: null, lostEv: 3, idleMaxMin: 40 });
  assert.equal(loss.ok, false);
  assert.deepEqual(loss.failed, ['silence']);
});
