// Execute the actual /board page with controlled auth and RPC ordering.
// No browser, database writes or live API calls.
import { readdirSync, readFileSync } from 'node:fs';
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
const section = (f, name) => { const node = f.nodes('section').find(n => n.props['aria-label'] === name); assert.ok(node, name); return node; };

test('renders columns in order with owner and priority', async () => {
  const f = await loaded();
  assert.deepEqual(plain([f.calls[0].name, f.calls[0].args]), ['whimwren_project_board_v1', { p_input: { project_id: PROJECT } }]);
  assert.deepEqual(f.nodes('section').map(n => n.props['aria-label']), ['进行中', '卡住', '接下来', '以后', '已完成']);
  assert.match(f.text(), /Demo 的任务看板/);
  const doing = f.text(section(f, '进行中'));
  for (const part of ['<img src=x>', '优先级 60', '台式机（认领中）', '等你处理']) assert.ok(doing.includes(part), part);
  assert.match(f.text(section(f, '接下来')), /未认领/);
  assert.doesNotMatch(f.text(section(f, '接下来')), /优先级|等你处理/);
  assert.match(f.text(section(f, '卡住')), /暂无/);
  assert.ok(f.nodes('a').some(a => a.props.href === '/projects'));
  const empty = await loaded(boardValue(['in_progress', 'blocked', 'next', 'later', 'completed'].map(key => column(key))));
  assert.match(empty.text(), /这个项目还没有任务。/);
});

test('completed column is collapsed and fetched on expand', async () => {
  const f = await loaded();
  assert.equal(f.calls.length, 1);
  assert.match(f.text(section(f, '已完成')), /4/);
  f.button('展开', section(f, '已完成')).props.onClick(); f.render();
  assert.deepEqual(plain(f.calls[1].args), { p_input: { project_id: PROJECT, column: 'completed' } });
  f.calls[1].resolve(boardValue([column('completed', [item(9)], 4)])); await f.settle();
  assert.match(f.text(section(f, '已完成')), /Task 9/);
  f.button('收起', section(f, '已完成')).props.onClick(); f.render();
  assert.doesNotMatch(f.text(section(f, '已完成')), /Task 9/);
  assert.equal(f.calls.length, 2);
});

test('load more appends one column only', async () => {
  const f = await loaded();
  assert.equal(f.nodes('button').filter(n => f.text(n) === '加载更多').length, 1);
  f.button('加载更多', section(f, '接下来')).props.onClick(); f.render();
  assert.deepEqual(plain(f.calls[1].args), { p_input: { project_id: PROJECT, column: 'next', offset: 1 } });
  f.calls[1].resolve(boardValue([column('next', [item(2), item(3), item(4)], 3)])); await f.settle();
  const next = section(f, '接下来');
  assert.deepEqual(f.nodes('a', next).map(a => f.text(a)), ['Task 2', 'Task 3', 'Task 4']);
  assert.match(f.text(section(f, '进行中')), /<img src=x>/);
  assert.equal(f.nodes('button').filter(n => f.text(n) === '加载更多').length, 0);
});

test('completed column cannot be expanded while another column loads', async () => {
  const f = await loaded();
  const expand = () => f.button('展开', section(f, '已完成'));
  f.button('加载更多', section(f, '接下来')).props.onClick(); f.render();
  assert.equal(expand().props.disabled, true);
  f.calls[1].resolve(boardValue([column('next', [item(3)], 3)])); await f.settle();
  assert.equal(expand().props.disabled, false);
});

test('not found, moved and error states', async () => {
  const missing = await loaded({ data: { status: 'rejected', error_code: 'project_not_found' }, error: null });
  assert.match(missing.text(), /找不到这个项目。/);
  const unnamed = fixture(null);
  unnamed.emit(session('owner'));
  assert.equal(unnamed.calls.length, 0);
  assert.match(unnamed.text(), /找不到这个项目。/);
  const moved = await loaded({ data: { status: 'moved', project_id: TARGET }, error: null });
  assert.match(moved.text(), /这个项目已合并到另一个项目。/);
  assert.equal(moved.nodes('a').find(a => moved.text(a) === '打开合并后的看板').props.href, `/board?project=${TARGET}`);
  const delegated = await loaded({ data: null, error: { message: 'direct_human_session_required', code: '42501' } });
  assert.match(delegated.text(), /需要你本人直接登录 Whimwren/);
  const broken = await loaded({ data: null, error: { message: 'boom' } });
  assert.match(broken.text(), /读取失败，请重试。/);
  broken.button('重试').props.onClick(); broken.render();
  broken.calls[1].resolve(full()); await broken.settle();
  assert.match(broken.text(), /Demo 的任务看板/);
});

test('task links to task detail', async () => {
  const f = await loaded();
  assert.ok(f.nodes('a', section(f, '进行中')).some(a => a.props.href === `/tasks?id=${item(1).id}`));
  assert.match(f.text(), /是否现行以任务详情为准。/);
});

test('stale response after account switch is ignored', async () => {
  const f = fixture();
  f.emit(session('first'));
  f.emit(session('second'));
  assert.equal(f.calls.length, 2);
  f.calls[1].resolve(boardValue([column('in_progress', [item(2)])])); await f.settle();
  f.calls[0].resolve(boardValue([column('in_progress', [item(1)])])); await f.settle();
  assert.match(f.text(), /Task 2/);
  assert.doesNotMatch(f.text(), /Task 1/);
});

// vinext answers 500 when a page reads useSearchParams outside <Suspense>
// while rendering on the server; the component tests here never render that way.
function searchParamsBoundary(source) {
  const file = ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const components = new Map();
  let page;
  for (const node of file.statements) {
    const isDefault = node.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword);
    if (ts.isFunctionDeclaration(node)) {
      if (node.name) components.set(node.name.text, node);
      if (isDefault) page = node;
    } else if (ts.isVariableStatement(node)) {
      for (const item of node.declarationList.declarations) if (item.initializer) components.set(item.name.getText(), item.initializer);
    } else if (ts.isExportAssignment(node)) page = ts.isIdentifier(node.expression) ? components.get(node.expression.text) : node.expression;
  }
  const some = (node, match) => match(node) || !!ts.forEachChild(node, child => some(child, match) || undefined);
  const hook = node => ts.isCallExpression(node) && node.expression.getText() === 'useSearchParams';
  // Names of the local components that call the hook, directly or through what they render or call.
  const readers = new Set();
  const reaches = node => some(node, child => hook(child) || ts.isIdentifier(child) && readers.has(child.text));
  for (let size = -1; size !== readers.size;) {
    size = readers.size;
    for (const [name, node] of components) if (node !== page && reaches(node)) readers.add(name);
  }
  const tag = node => ts.isJsxElement(node) ? node.openingElement.tagName.getText()
    : ts.isJsxSelfClosingElement(node) ? node.tagName.getText() : null;
  // A reader is safe only as an element below <Suspense>; anything else runs outside the boundary.
  const unwrapped = (node, inside) => {
    if (hook(node)) return true;
    const name = tag(node);
    if (name !== null && readers.has(name) && !inside) return true;
    if (ts.isIdentifier(node) && readers.has(node.text) && !ts.isJsxOpeningElement(node.parent)
      && !ts.isJsxClosingElement(node.parent) && !ts.isJsxSelfClosingElement(node.parent)) return true;
    const within = inside || name === 'Suspense';
    return !!ts.forEachChild(node, child => unwrapped(child, within) || undefined);
  };
  return { uses: some(file, hook), safe: !!page && !unwrapped(page, false) };
}

test('pages reading useSearchParams render it inside Suspense', () => {
  const app = new URL('../app/', import.meta.url);
  const pages = readdirSync(app, { recursive: true }).map(name => name.replaceAll('\\', '/'))
    .filter(name => /(^|\/)page\.tsx$/.test(name));
  const users = [], unsafe = [];
  for (const name of pages) {
    const found = searchParamsBoundary(readFileSync(new URL(name, app), 'utf8'));
    if (found.uses) users.push(name);
    if (found.uses && !found.safe) unsafe.push(name);
  }
  for (const name of ['board/page.tsx', 'oauth/consent/page.tsx', 'tasks/page.tsx']) assert.ok(users.includes(name), name);
  assert.deepEqual(unsafe.sort(), []);
});

test('a paused task shows why, and an unpaused one shows the words that unpaused it', async () => {
  const f = await loaded(boardValue([column('next', [
    { ...item(1), pause_note: '等你定范围' }, { ...item(2), unpause_words: '解除吧' }, item(3)], 3)]));
  const next = f.text(section(f, '接下来'));
  for (const part of ['暂停中', '等你定范围', '解除暂停时你的原话：“解除吧”']) assert.ok(next.includes(part), part);
  assert.equal(next.split('暂停中').length, 2);
});
