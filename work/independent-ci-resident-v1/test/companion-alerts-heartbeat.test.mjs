// 节点告警随心跳上云（任务 d324c74e；框架修订 27；D:/w/tmp/PLAN-notify-delivery-20261210.md 第二节测试 1；
// D:/w/tmp/PLAN-d324c74e-alerts-remind-20261210.md 方案丙）。companion 不再写 ownerProfileDirectory 下的通知队列：心跳每拍向各告警源
// （pool-alert、retention、fleet-reinstall 的 active()）现取当前成立的告警，放进载荷可选的 alerts [{ kind, key, text, at }]；还成立就每拍都带，
// 云端按 (node, kind, key) 首推、每天提醒一次，所以节点不记“已通知”，重启后照样报。这里对着一台假的心跳服务器跑真实的
// pool 通道（PoolAlert）和真实的生产心跳（companionHeartbeat + startCloudHeartbeat），时钟和定时器都由测试推进。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as companionMain from '../src/companion-main.mjs';
import { HEARTBEAT_ALERT_KINDS, NOTIFY_KEY_MAX, NOTIFY_TEXT_MAX, SUSPICIOUS_TITLE, heartbeatPayload, notifyText } from '../src/companion-heartbeat.mjs';
import { GIB, POOL_ALERT_DEFAULTS, POOL_ALERT_EVERY_MS, PoolAlert, poolAlertDir } from '../src/pool-alert.mjs';
import { POOL_TAGS_TOOL, argv } from '../src/companion.mjs';
import { RetentionNotifier } from '../src/retention-notify.mjs';
import { ALERT_RECEIPT, REMINDER_RECEIPT } from '../src/retention.mjs';
import { NOTICE_KINDS, readVersionState } from '../src/status.mjs';
import { validatePolicy } from '../src/policy.mjs';
import { rawPolicy, tempRoot } from './helpers.mjs';

const { companionHeartbeat, startCloudHeartbeat } = companionMain;
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const NOW = Date.parse('2026-12-10T02:00:00Z');
const MIN = 60_000, HOUR = 60 * MIN;
const TOKEN = 'whimwren_hbt_FixtureHeartbeatToken0123456789abcdefghijkl';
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

// 一台节点：生产心跳对着假服务器（answers 依次给出 HTTP 状态，用完后一直 200；reject(payload) 为真时回 400），pool 通道读一个
// 分页池（w.pool，起始越过硬线），按 companion-main.mjs 的接线作为告警源交给心跳。profile 给定时 pool 通道用它的状态目录（模拟重启）。
// namedAlerts 给定时：载荷带 alerts 的 200 回执附 alerts_rejected（任务 c15fd2d4 的新服务端逐条点名）。
async function node(t, { answers = [], reject = null, profile = null, namedAlerts = null } = {}) {
  const root = await tempRoot(t), time = manualTime();
  profile ??= await tempRoot(t);
  await fs.mkdir(path.join(root, 'secrets', 'heartbeat'), { recursive: true });
  await fs.writeFile(path.join(root, 'secrets', 'heartbeat', 'ci-node-heartbeat.token'), TOKEN);
  const requests = [];
  const fetchImpl = async (_url, init) => {
    const { p_input: payload } = JSON.parse(init.body);
    requests.push(payload);
    const code = reject?.(payload) ? 400 : answers.length ? answers.shift() : 200;
    return { status: code, text: async () => (code === 200 ? JSON.stringify({ status: 'ok', received_at: new Date(time.clock()).toISOString(),
      ...(namedAlerts && payload.alerts?.length ? { alerts_rejected: namedAlerts } : {}) }) : '{"code":"fixture"}') };
  };
  const sources = [];
  const hb = companionHeartbeat({ root, nodeName: 'node-b', ghExe: 'gh', repo: 'r/r', fetchImpl, clock: time.clock,
    runner: { busy: false, run: async () => ({ code: 0, stdout: 'STATE : 4 RUNNING' }) },
    store: { data: { notified: {} }, save: async () => {} }, readJson: async () => INSTALLATION, alertSources: sources });
  // 采样不碰磁盘（与 companion-heartbeat.test.mjs 的生产心跳夹具相同）：令牌即刻可读，状态读不到（UNKNOWN 照样发），无交付证据。
  hb.readToken = async () => TOKEN;
  hb.readStatus = async () => { throw new Error('no status in this fixture'); };
  hb.readDeliveryEvidence = async () => null;
  const w = { now: NOW, pool: Math.round(5.5 * GIB) };
  const pool = new PoolAlert({ config: POOL_ALERT_DEFAULTS, a: argv(CFG), clock: () => w.now, uptimeMs: () => 3 * 60 * MIN, node: 'node-b',
    dir: poolAlertDir(profile),
    run: async a => (a.includes(POOL_TAGS_TOOL)
      ? { code: 0, stdout: `${JSON.stringify({ contract: 'whimwren.independent-ci.pool-reading/1', top: { tag: 'Toke', pagedBytes: w.pool, pagedCount: 1000 },
        pagedPoolBytes: w.pool + GIB, commitBytes: 60 * GIB, commitLimitBytes: 96 * GIB })}\n` }
      : { code: null, stdout: '', refused: 'TEST_UNKNOWN_ARGV' }) });
  // companion-main.mjs 的接线：各写者的 active() 是心跳的告警源。
  sources.push(() => pool.active());
  const readings = async n => { for (let i = 0; i < n; i += 1) { w.now += POOL_ALERT_EVERY_MS; await pool.step(); } };
  return { hb, sources, time, requests, profile, pool, w, readings, start: () => { const stop = startCloudHeartbeat(hb, time); t.after(stop); } };
}

const keysOf = p => (p.alerts ?? []).map(a => a.key);
const queueFiles = async profile => { try { return await fs.readdir(path.join(profile, 'AppData', 'Local', 'WhimwrenIndependentCI', 'notify-queue')); } catch { return []; } };

test('pool 越硬线：告警随下一拍心跳上云，越线期间每拍都带，ownerProfileDirectory 下不写队列文件', async t => {
  const n = await node(t);
  await n.readings(2);   // 两次读数都在硬线上：一条 pool-hard
  n.start();
  await n.time.advance(MIN / 2);
  const withAlert = n.requests.find(p => Array.isArray(p.alerts) && p.alerts.length);
  assert.ok(withAlert, `心跳请求体应带 alerts：${JSON.stringify(n.requests)}`);
  // kind 取 key 的前缀（pool-alert / retention / fleet-reinstall），与云侧用例一致；硬线看 key。
  const alert = withAlert.alerts.find(a => a.kind === 'pool-alert' && a.key.startsWith('pool-alert:hard:'));
  assert.ok(alert, JSON.stringify(withAlert.alerts));
  assert.deepEqual(Object.keys(alert).sort(), ['at', 'key', 'kind', 'text']);
  assert.ok(alert.text.includes('内核池到硬线') && alert.text.includes('系统不会自动重启') && alert.text.length <= NOTIFY_TEXT_MAX, alert.text);
  assert.equal(new Date(Date.parse(alert.at)).toISOString(), alert.at, 'at 是 ISO 时间');
  assert.deepEqual(await queueFiles(n.profile), [], 'ownerProfileDirectory 下没有新增队列文件');
  // 服务端已确认，但还越着线：之后每拍照样带同一条（云端去重、每天提醒一次）。
  const sent = n.requests.length;
  await n.time.advance(3 * MIN);
  assert.ok(n.requests.length >= sent + 3, '心跳照常每分钟一拍');
  assert.ok(n.requests.slice(sent).every(p => keysOf(p).join() === alert.key), JSON.stringify(n.requests.slice(sent).map(keysOf)));
});

test('网络类失败（500/503）下一拍照样带；各告警源给出的同 (kind, key) 只带一条，先给的为准', async t => {
  const n = await node(t, { answers: [500, 503] });
  await n.readings(2);
  n.sources.push(() => [
    { key: 'pool-alert:hard:fixture', title: 'Whimwren：node-b 内核池到硬线，请尽快重启', body: '第一条', at: NOW },
    { key: 'pool-alert:hard:fixture', title: 'Whimwren：node-b 内核池到硬线，请尽快重启', body: '第二条', at: NOW }]);
  n.start();
  await n.time.advance(MIN / 2);
  assert.equal(n.requests.length, 1);
  const first = n.requests[0].alerts;
  assert.equal(first?.length, 2, JSON.stringify(first));
  assert.equal(first.filter(a => a.key === 'pool-alert:hard:fixture').length, 1, '同键只留一条');
  assert.ok(first.find(a => a.key === 'pool-alert:hard:fixture').text.endsWith('第一条'));
  await n.time.advance(MIN / 2);   // 第二次也失败
  assert.deepEqual(n.requests[1]?.alerts, first, '网络类失败后下一拍照样带');
  assert.equal(n.hb.failures, 2);
  await n.time.advance(MIN / 2);   // 第三次成功
  assert.deepEqual(n.requests[2]?.alerts, first);
  assert.equal(n.hb.failures, 0);
});

test('告警文字走心跳的凭据过滤和长度上限；不在上云范围内的、读失败的告警源不上云', async t => {
  const n = await node(t);
  n.sources.push(() => [
    { key: 'pool-alert:soft:x', title: 'Whimwren：请输入密码', body: '在这里输入你的 Windows 密码', at: NOW },
    { key: 'pool-alert:hard:y', title: 'Whimwren：硬线', body: '长'.repeat(2 * NOTIFY_TEXT_MAX), at: NOW },
    { key: 'heartbeat-failing:1', title: '节点心跳发不出去', body: '已连续 3 次发不出心跳。', at: NOW }],
  () => { throw new Error('a broken source'); });
  n.start();
  await n.time.advance(MIN / 2);
  const alerts = n.requests[0]?.alerts ?? [];
  assert.deepEqual(alerts.map(a => [a.kind, a.key]), [['pool-alert', 'pool-alert:soft:x'], ['pool-alert', 'pool-alert:hard:y']]);
  assert.ok(alerts[0].text.startsWith(SUSPICIOUS_TITLE) && !alerts[0].text.includes('Windows 密码'), alerts[0].text);
  assert.equal(alerts[1].text.length, NOTIFY_TEXT_MAX);
  assert.deepEqual(await queueFiles(n.profile), []);
});

// Owner 12-10（PLAN 第三节）：心跳通道自身出问题的 5 条（未登记、只连不报、心跳失败、看门狗过期、交接未送达）由云端按
// “超时未见心跳”报节点失联，节点侧不再发：不出通知、不进 alerts、不写队列。
test('心跳通道自身的 5 条告警节点侧不再发：不出通知、不进 alerts、不写队列', async t => {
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

// 任务 01c42b11：新版本超 12 小时没装齐改由云端按自己的节点表判（kind='fleet-behind' 由云端写），节点不再有 fleet-lag 写者
// （它读的 train.nodes 自 PR-A 起无人写，装了含 PR-A 的包的节点都在误报“核验不可用”）。三类归档检查（retention-notify）仍随心跳上云。
// 这里跑真实的 retention 写者，按 companion-main.mjs 的同一接线交给心跳；再给一个会出旧误报的告警源（key 是 fleet-lag:unreadable:<sha>，
// 与旧写者在 status 没有 train.nodes、main 上节点路径有超过 12 小时的改动时给出的一模一样）：心跳的 alerts 只能在四个 kind 之内。
test('心跳 alerts 的 kind 只在 pool-alert、retention、fleet-reinstall、upgrade-op 之内：fleet-lag 误报不再上云；归档检查与升级操作告警照常随心跳上云，不写队列', async t => {
  const ALLOWED = ['pool-alert', 'retention', 'fleet-reinstall', 'upgrade-op'];
  assert.deepEqual([...HEARTBEAT_ALERT_KINDS].sort(), [...ALLOWED].sort());
  const main = await fs.readFile(path.join(SRC, 'companion-main.mjs'), 'utf8');
  assert.doesNotMatch(main, /fleet-lag|FleetLag|fleetLag/, 'companion-main 不再接 fleet-lag 写者');
  await assert.rejects(fs.access(path.join(SRC, 'fleet-lag-alert.mjs')), { code: 'ENOENT' });
  const n = await node(t);
  const sha = 'a'.repeat(40);
  const at = new Date(NOW).toISOString();
  const retention = new RetentionNotifier({ clock: n.time.clock,
    receipts: { latest: async () => [
      { value: { type: ALERT_RECEIPT, at, body: { spool: 'windows', code: 'RETENTION_FIXTURE' } } },
      { value: { type: REMINDER_RECEIPT, at, body: { totalBytes: 7 * GIB } } }] },
    reviewUpgradeOrdinals: async () => ({ code: 'UPGRADE_ORDINALS_FIXTURE' }) });
  await retention.step();
  n.sources.push(() => [{ key: `fleet-lag:unreadable:${sha}`, title: '节点更新核验不可用', body: '新版本超 12 小时没装齐', at: NOW }],
    () => retention.active(),
    () => [{ key: 'upgrade-op:0f3a5c2e-6b1d-4e8f-9a7b-1c2d3e4f5a6b', title: 'Whimwren：升级回滚失败，节点需重装', body: 'ROLLBACK_FAILED。升级操作 0f3a5c2e 需要处理。', at: NOW }]);
  n.start();
  await n.time.advance(MIN / 2);
  const alerts = n.requests[0]?.alerts ?? [];
  assert.ok(alerts.length > 0, JSON.stringify(n.requests));
  assert.deepEqual([...new Set(alerts.map(a => a.kind))].filter(kind => !ALLOWED.includes(kind)), [], JSON.stringify(alerts));
  assert.deepEqual(alerts.map(a => [a.kind, a.key]), [
    ['retention', 'retention:size'], ['retention', 'retention:windows:RETENTION_FIXTURE'], ['retention', 'retention:upgrade-ordinals:UPGRADE_ORDINALS_FIXTURE'],
    ['upgrade-op', 'upgrade-op:0f3a5c2e-6b1d-4e8f-9a7b-1c2d3e4f5a6b']]);
  assert.ok(alerts[0].text.startsWith('Whimwren：归档空间需要检查\n') && alerts[2].text.startsWith('Whimwren：旧升级归档需要检查\n'), JSON.stringify(alerts));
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

// 审查 A（REVIEW-d324c74e-node-20261210）：云端整拍拒收带坏 alerts 的心跳（新节点包先于迁移、文字切开代理对、两侧校验不一致），
// 节点若每拍照报，之后每一拍都被拒，5 分钟后云端判失联、交出角色。带告警的一拍被拒（SERVER_REJECTED）时，同一轮立刻改发不带
// alerts 的一拍，并把这批 (kind, key, text) 隔离、不再随心跳发（正文变了再试）；网络类失败照常下一拍再带（上面 500/503 一条）。
test('带告警的一拍被服务端拒（400）：同一轮改发不带 alerts 的一拍且成功，这批告警不再每拍重带，正文变了再试', async t => {
  const n = await node(t, { reject: p => 'alerts' in p });
  await n.readings(2);
  n.start();
  await n.time.advance(MIN / 2);
  assert.ok(n.requests[0]?.alerts?.length, JSON.stringify(n.requests));
  assert.equal(n.requests.length, 2, `同一轮应立刻改发一拍：${JSON.stringify(n.requests.map(p => p.alerts ?? null))}`);
  assert.ok(!('alerts' in n.requests[1]), '改发的一拍不带 alerts');
  assert.equal(n.hb.failures, 0, '改发的一拍被确认');
  assert.equal(n.hb.diagnostics.lastErrorKind, null);
  const sent = n.requests.length;
  await n.time.advance(5 * MIN);
  assert.ok(n.requests.length >= sent + 5, '心跳照常每分钟一拍');
  assert.ok(n.requests.slice(1).every(p => !('alerts' in p)), '被拒的这批告警不再随心跳发');
  assert.equal(n.hb.failures, 0);
  // 新读数改了正文：这条再试一次（仍被拒则同样改发、再隔离）。
  n.w.pool = Math.round(6.5 * GIB);
  await n.readings(1);
  const before = n.requests.length;
  await n.time.advance(MIN);
  assert.deepEqual(n.requests.slice(before).map(p => 'alerts' in p), [true, false], JSON.stringify(n.requests.slice(before).map(keysOf)));
  assert.equal(n.hb.failures, 0);
});

test('单次 step 接口同样：带告警被拒即改发不带 alerts 的一拍，之后不再带', async t => {
  const n = await node(t, { reject: p => 'alerts' in p });
  n.sources.push(() => [{ key: 'pool-alert:hard:step', title: 'Whimwren：硬线', body: '正文', at: NOW }]);
  const r = await n.hb.step();
  assert.equal(r.sent, true, JSON.stringify(r));
  assert.equal(n.requests.length, 2);
  assert.ok(n.requests[0].alerts?.length && !('alerts' in n.requests[1]));
  await n.time.advance(MIN);
  await n.hb.step();
  assert.equal(n.requests.length, 3, JSON.stringify(n.requests.map(p => p.alerts ?? null)));
  assert.ok(!('alerts' in n.requests[2]));
  assert.equal(n.hb.failures, 0);
});

// 任务 c15fd2d4：服务端把单条坏元素改为跳过并在回执点名（alerts_rejected），整拍照旧 ok：节点不改发、failures 不涨，
// diagnostics 记下哪条为何（lastAlertRejections，随 recordDiagnostics 落 companion-heartbeat.json）。旧服务端整拍拒
// （SERVER_REJECTED）的隔离回退照旧（上面两条），不受本条影响。
test('服务端点名 alerts_rejected：拍 ok、failures 不涨、diagnostics 记下哪条为何', async t => {
  const named = Object.freeze([{ index: 1, kind: 'retention', key: 'retention:archive:bad', reason: 'at_invalid' }]);
  const n = await node(t, { namedAlerts: named });
  await n.readings(2);
  n.start();
  await n.time.advance(MIN / 2);
  assert.equal(n.requests.length, 1, JSON.stringify(n.requests.map(keysOf)));
  assert.ok(n.requests[0]?.alerts?.length, 'alerts 照发');
  assert.equal(n.hb.failures, 0, '拍 ok 不计 failures');
  assert.equal(n.hb.diagnostics.lastErrorKind, null);
  const diag = n.hb.diagnostics.lastAlertRejections;
  assert.ok(Number.isFinite(Date.parse(diag.at)) && diag.at >= new Date(NOW).toISOString(), diag.at);
  assert.deepEqual(diag.items, named);
  // 不隔离：下一拍照样带同一条告警（云端收下了好的，坏的节点继续报）。
  const sent = n.requests.length;
  await n.time.advance(3 * MIN);
  assert.ok(n.requests.length >= sent + 2, '心跳照常每分钟一拍');
  assert.ok(n.requests.slice(sent).every(p => p.alerts?.length), JSON.stringify(n.requests.slice(sent).map(keysOf)));
  assert.equal(n.hb.failures, 0);
});

test('告警正文第 400 位落在 emoji 上：截断后仍是合法 Unicode（jsonb 拒收孤立代理项）', async t => {
  // 'a' + '\n' + 397 个 x 占 399 个 UTF-16 单元，emoji 的高代理落在第 400 位。
  assert.equal(notifyText('a', `${'x'.repeat(397)}😀尾`).isWellFormed(), true);
  const n = await node(t);
  n.sources.push(() => [
    { key: 'pool-alert:hard:emoji', title: 'a', body: `${'x'.repeat(397)}😀尾`, at: NOW },
    { key: `pool-alert:hard:${'k'.repeat(NOTIFY_KEY_MAX - 'pool-alert:hard:'.length - 1)}😀`, title: 'b', body: '正文', at: NOW }]);
  n.start();
  await n.time.advance(MIN / 2);
  const alerts = (n.requests[0]?.alerts ?? []).filter(a => a.key.includes('emoji') || a.key.includes('kkk'));
  assert.equal(alerts.length, 2, JSON.stringify(n.requests[0]?.alerts));
  for (const a of alerts) {
    assert.ok(a.text.isWellFormed() && a.key.isWellFormed(), JSON.stringify(a));
    assert.ok(a.text.length <= NOTIFY_TEXT_MAX && a.key.length <= NOTIFY_KEY_MAX);
  }
});

// PLAN-d324c74e-alerts-remind-20261210 修前必红·节点 1：问题还在就每拍都报（云端据此每天再推一次），不是 24 小时报一次。
test('归档问题持续 3 个模拟日：成立期间每拍都带同一条 retention:windows:<code>', async t => {
  const n = await node(t);
  const retention = new RetentionNotifier({ clock: n.time.clock,
    // 服务每天照样写一条告警回执：这里最新一条总在一小时前。
    receipts: { latest: async () => [{ value: { type: ALERT_RECEIPT, at: new Date(n.time.clock() - HOUR).toISOString(), body: { spool: 'windows', code: 'RETENTION_FIXTURE' } } }] } });
  n.sources.push(() => retention.active());
  await retention.step();
  n.start();
  for (let h = 0; h < 72; h += 1) { await n.time.advance(HOUR); await retention.step(); }
  assert.ok(n.requests.length >= 72 * 60, `每分钟一拍：${n.requests.length}`);
  const missing = n.requests.map((p, i) => [i, keysOf(p)]).filter(([, k]) => !k.includes('retention:windows:RETENTION_FIXTURE'));
  assert.deepEqual(missing.slice(0, 5), [], `${missing.length} 拍没带`);
});

// 修前必红·节点 2：越硬线后这一拍没被确认就重启（升级、崩溃），新实例读同一 pool 状态，下一拍照样报同一条。
test('pool 越硬线后这一拍未确认即重启：新的心跳与 PoolAlert（state.json 保留）下一拍仍带 pool-alert:hard:<同一段>', async t => {
  const before = await node(t, { answers: [503] });
  await before.readings(2);
  before.start();
  await before.time.advance(MIN / 2);
  const [key] = keysOf(before.requests[0]);
  assert.match(key ?? '', /^pool-alert:hard:/, JSON.stringify(before.requests[0]));
  assert.equal(before.hb.failures, 1, '这一拍没被确认');
  const after = await node(t, { profile: before.profile });
  await after.pool.loaded;   // 读 state.json 是真实的文件读，等它读完再开拍（与定时器无关）
  after.start();
  await after.time.advance(MIN / 2);
  assert.deepEqual(keysOf(after.requests[0] ?? {}), [key], JSON.stringify(after.requests.map(keysOf)));
});

// 修前必红·节点 3（防回退）：越线结束（连续两次低于软线）后下一拍不再带。
test('越线结束（连续两次低于软线）后下一拍不再带', async t => {
  const n = await node(t);
  await n.readings(2);
  n.start();
  await n.time.advance(MIN / 2);
  assert.equal(keysOf(n.requests[0]).length, 1, JSON.stringify(n.requests[0]));
  n.w.pool = Math.round(1 * GIB);
  await n.readings(2);
  const sent = n.requests.length;
  await n.time.advance(2 * MIN);
  assert.ok(n.requests.length > sent && n.requests.slice(sent).every(p => !('alerts' in p)), JSON.stringify(n.requests.slice(sent).map(keysOf)));
});

// 281ec901 T7：升级回滚失败后每台节点同时只有一条告警。回滚失败时报 upgrade-op（节点名、“回滚失败”、“系统将自动重装”）；
// 重装进入 NEEDS_REINSTALL 后由 fleet-reinstall 替换（原因：回滚失败）；重装失败时 fleet-reinstall 保持“需人工”，直到下一个新目标。
test('281ec901 T7：回滚失败一条告警，进入重装后被 fleet-reinstall 替换，重装失败保持需人工，新目标出现后收回', async t => {
  const { UpgradeOpsNotice } = await import('../src/upgrade-ops-notice.mjs');
  const { ReinstallNotice } = await import('../src/reinstall-notice.mjs');
  const n = await node(t);
  const opsRoot = await tempRoot(t);
  const OP = '0f3a5c2e-6b1d-4e8f-9a7b-1c2d3e4f5a6b';
  await fs.mkdir(path.join(opsRoot, 'upgrade', 'ops', OP), { recursive: true });
  await fs.writeFile(path.join(opsRoot, 'upgrade', 'ops', OP, '000-request.json'), '{}');
  await fs.writeFile(path.join(opsRoot, 'upgrade', 'ops', OP, '900-terminal.json'), JSON.stringify({ contract: 'x', opId: OP, seq: 900,
    step: 'terminal', kind: 'terminal', outcome: 'ROLLBACK_FAILED', code: null, upgradeOrdinal: 9, grantId: null, at: '2026-12-10T01:00:00.000Z' }));
  const REQUEST = 'e'.repeat(64);
  let pull = null;
  const statusOf = () => ({ writtenAt: n.time.clock(), versions: { fleetPull: pull } });
  const ops = new UpgradeOpsNotice({ root: opsRoot, node: 'node-b', clock: n.time.clock });
  const reinstall = new ReinstallNotice({ readStatus: async () => statusOf(), clock: n.time.clock, cause: () => ops.rollbackFailed() });
  // companion-main.mjs 的接线：重装告警在场时升级操作告警让位。
  ops.yieldTo = () => reinstall.active();
  n.sources.splice(0, n.sources.length, () => ops.active(), () => reinstall.active());
  const beat = async () => {
    await n.time.advance(MIN);
    await ops.step(); await reinstall.step();
    const before = n.requests.length;
    await n.hb.step();
    return (n.requests.slice(before).at(-1)?.alerts ?? []).filter(a => a.kind === 'upgrade-op' || a.kind === 'fleet-reinstall');
  };
  const view = (phase, requestSha256 = REQUEST) => ({ grantId: 'g', targetVersion: '27.3.0', phase: 'NEEDS_REINSTALL', code: null,
    reinstall: { requestSha256, phase, code: null, at: NOW } });

  let alerts = await beat();
  assert.deepEqual(alerts.map(a => a.key), [`upgrade-op:${OP}`], JSON.stringify(alerts));
  assert.ok(alerts[0].text.includes('node-b') && alerts[0].text.includes('回滚失败') && alerts[0].text.includes('自动重装'), alerts[0].text);

  pull = view('PENDING_UAC');
  alerts = await beat();
  assert.deepEqual(alerts.map(a => a.key), [`fleet-reinstall:${REQUEST}`], '进入重装后只剩 fleet-reinstall：' + JSON.stringify(alerts));
  assert.ok(alerts[0].text.includes('UAC') && alerts[0].text.includes('原因：回滚失败'), alerts[0].text);

  pull = view('FAILED');
  alerts = await beat();
  assert.deepEqual(alerts.map(a => a.key), [`fleet-reinstall:${REQUEST}`], '重装失败仍有一条：' + JSON.stringify(alerts));
  assert.ok(alerts[0].text.includes('需人工') && alerts[0].text.includes('回滚失败'), alerts[0].text);
  assert.equal((await beat()).length, 1, '失败告警每拍都带，直到新目标');

  pull = view('DOWNLOADING', 'f'.repeat(64));
  alerts = await beat();
  assert.deepEqual(alerts.map(a => a.key), [`upgrade-op:${OP}`], '新目标开始下载：失败告警收回，回滚失败告警回来：' + JSON.stringify(alerts));
});
