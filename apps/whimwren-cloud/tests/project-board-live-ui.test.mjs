// The /board page once the one priority order is on: the board as it orders and the
// Owner's changes to its columns, with controlled auth and RPC. No browser or database.
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';

const PAGE = ts.transpileModule(readFileSync(new URL('../app/board/page.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;
const plain = value => JSON.parse(JSON.stringify(value));
const PROJECT = '11111111-1111-4111-8111-111111111111';
const READ = 'whimwren_project_board_v1', PARTS = 'whimwren_project_board_sections_v1';
const LAYOUT = 'whimwren_project_board_layout_v1', CHANGE = 'whimwren_project_board_layout_set_v1';
const SET = 'whimwren_project_board_section_set_v1';
const ok = data => ({ data, error: null });
function fixture(hash = '') {
  const slots = [], effects = [], calls = [], digests = [];
  let uuids = 0;
  const crypto = { randomUUID: () => `uuid-${++uuids}`,
    subtle: { digest(...input) { const done = webcrypto.subtle.digest(...input); digests.push(done); return done; } } };
  let cursor = 0, authCallback, root;
  const equal = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const React = {
    Suspense: 'suspense',
    useState(initial) { const i = cursor++; slots[i] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slots[i].value, value => { slots[i].value = typeof value === 'function' ? value(slots[i].value) : value; }]; },
    useRef(value) { const i = cursor++; slots[i] ??= { current: value }; return slots[i]; },
    useEffect(callback, deps) { const i = cursor++; if (!slots[i] || !equal(slots[i].deps, deps)) { const old = slots[i];
      slots[i] = { deps }; effects.push(() => { old?.cleanup?.(); slots[i].cleanup = callback(); }); } },
  };
  const supabase = { auth: { onAuthStateChange(cb) { authCallback = cb; return { data: { subscription: { unsubscribe() {} } } }; } },
    rpc(name, args) { let resolve;
      const promise = new Promise(yes => { resolve = yes; }); calls.push({ name, args, resolve }); return promise; } };
  const exports = {};
  vm.runInNewContext(PAGE, { exports, require(name) {
    if (name === 'react') return React;
    if (name === 'react/jsx-runtime') return { jsx: (type, props, key) => ({ type, props, key }),
      jsxs: (type, props, key) => ({ type, props, key }), Fragment: 'fragment' };
    if (name.endsWith('/supabase-browser')) return { supabase };
    if (name.endsWith('.css')) return {};
    if (name === 'next/navigation') return { useSearchParams: () => ({ get: key => key === 'project' ? PROJECT : null }) };
    if (name === 'next/link') return { __esModule: true, default: 'a' };
    throw Error(name);
  }, window: { location: { hash } }, URLSearchParams, TextEncoder, TextDecoder, Uint8Array, atob, crypto, Intl });
  function expand(node) { if (Array.isArray(node)) return node.map(expand);
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') return expand(node.type(node.props));
    return { type: node.type, props: { ...node.props, children: expand(node.props?.children) } }; }
  function render() { cursor = 0; root = expand(exports.default({})); while (effects.length) effects.shift()(); }
  function all(from = root) { const out = []; (function visit(n) { if (Array.isArray(n)) return n.forEach(visit);
    if (!n || typeof n !== 'object') return; out.push(n); visit(n.props?.children); })(from); return out; }
  const nodes = (type, from) => all(from).filter(n => n.type === type);
  // An absent child is undefined, so it must not fall back to the whole page.
  function words(n) { if (Array.isArray(n)) return n.map(words).join(''); if (n == null || typeof n === 'boolean') return '';
    return typeof n === 'object' ? words(n.props?.children) : String(n); }
  const text = (n = root) => words(n);
  // The short code is hashed outside the microtask queue, so wait for that too.
  async function settle() { const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
    await flush(); await Promise.all(digests); await flush(); render(); }
  const buttons = (label, from) => nodes('button', from).filter(n => text(n) === label);
  function click(label, from) { const node = buttons(label, from)[0]; assert.ok(node, label);
    assert.ok(!node.props.disabled, label + ' is disabled'); node.props.onClick(); render(); }
  const section = name => { const node = nodes('section').find(n => n.props['aria-label'] === name); assert.ok(node, name); return node; };
  // Reads the field with this label, or types into it when a value is given.
  const field = (type, label, value) => { const node = nodes(type).find(n => n.props['aria-label'] === label);
    assert.ok(node, label); if (value === undefined) return node.props.value;
    node.props.onChange({ target: { value } }); render(); return value; };
  async function answer(index, value) { assert.ok(calls[index], 'call ' + index); calls[index].resolve(value); await settle(); }
  render();
  authCallback('INITIAL_SESSION', { user: { id: 'owner' } }); render();
  return { calls, all, nodes, text, buttons, click, section, field, answer };
}
const board = (view = 'generic') => ok({ status: 'ok', priority_live: true, project: { id: PROJECT, name: 'Demo' }, view,
  columns: [], pauses: [{ id: 't-paused', title: '停着的', pause_note: '等发版', unpause_words: null }] });
const column = (key, extra = {}) => ({ key, is_default: key.startsWith('~'), kind: 'tasks', dispatched: true,
  title: { '~now': '现在做', '~later': '以后' }[key] ?? key, emoji: '', locked: false, ...extra });
const task = (id, col, extra = {}) => ({ id, title: id, state: 'todo', column: col, dispatch: null, level: 'P2',
  priority: 0, reason: {}, owner: null, owner_waiting: false, ...extra });
const layout = (extra = {}) => ok({ status: 'ok', live: true, custom: false, content_version: 4, board_state: 'read_only',
  ordering: 'rows', dispatch_unplaced: true, hidden_status: [], can_undo: false,
  columns: [column('~now'), column('~later')],
  tasks: [task('t-first', '~now', { dispatch: 1 }), task('t-later', '~later', { dispatch: 2 }),
    task('t-paused', 'paused', { state: 'paused' })],
  completed_total: 1, ...extra });
const parts = (sections, extra = {}) => ok({ status: 'ok', content_version: 4, view_kind: 'sections', board_state: 'open',
  sections, keys: [], ...extra });
const part = (key, position, extra = {}) => ({ section_key: key, position, emoji: '', title: key, locked: false,
  whole_file: false, version: 3, updated_at: '2027-01-02T02:00:00Z', updated_by: 'owner', ...extra });
const args = (f, index) => plain([f.calls[index].name, f.calls[index].args.p_input]);

test('a default board shows its columns from top to bottom with the status columns under them', async () => {
  const f = fixture();
  await f.answer(0, board());
  assert.deepEqual(args(f, 1), [LAYOUT, { project_id: PROJECT }]);
  await f.answer(1, layout());
  assert.match(f.text(), /从上到下就是先后。这个项目用默认看板。/);
  assert.deepEqual(plain(f.nodes('section').map(n => n.props['aria-label'])),
    ['现在做', '以后', '等你', '等别人、等前置', '暂停', '已完成']);
  assert.match(f.text(f.section('现在做')), /t-first.*P2.*派活第 1 个/);
  assert.match(f.text(f.section('暂停')), /t-paused.*暂停中.*等发版/);
  assert.equal(f.buttons('上移').length, 0);
  f.click('展开', f.section('已完成'));
  assert.deepEqual(args(f, 2), [LAYOUT, { project_id: PROJECT, completed: true }]);
  await f.answer(2, layout({ tasks: [task('t-done', 'completed', { state: 'completed' })] }));
  assert.match(f.text(f.section('已完成')), /t-done/);
});

test('the Owner moves, adds and removes columns, each against the version read', async () => {
  const f = fixture();
  await f.answer(0, board());
  await f.answer(1, layout());
  f.click('修改看板');
  f.click('下移', f.section('现在做'));
  assert.deepEqual(args(f, 2), [CHANGE, { project_id: PROJECT, expected_version: 4, action: 'move', section_key: '~now', to: 1 }]);
  await f.answer(2, ok({ status: 'ok', content_version: 5 }));
  assert.deepEqual(args(f, 3), [LAYOUT, { project_id: PROJECT }]);
  assert.deepEqual(args(f, 4), [PARTS, { project_id: PROJECT, bodies: [] }]);
  await f.answer(3, layout({ content_version: 5, custom: true, can_undo: true }));
  await f.answer(4, parts([], { view_kind: 'generic', board_state: 'read_only' }));

  f.field('input', '新栏名称', '本周');
  f.click('加一栏');
  assert.deepEqual(args(f, 5), [CHANGE, { project_id: PROJECT, expected_version: 5, action: 'add', title: '本周', emoji: '',
    kind: 'tasks', dispatched: false }]);
  await f.answer(5, ok({ status: 'rejected', error_code: 'version_conflict', content_version: 6 }));
  assert.match(f.text(), /看板刚被改过，已换成最新的。请再点一次。/);
  await f.answer(6, layout({ content_version: 6, custom: true, can_undo: true }));
  await f.answer(7, parts([], { view_kind: 'generic' }));

  f.click('删除这一栏', f.section('以后'));
  assert.match(f.text(f.section('以后')), /里面 1 条会并到另一个默认栏。删错了可以点“撤回上一步”。/);
  f.click('确认删除', f.section('以后'));
  assert.deepEqual(args(f, 8), [CHANGE, { project_id: PROJECT, expected_version: 6, action: 'remove', section_key: '~later' }]);
});

test('a custom board lists the queue as it orders, edits its rows and reads the order again', async () => {
  const f = fixture();
  await f.answer(0, board('sections'));
  assert.deepEqual(args(f, 1), [LAYOUT, { project_id: PROJECT }]);
  assert.deepEqual(args(f, 2), [PARTS, { project_id: PROJECT, bodies: ['goals', 'pipes'] }]);
  const view = layout({ custom: true,
    columns: [column('goals', { is_default: false, kind: 'text', title: '目标', locked: true }),
      column('queue', { is_default: false, title: '任务队列' }), column('~now'), column('~later')],
    tasks: [task('t-row', 'queue', { dispatch: 1 }), task('t-free', '~now', { dispatch: 2 })] });
  await f.answer(1, view);
  await f.answer(2, parts([part('goals', 0, { title: '目标', body: '目标正文\n', locked: true }),
    part('queue', 1, { title: '任务队列' })]));
  assert.match(f.text(), /这个项目用自定义看板。/);
  assert.match(f.text(f.section('目标')), /目标正文/);
  assert.match(f.text(f.section('任务队列')), /t-row/);
  // Unplaced tasks are named as waiting to be placed once the board has its own task columns.
  assert.match(f.text(f.section('现在做')), /待排 · 现在做/);
  f.click('文字内容（行的顺序就是先后）', f.section('任务队列'));
  assert.deepEqual(args(f, 3), [PARTS, { project_id: PROJECT, bodies: ['queue', 'goals', 'pipes'] }]);
  await f.answer(3, parts([part('goals', 0, { title: '目标', body: '目标正文\n', locked: true }),
    part('queue', 1, { title: '任务队列', body: '| 编号 | 事项 |\n|---|---|\n' })]));
  f.click('编辑', f.section('任务队列'));
  f.field('textarea', '任务队列 内容', '新内容\n');
  f.click('保存', f.section('任务队列'));
  assert.deepEqual(args(f, 4), [SET, { project_id: PROJECT, section_key: 'queue', expected_version: 3, body: '新内容\n' }]);
  await f.answer(4, ok({ status: 'ok', content_version: 5, section: part('queue', 1, { version: 4, body: '新内容\n' }) }));
  assert.deepEqual(args(f, 5), [LAYOUT, { project_id: PROJECT }]);

  f.click('修改看板');
  assert.match(f.text(f.section('目标')), /目标正文/);
  assert.equal(f.buttons('删除这一栏', f.section('目标')).length, 0);
});

test('when the switch is found off the page shows the old board again', async () => {
  const f = fixture();
  await f.answer(0, board());
  await f.answer(1, ok({ status: 'ok', live: false }));
  assert.match(f.text(), /Demo 的任务看板/);
});

test('while the switch is off the Owner can look at the new board and nothing on it writes', async () => {
  const f = fixture();
  await f.answer(0, ok({ ...board().data, priority_live: undefined }));
  f.click('预览新看板');
  assert.deepEqual(args(f, 1), [LAYOUT, { project_id: PROJECT, preview: true }]);
  await f.answer(1, layout({ live: false, preview: true }));
  assert.match(f.text(), /Demo 的看板（预览）.*开关还没开/);
  assert.match(f.text(f.section('现在做')), /t-first.*派活第 1 个/);
  assert.equal(f.buttons('修改看板').length, 0);
  f.click('回到现在的看板');
  assert.match(f.text(), /Demo 的任务看板/);
});
