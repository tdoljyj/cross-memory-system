// Execute the actual /projects page with controlled auth and RPC ordering.
// No browser, database writes or live API calls.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';

const PAGE = ts.transpileModule(readFileSync(new URL('../app/projects/page.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;
const plain = value => JSON.parse(JSON.stringify(value));
const session = owner => ({ user: { id: owner, email: owner + '@example.test' }, access_token: 'fixture-' + owner });
const project = (n, extra = {}) => ({ id: `0000000${n}-0000-4000-8000-000000000000`, name: `Project ${n}`,
  progress_status: 'active', listing: 'normal', view: 'generic', updated_at: '2026-12-22T19:15:10Z',
  counts: { in_progress: 2, blocked: 1, owner_waiting: 3 }, ...extra });
const listed = (projects, unassigned = 0) => ({ data: { status: 'ok', projects, unassigned_owner_requests: unassigned }, error: null });

function fixture() {
  const hooks = [], effects = [], calls = [];
  let cursor = 0, authCallback, root;
  const equal = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const React = {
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
    if (name === 'next/link') return { __esModule: true, default: 'a' };
    if (name === './rename-project') return { __esModule: true, default: 'rename-project' };
    if (name === './merge-projects') return { __esModule: true, default: 'merge-projects' };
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
async function loaded(value) {
  const f = fixture();
  f.emit(session('owner'));
  f.calls[0].resolve(value); await f.settle();
  return f;
}
const card = (f, name) => { const node = f.nodes('article').find(n => f.text(f.nodes('h2', n)) === name); assert.ok(node, name); return node; };

test('signed out makes no rpc', () => {
  const f = fixture();
  assert.match(f.text(), /正在读取登录状态/);
  f.emit(null);
  assert.equal(f.calls.length, 0);
  assert.match(f.text(), /登录 Whimwren 后可查看项目。/);
});

test('many projects use one overview rpc', async () => {
  const f = await loaded(listed([1, 2, 3, 4, 5].map(n => project(n)), 4));
  assert.deepEqual(plain(f.calls.map(c => [c.name, c.args])), [['whimwren_project_overview_v1', { p_input: {} }]]);
  assert.equal(f.nodes('article').length, 5);
  assert.match(f.text(), /另有 4 条不属于任何项目的待处理/);
  assert.ok(f.nodes('a').some(a => a.props.href === '/grants'));
});

test('test and archived projects start collapsed', async () => {
  const f = await loaded(listed([project(1), project(2, { listing: 'test' }), project(3, { progress_status: 'archived' })]));
  const sections = f.nodes('details');
  assert.deepEqual(sections.map(d => [f.text(f.nodes('summary', d)), Boolean(d.props.open)]),
    [['测试项目（1）', false], ['已归档（1）', false]]);
  assert.equal(f.nodes('article', sections[0]).length, 1);
  assert.equal(f.nodes('article', sections[1]).length, 1);
  assert.doesNotMatch(f.text(), /不属于任何项目/);
});

test('card links to its board and shows three counts', async () => {
  const f = await loaded(listed([project(1, { name: '<b>plain</b>' })]));
  const node = card(f, '<b>plain</b>');
  assert.match(f.text(node), /进行中\s*2/);
  assert.match(f.text(node), /卡住\s*1/);
  assert.match(f.text(node), /等你\s*3/);
  // 2026-12-22T19:15Z is 2026-12-23 03:15 in Beijing.
  assert.match(f.text(node), /12[/月-]23.*03:15/);
  const link = f.nodes('a', node).find(a => f.text(a) === '打开看板');
  assert.equal(link.props.href, `/board?project=${project(1).id}`);
});

test('toggling test listing calls setter and reloads', async () => {
  const f = await loaded(listed([project(1)]));
  f.button('标为测试项目').props.onClick(); f.render();
  assert.deepEqual(plain([f.calls[1].name, f.calls[1].args]),
    ['whimwren_project_listing_set_v1', { p_input: { project_id: project(1).id, listing: 'test' } }]);
  f.calls[1].resolve({ data: { status: 'ok', project_id: project(1).id, listing: 'test', version: 1 }, error: null });
  await f.settle();
  assert.equal(f.calls[2].name, 'whimwren_project_overview_v1');
  f.calls[2].resolve(listed([project(1, { listing: 'test' })])); await f.settle();
  f.button('取消测试标记').props.onClick(); f.render();
  assert.equal(f.calls[3].args.p_input.listing, 'normal');
});

test('empty and error states', async () => {
  const empty = await loaded(listed([]));
  assert.match(empty.text(), /还没有项目。在首页新建一个。/);
  const delegated = await loaded({ data: null, error: { message: 'direct_human_session_required', code: '42501' } });
  assert.match(delegated.text(), /需要你本人直接登录 Whimwren，授权给应用的登录不能查看。/);
  const broken = await loaded({ data: null, error: { message: 'boom' } });
  assert.match(broken.text(), /读取失败，请重试。/);
  broken.button('重试').props.onClick(); broken.render();
  broken.calls[1].resolve(listed([project(1)])); await broken.settle();
  assert.equal(broken.nodes('article').length, 1);
  assert.doesNotMatch(broken.text(), /读取失败/);
});

test('stale response after account switch is ignored', async () => {
  const f = fixture();
  f.emit(session('first'));
  f.emit(session('second'));
  assert.equal(f.calls.length, 2);
  f.calls[1].resolve(listed([project(2)])); await f.settle();
  f.calls[0].resolve(listed([project(1)])); await f.settle();
  assert.match(f.text(), /Project 2/);
  assert.doesNotMatch(f.text(), /Project 1/);
});
