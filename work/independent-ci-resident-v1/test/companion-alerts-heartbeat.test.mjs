// 节点告警随心跳上云（任务 d324c74e；框架修订 27；D:/w/tmp/PLAN-notify-delivery-20261210.md 第二节测试 1）。
// companion 的 notify 不再写 ownerProfileDirectory 下的通知队列，而是交给心跳：心跳载荷带可选的 alerts [{ kind, key, text, at }]，
// 同 (kind, key) 送达前只留一条，服务端确认收下才清掉，发送失败就留到下一拍。这里对着一台假的心跳服务器跑真实的
// pool 通道（PoolAlert）和真实的生产心跳（companionHeartbeat + startCloudHeartbeat），时钟和定时器都由测试推进。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as companionMain from '../src/companion-main.mjs';
import { heartbeatPayload } from '../src/companion-heartbeat.mjs';
import { GIB, POOL_ALERT_DEFAULTS, POOL_ALERT_EVERY_MS, PoolAlert, poolAlertDir } from '../src/pool-alert.mjs';
import { POOL_TAGS_TOOL, argv } from '../src/companion.mjs';
import { NOTIFY_TEXT_MAX, SUSPICIOUS_TITLE, notifyQueueDir } from '../src/notify-queue.mjs';
import { FleetLagNotifier } from '../src/fleet-lag-alert.mjs';
import { RetentionNotifier } from '../src/retention-notify.mjs';
import { ALERT_RECEIPT, REMINDER_RECEIPT } from '../src/retention.mjs';
import { NOTICE_KINDS, readVersionState } from '../src/status.mjs';
import { validatePolicy } from '../src/policy.mjs';
import { rawPolicy, tempRoot } from './helpers.mjs';

const { companionHeartbeat, startCloudHeartbeat } = companionMain;
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const NOW = Date.parse('2026-12-10T02:00:00Z');
const MIN = 60_000;
const TOKEN = 'clued_hbt_FixtureHeartbeatToken0123456789abcdefghijkl';
const INSTALLATION = { supabaseUrl: 'https://abc123.supabase.co', publishableKey: 'sb_publishable_fixture', scope: 'global' };
const CFG = Object.freeze({ wslExe: 'C:\\Windows\\System32\\wsl.exe', distribution: 'Ubuntu-24.04', powershellExe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' });
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

// 只由测试推进的单调时钟和定时器。
function manualTime() {
  let now = 0, id = 0;
  const timers = new Map();
  return {
    monotonic: () => now,
    clock: () => NOW + now,
    schedule: (fn, delay) => { timers.set(++id, { fn, at: now + delay }); return id; },
    cancel: key => timers.delete(key),
    async advance(ms) {
      const end = now + ms;
      await nextTurn(); await nextTurn();
      for (;;) {
        const next = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        now = next?.[1].at ?? end;
        if (!next) break;
        timers.delete(next[0]);
        next[1].fn();
        await nextTurn();
      }
      await nextTurn();
    },
  };
}

// 一台节点：生产心跳对着假服务器（answers 依次给出 HTTP 状态，用完后一直 200），pool 通道读一个越过硬线的分页池。
async function node(t, { answers = [] } = {}) {
  const root = await tempRoot(t), profile = await tempRoot(t), time = manualTime();
  await fs.mkdir(path.join(root, 'secrets', 'heartbeat'), { recursive: true });
  await fs.writeFile(path.join(root, 'secrets', 'heartbeat', 'ci-node-heartbeat.token'), TOKEN);
  const requests = [];
  const fetchImpl = async (_url, init) => {
    const { p_input: payload } = JSON.parse(init.body);
    requests.push(payload);
    const code = answers.length ? answers.shift() : 200;
    return { status: code, text: async () => (code === 200 ? JSON.stringify({ status: 'ok', received_at: new Date(time.clock()).toISOString() }) : '{"code":"fixture"}') };
  };
  const hb = companionHeartbeat({ root, nodeName: 'node-b', ghExe: 'gh', repo: 'r/r', fetchImpl, clock: time.clock,
    runner: { busy: false, run: async () => ({ code: 0, stdout: 'STATE : 4 RUNNING' }) },
    store: { data: { notified: {} }, save: async () => {} }, readJson: async () => INSTALLATION });
  // 采样不碰磁盘（与 companion-heartbeat.test.mjs 的生产心跳夹具相同）：令牌即刻可读，状态读不到（UNKNOWN 照样发），无交付证据。
  hb.readToken = async () => TOKEN;
  hb.readStatus = async () => { throw new Error('no status in this fixture'); };
  hb.readDeliveryEvidence = async () => null;
  // companion-main.mjs 的接线：各处 notify 交给心跳。
  const notify = companionMain.heartbeatNotify(hb);
  const w = { now: NOW, pool: Math.round(5.5 * GIB) };
  const pool = new PoolAlert({ config: POOL_ALERT_DEFAULTS, a: argv(CFG), clock: () => w.now, uptimeMs: () => 3 * 60 * MIN, node: 'node-b',
    dir: poolAlertDir(profile), notify,
    run: async a => (a.includes(POOL_TAGS_TOOL)
      ? { code: 0, stdout: `${JSON.stringify({ contract: 'clued.independent-ci.pool-reading/1', top: { tag: 'Toke', pagedBytes: w.pool, pagedCount: 1000 },
        pagedPoolBytes: w.pool + GIB, commitBytes: 60 * GIB, commitLimitBytes: 96 * GIB })}\n` }
      : { code: null, stdout: '', refused: 'TEST_UNKNOWN_ARGV' }) });
  const readings = async n => { for (let i = 0; i < n; i += 1) { w.now += POOL_ALERT_EVERY_MS; await pool.step(); } };
  return { hb, notify, time, requests, profile, readings, start: () => { const stop = startCloudHeartbeat(hb, time); t.after(stop); } };
}

const queueFiles = async profile => { try { return await fs.readdir(notifyQueueDir(profile)); } catch { return []; } };

test('pool 越硬线：告警随下一拍心跳上云，ownerProfileDirectory 下不写队列文件，确认后不再重复带', async t => {
  const n = await node(t);
  await n.readings(2);   // 两次读数都在硬线上：一条 pool-hard
  n.start();
  await n.time.advance(MIN / 2);
  const withAlert = n.requests.find(p => Array.isArray(p.alerts) && p.alerts.length);
  assert.ok(withAlert, `心跳请求体应带 alerts：${JSON.stringify(n.requests)}`);
  // kind 取 key 的前缀（pool-alert / fleet-lag / retention），与云侧用例一致；硬线看 key。
  const alert = withAlert.alerts.find(a => a.kind === 'pool-alert' && a.key.startsWith('pool-alert:hard:'));
  assert.ok(alert, JSON.stringify(withAlert.alerts));
  assert.deepEqual(Object.keys(alert).sort(), ['at', 'key', 'kind', 'text']);
  assert.match(alert.key, /^pool-alert:hard:/);
  assert.ok(alert.text.includes('内核池到硬线') && alert.text.includes('系统不会自动重启') && alert.text.length <= NOTIFY_TEXT_MAX, alert.text);
  assert.equal(new Date(Date.parse(alert.at)).toISOString(), alert.at, 'at 是 ISO 时间');
  assert.deepEqual(await queueFiles(n.profile), [], 'ownerProfileDirectory 下没有新增队列文件');
  // 服务端已确认：下一拍不再带这条告警。
  const sent = n.requests.length;
  await n.time.advance(2 * MIN);
  assert.ok(n.requests.length > sent, '心跳照常继续');
  assert.ok(n.requests.slice(sent).every(p => !('alerts' in p)), JSON.stringify(n.requests.slice(sent)));
});

test('心跳发送失败时告警留到下一拍，同 (kind, key) 送达前不重复堆积', async t => {
  const n = await node(t, { answers: [500, 503] });
  await n.readings(2);
  // 同一条告警再报一次（例如另一个写者重试），出站里仍只有一条。
  await n.notify('pool-alert:hard:fixture', 'Clued：node-b 内核池到硬线，请尽快重启', '第一条');
  await n.notify('pool-alert:hard:fixture', 'Clued：node-b 内核池到硬线，请尽快重启', '第二条');
  n.start();
  await n.time.advance(MIN / 2);
  assert.equal(n.requests.length, 1);
  const first = n.requests[0].alerts;
  assert.equal(first?.length, 2, JSON.stringify(first));
  assert.equal(first.filter(a => a.key === 'pool-alert:hard:fixture').length, 1, '同键只留一条');
  assert.ok(first.find(a => a.key === 'pool-alert:hard:fixture').text.endsWith('第一条'), '送达前不被覆盖');
  await n.time.advance(MIN / 2);   // 第二次也失败
  assert.deepEqual(n.requests[1]?.alerts, first, '失败后原样留到下一拍');
  await n.time.advance(MIN / 2);   // 第三次成功
  assert.deepEqual(n.requests[2]?.alerts, first);
  await n.time.advance(MIN);
  assert.ok(n.requests.length > 3 && n.requests.slice(3).every(p => !('alerts' in p)), '成功送出后清掉');
});

test('告警文字走通知队列的凭据过滤和长度上限；不在上云范围内的写者不上云', async t => {
  const n = await node(t);
  await n.notify('pool-alert:soft:x', 'Clued：请输入密码', '在这里输入你的 Windows 密码');
  await n.notify('pool-alert:hard:y', 'Clued：硬线', '长'.repeat(2 * NOTIFY_TEXT_MAX));
  await n.notify('heartbeat-failing:1', '节点心跳发不出去', '已连续 3 次发不出心跳。');
  n.start();
  await n.time.advance(MIN / 2);
  const alerts = n.requests[0]?.alerts ?? [];
  assert.deepEqual(alerts.map(a => [a.kind, a.key]), [['pool-alert', 'pool-alert:soft:x'], ['pool-alert', 'pool-alert:hard:y']]);
  assert.ok(alerts[0].text.startsWith(SUSPICIOUS_TITLE) && !alerts[0].text.includes('Windows 密码'), alerts[0].text);
  assert.equal(alerts[1].text.length, NOTIFY_TEXT_MAX);
  assert.deepEqual(await queueFiles(n.profile), []);
});

// Owner 12-10（PLAN 第三节）：心跳通道自身出问题的 5 条（未登记、只连不报、心跳失败、看门狗过期、交接未送达）由云端按
// “超时未见心跳”报节点失联，节点侧不再发：既不调 notify，也不进 alerts，也不写队列。
test('心跳通道自身的 5 条告警节点侧不再发：不调 notify、不进 alerts、不写队列', async t => {
  const root = await tempRoot(t), profile = await tempRoot(t);
  await fs.mkdir(path.join(root, 'secrets', 'heartbeat'), { recursive: true });
  await fs.writeFile(path.join(root, 'secrets', 'heartbeat', 'ci-node-heartbeat.token'), TOKEN);
  let now = NOW;
  const hb = companionHeartbeat({ root, nodeName: 'node-b', ghExe: 'gh', repo: 'r/r', clock: () => now,
    runner: { busy: false, run: async () => ({ code: 0, stdout: 'STATE : 4 RUNNING' }) },
    store: { data: { notified: {} }, save: async () => {} }, readJson: async () => INSTALLATION });
  const said = [], payloads = [];
  hb.notify = async (...a) => { said.push(a); };
  hb.handoverClock = () => now;
  hb.relayHandover = async () => false;   // 评论一直送不到
  const failed = { ok: false, tokenRefused: false, notRegistered: false, serverNotReady: false, connectionOnly: false, autoHandovers: [], watchdogTickAt: null, watchdogStale: null };
  const receipt = '0a1b2c3d-0000-4000-8000-0000000000bb';
  const replies = [
    { ...failed, notRegistered: true },                                   // 未登记
    { ...failed, connectionOnly: true },                                  // 只连不报
    { ...failed, errorKind: 'HTTP_ERROR' }, { ...failed, errorKind: 'HTTP_ERROR' }, { ...failed, errorKind: 'HTTP_ERROR' },   // 心跳失败
    { ...failed, tokenRefused: true },
    { ok: true, receivedAt: null, tokenRefused: false, notRegistered: false, serverNotReady: false, connectionOnly: false, watchdogTickAt: null, watchdogStale: true,   // 看门狗过期
      autoHandovers: [{ receiptId: receipt, from: null, to: null, at: null, trigger: 'silent', createdAt: null }] },
  ];
  hb.transport = async ({ payload }) => { payloads.push(payload); return replies.shift() ?? { ...replies.at(-1) }; };
  for (let i = 0; i < 7; i += 1) { await hb.step(); now += MIN; }
  for (let i = 0; i < 5; i += 1) { await hb.handoverStep(); now += MIN; }   // 交接评论限次耗尽：未送达
  assert.equal(hb.handovers.get(receipt)?.record.status, 'undelivered', '交接确实走到了未送达');
  assert.deepEqual(said, [], JSON.stringify(said));
  await hb.step();
  assert.ok(payloads.length >= 7 && payloads.every(p => !('alerts' in p)), JSON.stringify(payloads.map(p => p.alerts)));
  assert.deepEqual(await queueFiles(profile), []);
});

test('heartbeatPayload：有告警才带 alerts，没有告警时键集合不变', () => {
  const a = Object.freeze({ kind: 'pool-alert', key: 'pool-alert:hard:1', text: 'x', at: new Date(NOW).toISOString() });
  const base = { nodeName: 'node-b', scope: 'global', status: null, serviceRunning: true, now: NOW };
  assert.ok(!('alerts' in heartbeatPayload(base)));
  assert.ok(!('alerts' in heartbeatPayload({ ...base, alerts: [] })));
  assert.deepEqual(heartbeatPayload({ ...base, alerts: [a] }).alerts, [a]);
});

test('notifier-main.mjs 是立即以 0 退出的空壳（冻结通道仍注册通知任务）', async t => {
  const root = await tempRoot(t);   // 没有 config\companion.json：旧 notifier 在这里读配置失败，以 4 退出
  const r = spawnSync(process.execPath, [path.join(SRC, 'notifier-main.mjs'), '--root', root], { windowsHide: true });
  assert.equal(r.status, 0, `exit ${r.status}, signal ${r.signal}`);
  assert.deepEqual(await fs.readdir(root), []);
});

// Owner 12-10（PLAN 末尾“Owner 决定”）：出包超 12 小时没装齐（fleet-lag）和三类归档检查（retention-notify）保留，随心跳上云。
// 这里跑真实的两个写者，notify 用 companion-main.mjs 的同一接线。
test('fleet-lag 与三类归档检查随心跳上云，不写队列', async t => {
  const n = await node(t);
  const store = () => ({ data: { notified: {} }, save: async () => {} });
  const sha = 'a'.repeat(40);
  const fleet = new FleetLagNotifier({ clock: n.time.clock, notify: n.notify, store: store(),
    read: async () => ({ changes: [{ sha, at: NOW - 13 * 60 * MIN, paths: ['work/independent-ci-resident-v1/src/x.mjs'] }], fleet: null }) });
  await fleet.step();
  const at = new Date(NOW).toISOString();
  const retention = new RetentionNotifier({ clock: n.time.clock, notify: n.notify, store: store(),
    receipts: { latest: async () => [
      { value: { type: ALERT_RECEIPT, at, body: { spool: 'windows', code: 'RETENTION_FIXTURE' } } },
      { value: { type: REMINDER_RECEIPT, at, body: { totalBytes: 7 * GIB } } }] },
    reviewGenerations: async () => ({ code: 'GENERATIONS_FIXTURE' }) });
  await retention.step();
  n.start();
  await n.time.advance(MIN / 2);
  const alerts = n.requests[0]?.alerts ?? [];
  assert.deepEqual(alerts.map(a => [a.kind, a.key]), [['fleet-lag', `fleet-lag:unreadable:${sha}`],
    ['retention', 'retention:size'], ['retention', 'retention:windows:RETENTION_FIXTURE'], ['retention', 'retention:generations:GENERATIONS_FIXTURE']]);
  assert.ok(alerts[0].text.startsWith('节点更新核验不可用\n'), alerts[0].text);
  assert.ok(alerts[1].text.startsWith('Clued：归档空间需要检查\n') && alerts[3].text.startsWith('Clued：旧代归档需要检查\n'), JSON.stringify(alerts));
  assert.ok(alerts.every(a => a.at === at), JSON.stringify(alerts));
  assert.deepEqual(await queueFiles(n.profile), []);
});

// Owner 12-10：renewal-failed 删掉（待批的换新连接已有网页推送）。续期视图照旧给出，只是不再生成这条通知。
test('续期失败不再生成 renewal-failed 通知，续期视图照旧', async t => {
  const root = await tempRoot(t);
  await fs.mkdir(path.join(root, 'state'), { recursive: true });
  await fs.writeFile(path.join(root, 'state', 'connection-renewal.json'), JSON.stringify({ checkedAt: new Date(NOW).toISOString(),
    keys: { result: 'FAIL' }, lanes: { ci: { code: 'RENEW_FIXTURE_REFUSED' } } }));
  const s = await readVersionState({ root, policy: validatePolicy(rawPolicy()), clock: () => NOW });
  assert.equal(s.view.renewal?.keyCheck, 'FAIL');
  assert.equal(s.view.renewal.connections.ci.code, 'RENEW_FIXTURE_REFUSED');
  assert.deepEqual(s.notices.filter(x => String(x.kind).startsWith('renewal')), [], JSON.stringify(s.notices));
  assert.ok(!NOTICE_KINDS.includes('renewal-failed'));
});
