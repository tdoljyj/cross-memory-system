import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as heartbeat from '../src/companion-heartbeat.mjs';

const MIN = 60_000;
const NOW = Date.parse('2026-11-26T01:47:00Z');
const head = pr => pr.toString(16).padStart(40, '0');
const pull = pr => ({ pr, headSha: head(pr), eligible: true });
const row = pr => ({ pr, headSha: head(pr), state: 'QUEUED', position: 1,
  deferred: 'SAFE_POINT_READMISSION', since: NOW - 40 * MIN, eta: NOW + MIN });
const board = (overrides = {}) => ({
  writtenAt: NOW, node: { name: 'turing', mode: 'ACTIVE', source: 'a'.repeat(12) },
  executor: { state: 'IDLE', since: NOW - 40 * MIN }, current: null, pending: [], recent: [],
  backfill: { complete: true }, train: { enabled: 'off', last: null }, ...overrides,
});
const queue = () => import('../src/queue-report.mjs');

// PR-A (task 53326f79, plan S8 癸′-2 2.1): the slimmed resident runs no batch and takes no trigger, so queue-report.mjs reports one
// constant empty view. What is left asserts that view itself: no current batch, no queue rows, no stall, whatever the board says.
test('the node reports the constant empty queue view the merge queue page and fleet_idle_v1 read', async () => {
  const { queueReport, queueStall } = await queue();
  const status = board({ pending: [row(1365)], current: { pr: 1365, headSha: head(1365), stage: 2 }, paused: true,
    intakePause: { until: NOW + MIN, holders: [{ holder: 'owner', since: NOW - MIN, until: NOW + MIN }] },
    versions: { consistent: true, installedPackage: { status: 'verified', packageGeneration: 8 } },
    privateText: 'secret source text', confirmUrl: 'secret source text' });
  const view = queueReport({ status, pulls: [pull(1366), pull(1367)], now: NOW });
  assert.equal(view.contract, 'clued.merge-queue-node-view/1');
  assert.deepEqual([view.node.name, view.node.mode, view.node.source, view.node.generation], ['turing', 'STANDBY', 'a'.repeat(12), null]);
  assert.equal(view.node.consistent, true);
  // 队列、当前批次、提醒、停滞都恒空：节点不再跑批次。
  assert.deepEqual([view.current, view.pending, view.unqueued, view.alerts, view.stall, view.breaker, view.queueHold, view.halt],
    [null, [], [], [], null, null, null, null]);
  assert.deepEqual(view.train, { enabled: null, last: null });
  assert.equal(view.executor.state, 'IDLE');
  // 板子上仍读得到的两件事照原样上报：暂停与接新暂停。
  assert.equal(view.paused, true);
  assert.deepEqual(view.intakePause.holders, [{ holder: 'owner', since: NOW - MIN, until: NOW + MIN }]);
  // 视图是有界白名单：不收自由文本，不超过 32 KiB。
  const json = JSON.stringify(view);
  assert.doesNotMatch(json, /secret source text|confirmUrl|eta|writtenAt/);
  assert.ok(Buffer.byteLength(json) <= 32 * 1024);
  // 读不到状态：同一份空视图，只是什么都不知道。
  const unknown = queueReport({ status: null });
  assert.deepEqual([unknown.node.name, unknown.executor, unknown.paused, unknown.intakePause, unknown.current, unknown.pending],
    [null, null, false, null, null, []]);
  // 停止探测：一个不跑批次的节点没有可报的停滞。
  assert.equal(queueStall(status, [pull(1366)], NOW), null);
  assert.equal(queueStall(null, [], NOW), null);
});

test('queue reports only changes, keep alive at 10 minutes and retry a failed send on the next pass', async () => {
  const { QueueReporter } = await queue();
  let now = NOW;
  let reply = { status: 200, data: { status: 'ok' } };
  const sends = [];
  const reporter = new QueueReporter({ scope: 'global', readToken: async () => 'token', clock: () => now,
    transport: async ({ payload }, { token }) => { sends.push({ payload, token }); return reply; } });
  const step = (state = 'IDLE') => reporter.step({ status: board({ writtenAt: now, pending: [{ ...row(1), eta: now + MIN }],
    executor: { state, since: NOW - 40 * MIN } }), pulls: [pull(2)] });
  assert.equal(await step(), true);
  now += 10 * MIN - 1;
  assert.equal(await step(), false);
  now += 1;
  assert.equal(await step(), true);
  assert.deepEqual(sends.map(s => s.payload.action), ['ci_queue_report', 'ci_queue_report']);
  assert.equal(sends[0].payload.scope, 'global');
  assert.deepEqual(Object.keys(sends[0].payload).sort(), ['action', 'scope', 'view']);
  assert.deepEqual(sends[0].payload.view, sends[1].payload.view);
  assert.equal(sends[0].token, 'token');
  reply = { status: 503, data: null };
  assert.equal(await step('WAITING'), false);
  now += 30_000;
  reply = { status: 200, data: { status: 'ok' } };
  assert.equal(await step('WAITING'), true);
  assert.equal(sends.length, 4);
  assert.notDeepEqual(sends[1].payload.view, sends[2].payload.view);
  assert.equal(sends[2].payload.view.executor.state, sends[3].payload.view.executor.state);
});

test('old command doors suppress sends for one hour from the refusal', async () => {
  const { QueueReporter } = await queue();
  for (const reply of [{ status: 200, data: { status: 'rejected', error_code: 'heartbeat_connection_only' } },
    { status: 400, data: { code: '22023', message: 'work_claim_action_invalid' } }]) {
    let now = NOW, calls = 0;
    const reporter = new QueueReporter({ scope: 'global', readToken: async () => 'token', clock: () => now,
      transport: async () => { calls++; now += 1000; return reply; } });
    const step = () => reporter.step({ status: board({ writtenAt: now }) });
    assert.equal(await step(), false);
    now += 60 * MIN - 1;
    assert.equal(await step(), false);
    assert.equal(calls, 1);
    now += 1;
    assert.equal(await step(), false);
    assert.equal(calls, 2);
  }
});

test('the shared request sends the queue action through the existing RPC and hashes the token', async () => {
  const calls = [];
  const send = heartbeat.supabaseCiCommandRequest({ supabaseUrl: 'https://example.supabase.co', publishableKey: 'sb_publishable_key',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { status: 200, text: async () => '{"status":"ok"}' };
    } });
  const payload = { action: 'ci_queue_report', scope: 'global', view: {} };
  assert.deepEqual(await send({ payload }, { token: 'abc' }), { status: 200, data: { status: 'ok' } });
  assert.match(calls[0].url, /\/rest\/v1\/rpc\/clued_work_verify_v1$/);
  assert.deepEqual(JSON.parse(calls[0].options.body), { p_input: payload,
    p_token_hash: createHash('sha256').update('abc').digest('hex') });
});


