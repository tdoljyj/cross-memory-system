// The project hooks card of the real /board page, with controlled auth and RPC ordering.
// No browser, database writes or live API calls.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';

const PAGE = ts.transpileModule(readFileSync(new URL('../app/board/page.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;
const plain = value => JSON.parse(JSON.stringify(value));
const session = owner => ({ user: { id: owner, email: owner + '@example.test' }, access_token: 'fixture-' + owner });
const PROJECT = '11111111-1111-4111-8111-111111111111';
const TARGET = '22222222-2222-4222-8222-222222222222';
const item = (n, extra = {}) => ({ id: `3333333${n}-3333-4333-8333-333333333333`, title: `Task ${n}`, priority: 0,
  updated_at: '2026-12-22T19:15:10Z', owner: null, owner_waiting: false, ...extra });
const column = (key, tasks = [], total = tasks.length) => ({ key, total, tasks });
const boardValue = (columns) => ({ data: { status: 'ok', project: { id: PROJECT, name: 'Demo', progress_status: 'active' },
  view: 'generic', columns }, error: null });
const full = () => boardValue([
  column('in_progress', [item(1, { priority: 60, owner: { label: '台式机' }, owner_waiting: true, title: '<img src=x>' })]),
  column('blocked'), column('next', [item(2)], 3), column('later'), column('completed', [], 4)]);
function fixture(projectId = PROJECT) {
  const hooks = [], effects = [], calls = [];
  let cursor = 0, authCallback, root;
  const equal = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const React = {
    Suspense: 'suspense',
    useState(initial) { const i = cursor++; hooks[i] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [hooks[i].value, value => { hooks[i].value = typeof value === 'function' ? value(hooks[i].value) : value; }]; },
    useRef(value) { const i = cursor++; hooks[i] ??= { current: value }; return hooks[i]; },
    useEffect(callback, deps) { const i = cursor++; if (!hooks[i] || !equal(hooks[i].deps, deps)) { const old = hooks[i];
      hooks[i] = { deps }; effects.push(() => { old?.cleanup?.(); hooks[i].cleanup = callback(); }); } },
  };
  const supabase = { auth: { onAuthStateChange(cb) { authCallback = cb; return { data: { subscription: { unsubscribe() {} } } }; } },
    rpc(name, args) { let resolve, reject;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); calls.push({ name, args, resolve, reject }); return promise; } };
  const exports = {};
  vm.runInNewContext(PAGE, { exports, require(name) {
    if (name === 'react') return React;
    if (name === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: 'fragment' };
    if (name.endsWith('/supabase-browser')) return { supabase };
    if (name.endsWith('.css')) return {};
    if (name === 'next/navigation') return { useSearchParams: () => ({ get: key => key === 'project' ? projectId : null }) };
    if (name === 'next/link') return { __esModule: true, default: 'a' };
    throw Error(name);
  }, Error, Date, Number, String, Array, JSON, Intl });
  function expand(node) { if (Array.isArray(node)) return node.map(expand);
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') return expand(node.type(node.props));
    return { type: node.type, props: { ...node.props, children: expand(node.props?.children) } }; }
  function render() { cursor = 0; root = expand(exports.default({})); while (effects.length) effects.shift()(); }
  function nodes(type, from = root) { const out = []; (function visit(n) { if (Array.isArray(n)) return n.forEach(visit);
    if (!n || typeof n !== 'object') return; if (n.type === type) out.push(n); visit(n.props?.children); })(from); return out; }
  function text(n = root) { if (Array.isArray(n)) return n.map(text).join(''); if (n == null || typeof n === 'boolean') return '';
    return typeof n === 'object' ? text(n.props?.children ?? null) : String(n); }
  async function settle() { for (let i = 0; i < 12; i++) await Promise.resolve(); render(); }
  function emit(next) { authCallback('INITIAL_SESSION', next); render(); }
  function button(label, from) { const node = nodes('button', from).find(n => text(n) === label); assert.ok(node, label); return node; }
  render();
  return { calls, nodes, text, settle, emit, button, render };
}
async function loaded(value = full(), projectId = PROJECT) {
  const f = fixture(projectId);
  f.emit(session('owner'));
  f.calls[0].resolve(value); await f.settle();
  return f;
}
const reply = rows => ({ data: { status: 'ok', repositories: rows }, error: null });
const row = (repository, mode) => ({ project_id: PROJECT, repository, mode, version: 1, updated_at: '2027-01-02T01:00:00Z' });
const card = f => f.nodes('div').find(n => n.props['aria-label'] === '项目钩子');
const sent = (f, i) => plain([f.calls[i].name, f.calls[i].args.p_input]);
async function opened(rows) {
  const f = await loaded();
  f.button('查看项目钩子', card(f)).props.onClick(); f.render();
  assert.deepEqual(sent(f, 1), ['whimwren_project_hooks_v1', { project_id: PROJECT, action: 'read' }]);
  f.calls[1].resolve(reply(rows)); await f.settle();
  return f;
}
function type(f, value) {
  f.nodes('input', card(f)).find(n => n.props['aria-label'] === '仓库地址').props.onChange({ target: { value } });
  f.render();
}

test('nothing is read until the card is opened, then every repository shows its state', async () => {
  const idle = await loaded();
  assert.equal(idle.calls.length, 1);
  const f = await opened([row('github.com/octo/one', 'record'), row('github.com/octo/two', 'off')]);
  const shown = f.text(card(f));
  for (const part of ['github.com/octo/one', '记录中', 'github.com/octo/two', '已停止', '但什么都不拦']) assert.ok(shown.includes(part), part);
  f.button('停止记录', card(f));
  f.button('重新开启', card(f));
});

test('adding a repository records it and empties the box; stopping sends off', async () => {
  const f = await opened([]);
  assert.match(f.text(card(f)), /还没有登记仓库。/);
  assert.equal(f.button('开启记录', card(f)).props.disabled, true);
  type(f, '  https://github.com/Octo/One  ');
  f.button('开启记录', card(f)).props.onClick(); f.render();
  assert.deepEqual(sent(f, 2), ['whimwren_project_hooks_v1',
    { project_id: PROJECT, action: 'set', repository: 'https://github.com/Octo/One', mode: 'record' }]);
  f.calls[2].resolve(reply([row('github.com/octo/one', 'record')])); await f.settle();
  assert.equal(f.nodes('input', card(f))[0].props.value, '');
  f.button('停止记录', card(f)).props.onClick(); f.render();
  assert.deepEqual(sent(f, 3)[1], { project_id: PROJECT, action: 'set', repository: 'github.com/octo/one', mode: 'off' });
});

test('a refusal is said in words and keeps what was typed', async () => {
  for (const [code, words] of [['repository_invalid', /认不出这个地址/], ['repository_registered_elsewhere', /另一个项目里记录/],
    ['repository_limit', /200 个上限/], ['something_new', /没有成功，请重试。/]]) {
    const f = await opened([]);
    type(f, 'octo');
    f.button('开启记录', card(f)).props.onClick(); f.render();
    f.calls[2].resolve({ data: { status: 'rejected', error_code: code }, error: null }); await f.settle();
    assert.match(f.text(card(f)), words);
    assert.equal(f.nodes('input', card(f))[0].props.value, 'octo');
  }
});
