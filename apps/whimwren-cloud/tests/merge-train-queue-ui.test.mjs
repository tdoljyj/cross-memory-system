// Merge queue page (/merge-queue, Tasks a3701d3d and d4bd8faa; task 53326f79 PR-C: the page reads only the train view,
// the ordering setting read/switch and whimwren_merge_queue_v1 / whimwren_merge_queue_ordering_set_v1 are gone)
// under controlled hooks/auth/RPC; no browser or live API calls.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';

const compile = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText;
const PAGE = compile('../app/merge-queue/page.tsx');
// The page's train judgement (pure functions); absent before the end-state view, so each case below fails on its own assertion.
const optional = path => { try { return compile(path); } catch { return ''; } };
const TRAIN_VIEW = optional('../app/merge-queue/train-view.ts');
const NOW = Date.parse('2026-11-26T02:32:00Z');
const TRAIN_RPC = 'whimwren_merge_train_view_v1';

function fixture(compiled) {
  const hooks = [], effects = [], calls = [], trainCalls = [], fetches = [];
  const timers = new Map(), visibilityListeners = new Set();
  let now = NOW, timerId = 0;
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const document = {
    hidden: false,
    addEventListener(type, listener) { if (type === 'visibilitychange') visibilityListeners.add(listener); },
    removeEventListener(type, listener) { if (type === 'visibilitychange') visibilityListeners.delete(listener); },
  };
  let cursor = 0, authCallback, root;
  const equal = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const React = {
    useState(initial) { const i = cursor++; hooks[i] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [hooks[i].value, value => { hooks[i].value = typeof value === 'function' ? value(hooks[i].value) : value; }]; },
    useRef(value) { const i = cursor++; hooks[i] ??= { current: value }; return hooks[i]; },
    useEffect(callback, deps) { const i = cursor++; if (!hooks[i] || !equal(hooks[i].deps, deps)) { const old = hooks[i];
      hooks[i] = { deps }; effects.push(() => { old?.cleanup?.(); hooks[i].cleanup = callback(); }); } },
  };
  const auth = { onAuthStateChange(cb) { authCallback = cb; return { data: { subscription: { unsubscribe() { authCallback = null; } } } }; } };
  const supabase = { auth, rpc(name, args) { let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    (name === TRAIN_RPC ? trainCalls : calls).push({ name, args, resolve, reject }); return promise; } };
  const exports = {}, trainView = {};
  vm.runInNewContext(TRAIN_VIEW, { exports: trainView, require(name) { throw Error(name); }, Date: Clock, Number, String, Math, Array });
  vm.runInNewContext(compiled, { exports, require(name) {
    if (name === './train-view') return trainView;
    if (name === 'react') return React;
    if (name === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: 'fragment' };
    if (name.endsWith('/supabase-browser')) return { supabase };
    if (name.endsWith('.css')) return {};
    if (name === 'next/link') return { __esModule: true, default: 'a' };
    throw Error(name);
  }, Error, Date: Clock, Number, String, Math, Array, document,
  setInterval(callback, ms) { timers.set(++timerId, { callback, ms, next: now + ms }); return timerId; },
  clearInterval(id) { timers.delete(id); },
  fetch(url) { fetches.push(url); return new Promise(() => {}); } });
  function render() { cursor = 0; root = exports.default({}); while (effects.length) effects.shift()(); return root; }
  function nodes(type, from = root) { const out = []; (function visit(n) { if (Array.isArray(n)) return n.forEach(visit);
    if (!n || typeof n !== 'object') return; if (n.type === type) out.push(n); visit(n.props?.children); })(from); return out; }
  function text(from = root) { const flat = n => { if (Array.isArray(n)) return n.map(flat).join(''); if (n == null || typeof n === 'boolean') return '';
    return typeof n === 'object' ? flat(n.props?.children ?? null) : String(n); }; return flat(from); }
  async function settle() { for (let i = 0; i < 12; i++) await Promise.resolve(); render(); }
  function emit(e, s) { authCallback(e, s); render(); }
  function button(t) { const n = nodes('button').find(n => text(n) === t); assert.ok(n, t); return n; }
  function setHidden(hidden) {
    document.hidden = hidden;
    visibilityListeners.forEach(listener => listener());
  }
  function advance(ms) {
    const until = now + ms;
    while (true) {
      const next = [...timers.values()].sort((a, b) => a.next - b.next)[0];
      if (!next || next.next > until) break;
      now = next.next;
      next.next += next.ms;
      next.callback();
    }
    now = until;
  }
  render();
  return { calls, trainCalls, fetches, render, nodes, text, settle, emit, button, setHidden, advance,
    unmount: () => hooks.forEach(h => h?.cleanup?.()) };
}

const session = id => ({ user: { id, email: id + '@example.test' }, access_token: 'fixture-' + id });
const plain = value => JSON.parse(JSON.stringify(value));

// Signing in starts the one read the page has: the train view. Nothing else is called.
async function open(f) {
  f.emit('INITIAL_SESSION', session('owner'));
  assert.equal(f.calls.length, 0, 'no RPC other than the train view');
  assert.equal(f.trainCalls.length, 1, 'signing in reads the train view once');
  await f.settle();
}

test('signed out: no calls, a link to sign in', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  f.emit('INITIAL_SESSION', null);
  assert.equal(f.calls.length, 0);
  assert.equal(f.trainCalls.length, 0);
  assert.ok(f.text().includes('登录 Whimwren'));
});

test('the page has no ordering switch and no setting text; it never goes through a Worker route', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  assert.equal(f.nodes('button').filter(n => f.text(n).startsWith('改为')).length, 0, 'no switch buttons');
  for (const word of ['现在：按', '已保存设置', '只保存你的设置', '不读这个开关'])
    assert.ok(!f.text().includes(word), word);
  assert.equal(f.fetches.length, 0, 'the page never goes through a Worker route');
  const source = readFileSync(new URL('../app/merge-queue/page.tsx', import.meta.url), 'utf8');
  for (const gone of ['whimwren_merge_queue_v1', 'whimwren_merge_queue_ordering_set_v1'])
    assert.ok(!source.includes(gone), gone + ' is dropped by migration 20261212050000');
});

test('a delegated login is refused with a muted line, never a switch', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  f.emit('INITIAL_SESSION', session('owner'));
  f.trainCalls[0].resolve({ data: null, error: { message: 'direct_human_session_required', code: '42501' } }); await f.settle();
  assert.ok(f.text().includes('暂时读不到列车与算力'));
  assert.equal(f.nodes('button').some(n => f.text(n).startsWith('改为')), false, 'no switch');
});

const minutesAgo = minutes => new Date(NOW - minutes * 60_000).toISOString();
// 终态视图（PLAN-merge-queue-endstate-20261204 §二、§4.2）：whimwren_merge_train_view_v1 的答复形状。
const trainNode = overrides => ({
  name: 'DESK', status: 'in_shift', heartbeat_at: minutesAgo(1), silent: false, generation: 36, version: 'g000036',
  selfcheck_at: minutesAgo(3), runner_online: true, qualified: true, ...overrides,
});
const beat = overrides => ({
  at: minutesAgo(1), outcome: 'ok', visibility: 'public',
  placement: { admission: 'hosted', trainBeat: 'hosted', boarding: 'hosted', required: 'hosted',
    targeted: { overflow: 'hosted', reason: null } },
  runners_read: true, runners_reason: null, hosted_refused: null, park: null, ...overrides,
});
const waiting = [
  { pr: 1366, state: 'head', queued_at: minutesAgo(30) },
  { pr: 1367, state: 'waiting', queued_at: minutesAgo(25) },
];
const train = overrides => ({
  repository: 'tdoljyj/cross-memory-system', target_branch: 'main', beat: beat(), batches: [], queue: [], ...overrides,
});
const trainView = ({ trains = [train()], nodes = [trainNode()], qualified = null } = {}) => ({
  data: { status: 'ok', observed_at: minutesAgo(0),
    qualified_nodes: qualified ?? nodes.filter(node => node.qualified).length, trains, nodes }, error: null,
});
async function resolveTrain(f, payload) {
  const call = f.trainCalls.at(-1);
  assert.ok(call, 'the page calls the merge train view RPC');
  assert.deepEqual(plain(call.args), { p_input: {} });
  call.resolve(payload);
  await f.settle();
}
const alerts = f => f.nodes('p').filter(n => n.props.role === 'alert').map(n => f.text(n));
const statuses = f => f.nodes('p').filter(n => n.props.role === 'status').map(n => f.text(n));

test('the page, its judgement module and every rendered text carry no duty wording', async t => {
  for (const file of ['../app/merge-queue/page.tsx', '../app/merge-queue/train-view.ts'])
    assert.ok(!readFileSync(new URL(file, import.meta.url), 'utf8').includes('当班'), file);
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView());
  assert.ok(!f.text().includes('当班'));
  assert.ok(f.text().includes('托管列车（不常驻）'));
  assert.ok(f.text().includes('在班合格节点 1 台'));
});

// 修前必红（§4.2）公开 ①：最近一拍 21 分钟前且有成员在等。
test('public: a beat 21 minutes ago with members waiting is red', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({ trains: [train({ beat: beat({ at: minutesAgo(21) }), queue: waiting })] }));
  assert.ok(alerts(f).some(line => line.includes('列车一拍 21 分钟没来')), JSON.stringify(alerts(f)));
  assert.match(f.text(), /#1366 · 未报/);
  assert.ok(!f.text().includes('队首'));
});

// 修前必红（§4.2）公开 ②：同一输入、节点全静默，不出节点红；在班合格节点只作信息。
test('public: with every node silent the only red is the stalled beat, no node red', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({
    trains: [train({ beat: beat({ at: minutesAgo(21) }), queue: waiting })],
    nodes: [
      trainNode({ silent: true, heartbeat_at: minutesAgo(40), runner_online: false, qualified: false }),
      trainNode({ name: 'TURING', status: 'delisted', silent: true, heartbeat_at: minutesAgo(6289), runner_online: false, qualified: false }),
    ],
  }));
  assert.equal(alerts(f).length, 1, JSON.stringify(alerts(f)));
  assert.match(alerts(f)[0], /列车一拍 21 分钟没来/);
  assert.deepEqual(statuses(f), []);
  assert.ok(f.text().includes('在班合格节点 0 台'));
  assert.match(f.text(), /TURING · 摘牌 · 版本 g000036 · /);
  assert.match(f.text(), /TURING[^·]*·[^·]*·[^·]*·[^·]*· 已 6289 分钟没有心跳/);
});

// 修前必红（§4.2）私有 ①：在班合格节点 0 台。
test('private: zero qualified nodes on shift is red', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({
    trains: [train({ beat: beat({ visibility: 'private', placement: { admission: 'hosted', trainBeat: 'hosted', boarding: 'node',
      required: 'hosted', targeted: { overflow: 'node', reason: null } } }) })],
    nodes: [trainNode({ runner_online: false, qualified: false }), trainNode({ name: 'TURING', status: 'not_installed', runner_online: false, qualified: false })],
  }));
  assert.ok(alerts(f).includes('在班合格节点 0 台：上车门轻三项没有机器跑'), JSON.stringify(alerts(f)));
  assert.ok(f.text().includes('合入硬前提'));
});

// 修前必红（§4.2）私有 ②：一拍观测到托管兜底被拒（neverPickedUp）。
test('private: a refused hosted fallback is red', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({
    trains: [train({ beat: beat({ visibility: 'private', hosted_refused: true }) })],
    nodes: [trainNode()],
  }));
  assert.ok(alerts(f).includes('重套件已停放（免费额度用完或托管未接）'), JSON.stringify(alerts(f)));
  assert.ok(!alerts(f).some(line => line.includes('在班合格节点 0 台')));
});

// 修前必红（§4.2）阈值：页面的停摆阈值就是 whimwren-train-hosted.yml 的 cron 间隔加作业时限，两数从工作流读来比对。
test('the stall threshold is the train workflow cron interval plus its job timeout', () => {
  const yml = readFileSync(new URL('../../../.github/workflows/whimwren-train-hosted.yml', import.meta.url), 'utf8');
  const cron = /^\s*- cron: "\*\/(\d+) \* \* \* \*"\s*$/m.exec(yml);
  // 阈值只看列车这一拍的作业（tick）；同文件里只在定时拍跑的撤销消费作业（revoke，任务 cd0d752d）有自己的时限，不计入。
  const tickYml = yml.split(/^  revoke:\s*$/m)[0];
  const timeouts = [...tickYml.matchAll(/^\s*timeout-minutes: (\d+)\s*$/gm)].map(match => Number(match[1]));
  assert.ok(cron, 'whimwren-train-hosted.yml has one */N cron');
  assert.equal(timeouts.length, 1, 'whimwren-train-hosted.yml has one job timeout');
  const exports = {};
  vm.runInNewContext(TRAIN_VIEW, { exports, require(name) { throw Error(name); }, Date, Number, String, Math, Array });
  assert.equal(exports.TRAIN_CRON_MINUTES, Number(cron[1]));
  assert.equal(exports.TRAIN_TIMEOUT_MINUTES, timeouts[0]);
  const at = minutes => ({ ...plain(trainView({ trains: [train({ beat: beat({ at: minutesAgo(minutes) }) })] }).data) });
  // vm 里的数组属另一个 realm：取成本 realm 的数组再比。
  const reds = minutes => Array.from(exports.trainAlerts(exports.parseTrainView(at(minutes))));
  assert.deepEqual(reds(Number(cron[1]) + timeouts[0]), []);
  assert.match(reds(Number(cron[1]) + timeouts[0] + 1)[0], new RegExp(`列车一拍 ${Number(cron[1]) + timeouts[0] + 1} 分钟没来`));
});

test('private: an in-shift node gone silent is yellow while N is not zero; a delisted silent node is only a fact', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({
    trains: [train({ beat: beat({ visibility: 'private' }) })],
    nodes: [trainNode(), trainNode({ name: 'B', silent: true, heartbeat_at: minutesAgo(30), runner_online: false, qualified: false }),
      trainNode({ name: 'TURING', status: 'delisted', silent: true, heartbeat_at: minutesAgo(6289), runner_online: false, qualified: false })],
  }));
  assert.deepEqual(alerts(f), []);
  assert.deepEqual(statuses(f), ['在班节点 B 已 30 分钟没有心跳']);
  assert.ok(f.text().includes('在班合格节点 1 台'));
});

test('members waiting while the train is parked are red with the reason', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({ trains: [train({ beat: beat({ park: 'hostedStandby' }), queue: waiting })] }));
  assert.deepEqual(alerts(f), ['有 2 个成员在等，列车停放：hostedStandby']);
  await resolveTrainAgain(f, trainView({ trains: [train({ beat: beat({ park: 'hostedStandby' }) })] }));
  assert.deepEqual(alerts(f), [], 'parked with nobody waiting is not red');
});
async function resolveTrainAgain(f, payload) {
  f.button('刷新').props.onClick();
  await resolveTrain(f, payload);
}

test('node rows carry status, generation, selfcheck, heartbeat and runner facts', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({
    trains: [train({ batches: [{ batch_id: 'ab'.repeat(32), test_sha: 'cd'.repeat(20), state: 'waiting_checks', members: [{ pr: 1367 }, { pr: 1368 }],
      checks_started_at: minutesAgo(4) }], queue: waiting })],
    nodes: [trainNode(), trainNode({ name: 'NEW', status: 'not_installed', heartbeat_at: null, generation: null, version: null, selfcheck_at: null,
      runner_online: null, qualified: false })],
  }));
  const text = f.text();
  for (const expected of [
    '合入由托管列车执行，不常驻',
    'DESK · 在班 · 版本 g000036 · 自检 10:29（3 分钟前） · 心跳 10:31（1 分钟前） · 合格 runner 在线',
    'NEW · 未装 · 尚无心跳 · runner 读不到',
    '批 S=cdcdcdcdcdcd · 等检查 · 成员 #1367、#1368 · 已 4 分钟',
    '最近一拍 10:31（1 分钟前） · 结果 ok · 仓库公开',
  ]) assert.ok(text.includes(expected), expected);
  assert.deepEqual(alerts(f), []);
});

// 任务 b886f783 PR-A（PLAN-version-naming-20261212-v3 §4.2）：节点行直接显示服务端的 version 文本（v、旧 g、旧日期 tag 原样），
// 不再经数字回拼；服务端给不出版本时，装了的节点写“版本未核实”，不留空、不显示本机计数；未装的节点状态列已写“未装”，不出这一项。
test('a node without a verified version says so; a node not installed shows no version', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({
    nodes: [trainNode({ generation: null, version: null }),
      trainNode({ name: 'NEW', status: 'not_installed', heartbeat_at: null, generation: null, version: null, selfcheck_at: null,
        runner_online: null, qualified: false })],
  }));
  const rows = Object.fromEntries(f.nodes('li').map(n => f.text(n)).map(row => [row.split(' · ')[0], row]));
  assert.ok(rows.DESK.startsWith('DESK · 在班 · 版本未核实 · 自检 '), rows.DESK);
  assert.ok(!rows.NEW.includes('版本'), rows.NEW);
  assert.equal(rows.NEW, 'NEW · 未装 · 尚无心跳 · runner 读不到');
});

test('node rows show the server version text: v, legacy g and legacy tag as sent, never rebuilt from the number', async t => {
  const shown = ['v20261213093000', 'g20261212131941', 'g000040', 'fleet-node-2026.11.13-5444c2ac'];
  const unverified = [null, '', 36, true, {}, undefined];
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({ nodes: [...shown, ...unverified].map((version, i) => trainNode({ name: `N${i}`, version })) }));
  const rows = Object.fromEntries(f.nodes('li').map(n => f.text(n)).map(row => [row.split(' · ')[0], row]));
  shown.forEach((version, i) => assert.ok(rows[`N${i}`].startsWith(`N${i} · 在班 · 版本 ${version} · 自检 `), rows[`N${i}`]));
  assert.ok(rows.N0.startsWith('N0 · 在班 · 版本 v20261213093000 · '), rows.N0);
  // generation 仍是 36，没有 version 文本就不凭它拼：数字回拼已删。
  unverified.forEach((value, i) => {
    const name = `N${shown.length + i}`;
    assert.ok(rows[name].startsWith(`${name} · 在班 · 版本未核实 · 自检 `), `${JSON.stringify(value)}: ${rows[name]}`);
    assert.ok(!rows[name].includes('g000036'), rows[name]);
  });
  const source = readFileSync(new URL('../app/merge-queue/train-view.ts', import.meta.url), 'utf8');
  assert.ok(!source.includes('packageVersionOf') && !source.includes('PACKAGE_VERSION_BODY'), 'train-view.ts 不再带包名正则与数字回拼');
});

test('before the first beat report the train is a muted line, not red', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({ trains: [], nodes: [] }));
  assert.ok(f.text().includes('还没有收到列车一拍的报告'));
  assert.deepEqual(alerts(f), []);
});

// 任务 5fb01d08（PLAN-5fb01d08-queue-display-20261211 §三 A）：批号写 PR 上能核对的 S（test_sha），不写 batch_id 前 8 位。
test('a batch shows S (test_sha, first 12) and its members, never the batch_id prefix', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  const testSha = '3459992c5428' + 'a'.repeat(28);
  await resolveTrain(f, trainView({ trains: [train({ queue: [],
    batches: [{ batch_id: 'd30493a4' + 'e'.repeat(56), test_sha: testSha, state: 'waiting_checks',
      members: [{ pr: 1682 }, { pr: 1683 }], checks_started_at: minutesAgo(4) }] })] }));
  const text = f.text();
  for (const expected of ['3459992c5428', '#1682', '#1683']) assert.ok(text.includes(expected), expected);
  assert.ok(!text.includes(testSha), 'only the first 12 characters of S are shown');
  assert.ok(!text.includes('d30493a4'), 'the batch_id prefix is gone from the page');
  assert.match(text, /S=3459992c5428 · 等检查 · 成员 #1682、#1683/);
});

test('a batch without test_sha (still forming) says S is not fixed yet', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({ trains: [train({
    batches: [{ batch_id: 'd30493a4' + 'e'.repeat(56), test_sha: null, state: 'forming', members: [{ pr: 1682 }],
      checks_started_at: null }] })] }));
  assert.match(f.text(), /S 未定 · 组批中 · 成员 #1682/);
  assert.ok(!f.text().includes('d30493a4'));
});

// §三 B：谁在排队、谁在车上只读列车视图一处；PR-C 后页面也不再读排队开关。
test('the page has one queue source: the train view; the merge slot list is neither read for display nor rendered', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({ trains: [train({ queue: waiting })] }));
  const text = f.text();
  assert.ok(!text.includes('合并位队列'), 'no merge slot list section');
  for (const word of ['修复登录', '合并列车', '旧任务', '没有 PR 持有或等待合并位', '第一位，正在合并', '自动优先级'])
    assert.ok(!text.includes(word), word);
  assert.match(text, /#1366 · 未报/);
  assert.match(text, /#1367 · 未报/);
  for (const word of ['队首', '等候']) assert.ok(!text.includes(word), word);
  assert.deepEqual([...new Set([...f.calls, ...f.trainCalls].map(call => call.name))], [TRAIN_RPC], 'only the train view is called');
  assert.ok(!text.includes('现在：按'), 'no ordering setting line');
});

test('train view RPC failure says so and the refresh button reads again', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  assert.ok(f.trainCalls[0], 'the page calls the merge train view RPC');
  f.trainCalls[0].reject(Error('train view RPC unavailable'));
  await f.settle();
  assert.ok(f.text().includes('暂时读不到列车与算力'));
  const refresh = f.button('刷新');
  assert.equal(refresh.props.disabled, false);
  refresh.props.onClick();
  assert.equal(f.trainCalls.length, 2, 'refresh reads the train view again');
  assert.equal(f.calls.length, 0, 'and calls nothing else');
  await resolveTrain(f, trainView());
  assert.ok(f.text().includes('在班合格节点 1 台'));
});

test('train view polling runs every minute while visible, pauses when hidden and cleans up on unmount', async () => {
  const f = fixture(PAGE);
  try {
    await open(f);
    await resolveTrain(f, trainView());
    f.advance(59_999);
    assert.equal(f.trainCalls.length, 1);
    f.advance(1);
    assert.equal(f.trainCalls.length, 2);
    await resolveTrain(f, trainView());
    f.setHidden(true);
    f.advance(180_000);
    assert.equal(f.trainCalls.length, 2);
    f.setHidden(false);
    f.advance(60_000);
    assert.equal(f.trainCalls.length, 3);
    await resolveTrain(f, trainView());
    f.button('刷新').props.onClick();
    assert.equal(f.trainCalls.length, 4);
  } finally {
    f.unmount();
  }
  f.setHidden(true);
  f.setHidden(false);
  f.advance(60_000);
  assert.equal(f.trainCalls.length, 4);
});

test('switching accounts drops the previous account’s view', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({ trains: [train({ queue: waiting })] }));
  assert.match(f.text(), /#1366 · 未报/);
  f.emit('SIGNED_IN', session('someone-else'));
  assert.ok(!f.text().includes('#1366'));
  assert.ok(f.text().includes('正在读取列车与算力'));
  assert.equal(f.trainCalls.at(-1).name, TRAIN_RPC, 'the new account reads its own train view');
  assert.equal(f.calls.length, 0);
});

// 任务 5fb01d08（PLAN-5fb01d08-queue-page-20261213）：“托管列车”段三组——已上车（按批分行，成员并列不编号）、待上车（每 PR 一行，
// 写缺什么，文字取列车状态检查的 title）、已合入（近 24 小时随批落地）。队首、等候、正在合并、入队分钟数、批号 batch_id 前缀都不出现。
const S_SHA = '3459992c5428' + 'a'.repeat(28);
const groupOf = (f, label) => f.nodes('ul').find(n => n.props['aria-label'] === label);
const threeGroups = overrides => train({
  batches: [{ batch_id: 'd30493a4' + 'e'.repeat(56), test_sha: S_SHA, state: 'waiting_checks',
    members: [{ pr: 1682 }, { pr: 1683 }], checks_started_at: minutesAgo(4) }],
  queue: [{ pr: 1682, state: 'head', queued_at: minutesAgo(30) }, { pr: 1683, state: 'waiting', queued_at: minutesAgo(29) },
    { pr: 1684, state: 'waiting', queued_at: minutesAgo(20) }],
  members: [
    { pr: 1682, state: 'in_batch', title: '在批：S=3459992c5428，必需检查在跑' },
    { pr: 1683, state: 'in_batch', title: '在批：S=3459992c5428，必需检查在跑' },
    { pr: 1684, state: 'boarding_wait', title: '等上车门：缺 contract-placement、affected-tests' }],
  landed: [{ pr: 1681, test_sha: '1111111111aa' + 'b'.repeat(28), at: minutesAgo(90) }], ...overrides,
});

test('the train section has three groups: on board by batch, waiting to board with what is missing, merged in 24 hours', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({ trains: [threeGroups()] }));
  const text = f.text();
  for (const heading of ['已上车', '待上车', '已合入（近 24 小时）'])
    assert.ok(f.nodes('h3').some(n => f.text(n) === heading), heading);
  const boarded = groupOf(f, '已上车'), pending = groupOf(f, '待上车'), landed = groupOf(f, '已合入');
  assert.ok(boarded && pending && landed, 'each group is its own list');
  // 已上车：一批一行，成员并列、不编号；#1684 不在车上。
  assert.equal(f.nodes('li', boarded).length, 1);
  assert.match(f.text(boarded), /批 S=3459992c5428 · 等检查 · 成员 #1682、#1683/);
  assert.ok(!f.text(boarded).includes('#1684'), 'a waiting member is not on board');
  // 待上车：每 PR 一行，写缺什么；已在批里的 #1682、#1683 不再出现。
  assert.deepEqual(f.nodes('li', pending).map(n => f.text(n)), ['#1684 · 等上车门：缺 contract-placement、affected-tests']);
  // 已合入：近 24 小时随批落地的成员。
  assert.equal(f.nodes('li', landed).length, 1);
  assert.match(f.text(landed), /#1681 · 已随批落地（S=1111111111aa）/);
  for (const word of ['队首', '等候', '正在合并', 'd30493a4', '入队'])
    assert.ok(!text.includes(word), word);
  assert.ok(!/#\d+ · \d+/.test(text) && !/^\s*\d+\./m.test(text), 'members are not numbered');
  assert.ok(f.nodes('ol').length === 0, 'no ordered list');
  const source = readFileSync(new URL('../app/merge-queue/page.tsx', import.meta.url), 'utf8');
  for (const gone of ['MEMBER_STATE', '队首', '等候', 'queuedAt']) assert.ok(!source.includes(gone), gone);
});

test('an old beat report without members says 未报 for each waiting member and does not throw', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({ trains: [threeGroups({ members: undefined })] }));
  assert.deepEqual(f.nodes('li', groupOf(f, '待上车')).map(n => f.text(n)), ['#1684 · 未报']);
  assert.ok(!f.text().includes('暂时读不到列车与算力'));
  // 报了 members 但这个 PR 不在其中：同样写未报，不猜。
  await resolveTrainAgain(f, trainView({ trains: [threeGroups({ members: [{ pr: 1700, state: 'queued', title: '排队第 1 位，等组批' }] })] }));
  assert.deepEqual(f.nodes('li', groupOf(f, '待上车')).map(n => f.text(n)), ['#1684 · 未报']);
});

test('empty groups say so in a muted line', async t => {
  const f = fixture(PAGE); t.after(() => f.unmount());
  await open(f);
  await resolveTrain(f, trainView({ trains: [train()] }));
  for (const label of ['已上车', '待上车', '已合入']) assert.equal(groupOf(f, label), undefined, label);
  for (const line of ['没有批在车上', '没有成员在等上车', '近 24 小时没有成员合入'])
    assert.ok(f.text().includes(line), line);
});
