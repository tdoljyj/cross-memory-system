// The companion's node heartbeat (step 3c-2b, DESIGN §41.6a) over a transport test double: what it reports, when it sends,
// the notifications, the take-over comment once per receipt; and the one wire call against a fake fetch.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { CompanionHeartbeat, FAILOVER_SILENCE_MINUTES, HANDOVER_MARKER, HEARTBEAT_RPC, NODE_HEARTBEAT_EVERY_MS, WATCHDOG_STALE_MS, handoverComment, heartbeatPayload, parseHeartbeatReply,
  readHeartbeatToken, serviceRunningFrom, supabaseHeartbeatTransport } from '../src/companion-heartbeat.mjs';
import { companionHeartbeat, HEARTBEAT_LANE_EVERY_MS, lane, NotifiedStore, startCloudHeartbeat } from '../src/companion-main.mjs';
import { JOB_HOST_REPORT_CONTRACT, Runner } from '../src/runner.mjs';
import { STATUS_REFRESH_MS, STATUS_STALE_MS } from '../src/status.mjs';
import { tempRoot } from './helpers.mjs';

const MIN = 60_000;
const NOW = Date.parse('2026-11-01T10:00:00Z');
const SRC = 'c'.repeat(64), H = '4'.repeat(40), RECEIPT = '0a1b2c3d-0000-4000-8000-0000000000bb';
const TOKEN = 'clued_hbt_FixtureHeartbeatToken0123456789abcdefghijkl';
const ROTATED_TOKEN = TOKEN.slice(0, -1) + 'z';
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const status = (o = {}) => ({ writtenAt: NOW - 10_000, executor: { state: 'IDLE' }, halt: null, paused: false, intakePause: null, current: null,
  node: { name: 'node-b', mode: 'ACTIVE', probe: { at: NOW - 5 * MIN, result: 'held' } }, versions: { windows: { ciSourceManifestSha256: SRC } }, ...o });

const NEVER = new Promise(() => {});
const HEARTBEAT_INSTALLATION = { supabaseUrl: 'https://abc123.supabase.co', publishableKey: 'sb_publishable_fixture', scope: 'global' };

function heartbeatTime() {
  let now = 0, wallOffset = 0, timerId = 0;
  const timers = new Map();
  return {
    monotonic: () => now,
    clock: () => NOW + now + wallOffset,
    shiftWall: ms => { wallOffset += ms; },
    schedule: (fn, delay) => { timers.set(++timerId, { fn, at: now + delay }); return timerId; },
    cancel: id => timers.delete(id),
    async advance(ms, advanceHost = () => {}) {
      const end = now + ms;
      await nextTurn();
      await nextTurn();
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        const at = next?.[1].at ?? end;
        advanceHost(at - now);
        now = at;
        if (!next) break;
        timers.delete(next[0]);
        next[1].fn();
        await nextTurn();
      }
      await nextTurn();
    },
  };
}

async function productionHeartbeat(t, options = {}) {
  const root = await tempRoot(t), time = heartbeatTime();
  await fs.mkdir(path.join(root, 'secrets', 'heartbeat'), { recursive: true });
  await fs.writeFile(path.join(root, 'secrets', 'heartbeat', 'ci-node-heartbeat.token'), TOKEN);
  const reads = { token: 0, status: 0, scm: 0, delivery: 0 };
  const stopReading = new Set();
  const sample = (key, read) => async (...args) => {
    reads[key]++;
    return stopReading.has(key) ? NEVER : read(...args);
  };
  let upgradeOrdinal = 1, statusFields = {}, refuseToken = false, tokenValue = TOKEN;
  const currentStatus = () => status({ writtenAt: time.clock(), versions: {
    windows: { ciSourceManifestSha256: SRC }, upgradeOrdinal,
  }, ...statusFields });
  const requests = [], confirmations = [], deliveryConfirmations = [];
  const store = { data: { notified: {} }, save: options.save ?? (async () => {}) };
  const runner = options.runner ?? { busy: false, run: async () => ({ code: 0, stdout: 'STATE : 4 RUNNING' }) };
  const fetchImpl = async (_url, init) => {
    const { p_input: payload, p_token_hash: tokenHash } = JSON.parse(init.body);
    const request = { at: time.monotonic(), payload, tokenHash, signal: init.signal };
    requests.push(request);
    const response = () => {
      if (refuseToken) return { status: 403, text: async () => '{}' };
      const { fleet_delivery: evidence, fleet_runtime, ...report } = payload;
      assert.ok(serverAccepts(report), JSON.stringify(report));
      const confirmation = { ...request, sequence: confirmations.length + 1 };
      confirmations.push(confirmation);
      if (evidence?.installGeneration === upgradeOrdinal && evidence.packageVersion === 'g000027' &&
          evidence.nodeId === RECEIPT && evidence.bindingGeneration === 6 &&
          evidence.windowsSourceSha256 === payload.ci_source_manifest_sha256 && evidence.linuxSourceSha256 === SRC &&
          evidence.linuxReady && evidence.acl && evidence.connectionCarry && evidence.linuxConsistent &&
          evidence.operations && evidence.processClearance && payload.service_running)
        deliveryConfirmations.push(confirmation);
      const reply = { status: 'ok', received_at: new Date(time.clock()).toISOString(), auto_handovers: options.handovers };
      return { status: 200, text: async () => JSON.stringify(reply) };
    };
    return options.fetch ? options.fetch(request, response) : response();
  };
  const hb = companionHeartbeat({
    root, nodeName: 'node-b', ghExe: 'gh', repo: 'r/r', runner, fetchImpl,
    store: options.openStore ? undefined : store, openStore: options.openStore, clock: time.clock,
    readJson: options.readJson ?? (async () => HEARTBEAT_INSTALLATION), notify: options.notify,
  });
  hb.readToken = sample('token', () => options.readToken ? options.readToken(tokenValue) : tokenValue);
  hb.readStatus = sample('status', currentStatus);
  const probe = hb.serviceRunning;
  hb.serviceRunning = sample('scm', probe);
  hb.readDeliveryEvidence = sample('delivery', options.delivery ?? (() => null));
  return { hb, time, reads, requests, confirmations, deliveryConfirmations, stopReading,
    setUpgradeOrdinal: n => { upgradeOrdinal = n; }, setStatus: fields => { statusFields = fields; },
    setToken: value => { tokenValue = value; }, refuse: value => { refuseToken = value; },
    start() { const stop = startCloudHeartbeat(hb, time); t.after(stop); return stop; },
  };
}

for (const kind of ['token', 'status', 'scm', 'delivery']) {
  test(`生产心跳在 ${kind} 采样永久待决时连续发送六分钟`, async t => {
    const f = await productionHeartbeat(t);
    f.start();
    await f.time.advance(MIN / 2);
    const first = f.confirmations.at(-1);
    assert.ok(first, '先取得服务端确认');
    f.stopReading.add(kind);
    const before = f.reads[kind];
    await f.time.advance(6 * MIN);
    const subsequent = f.confirmations.slice(first.sequence);
    assert.ok(subsequent.length >= 6, `六分钟内应持续确认，实际 ${subsequent.length} 次`);
    assert.ok(f.reads[kind] <= before + 1, '待决采样合并，底层只留一个');
    for (const [i, beat] of subsequent.entries()) {
      assert.equal(beat.sequence, first.sequence + i + 1);
      assert.ok(beat.at - (subsequent[i - 1] ?? first).at <= MIN);
    }
    if (kind === 'status') {
      const { payload } = subsequent.at(-1);
      assert.deepEqual([payload.state, payload.service_running, payload.ci_source_manifest_sha256, payload.fleet_delivery],
        ['UNKNOWN', true, null, undefined]);
    }
    if (kind === 'token') {
      await f.time.advance(5 * MIN);
      const count = f.requests.length;
      assert.equal(f.hb.diagnostics.lastErrorKind, 'TOKEN_EXPIRED');
      await f.time.advance(MIN);
      assert.equal(f.requests.length, count, '最近验证的凭据已过期，停止复用');
    }
  });
}

test('真实 Runner 的宿主兜底已结算但没有 close 时，探测不增开且心跳照常推进', async t => {
  let starts = 0, kills = 0;
  const runner = new Runner({ jobHost: 'C:\\fixture\\WhimwrenCompanionJobHost.exe', spawnImpl: (_file, [nonce]) => {
    const child = new EventEmitter();
    child.pid = ++starts;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { kills++; };
    if (starts === 1) setImmediate(() => {
      child.stdout.write('STATE : 4 RUNNING');
      child.stderr.write(`whimwren-job-host ${nonce} ${JSON.stringify({ contract: JOB_HOST_REPORT_CONTRACT, started: true, failure: null,
        childPid: 2, timedOut: false, exitCode: 0, leftover: 0, activeProcesses: 0, totalProcesses: 1, treeZero: true })}\n`);
      child.emit('close', 0);
    });
    return child;
  } });
  const f = await productionHeartbeat(t, { runner });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.start();
  await f.time.advance(6 * MIN, ms => t.mock.timers.tick(ms));
  assert.deepEqual([starts, kills, runner.busy], [2, 1, true]);
  assert.equal(f.reads.scm, 2);
  assert.ok(f.confirmations.length >= 6, '宿主仍占用 Runner 时，服务端确认序列继续前进');
  assert.ok(f.hb.diagnostics.samples.scm.busyAgeMs >= 5 * MIN);
});

for (const stage of ['fetch', 'body']) {
  test(`生产 ${stage} 读取到达二十秒截止后取消，三十秒到点重试，丢弃迟到回复`, async t => {
    let active = 0, peak = 0, release, cancelledAt;
    const f = await productionHeartbeat(t, { fetch(request, respond) {
      const first = f.requests.length === 1;
      const stall = () => new Promise(resolve => {
        request.signal.addEventListener('abort', () => { active--; cancelledAt = f.time.monotonic(); }, { once: true });
        release = () => resolve(stage === 'fetch' ? { status: 403, text: async () => '{}' } : JSON.stringify({ status: 'rejected', error_code: 'binding_not_authorized' }));
      });
      active++;
      peak = Math.max(peak, active);
      if (first) return stage === 'fetch' ? stall() : { status: 200, text: stall };
      active--;
      return respond();
    } });
    f.start();
    await f.time.advance(0);
    if (!f.requests.length) await f.time.advance(MIN / 2);
    const first = f.requests[0];
    assert.ok(first);
    await f.time.advance(first.at + 20_000 - f.time.monotonic());
    assert.equal(cancelledAt, first.at + 20_000);
    assert.equal(f.hb.diagnostics.lastErrorKind, 'TRANSPORT_TIMEOUT');
    await f.time.advance(first.at + 30_000 - f.time.monotonic());
    assert.deepEqual(f.requests.map(r => r.at), [first.at, first.at + 30_000]);
    assert.equal(peak, 1);
    const ack = f.hb.diagnostics.lastServerAckAt;
    assert.ok(ack);
    release();
    await nextTurn();
    assert.deepEqual([f.hb.diagnostics.lastServerAckAt, f.hb.diagnostics.lastErrorKind, f.hb.failures], [ack, null, 0]);
    await f.time.advance(MIN);
    assert.equal(f.confirmations.length, 2, '迟到的拒绝不清除凭据');
  });
}

test('墙钟回拨后单次传输超时，下一跳在预算内确认，相邻确认最多相隔 120 秒', async t => {
  const confirmationsAt = [];
  const f = await productionHeartbeat(t, { fetch(request, respond) {
    const respondNow = () => { confirmationsAt.push(f.time.monotonic()); return respond(); };
    if (f.requests.length === 2) return new Promise((_resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
    });
    if (f.requests.length === 3) return new Promise(resolve => f.time.schedule(() => resolve(respondNow()), 19_000));
    return respondNow();
  } });
  f.start();
  await f.time.advance(MIN / 2);
  assert.equal(confirmationsAt.length, 1);
  f.time.shiftWall(-15 * MIN);
  await f.time.advance(120_000);
  const first = f.requests[0].at;
  assert.deepEqual(f.requests.map(request => request.at), [first, first + 60_000, first + 90_000]);
  assert.equal(f.requests[1].signal.aborted, true);
  assert.deepEqual(confirmationsAt, [first, first + 109_000]);
  assert.deepEqual(f.confirmations.map(beat => beat.sequence), [1, 2]);
});

test('安装读取与凭据分别重试，诊断存储初始化待决时仍可完成首跳', async t => {
  let installReads = 0, storeOpens = 0;
  const f = await productionHeartbeat(t, {
    readJson: async () => {
      if (++installReads === 1) throw new Error('fixture installation unavailable');
      return HEARTBEAT_INSTALLATION;
    },
    openStore: () => { storeOpens++; return NEVER; },
  });
  f.setToken(null);
  f.start();
  await f.time.advance(2 * MIN);
  assert.deepEqual([installReads, storeOpens, f.requests.length], [2, 1, 0]);
  assert.equal(f.hb.diagnostics.lastErrorKind, 'NO_TOKEN');
  f.setToken(ROTATED_TOKEN);
  await f.time.advance(MIN);
  assert.equal(f.confirmations.length, 1);
  assert.equal(f.confirmations[0].tokenHash, createHash('sha256').update(ROTATED_TOKEN).digest('hex'));
  assert.equal(storeOpens, 1);
});

// B7: a heartbeat token with the new whimwren_hbt_ prefix is read and sent like a clued_hbt_ one.
test('whimwren_hbt_ 前缀的心跳令牌照常读取并发送', async t => {
  const f = await productionHeartbeat(t, {});
  const NEW_TOKEN = 'whimwren_hbt_' + TOKEN.slice('clued_hbt_'.length);
  f.setToken(NEW_TOKEN);
  f.start();
  await f.time.advance(2 * MIN);
  assert.ok(f.confirmations.length >= 1);
  assert.equal(f.confirmations.at(-1).tokenHash, createHash('sha256').update(NEW_TOKEN).digest('hex'));
});

test('迟到的无效凭据立即停止缓存复用，停止时取消在途传输', async t => {
  let release, block = false;
  const f = await productionHeartbeat(t, {
    readToken: value => block ? new Promise(resolve => { release = resolve; }) : value,
    fetch: (_request, respond) => f.requests.length === 1 ? respond() : NEVER,
  });
  const stop = f.start();
  await f.time.advance(MIN / 2);
  assert.equal(f.confirmations.length, 1);
  block = true;
  await f.time.advance(40_000);
  assert.equal(f.hb.diagnostics.samples.token.code, 'TIMEOUT');
  f.setToken(null);
  block = false;
  release(null);
  await f.time.advance(2 * MIN);
  assert.equal(f.requests.length, 1);
  f.setToken(ROTATED_TOKEN);
  await f.time.advance(MIN);
  assert.equal(f.requests.length, 2);
  const last = f.requests.at(-1);
  assert.equal(last.signal.aborted, false);
  stop();
  assert.equal(last.signal.aborted, true);
  await f.time.advance(MIN);
  assert.equal(f.requests.length, 2);
});

test('迟到、跨安装代次和过期的交付证据不会确认到位，完整证据恢复后才确认', async t => {
  let release, recovered = false;
  const evidence = (generation, at) => ({ schemaVersion: 2, nodeId: RECEIPT, bindingGeneration: 6,
    installGeneration: generation, packageVersion: 'g000027', brokerObservedAt: at, linuxObservedAt: at,
    installReceiptSha256: SRC, windowsSourceSha256: SRC, linuxSourceSha256: SRC,
    brokerEvidenceSha256: SRC, linuxFactsSha256: SRC, linuxReady: true, linuxConsistent: true, acl: true, connectionCarry: true,
    operations: true, processClearance: true,
    runtime: { selfcheckAt: at, idle: true, failures: [] } });
  const f = await productionHeartbeat(t, { delivery({ status: sample, now }) {
    const value = evidence(sample.versions.upgradeOrdinal, new Date(now).toISOString());
    if (!release) return new Promise(resolve => { release = () => resolve(value); });
    return recovered ? value : evidence(sample.versions.upgradeOrdinal, new Date(NOW - 16 * MIN).toISOString());
  } });
  f.start();
  await f.time.advance(MIN / 2);
  assert.ok(f.confirmations.length, '交付读待决时，先收到降级心跳');
  assert.equal(f.confirmations[0].payload.fleet_delivery, undefined);
  f.setUpgradeOrdinal(2);
  await f.time.advance(MIN);
  release();
  await f.time.advance(2 * MIN);
  assert.ok(f.confirmations.every(({ payload }) => !Object.hasOwn(payload, 'fleet_delivery') && !Object.hasOwn(payload, 'fleet_runtime')));
  assert.equal(f.deliveryConfirmations.length, 0);
  recovered = true;
  await f.time.advance(2 * MIN);
  assert.ok(f.deliveryConfirmations.length);
  assert.equal(f.deliveryConfirmations[0].payload.fleet_delivery.installGeneration, 2);
  assert.ok(f.deliveryConfirmations[0].payload.fleet_runtime);
  const beforeChange = f.confirmations.length;
  f.setUpgradeOrdinal(3);
  f.stopReading.add('delivery');
  await f.time.advance(2 * MIN);
  const newOrdinalConfirmations = f.confirmations.slice(beforeChange);
  assert.ok(newOrdinalConfirmations.length);
  assert.ok(newOrdinalConfirmations.every(({ payload }) => !Object.hasOwn(payload, 'fleet_delivery') && !Object.hasOwn(payload, 'fleet_runtime')));
});

test('诊断保存和换手通知待决时仍发送 HALTED、停机，并立即停止复用拒绝或无效的凭据', async t => {
  let writes = 0, notices = 0, comments = 0;
  const runner = { busy: false, run: async () => ({ code: 0, stdout: stopped ? 'STATE : 1 STOPPED' : 'STATE : 4 RUNNING' }) };
  let stopped = false;
  const f = await productionHeartbeat(t, { runner, save: () => { writes++; return NEVER; },
    notify: () => { notices++; return NEVER; },
    handovers: [{ receipt_id: RECEIPT, created_at: new Date(NOW).toISOString() }] });
  f.hb.handover = { ownerLogin: async () => 'fixture', panelIssue: async () => 77, commentExists: async () => false,
    comment: () => { comments++; return NEVER; } };
  f.start();
  await f.time.advance(MIN / 2);
  void f.hb.handoverStep();
  f.setStatus({ halt: { code: 'RESIDENT_SOURCE_DRIFT', at: NOW }, current: { pr: 951, headSha: H } });
  await f.time.advance(MIN);
  assert.equal(f.confirmations.at(-1).payload.state, 'HALTED');
  stopped = true;
  await f.time.advance(MIN);
  assert.deepEqual([f.confirmations.at(-1).payload.state, f.confirmations.at(-1).payload.service_running], ['UNKNOWN', false]);
  f.setToken('invalid');
  await f.time.advance(MIN / 2);
  const afterInvalid = f.requests.length;
  await f.time.advance(MIN);
  assert.equal(f.requests.length, afterInvalid);
  f.setToken(TOKEN);
  f.refuse(true);
  await f.time.advance(MIN);
  const afterRefused = f.requests.length;
  assert.ok(afterRefused > afterInvalid);
  await f.time.advance(2 * MIN);
  assert.equal(f.requests.length, afterRefused);
  assert.equal(f.hb.diagnostics.lastErrorKind, 'TOKEN_REFUSED');
  // The refused token no longer notifies on the node (Owner 12-10: the cloud reports a silent node).
  assert.deepEqual([writes, notices, comments], [1, 0, 1]);
  assert.ok(!JSON.stringify(f.hb.diagnostics).includes(TOKEN));
  f.setToken(ROTATED_TOKEN);
  f.refuse(false);
  await f.time.advance(MIN);
  assert.equal(f.confirmations.at(-1).tokenHash, createHash('sha256').update(ROTATED_TOKEN).digest('hex'));
});

// task b886f783 PR-G：旧版证据（schemaVersion 1，带旧数字副本字段）不再转发——服务端也已不收。
// 旧字段名只在这一处写出。
const OLD_COPY = 'packageGeneration';
test('心跳不再转发旧版证据：schemaVersion 1 一律不带 fleet_delivery', () => {
  const at = new Date(NOW - MIN).toISOString();
  const old = { schemaVersion: 1, nodeId: RECEIPT, bindingGeneration: 6, [OLD_COPY]: 25, installGeneration: 1,
    installReceiptSha256: SRC, windowsSourceSha256: SRC, linuxSourceSha256: SRC, brokerEvidenceSha256: SRC, linuxFactsSha256: SRC,
    brokerObservedAt: at, linuxObservedAt: at, linuxReady: true, acl: true, connectionCarry: true };
  const input = { nodeName: 'node-b', scope: 'global', status: status(), serviceRunning: true, now: NOW };
  assert.equal(heartbeatPayload({ ...input, delivery: old }).fleet_delivery, undefined);
  assert.equal(heartbeatPayload({ ...input, delivery: { ...old, packageVersion: 'g000025' } }).fleet_delivery, undefined);
  assert.equal(heartbeatPayload({ ...input, delivery: { ...old, [OLD_COPY]: null } }).fleet_delivery, undefined);
});

test('心跳只转发本代和双端 Source 证据的许可字段', () => {
  const at = new Date(NOW - MIN).toISOString();
  const delivery = { schemaVersion: 2, nodeId: RECEIPT, bindingGeneration: 6, packageVersion: 'g000025', installGeneration: 1,
    installReceiptSha256: SRC, windowsSourceSha256: SRC, linuxSourceSha256: SRC, brokerEvidenceSha256: SRC, linuxFactsSha256: SRC,
    brokerObservedAt: at, linuxObservedAt: at, linuxReady: true, acl: true, connectionCarry: true,
    privateRecord: 'must stay local', token: TOKEN };
  const input = { nodeName: 'node-b', scope: 'global', status: status(), serviceRunning: true, now: NOW };
  const payload = heartbeatPayload({ ...input, delivery });
  assert.equal(payload.fleet_delivery.schemaVersion, 2);
  assert.equal(payload.fleet_delivery.packageVersion, 'g000025');
  assert.equal(Object.hasOwn(payload.fleet_delivery, OLD_COPY), false);
  assert.equal(payload.fleet_delivery.bindingGeneration, 6);
  assert.equal(payload.fleet_delivery.installGeneration, 1);
  assert.equal(payload.fleet_delivery.processClearance, null);
  assert.ok(!JSON.stringify(payload).includes(TOKEN));
  assert.equal(payload.fleet_delivery.privateRecord, undefined);
  assert.equal(heartbeatPayload({ ...input, delivery: { ...delivery, windowsSourceSha256: 'b'.repeat(64) } }).fleet_delivery, undefined);
  assert.equal(heartbeatPayload({ ...input, serviceRunning: false, delivery }).fleet_delivery, undefined);
});

// The input check of clued_private.ci_node_heartbeat_v1 (migration 20261031090000_merge_train_failover_v1.sql), mirrored: true
// when the server would accept p_input.
const has = (o, k) => Object.hasOwn(o, k);
const jt = v => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'object' ? 'object' : typeof v);
function serverAccepts(p) {
  const keys = ['action', 'scope', 'state', 'mode', 'probe', 'intake_paused_until', 'halt', 'ci_source_manifest_sha256', 'service_running', 'snapshot_age_seconds', 'node_name'];
  if (Object.keys(p).some(k => !keys.includes(k)) || jt(p.state) !== 'string' || !['NORMAL', 'HALTED', 'PAUSED', 'INTAKE_PAUSED', 'UNKNOWN'].includes(p.state)) return false;
  if (jt(p.service_running) !== 'boolean') return false;
  if (has(p, 'mode') && p.mode !== null && (jt(p.mode) !== 'string' || !['ACTIVE', 'STANDBY', 'UNCERTAIN'].includes(p.mode))) return false;
  if (p.state !== 'UNKNOWN' && (p.mode ?? null) === null) return false;
  if (has(p, 'probe') && p.probe !== null && (jt(p.probe) !== 'string' || !/^[a-z][a-z-]{0,39}$/.test(p.probe))) return false;
  if (has(p, 'ci_source_manifest_sha256') && p.ci_source_manifest_sha256 !== null && !/^[0-9a-f]{64}$/.test(p.ci_source_manifest_sha256)) return false;
  if (has(p, 'snapshot_age_seconds') && p.snapshot_age_seconds !== null && (jt(p.snapshot_age_seconds) !== 'number' || !/^[0-9]{1,9}$/.test(String(p.snapshot_age_seconds)))) return false;
  if (has(p, 'halt') && p.halt !== null && (jt(p.halt) !== 'object' || Buffer.byteLength(JSON.stringify(p.halt)) > 2048)) return false;
  if (has(p, 'node_name') && jt(p.node_name) !== 'string') return false;
  if ((p.state === 'INTAKE_PAUSED') !== (jt(p.intake_paused_until) === 'string')) return false;
  if (p.state !== 'INTAKE_PAUSED' && has(p, 'intake_paused_until')) return false;
  return p.action === 'ci_node_heartbeat';
}

test('the self-report is the server\'s p_input: the Source the executor runs, the mode, HALT with the batch, PAUSE, the intake pause, UNKNOWN when it cannot be told', () => {
  const p = heartbeatPayload({ nodeName: 'node-b', scope: 'global', status: status(), serviceRunning: true, now: NOW });
  assert.deepEqual(p, { action: 'ci_node_heartbeat', scope: 'global', state: 'NORMAL', mode: 'ACTIVE', probe: 'held', halt: null, ci_source_manifest_sha256: SRC,
    service_running: true, snapshot_age_seconds: 10, node_name: 'node-b' });
  const halted = heartbeatPayload({ nodeName: 'node-b', status: status({ halt: { code: 'RESIDENT_SOURCE_DRIFT', at: NOW - MIN }, current: { pr: 951, headSha: H } }), serviceRunning: true, now: NOW });
  assert.deepEqual([halted.state, halted.halt], ['HALTED', { code: 'RESIDENT_SOURCE_DRIFT', at: new Date(NOW - MIN).toISOString(), pr: 951, headSha: H }]);
  const paused = heartbeatPayload({ nodeName: 'node-b', status: status({ paused: true }), serviceRunning: true, now: NOW });
  assert.deepEqual([paused.state, Object.hasOwn(paused, 'intake_paused_until')], ['PAUSED', false]);
  const intake = heartbeatPayload({ nodeName: 'node-b', status: status({ intakePause: { until: NOW + 30 * MIN, holders: [] } }), serviceRunning: true, now: NOW });
  assert.deepEqual([intake.state, intake.intake_paused_until], ['INTAKE_PAUSED', new Date(NOW + 30 * MIN).toISOString()]);
  assert.equal(heartbeatPayload({ nodeName: 'node-b', status: status({ intakePause: { until: null, holders: [] } }), serviceRunning: true, now: NOW }).state, 'UNKNOWN', 'no end: not reported as one');
  const unknowns = [];
  for (const [s, running, error] of [[status(), false, false], [status({ writtenAt: NOW - 6 * MIN }), true, false], [null, true, true], [status({ writtenAt: NOW - 40 * MIN }), null, false]]) {
    const u = heartbeatPayload({ nodeName: 'node-b', status: s, statusError: error, serviceRunning: running, now: NOW });
    unknowns.push(u);
    assert.deepEqual([u.state, u.mode, u.halt, u.probe], ['UNKNOWN', null, null, null]);
  }
  assert.deepEqual(unknowns.map(u => [u.service_running, u.snapshot_age_seconds]), [[false, 10], [true, 360], [true, null], [false, 2400]], 'SCM unknown: the snapshot\'s freshness stands in');
  assert.equal(heartbeatPayload({ nodeName: 'node-b', status: status(), serviceRunning: null, now: NOW }).service_running, true);
  // a snapshot without a node (cannot probe) reports UNCERTAIN, never no mode with a readable state
  assert.equal(heartbeatPayload({ nodeName: 'node-b', status: status({ node: null }), serviceRunning: true, now: NOW }).mode, 'UNCERTAIN');
  // the Source comes from the executor's status, never from the companion's own configuration
  assert.equal(heartbeatPayload({ nodeName: 'node-b', status: status({ versions: null }), serviceRunning: true, now: NOW }).ci_source_manifest_sha256, null);
  // the installed record's scope; a bad name is left out (the server ignores it anyway)
  assert.equal(heartbeatPayload({ nodeName: 'node-b', scope: 'project:0a1b2c3d-0000-4000-8000-0000000000bb', status: status(), serviceRunning: true, now: NOW }).scope, 'project:0a1b2c3d-0000-4000-8000-0000000000bb');
  assert.equal(Object.hasOwn(heartbeatPayload({ nodeName: 'Bad Name', status: status(), serviceRunning: true, now: NOW }), 'node_name'), false);
  // every report the companion can make passes the server's own input check
  for (const x of [p, halted, paused, intake, ...unknowns, heartbeatPayload({ nodeName: null, status: status({ node: null }), serviceRunning: true, now: NOW }),
    heartbeatPayload({ nodeName: 'node-b', status: status({ node: { name: 'node-b', mode: 'STANDBY', probe: { at: NOW, result: 'not-held' } } }), serviceRunning: true, now: NOW })]) assert.ok(serverAccepts(x), JSON.stringify(x));
  assert.equal(serverAccepts({ ...p, contract: 'x' }), false, 'the mirror refuses an extra key');
  assert.equal(serviceRunningFrom({ code: 0, stdout: 'SERVICE_NAME: WhimwrenCIResident\n        STATE              : 4  RUNNING ' }), true);
  assert.equal(serviceRunningFrom({ code: 0, stdout: '        STATE              : 1  STOPPED ' }), false);
  assert.equal(serviceRunningFrom({ code: 1060, stdout: '[SC] OpenService FAILED 1060' }), null);
});

function beat(o = {}) {
  const sent = [], notes = [], comments = [], memo = new Map();
  let now = NOW, replies = o.replies ?? [{ ok: true, tokenRefused: false, notRegistered: false, autoHandovers: [], watchdogTickAt: NOW, watchdogStale: false }];
  let st = o.status ?? status();
  const hb = new CompanionHeartbeat({ nodeName: 'node-a', scope: 'global', clock: () => now, readToken: async () => (o.token === undefined ? TOKEN : o.token), readStatus: async () => st,
    serviceRunning: async () => true, protocolVersion: o.protocolVersion, readDeliveryEvidence: o.readDeliveryEvidence,
    transport: async (msg, auth) => { sent.push({ msg, auth }); return replies.length > 1 ? replies.shift() : replies[0]; },
    notify: async (key, title, body) => { notes.push({ key, title, body }); },
    memory: { get: async k => memo.get(k) ?? 0, set: async (k, v) => { memo.set(k, v); } },
    handover: { ownerLogin: async () => 'tdoljyj', panelIssue: async () => 77, commentExists: async () => o.existing ?? false, comment: async (issue, body) => { comments.push({ issue, body }); return true; } } });
  return { hb, sent, notes, comments, memo, advance: ms => { now += ms; }, setStatus: s => { st = s; }, setReplies: r => { replies = r; } };
}

test('协议 2 心跳忽略旧双活互锁，仍上报交付证据和 Owner 暂停', async () => {
  const until = NOW + 30 * MIN;
  const legacyHold = { holder: 'dual-active', until };
  const ownerHold = { holder: 'owner', until: until - MIN };
  const at = new Date(NOW - MIN).toISOString();
  const delivery = { schemaVersion: 2, nodeId: RECEIPT, bindingGeneration: 6, packageVersion: 'g000025', installGeneration: 1,
    installReceiptSha256: SRC, windowsSourceSha256: SRC, linuxSourceSha256: SRC, brokerEvidenceSha256: SRC, linuxFactsSha256: SRC,
    brokerObservedAt: at, linuxObservedAt: at, linuxReady: true, acl: true, connectionCarry: true };
  const st = status({ intakePause: { until, holders: [legacyHold] } });
  const legacy = beat({ status: st });
  assert.equal((await legacy.hb.step()).payload.state, 'INTAKE_PAUSED');
  const v2 = beat({ status: st, protocolVersion: 2, readDeliveryEvidence: async () => delivery });
  const first = (await v2.hb.step()).payload;
  assert.equal(first.state, 'NORMAL');
  assert.equal(first.fleet_delivery.packageVersion, 'g000025');
  v2.setStatus(status({ intakePause: { until, holders: [legacyHold, ownerHold] } }));
  const paused = (await v2.hb.step()).payload;
  assert.equal(paused.state, 'INTAKE_PAUSED');
  assert.equal(paused.intake_paused_until, new Date(ownerHold.until).toISOString());
  assert.deepEqual(paused.fleet_delivery, first.fleet_delivery);
});

test('no token installed: nothing runs; with one: every minute (ADR 0026), at once on a change, the token as the transport\'s credential', async () => {
  assert.equal(NODE_HEARTBEAT_EVERY_MS, MIN);
  const none = beat({ token: null });
  assert.deepEqual(await none.hb.step(), { skipped: 'NO_TOKEN' });
  assert.equal(none.sent.length, 0);
  const t = beat();
  assert.equal((await t.hb.step()).sent, true);
  assert.deepEqual([t.sent[0].auth.token, t.sent[0].msg.payload.node_name, t.sent[0].msg.payload.state, t.sent[0].msg.payload.scope], [TOKEN, 'node-a', 'NORMAL', 'global']);
  t.advance(MIN / 2);
  assert.deepEqual(await t.hb.step(), { skipped: 'NOT_DUE' });
  t.setStatus(status({ halt: { code: 'X_Y', at: NOW } }));
  assert.equal((await t.hb.step()).payload.state, 'HALTED', 'a change goes at once');
  t.advance(MIN / 2);
  assert.deepEqual(await t.hb.step(), { skipped: 'NOT_DUE' }, 'the snapshot age alone is no change');
  t.advance(NODE_HEARTBEAT_EVERY_MS);
  assert.equal((await t.hb.step()).sent, true);
  assert.equal(t.sent.length, 3);
});

// Owner 12-10 (PLAN-notify-delivery-20261210 第三节): the heartbeat channel's own troubles raise nothing on the node; the cloud reports
// a node it does not hear from as silent. The counts and the watchdog state are kept.
test('failures, a refused token, a stale watchdog and no registration notify nothing on the node; the counts and states stay', async () => {
  const fail = { ok: false, tokenRefused: false, notRegistered: false, autoHandovers: [], watchdogTickAt: null, watchdogStale: null };
  const t = beat({ replies: [fail] });
  for (let i = 0; i < 4; i += 1) { await t.hb.step(); t.advance(NODE_HEARTBEAT_EVERY_MS); }
  assert.deepEqual([t.notes, t.hb.failures], [[], 4]);
  const refused = beat({ replies: [{ ...fail, tokenRefused: true }] });
  await refused.hb.step();
  await nextTurn();
  assert.deepEqual([refused.notes, refused.hb.failures], [[], 1]);
  const w = beat({ replies: [{ ok: true, tokenRefused: false, notRegistered: false, autoHandovers: [], watchdogTickAt: NOW - WATCHDOG_STALE_MS - 1, watchdogStale: null }] });
  assert.equal((await w.hb.step()).watchdogStale, true);
  w.advance(NODE_HEARTBEAT_EVERY_MS);
  await w.hb.step();
  assert.deepEqual(w.notes, []);
  // the server's own stale flag wins; a watchdog that never ticked is stale too; an answer without one keeps what was known
  const never = beat({ replies: [{ ok: true, tokenRefused: false, notRegistered: false, autoHandovers: [], watchdogTickAt: null, watchdogStale: true }] });
  assert.equal((await never.hb.step()).watchdogStale, true);
  never.setReplies([{ ok: true, tokenRefused: false, notRegistered: false, autoHandovers: [], watchdogTickAt: null, watchdogStale: null }]);
  never.advance(NODE_HEARTBEAT_EVERY_MS);
  assert.equal((await never.hb.step()).watchdogStale, true, 'unknown: kept');
  // not registered: no notice, not the failure count
  const unreg = beat({ replies: [{ ...fail, notRegistered: true }] });
  for (let i = 0; i < 4; i += 1) { assert.equal((await unreg.hb.step()).notRegistered, true); unreg.advance(NODE_HEARTBEAT_EVERY_MS); }
  assert.deepEqual(unreg.notes, []);
  assert.equal(unreg.hb.failures, 0);
});

test('ADR 0026: a failed beat is tried again at the next lane pass (30 s), not a whole interval later; a good one waits the minute', async () => {
  const fail = { ok: false, tokenRefused: false, notRegistered: false, autoHandovers: [], watchdogTickAt: null, watchdogStale: null };
  const good = { ok: true, tokenRefused: false, notRegistered: false, autoHandovers: [], watchdogTickAt: NOW, watchdogStale: false };
  const t = beat({ replies: [fail] });
  assert.equal((await t.hb.step()).sent, false);
  t.advance(MIN / 2);
  assert.equal((await t.hb.step()).sent, false, 'tried again after 30 s');
  t.setReplies([good]);
  t.advance(MIN / 2);
  assert.equal((await t.hb.step()).sent, true);
  assert.equal(t.sent.length, 3);
  t.advance(MIN / 2);
  assert.deepEqual(await t.hb.step(), { skipped: 'NOT_DUE' });
  // A clock that went back is due at once: the server stamps the beats, so waiting for the clock to catch up would be silence.
  t.advance(-10 * MIN);
  assert.equal((await t.hb.step()).sent, true);
  // One lost request leaves at most about 90 s between beats the server hears, well inside its 5 minutes of silence.
  assert.ok(FAILOVER_SILENCE_MINUTES * MIN >= 2 * NODE_HEARTBEAT_EVERY_MS + MIN);
});

test('ADR 0026: the last automatic take-over to this node is kept (its server time), for the take-over check', async () => {
  const at = iso => ({ receiptId: RECEIPT, from: null, to: null, at: null, trigger: 'silence', createdAt: iso });
  const reply = list => ({ ok: true, tokenRefused: false, notRegistered: false, autoHandovers: list, watchdogTickAt: NOW, watchdogStale: false });
  const t = beat({ replies: [reply([])] });
  await t.hb.step();
  assert.equal(t.hb.autoHandoverSince, null);
  t.setReplies([reply([at('2026-11-01T10:00:00.000Z'), { ...at('2026-11-01T09:00:00.000Z'), receiptId: '0a1b2c3d-0000-4000-8000-0000000000cc' },
    { ...at(null), receiptId: '0a1b2c3d-0000-4000-8000-0000000000dd' }])]);
  t.advance(MIN);
  await t.hb.step();
  assert.equal(t.hb.autoHandoverSince, Date.parse('2026-11-01T10:00:00Z'), 'the newest; one without a time is skipped');
  t.setReplies([reply([])]);
  t.advance(MIN);
  await t.hb.step();
  assert.equal(t.hb.autoHandoverSince, Date.parse('2026-11-01T10:00:00Z'), 'an empty list (older than a day) keeps it');
});

test('an automatic take-over to this node: one marked @Owner comment on the compute panel issue per receipt', async () => {
  const FROM = '0a1b2c3d-0000-4000-8000-0000000000aa';
  const h = { receiptId: RECEIPT, from: FROM, to: null, at: new Date(NOW).toISOString(), trigger: 'silent' };
  const t = beat({ replies: [{ ok: true, tokenRefused: false, notRegistered: false, autoHandovers: [h], watchdogTickAt: NOW, watchdogStale: false }] });
  await t.hb.step();
  assert.equal(t.comments.length, 0, 'the heartbeat only queues the receipt');
  await t.hb.handoverStep();
  t.advance(NODE_HEARTBEAT_EVERY_MS);
  await t.hb.step();
  await t.hb.handoverStep();
  assert.equal(t.comments.length, 1);
  assert.equal(t.comments[0].issue, 77);
  assert.ok(t.comments[0].body.startsWith(HANDOVER_MARKER(RECEIPT)) && t.comments[0].body.includes('@tdoljyj') && t.comments[0].body.includes(FROM) && t.comments[0].body.includes('node-a'));
  // already on the issue (another start or machine): not again
  const seen = beat({ existing: true, replies: [{ ok: true, tokenRefused: false, notRegistered: false, autoHandovers: [h], watchdogTickAt: NOW, watchdogStale: false }] });
  await seen.hb.step();
  await seen.hb.handoverStep();
  assert.equal(seen.comments.length, 0);
  assert.ok(seen.memo.has(`auto-handover:${RECEIPT}`));
  // several receipts in one answer: one comment each
  const two = beat({ replies: [{ ok: true, tokenRefused: false, notRegistered: false, autoHandovers: [h, { ...h, receiptId: '0a1b2c3d-0000-4000-8000-0000000000cc' }], watchdogTickAt: NOW, watchdogStale: false }] });
  await two.hb.step();
  await two.hb.handoverStep();
  await two.hb.handoverStep();
  assert.equal(two.comments.length, 2);
  assert.equal(handoverComment(h, 'tdoljyj', 'node-a').split('\n')[0], `<!-- whimwren-auto-handover:${RECEIPT} -->`);
});

test('换手通知一直待决时，生产心跳仍连续发送五分钟，重复回执只提交一次通知', async () => {
  const h = { receiptId: RECEIPT, createdAt: new Date(NOW).toISOString() };
  const t = beat({ replies: [{ ok: true, autoHandovers: [h], watchdogTickAt: NOW, watchdogStale: false }] });
  const sentAt = [], relayed = [];
  const send = t.hb.transport;
  t.hb.transport = (...args) => { sentAt.push(t.hb.clock()); return send(...args); };
  t.hb.relayHandover = receipt => { relayed.push(receipt.receiptId); return new Promise(() => {}); };
  let wake, stopped = false;
  void lane({ runner: { busy: false }, work: () => t.hb.step(), everyMs: HEARTBEAT_LANE_EVERY_MS,
    sleep: () => new Promise(resolve => { wake = resolve; }), stop: () => stopped });
  try {
    await nextTurn();
    void t.hb.handoverStep();
    for (let elapsed = HEARTBEAT_LANE_EVERY_MS; elapsed <= 5 * MIN; elapsed += HEARTBEAT_LANE_EVERY_MS) {
      wake?.();
      t.advance(HEARTBEAT_LANE_EVERY_MS);
      await nextTurn();
      await t.hb.handoverStep();
    }
    assert.deepEqual(relayed, [RECEIPT]);
    assert.deepEqual(sentAt, Array.from({ length: 6 }, (_, i) => NOW + i * MIN));
  } finally {
    stopped = true;
    wake?.();
  }
});

test('换手通知限次、限时重试，回执重放不会刷新重试预算', async () => {
  const h = { receiptId: RECEIPT, createdAt: new Date(NOW).toISOString() };
  const replies = [{ ok: true, autoHandovers: [h, h], watchdogTickAt: NOW, watchdogStale: false }];
  const t = beat({ replies });
  const attempts = [];
  t.hb.handover.commentExists = async () => { attempts.push(t.hb.clock()); return null; };
  for (let i = 0; i <= 12; i += 1) {
    await t.hb.step();
    await t.hb.handoverStep();
    await t.hb.handoverStep();
    t.advance(MIN / 2);
  }
  assert.deepEqual(attempts, [NOW, NOW + MIN / 2, NOW + MIN]);
  assert.equal(t.comments.length, 0, 'unconfirmed marker reads never permit a POST');

  const expired = beat({ replies });
  await expired.hb.step();
  expired.advance(5 * MIN);
  await expired.hb.step();
  await expired.hb.handoverStep();
  assert.equal(expired.comments.length, 0, 'replays do not restart an expired receipt');

  const uncertain = beat({ replies });
  const post = uncertain.hb.handover.comment;
  uncertain.hb.handover.comment = async (...args) => { await post(...args); return null; };
  uncertain.hb.handover.commentExists = async () => uncertain.comments.length > 0;
  await uncertain.hb.step();
  await uncertain.hb.handoverStep();
  uncertain.advance(MIN / 2);
  await uncertain.hb.handoverStep();
  assert.equal(uncertain.comments.length, 1, 'a lost POST response is recovered by finding the receipt marker');
  assert.ok(uncertain.memo.has(`auto-handover:${RECEIPT}`));
});

async function handoverFixture(t, run) {
  const root = await tempRoot(t);
  const tokenDir = path.join(root, 'secrets', 'heartbeat');
  await fs.mkdir(tokenDir, { recursive: true });
  await fs.writeFile(path.join(tokenDir, 'ci-node-heartbeat.token'), TOKEN);
  let now = NOW;
  const h = { receiptId: RECEIPT, createdAt: new Date(now).toISOString() };
  const handovers = path.join(root, 'companion-heartbeat-handovers.json');
  const readHandover = async () => JSON.parse(await fs.readFile(handovers, 'utf8')).receipts[RECEIPT];
  const open = async (receipts = [h]) => {
    const store = await NotifiedStore.open(path.join(root, 'companion-heartbeat.json'));
    const sent = [], notes = [];
    const hb = await companionHeartbeat({ root, nodeName: 'node-b', ghExe: 'gh', repo: 'r/r', run, store, clock: () => now,
      notify: async key => { notes.push(key); },
      readJson: async () => ({ supabaseUrl: 'https://abc123.supabase.co', publishableKey: 'sb_publishable_test' }) });
    hb.handoverClock = () => now;
    hb.readStatus = async () => status({ writtenAt: now });
    hb.transport = async () => { sent.push(now); return { ok: true, autoHandovers: receipts, watchdogTickAt: now, watchdogStale: false }; };
    return { hb, sent, notes };
  };
  return { readHandover, open, advance: ms => { now += ms; } };
}

const ghOk = stdout => ({ code: 0, stdout });
const ghTimeout = { code: null, timedOut: true, stdout: '' };
const ghCreated = ghOk('HTTP/2 201 Created\r\n\r\n{}');
const postBody = argv => argv.find(arg => arg.startsWith('body=')).slice(5);

test('换手回执耗尽重试预算后可见，重启且回执停止重放后仍能自动补发', async t => {
  const comments = [];
  let reads = 0;
  const f = await handoverFixture(t, async argv => {
    if (argv.includes('POST')) { comments.push(postBody(argv)); return ghCreated; }
    if (argv.includes('--paginate')) return ++reads <= 3 ? ghTimeout : ghOk(String(comments.length));
    return ghOk(argv.includes('user') ? 'owner' : '77');
  });
  const { hb, sent, notes } = await f.open();
  for (let i = 0; i < 7; i += 1) {
    await hb.step();
    await hb.handoverStep();
    f.advance(MIN);
  }
  assert.deepEqual([sent.length, reads, comments.length], [7, 3, 0]);
  const exhausted = await f.readHandover().catch(() => null);

  f.advance(25 * 60 * MIN);
  const { hb: restarted } = await f.open([]);
  await restarted.step();
  await restarted.handoverStep();
  assert.equal(comments.length, 1, '恢复后即使服务端不再重放，也补发一次');
  assert.ok(comments[0].startsWith(HANDOVER_MARKER(RECEIPT)));
  assert.equal(exhausted?.status, 'undelivered');
  assert.deepEqual(notes, [], 'an undelivered comment notifies nothing on the node (Owner 12-10)');

  const requests = [];
  let posts = 0;
  const overdue = await handoverFixture(t, async argv => {
    if (argv.includes('POST')) {
      requests.push('POST');
      return ++posts === 1 ? { code: 1, stdout: 'HTTP/2 422 Unprocessable Entity\r\n\r\n{}' } : ghCreated;
    }
    if (argv.includes('--paginate')) { requests.push('marker'); return ghOk('0'); }
    return ghOk(argv.includes('user') ? 'owner' : '77');
  });
  const { hb: delayed } = await overdue.open();
  await delayed.step();
  overdue.advance(5 * MIN);
  await delayed.handoverStep();
  assert.deepEqual(requests, [], '首次执行时短期窗口已过，先记录未送达');
  assert.equal((await overdue.readHandover()).status, 'undelivered');
  overdue.advance(10 * MIN);
  await delayed.handoverStep();
  assert.equal((await overdue.readHandover()).status, 'undelivered', '明确拒绝仍允许补发');
  overdue.advance(10 * MIN);
  await delayed.handoverStep();
  assert.deepEqual(requests, ['marker', 'POST', 'marker', 'POST']);
  assert.equal((await overdue.readHandover()).status, 'delivered');
});

test('首个 POST 超时且评论迟到时，空的标记查询不会触发重复 POST', async t => {
  const comments = [], checked = [];
  let pending, intent, posts = 0;
  const f = await handoverFixture(t, async argv => {
    if (argv.includes('POST')) {
      const body = postBody(argv);
      if (++posts === 1) { pending = body; intent = await f.readHandover().catch(() => null); return ghTimeout; }
      comments.push(body);
      return ghCreated;
    }
    if (argv.includes('--paginate')) {
      checked.push(argv.find(arg => arg.includes('/comments?')));
      return ghOk(String(comments.length));
    }
    return ghOk(argv.includes('user') ? 'owner' : (posts === 0 ? '77' : '88'));
  });
  const { hb } = await f.open();
  await hb.step();
  await hb.handoverStep();
  f.advance(MIN / 2);
  await hb.handoverStep();
  comments.push(pending); // 首个请求在空查询之后才落地。
  assert.deepEqual([posts, comments.length], [1, 1]);
  assert.deepEqual([intent.status, intent.issue], ['unknown', 77], 'POST 发出前已持久化原 Issue');
  assert.equal((await f.readHandover()).status, 'unknown', '空查询后继续保留未决状态');

  f.advance(25 * 60 * MIN);
  const { hb: restarted } = await f.open([]);
  await restarted.handoverStep();
  assert.deepEqual(checked, Array(3).fill('repos/r/r/issues/77/comments?per_page=100'));
  assert.ok(comments[0].startsWith(HANDOVER_MARKER(RECEIPT)));
  assert.equal((await f.readHandover()).status, 'delivered');
});

test('服务端还不收心跳的五分钟里，生产心跳每分钟照发，节点上不出通知', async () => {
  // Server not ready stays on the node (diagnostics SERVER_NOT_READY) and raises nothing; the cloud reports a node it does not hear
  // (Owner 12-10; PLAN-d324c74e-alerts-remind-20261210 节点侧).
  const reply = { ok: false, tokenRefused: false, notRegistered: false, serverNotReady: true, connectionOnly: false, autoHandovers: [], watchdogTickAt: null, watchdogStale: null };
  const t = beat({ replies: [reply] });
  let wake, stopped = false;
  const loop = lane({ runner: { busy: false }, work: () => t.hb.step(), everyMs: HEARTBEAT_LANE_EVERY_MS,
    sleep: () => stopped ? Promise.resolve() : new Promise(resolve => { wake = resolve; }), stop: () => stopped });
  try {
    await nextTurn();
    for (let elapsed = HEARTBEAT_LANE_EVERY_MS; elapsed <= 5 * MIN; elapsed += HEARTBEAT_LANE_EVERY_MS) {
      t.advance(HEARTBEAT_LANE_EVERY_MS);
      wake?.();
      await nextTurn();
    }
    assert.equal(t.sent.length, 6, '每分钟发送一次');
    assert.deepEqual(t.notes, []);
    assert.equal(t.hb.diagnostics.lastErrorKind, 'SERVER_NOT_READY');
  } finally {
    stopped = true;
    wake?.();
    await loop;
  }
});

test('the reply is read tolerantly; the wire call posts the CI command door with the token hashed, never the token itself', async t => {
  const ok = { status: 'ok', received_at: '2026-11-01T10:00:00.123+00:00', node_ids: ['0a1b2c3d-0000-4000-8000-0000000000dd'], intake_paused_until: null,
    watchdog: { last_tick_at: '2026-11-01T09:59:00+00:00', stale: false },
    auto_handovers: [{ receipt_id: RECEIPT.toUpperCase(), from_binding_id: '0A1B2C3D-0000-4000-8000-0000000000AA', to_binding_id: '0a1b2c3d-0000-4000-8000-0000000000ee',
      effective_at: '2026-11-01T10:05:00+00:00', trigger: 'silent', created_at: '2026-11-01T10:00:00+00:00' }, { receipt_id: 'x' }, 'junk'] };
  assert.deepEqual(parseHeartbeatReply(ok), { ok: true, receivedAt: '2026-11-01T10:00:00.123Z', tokenRefused: false, notRegistered: false, serverNotReady: false, connectionOnly: false, watchdogTickAt: Date.parse('2026-11-01T09:59:00Z'), watchdogStale: false,
    nodeBindingId: null, viaLink: null, autoHandovers: [{ receiptId: RECEIPT, from: '0a1b2c3d-0000-4000-8000-0000000000aa', to: '0a1b2c3d-0000-4000-8000-0000000000ee', at: '2026-11-01T10:05:00.000Z', trigger: 'silent',
      createdAt: '2026-11-01T10:00:00.000Z' }], alertsRejected: [] });
  // missing or odd optional parts never fail the beat
  for (const v of [{ status: 'ok' }, { status: 'ok', watchdog: 'x', auto_handovers: {} }, { status: 'ok', watchdog: { last_tick_at: null, stale: 'yes' }, auto_handovers: null }]) {
    const r = parseHeartbeatReply(v);
    assert.deepEqual([r.ok, r.autoHandovers, r.watchdogTickAt, r.watchdogStale], [true, [], null, null]);
  }
  assert.equal(parseHeartbeatReply({ status: 'ok', watchdog: { last_tick_at: null, stale: true } }).watchdogStale, true);
  assert.deepEqual(parseHeartbeatReply({ status: 'rejected', error_code: 'ci_node_not_registered' }), { ok: false, tokenRefused: false, notRegistered: true, serverNotReady: false, connectionOnly: false, autoHandovers: [], watchdogTickAt: null, watchdogStale: null, errorKind: 'SERVER_REJECTED' });
  assert.equal(parseHeartbeatReply('ok').ok, false);
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { status: [200, 404, 403][calls.length - 1] ?? 400, text: async () => (calls.length === 1 ? JSON.stringify(ok) : '{"code":"PGRST202"}') }; };
  const send = supabaseHeartbeatTransport({ supabaseUrl: 'https://abc123.supabase.co', publishableKey: 'sb_publishable_x1', fetchImpl });
  const payload = heartbeatPayload({ nodeName: 'node-b', scope: 'global', status: status(), serviceRunning: true, now: NOW });
  assert.equal((await send({ payload }, { token: TOKEN })).ok, true);
  assert.equal(HEARTBEAT_RPC, 'whimwren_work_verify_v1');
  assert.equal(calls[0].url, 'https://abc123.supabase.co/rest/v1/rpc/whimwren_work_verify_v1');
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body, { p_token_hash: createHash('sha256').update(TOKEN).digest('hex'), p_input: payload });
  assert.equal(body.p_input.action, 'ci_node_heartbeat');
  assert.ok(!calls[0].init.body.includes(TOKEN) && calls[0].init.headers.apikey === 'sb_publishable_x1');
  assert.equal((await send({ payload }, { token: TOKEN })).ok, false, 'not deployed yet (404): a failed beat, never an error');
  assert.equal((await send({ payload }, { token: TOKEN })).tokenRefused, true, '403: the token is refused');
  assert.deepEqual([(await send({ payload }, { token: TOKEN })).ok, calls.length], [false, 4], '400 (input refused): a failed beat');
  assert.throws(() => supabaseHeartbeatTransport({ supabaseUrl: 'https://example.com', publishableKey: 'sb_publishable_x1', fetchImpl }));
  // the token file, and the companion without one
  const root = await tempRoot(t);
  assert.equal(await readHeartbeatToken(root), null);
  const withoutToken = companionHeartbeat({ root, nodeName: 'node-b', ghExe: 'gh', repo: 'r/r', run: async () => ({ code: 0 }), store: { data: { notified: {} } } });
  assert.deepEqual(await withoutToken.step(), { skipped: 'NO_TOKEN' });
  await fs.mkdir(path.join(root, 'secrets', 'heartbeat'), { recursive: true });
  await fs.writeFile(path.join(root, 'secrets', 'heartbeat', 'ci-node-heartbeat.token'), `${TOKEN}\r\n`);
  assert.equal(await readHeartbeatToken(root), TOKEN);
  const hb = companionHeartbeat({ root, nodeName: 'node-b', ghExe: 'gh', repo: 'r/r', powershellExe: 'C:\\ps.exe', run: async () => ({ code: 0 }), store: { data: { notified: {} }, save: async () => {} },
    fetchImpl: async () => ({ status: 200, text: async () => '{"status":"ok"}' }),
    readJson: async () => ({ supabaseUrl: 'https://abc123.supabase.co', publishableKey: 'sb_publishable_x1', scope: 'project:0a1b2c3d-0000-4000-8000-0000000000bb' }) });
  assert.ok(hb instanceof CompanionHeartbeat);
  await hb.step();
  assert.equal(hb.scope, 'project:0a1b2c3d-0000-4000-8000-0000000000bb', 'the installed record\'s scope');
});

test('伴随诊断保留尝试时间、服务端确认和脱敏错误分类', async t => {
  const root = await tempRoot(t);
  const tokenDir = path.join(root, 'secrets', 'heartbeat');
  await fs.mkdir(tokenDir, { recursive: true });
  await fs.writeFile(path.join(tokenDir, 'ci-node-heartbeat.token'), TOKEN);
  let now = NOW, saved;
  const store = { data: { notified: {} }, save: async () => { saved = structuredClone(store.data.diagnostics); } };
  const hb = await companionHeartbeat({ root, nodeName: 'node-b', ghExe: 'gh', repo: 'r/r', run: async () => ({ code: 0 }),
    store, clock: () => now, readJson: async () => ({ supabaseUrl: 'https://abc123.supabase.co', publishableKey: 'sb_publishable_test' }) });
  hb.readStatus = async () => status();
  const options = { supabaseUrl: 'https://abc123.supabase.co', publishableKey: 'sb_publishable_test' };
  const ack = '2026-11-01T10:00:00.123Z';
  const setReply = response => {
    hb.transport = supabaseHeartbeatTransport({ ...options, fetchImpl: async () => ({ status: 200, text: async () => JSON.stringify(response) }) });
  };
  setReply({ status: 'ok', received_at: ack });
  await hb.step();
  await nextTurn();
  assert.deepEqual(saved, { pid: process.pid, lastAttemptAt: new Date(now).toISOString(), lastServerAckAt: ack, lastErrorKind: null });

  now += MIN;
  setReply({ status: 'rejected', error_code: TOKEN });
  await hb.step();
  await nextTurn();
  assert.deepEqual(saved, { pid: process.pid, lastAttemptAt: new Date(now).toISOString(), lastServerAckAt: ack, lastErrorKind: 'SERVER_REJECTED' });

  now += MIN / 2;
  hb.transport = supabaseHeartbeatTransport({ ...options, fetchImpl: async () => { throw new Error(TOKEN); } });
  await hb.step();
  await nextTurn();
  assert.deepEqual(saved, { pid: process.pid, lastAttemptAt: new Date(now).toISOString(), lastServerAckAt: ack, lastErrorKind: 'TRANSPORT_ERROR' });
});

// Task 293a092a: before merge-train step 2b the CI command door answers admission_binding_required (role checked before any
// action). That is no token refusal: its own notice, no failure count. A 400 work_claim_ci_command_invalid is a real failed beat
// (from 2b on it is the heartbeat refusing the payload; review W2 MAJOR 1); 401/403 and the revoked/expired codes stay refusals.
test('a server without the heartbeat action raises no notice on the node, is never "token refused", and counts no failure', async () => {
  assert.equal(parseHeartbeatReply({ status: 'rejected', error_code: 'admission_binding_required' }).serverNotReady, true);
  assert.equal(parseHeartbeatReply({ status: 'rejected', error_code: 'admission_binding_required' }).tokenRefused, false);
  assert.equal(parseHeartbeatReply({ status: 'rejected', error_code: 'binding_not_authorized' }).tokenRefused, true);
  const reply = (status, body) => async () => ({ status, text: async () => JSON.stringify(body) });
  const tr = f => supabaseHeartbeatTransport({ supabaseUrl: 'https://abc123.supabase.co', publishableKey: 'sb_publishable_test', fetchImpl: f });
  const invalid = await tr(reply(400, { code: '22023', message: 'work_claim_ci_command_invalid' }))({ payload: {} }, { token: TOKEN });
  assert.deepEqual([invalid.ok, invalid.serverNotReady, invalid.tokenRefused], [false, false, false], 'a failed beat');
  assert.equal((await tr(reply(403, { code: '42501', message: 'binding_not_authorized' }))({ payload: {} }, { token: TOKEN })).tokenRefused, true);
  assert.equal((await tr(reply(401, { code: '42501', message: 'authorization_revoked_or_expired' }))({ payload: {} }, { token: TOKEN })).tokenRefused, true);
  const revoked = parseHeartbeatReply({ status: 'rejected', error_code: 'authorization_revoked_or_expired' });
  assert.deepEqual([revoked.serverNotReady, revoked.tokenRefused], [false, true]);
  // 2b-shaped 400s count as failures (no notice on the node: Owner 12-10)
  const bad = beat({ replies: [{ ok: false, tokenRefused: false, notRegistered: false, serverNotReady: false, connectionOnly: false, autoHandovers: [], watchdogTickAt: null, watchdogStale: null }] });
  for (let i = 0; i < 3; i += 1) { await bad.hb.step(); bad.advance(NODE_HEARTBEAT_EVERY_MS); }
  await nextTurn();
  assert.deepEqual([bad.notes, bad.hb.failures], [[], 3]);
  // a not-ready answer between real failures neither counts nor clears them
  const notReady = parseHeartbeatReply({ status: 'rejected', error_code: 'admission_binding_required' });
  const mix = beat({ replies: [invalid, notReady, invalid, notReady, invalid] });
  for (let i = 0; i < 5; i += 1) { await mix.hb.step(); mix.advance(NODE_HEARTBEAT_EVERY_MS); }
  await nextTurn();
  assert.equal(mix.hb.failures, 3, 'three real failures count even with not-ready answers between them');
  assert.ok(!mix.notes.some(n => n.title === '节点心跳发不出去'));
  const t = beat({ replies: [parseHeartbeatReply({ status: 'rejected', error_code: 'admission_binding_required' })] });
  for (let i = 0; i < 4; i += 1) { assert.equal((await t.hb.step()).serverNotReady, true); t.advance(NODE_HEARTBEAT_EVERY_MS); }
  assert.deepEqual(t.notes, [], 'no notice on the node (Owner 12-10), no "发不出去" after three beats');
  assert.equal(t.hb.failures, 0);
});

// Step 2b: the heartbeat answer names the node's CI connection it was recorded on (node_binding_id) and whether it came through the
// linked heartbeat connection (via_link); both optional. heartbeat_connection_only (should not happen for ci_node_heartbeat) is a
// misconfiguration notice: not "token refused", no failure count.
test('node_binding_id and via_link are read tolerantly; heartbeat_connection_only is never "token refused" and counts no failure', async () => {
  const NODE = '0A1B2C3D-0000-4000-8000-0000000000AA';
  const r = parseHeartbeatReply({ status: 'ok', node_binding_id: NODE, via_link: true });
  assert.deepEqual([r.ok, r.nodeBindingId, r.viaLink], [true, NODE.toLowerCase(), true]);
  assert.equal(parseHeartbeatReply({ status: 'ok', node_binding_id: NODE, via_link: false }).viaLink, false);
  for (const v of [{ status: 'ok' }, { status: 'ok', node_binding_id: 'x', via_link: 'yes' }, { status: 'ok', node_binding_id: 7, via_link: null }]) {
    const p = parseHeartbeatReply(v);
    assert.deepEqual([p.ok, p.nodeBindingId, p.viaLink], [true, null, null], 'odd or missing: unknown, the beat still counts');
  }
  const only = parseHeartbeatReply({ status: 'rejected', error_code: 'heartbeat_connection_only' });
  assert.deepEqual([only.ok, only.connectionOnly, only.tokenRefused, only.notRegistered, only.serverNotReady], [false, true, false, false, false]);
  assert.equal(parseHeartbeatReply({ status: 'rejected', error_code: 'other' }).connectionOnly, false);
  const t = beat({ replies: [only] });
  for (let i = 0; i < 4; i += 1) { assert.equal((await t.hb.step()).connectionOnly, true); t.advance(NODE_HEARTBEAT_EVERY_MS); }
  assert.deepEqual(t.notes, [], 'no notice on the node (Owner 12-10), no "发不出去" after three beats');
  assert.equal(t.hb.failures, 0);
  const ok = beat({ replies: [parseHeartbeatReply({ status: 'ok', node_binding_id: NODE, via_link: true })] });
  const sent = await ok.hb.step();
  assert.deepEqual([sent.sent, sent.nodeBindingId, sent.viaLink, ok.hb.nodeBindingId, ok.hb.viaLink], [true, NODE.toLowerCase(), true, NODE.toLowerCase(), true]);
});

// 重装弹 UAC 前的告警（任务 01c80946；D:/w/tmp/PLAN-01c80946-uac-owner-notice-20261211.md 第三节）：节点只读状态快照里的
// versions.fleetPull.reinstall.phase，在“等桌面、预检、等 UAC、被拒后等回来”时随心跳报 fleet-reinstall，其余阶段清掉。
const REQUEST_SHA = 'd'.repeat(64);
const fleetPullStatus = (phase, o = {}) => status({ versions: { windows: { ciSourceManifestSha256: SRC }, fleetPull: {
  grantId: RECEIPT, targetVersion: '27.3.0', phase: 'NEEDS_REINSTALL', code: null,
  reinstall: { repository: 'o/r', bootstrapAsset: 'fleet-node-27.3.0.bootstrap.ps1', archiveSha256: null, requestSha256: REQUEST_SHA, acceptanceSha256: null,
    ...(phase ? { phase, code: null, at: NOW - 5_000 } : {}), ...o } } } });
async function reinstallBeat(t) {
  const { ReinstallNotice } = await import('../src/reinstall-notice.mjs');
  const root = await tempRoot(t);
  let now = NOW, current = fleetPullStatus('WAITING_FOR_OWNER_SESSION'), staleBy = 0;
  const sent = [];
  const sources = [];
  const hb = companionHeartbeat({ root, nodeName: 'node-b', ghExe: 'gh', repo: 'r/r', run: async () => ({ code: 0 }), store: { data: { notified: {} }, save: async () => {} },
    clock: () => now, alertSources: sources, readJson: async () => HEARTBEAT_INSTALLATION });
  hb.readToken = async () => TOKEN;
  hb.readStatus = async () => { if (current instanceof Error) throw current; return { ...current, writtenAt: now - staleBy }; };
  hb.serviceRunning = async () => true;
  hb.readDeliveryEvidence = async () => null;
  hb.transport = async ({ payload }) => { sent.push(payload); return { ok: true, autoHandovers: [], watchdogTickAt: now, watchdogStale: false }; };
  // companion-main.mjs 的接线：写者读同一份快照，active() 做心跳的告警源。
  const notice = new ReinstallNotice({ readStatus: () => hb.readStatus(), clock: () => now });
  sources.push(() => notice.active());
  return { sent, set: s => { current = s; }, stale: ms => { staleBy = ms; }, beat: async () => { now += NODE_HEARTBEAT_EVERY_MS; await notice.step(); await hb.step(); return sent.at(-1); } };
}
const reinstallAlerts = p => (p.alerts ?? []).filter(a => a.kind === 'fleet-reinstall');

test('重装等桌面：心跳带 fleet-reinstall 告警，写明哪一步、UAC、目标版本；key 按请求，阶段推进 key 不变', async t => {
  const f = await reinstallBeat(t);
  const first = reinstallAlerts(await f.beat());
  assert.equal(first.length, 1, JSON.stringify(first));
  assert.equal(first[0].key, `fleet-reinstall:${REQUEST_SHA}`);
  assert.ok(first[0].text.includes('UAC') && first[0].text.includes('27.3.0'), first[0].text);
  assert.ok(first[0].text.startsWith('等你点 UAC：重装到 27.3.0' + String.fromCharCode(10)), `规划标题，不带节点名（云端展示时自己加）：${first[0].text}`);
  for (const phase of ['PREFLIGHT', 'RETRY_PREFLIGHT', 'PENDING_UAC', 'WAITING_FOR_OWNER_RETURN']) {
    f.set(fleetPullStatus(phase));
    const alerts = reinstallAlerts(await f.beat());
    assert.deepEqual(alerts.map(a => a.key), [first[0].key], phase);
  }
  f.set(fleetPullStatus('PENDING_UAC'));
  assert.notEqual(reinstallAlerts(await f.beat())[0].text, first[0].text, '文字随步骤变');
});

test('重装进入 INSTALLING、VERIFYING、COMPLETE、DOWNLOADING 或 fleetPull 消失：告警清掉；FAILED 不清，保持需人工（281ec901）', async t => {
  const f = await reinstallBeat(t);
  for (const phase of ['INSTALLING', 'VERIFYING', 'COMPLETE', 'DOWNLOADING']) {
    f.set(fleetPullStatus('PENDING_UAC'));
    assert.equal(reinstallAlerts(await f.beat()).length, 1);
    f.set(fleetPullStatus(phase));
    assert.equal(reinstallAlerts(await f.beat()).length, 0, phase);
  }
  f.set(fleetPullStatus('PENDING_UAC'));
  assert.equal(reinstallAlerts(await f.beat()).length, 1);
  f.set(fleetPullStatus('FAILED'));
  const failed = reinstallAlerts(await f.beat());
  assert.equal(failed.length, 1, 'FAILED 保持');
  assert.ok(failed[0].text.includes('需人工'), failed[0].text);
  f.set(status());
  assert.equal(reinstallAlerts(await f.beat()).length, 0, 'fleetPull 消失');
});

test('读状态抛错：上一拍带着告警，这一拍心跳照发、不再带 fleet-reinstall', async t => {
  const f = await reinstallBeat(t);
  f.set(fleetPullStatus('PENDING_UAC'));
  assert.equal(reinstallAlerts(await f.beat()).length, 1, '先有一拍带告警');
  f.set(new Error('unreadable'));
  const p = await f.beat();
  assert.ok(p, '心跳照发');
  assert.equal(reinstallAlerts(p).length, 0, '读失败不沿用上一拍');
});

test('pull.phase 不是 NEEDS_REINSTALL、reinstall.phase 却是 PENDING_UAC：不带 fleet-reinstall', async t => {
  const f = await reinstallBeat(t);
  const s = fleetPullStatus('PENDING_UAC');
  f.set({ ...s, versions: { ...s.versions, fleetPull: { ...s.versions.fleetPull, phase: 'UP_TO_DATE' } } });
  assert.equal(reinstallAlerts(await f.beat()).length, 0);
});

test('快照停在 PENDING_UAC 但 writtenAt 已过期（服务停了、被替换、空闲不再 tick）：不带 fleet-reinstall', async t => {
  const f = await reinstallBeat(t);
  f.set(fleetPullStatus('PENDING_UAC'));
  assert.equal(reinstallAlerts(await f.beat()).length, 1, '新鲜快照带告警');
  f.stale(STATUS_STALE_MS + 1_000);
  assert.equal(reinstallAlerts(await f.beat()).length, 0, '过期快照不带');
  f.stale(0);
  assert.equal(reinstallAlerts(await f.beat()).length, 1, '快照恢复新鲜又带上');
});

test('重装告警写者节流：STATUS_REFRESH_MS 内只读一次快照，沿用上一次结果', async () => {
  const { ReinstallNotice } = await import('../src/reinstall-notice.mjs');
  let now = NOW, reads = 0, current = fleetPullStatus('PENDING_UAC');
  const notice = new ReinstallNotice({ readStatus: async () => { reads += 1; return { ...current, writtenAt: now }; }, clock: () => now });
  await notice.step();
  assert.deepEqual([reads, notice.active().length], [1, 1]);
  current = status();
  now += STATUS_REFRESH_MS - 1;
  await notice.step();
  assert.deepEqual([reads, notice.active().length], [1, 1], '节流期内不读盘，沿用上一次');
  now += 1;
  await notice.step();
  assert.deepEqual([reads, notice.active().length], [2, 0], '到点再读');
});
