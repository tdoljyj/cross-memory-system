// 块 E 永久演练器的测试（PLAN-train-v3-20261202.md §7 块 E）：judge 的四条判据，与一次小规模的端到端演练。
// 演练器把真实列车代码放在虚拟时钟上跑，本文件不碰真实时钟（scripts/ci/train-rehearsal.mjs 自己覆写并还原）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { judge, rehearse } from '../../../../scripts/ci/train-rehearsal.mjs';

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
