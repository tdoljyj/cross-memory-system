// The rename control on the actual /projects page (Task c713fafc) with controlled auth, RPC and fetch.
// No browser, database writes or live API calls.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';

const compile = file => ts.transpileModule(readFileSync(new URL(`../app/projects/${file}`, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;
const plain = value => JSON.parse(JSON.stringify(value));
const ID = '00000001-0000-4000-8000-000000000000';
const OTHER = '00000002-0000-4000-8000-000000000000';
const overviewProject = (extra = {}) => ({ id: ID, name: 'whimwren', progress_status: 'active', listing: 'normal',
  updated_at: '2026-12-22T19:15:10Z', counts: { in_progress: 0, blocked: 0, owner_waiting: 0 }, ...extra });
const listedProject = (extra = {}) => ({ id: ID, name: 'whimwren', version: 4, aliases: ['earlier name'], ...extra });
const taken = { id: OTHER, name: 'Occupant', version: 1, aliases: ['Whimwren'] };

function fixture() {
  // State is kept per component instance, so a child that mounts late does not shift the page's slots.
  const instances = new Map(), effects = [], calls = [], requests = [];
  let current, authCallback, root, uuids = 0;
  const slot = () => { const i = current.cursor++; current.slots[i] ??= {}; return current.slots[i]; };
  const equal = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const React = {
    useState(initial) { const held = slot(); if (!('value' in held)) held.value = typeof initial === 'function' ? initial() : initial;
      return [held.value, value => { held.value = typeof value === 'function' ? value(held.value) : value; }]; },
    useRef(value) { const held = slot(); if (!('current' in held)) held.current = value; return held; },
    useEffect(callback, deps) { const held = slot(); if (!equal(held.deps, deps)) { held.deps = deps; effects.push(callback); } },
  };
  const supabase = { auth: { onAuthStateChange(cb) { authCallback = cb; return { data: { subscription: { unsubscribe() {} } } }; } },
    rpc(name, args) { let resolve; const promise = new Promise(yes => { resolve = yes; });
      calls.push({ name, args, resolve }); return promise; } };
  function fetch(url, options = {}) {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    requests.push({ url, method: options.method ?? 'GET', headers: options.headers, body: options.body, reject,
      reply: (value, status = 200) => resolve({ ok: status < 300, status, json: async () => value }) });
    return promise;
  }
  const context = { fetch, crypto: { randomUUID: () => `fixture-key-${++uuids}` }, encodeURIComponent,
    Error, Date, Number, String, Array, JSON, Intl, Object, Boolean };
  function load(file) {
    const exports = {};
    vm.runInNewContext(compile(file), { ...context, exports, require(name) {
      if (name === 'react') return React;
      if (name === 'react/jsx-runtime') { const jsx = (type, props, key) => ({ type, props, key }); return { jsx, jsxs: jsx, Fragment: 'fragment' }; }
      if (name.endsWith('/supabase-browser')) return { supabase };
      if (name.endsWith('.css')) return {};
      if (name === 'next/link') return { __esModule: true, default: 'a' };
      if (name === './rename-project') return load('rename-project.tsx');
      // The merge control is covered by project-merge-ui.test.mjs.
      if (name === './merge-projects') return { __esModule: true, default: () => null };
      throw Error(name);
    } });
    return exports;
  }
  const page = load('page.tsx').default;
  function mount(type, props, where) {
    let instance = instances.get(where);
    if (!instance) instances.set(where, instance = { slots: [] });
    const parent = current;
    current = instance; instance.cursor = 0;
    const tree = type(props);
    current = parent;
    return expand(tree, where);
  }
  function expand(node, where) {
    if (Array.isArray(node)) return node.map((child, i) => expand(child, `${where}/${child?.key ?? i}`));
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') return mount(node.type, node.props, `${where}/${node.key ?? node.type.name}`);
    return { type: node.type, props: { ...node.props, children: expand(node.props?.children, where) } };
  }
  function render() { root = mount(page, {}, 'page'); while (effects.length) effects.shift()(); }
  function nodes(type, from = root) { const out = []; (function visit(n) { if (Array.isArray(n)) return n.forEach(visit);
    if (!n || typeof n !== 'object') return; if (n.type === type) out.push(n); visit(n.props?.children); })(from); return out; }
  function text(n = root) { if (Array.isArray(n)) return n.map(text).join(''); if (n == null || typeof n === 'boolean') return '';
    return typeof n === 'object' ? text(n.props?.children ?? null) : String(n); }
  async function settle() { for (let i = 0; i < 30; i++) await Promise.resolve(); render(); }
  function button(label) { const node = nodes('button').find(n => text(n) === label); assert.ok(node, `button ${label}`); return node; }
  const click = async label => { button(label).props.onClick(); await settle(); };
  const type = value => { nodes('input')[0].props.onChange({ target: { value } }); render(); };
  const save = async () => { assert.ok(!button('保存').props.disabled, '保存 disabled');
    nodes('form')[0].props.onSubmit({ preventDefault() {} }); await settle(); };
  async function start(projects = [overviewProject()]) {
    render();
    authCallback('INITIAL_SESSION', { user: { id: 'owner' }, access_token: 'fixture-token' }); render();
    calls[0].resolve({ data: { status: 'ok', projects, unassigned_owner_requests: 0 }, error: null }); await settle();
  }
  async function openPanel(entry = listedProject()) {
    await start();
    await click('重命名');
    requests[0].reply({ status: 'ok', projects: [entry, taken] }); await settle();
  }
  return { calls, requests, nodes, text, settle, button, click, type, save, start, openPanel };
}
const patches = f => f.requests.filter(request => request.method === 'PATCH');
const rejection = code => ({ status: 'rejected', error_code: code });

test('only unfinished projects offer rename', async () => {
  for (const [status, count] of [['not_started', 1], ['active', 1], ['paused', 1], ['completed', 0], ['archived', 0]]) {
    const f = fixture();
    await f.start([overviewProject({ progress_status: status })]);
    assert.equal(f.nodes('button').filter(node => f.text(node) === '重命名').length, count, status);
  }
});

test('rename reads the version, submits it and reloads the overview', async () => {
  const f = fixture();
  await f.start();
  assert.equal(f.button('重命名').props['aria-label'], '重命名项目“whimwren”');
  await f.click('重命名');
  f.requests[0].reply({ status: 'ok', projects: [listedProject(), taken] }); await f.settle();
  assert.equal(f.requests[0].url, '/v1/projects?limit=200&include_dismissed=true');
  assert.equal(f.requests[0].headers.authorization, 'Bearer fixture-token');
  assert.equal(f.nodes('input')[0].props.value, 'whimwren');
  assert.equal(f.nodes('input')[0].props.maxLength, 120);
  assert.match(f.text(), /earlier name/);
  assert.equal(f.button('保存').props.disabled, true);
  f.type('Whimwren'); await f.save();
  const [patch] = patches(f);
  assert.equal(patch.url, `/v1/projects/${ID}`);
  assert.deepEqual(plain(JSON.parse(patch.body)), { operation: 'update', project_schema_version: 2, base_version: 4,
    idempotency_key: 'fixture-key-1', mutation: { name: 'Whimwren' } });
  patch.reply({ status: 'committed' }); await f.settle();
  assert.equal(f.nodes('form').length, 0);
  assert.equal(f.calls[1].name, 'whimwren_project_overview_v1');
});

test('a taken name shows the other project, and the next attempt uses a new key', async () => {
  const f = fixture();
  await f.openPanel();
  f.type('Whimwren'); await f.save();
  patches(f)[0].reply(rejection(`project_name_taken:${OTHER}`)); await f.settle();
  f.requests.at(-1).reply({ status: 'ok', projects: [listedProject(), taken] }); await f.settle();
  assert.match(f.text(), /已被项目“Occupant”使用/);
  assert.doesNotMatch(f.text(), /已删除/);
  assert.equal(f.calls.length, 1);
  await f.save();
  assert.notEqual(JSON.parse(patches(f)[1].body).idempotency_key, JSON.parse(patches(f)[0].body).idempotency_key);
});

test('a name held by a deleted project says so', async () => {
  const f = fixture();
  await f.openPanel();
  f.type('Whimwren'); await f.save();
  patches(f)[0].reply(rejection(`project_name_taken:${OTHER}`)); await f.settle();
  assert.equal(f.requests.at(-1).url, '/v1/projects?limit=200');
  f.requests.at(-1).reply({ status: 'ok', projects: [listedProject()] }); await f.settle();
  assert.match(f.text(), /已被项目“Occupant”（已删除）使用/);
});

test('a lost reply is retried with the same request', async () => {
  const f = fixture();
  await f.openPanel();
  f.type('Whimwren'); await f.save();
  patches(f)[0].reject(new Error('offline')); await f.settle();
  assert.match(f.text(), /改名未成功/);
  await f.save();
  patches(f)[1].reply({ error: 'unavailable' }, 503); await f.settle();
  await f.save();
  assert.equal(patches(f)[1].body, patches(f)[0].body);
  assert.equal(patches(f)[2].body, patches(f)[0].body);
});

test('a version conflict loads the current name and waits for another save', async () => {
  const f = fixture();
  await f.openPanel();
  f.type('Whimwren'); await f.save();
  patches(f)[0].reply(rejection('project_version_conflict')); await f.settle();
  f.requests.at(-1).reply({ status: 'ok', projects: [listedProject({ name: 'Changed Elsewhere', version: 5 })] }); await f.settle();
  assert.match(f.text(), /已被别处修改，已载入最新内容/);
  assert.match(f.text(), /现名：Changed Elsewhere/);
  assert.equal(patches(f).length, 1);
  await f.save();
  assert.equal(JSON.parse(patches(f)[1].body).base_version, 5);
});

test('other refusals are explained', async () => {
  for (const [code, message] of [['rename_alias_limit_exceeded', /旧名已有 20 个/], ['invalid_project_name', /名称无效/],
    ['terminal_project_read_only', /已完成或归档/], ['merged_project_read_only', /已合并/], ['dismissed_project_read_only', /已删除/],
    ['project_not_found', /找不到这个项目/], ['direct_human_session_required', /需要你本人直接登录 Whimwren/], ['project_not_active', /不能修改/], ['surprise_code', /改名未成功（surprise_code）/]]) {
    const f = fixture();
    await f.openPanel();
    f.type('Whimwren'); await f.save();
    patches(f)[0].reply(rejection(code)); await f.settle();
    assert.match(f.text(), message, code);
  }
});

test('focus moves into the input and back to the button on cancel', async () => {
  const f = fixture();
  await f.openPanel();
  assert.equal(f.nodes('input')[0].props.autoFocus, true);
  await f.click('取消');
  let focused = 0;
  f.button('重命名').props.ref?.({ focus() { focused++; } });
  assert.equal(focused, 1);
});

test('cancel closes the panel without writing', async () => {
  const f = fixture();
  await f.openPanel();
  await f.click('取消');
  assert.equal(f.nodes('form').length, 0);
  assert.equal(patches(f).length, 0);
});
