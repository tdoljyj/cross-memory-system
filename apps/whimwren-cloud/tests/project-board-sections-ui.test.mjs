// The dedicated board on the actual /board page, with controlled auth and RPC.
// No browser, database writes or live API calls.
import { readFileSync } from 'node:fs';
import { createHash, webcrypto } from 'node:crypto';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';

const PAGE = ts.transpileModule(readFileSync(new URL('../app/board/page.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;
const CSS = readFileSync(new URL('../app/board/board.css', import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const PROJECT = '11111111-1111-4111-8111-111111111111';
const READ = 'whimwren_project_board_v1', PARTS = 'whimwren_project_board_sections_v1';
const SET = 'whimwren_project_board_section_set_v1', KEY = 'whimwren_project_board_key_set_v1';
const SWITCH = 'whimwren_task_board_switch_v1';
const JWK = { kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43) };
const PRINT = createHash('sha256').update(JSON.stringify({ crv: JWK.crv, kty: JWK.kty, x: JWK.x, y: JWK.y })).digest('hex');
const SHORT = PRINT.slice(0, 16).match(/.{4}/g).join(' ');
const HASH = `#key=${Buffer.from(JSON.stringify(JWK)).toString('base64url')}&label=${encodeURIComponent('书房台式机')}`;

const ok = data => ({ data, error: null });
const generic = (view = 'sections') => ok({ status: 'ok', project: { id: PROJECT, name: 'Demo' }, view,
  columns: [{ key: 'in_progress', total: 1, tasks: [{ id: 'task-1', title: '通用任务一' }] }] });
const part = (key, position, extra = {}) => ({ section_key: key, position, emoji: '🎯', title: key + ' 段', locked: false,
  whole_file: false, version: 3, updated_at: '2026-12-25T02:00:00Z', updated_by: 'key:书房台式机', ...extra });
const PARTS_LIST = () => [part('rules', 0, { title: '规则', locked: true }), part('goals', 1, { title: '目标', body: '目标正文\n' }),
  part('later', 2, { title: '以后再说' })];
const boardParts = (sections = PARTS_LIST(), extra = {}) => ok({ status: 'ok', content_version: 7, view_kind: 'sections',
  board_state: 'open', sections, keys: [], ...extra });
const allowedKey = (extra = {}) => ({ thumbprint: PRINT, label: '书房台式机', added_at: '2026-12-25T01:00:00Z',
  last_used_at: null, revoked_at: null, ...extra });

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
async function loaded(parts = boardParts(), hash = '', view = 'sections') {
  const f = fixture(hash);
  await f.answer(0, generic(view));
  await f.answer(1, parts);
  return f;
}
const GOALS = '🎯 目标', RULES = '🎯 规则';
const args = (f, index) => plain([f.calls[index].name, f.calls[index].args.p_input]);
const withBody = body => boardParts([part('goals', 0, { title: '目标', body })]);

test('a dedicated board shows sections, opens goals, pipes and queue, and fetches others on expand', async () => {
  const f = await loaded();
  assert.deepEqual(args(f, 0), [READ, { project_id: PROJECT }]);
  assert.deepEqual(args(f, 1), [PARTS, { project_id: PROJECT, bodies: ['goals', 'pipes', 'queue'] }]);
  assert.match(f.text(f.section(GOALS)), /目标正文/);
  assert.doesNotMatch(f.text(), /通用任务一/);
  assert.match(f.text(), /最后修改 2026\/12\/25 10:00/);
  assert.doesNotMatch(f.text(), /只读/);
  f.click('展开', f.section('🎯 以后再说'));
  assert.deepEqual(args(f, 2), [PARTS, { project_id: PROJECT, bodies: ['later', 'goals', 'pipes', 'queue'] }]);
  await f.answer(2, boardParts(PARTS_LIST().map(p => p.section_key === 'later' ? { ...p, body: '以后正文\n' } : p)));
  assert.match(f.text(f.section('🎯 以后再说')), /以后正文/);
  f.click('显示任务栏目');
  assert.match(f.text(), /通用任务一/);
});

test('a generic board reads no sections', async () => {
  const f = fixture();
  await f.answer(0, generic('generic'));
  assert.equal(f.calls.length, 1);
  assert.match(f.text(), /Demo 的任务看板/);
  assert.match(f.text(), /通用任务一/);
  assert.equal(f.buttons('编辑').length, 0);
});

test('script, onerror, javascript links and HTML tags are only text', async () => {
  const hostile = ['<script>alert(1)</script>', '<img src=x onerror=alert(2)>', '[点我](javascript:alert(3))',
    '[数据](data:text/html,x)', '<a href="javascript:alert(4)">a</a>', '<iframe></iframe>'];
  const body = [...hostile, '', '## <b>题</b>', '', ...hostile.map(h => '- ' + h), '', '| <b>头</b> | b |', '|---|---|',
    ...hostile.map(h => `| ${h} | \`${h}\` |`), '', '```', '<script>x</script>', '```', ''].join('\n');
  const f = await loaded(withBody(body));
  const goals = f.section(GOALS);
  for (const h of [...hostile, '<b>题</b>', '<b>头</b>', '<script>x</script>']) assert.ok(f.text(goals).includes(h), h);
  for (const tag of ['script', 'img', 'iframe', 'b', 'a']) assert.equal(f.nodes(tag, goals).length, 0, tag);
  assert.ok(f.all().every(n => !('dangerouslySetInnerHTML' in n.props) && !('onError' in n.props)));
  assert.doesNotMatch(PAGE, /dangerouslySetInnerHTML|innerHTML/);
});

test('headings, lists, tables, bold, code and https links are rendered', async () => {
  const f = await loaded(withBody('### 小标题\n\n- 第一\n  - 第二 **粗** `a|b`\n1. 三\n\n| 名 | 值 |\n|---|---|\n| [站点](https://example.test/a) | `x|y` \\| z |\n'));
  const goals = f.section(GOALS);
  assert.equal(f.text(f.nodes('h3', goals)[0]), '小标题');
  assert.deepEqual(f.nodes('li', goals).map(n => n.props.className), ['board-depth-0', 'board-depth-1', 'board-depth-0']);
  assert.equal(f.text(f.nodes('strong', goals)[0]), '粗');
  assert.equal(f.text(f.nodes('code', goals)[0]), 'a|b');
  assert.equal(f.nodes('a', goals)[0].props.href, 'https://example.test/a');
  assert.deepEqual(f.nodes('td', goals).map(n => [n.props['data-label'], f.text(n)]), [['名', '站点'], ['值', 'x|y | z']]);
});

test('phone width: wide tables stay in their own box and nothing widens the page', async () => {
  const f = await loaded(withBody('| a | b |\n|---|---|\n| ' + 'w'.repeat(300) + ' | 2 |\n'));
  const box = f.all().find(n => n.props.className === 'board-table');
  assert.equal(f.nodes('table', box).length, 1);
  assert.match(CSS, /\.board-table \{[^}]*max-width: 100%;[^}]*overflow-x: auto/);
  assert.match(CSS, /\.board-part, \.board-page \.board-card \{[^}]*min-width: 0;[^}]*overflow-wrap: anywhere/);
  const phone = CSS.slice(CSS.lastIndexOf('@media (max-width: 640px)'));
  assert.match(phone, /\.board-table td[^{]*\{ display: block; width: auto/);
  assert.match(phone, /content: attr\(data-label\)/);
});

test('saving sends the section version and keeps the typed text on a conflict', async () => {
  const f = await loaded();
  f.click('编辑', f.section(GOALS));
  f.field('textarea', '🎯 目标 内容', '我写的字\n');
  f.click('保存');
  assert.deepEqual(args(f, 2), [SET, { project_id: PROJECT, section_key: 'goals', expected_version: 3, body: '我写的字\n' }]);
  await f.answer(2, ok({ status: 'rejected', error_code: 'version_conflict',
    section: part('goals', 1, { title: '目标', version: 4, body: '别人写的\n' }) }));
  assert.equal(f.field('textarea', '🎯 目标 内容'), '我写的字\n');
  assert.match(f.text(), /别人刚改过这一段/);
  assert.match(f.text(), /现在的最新内容/);
  assert.match(f.text(), /别人写的/);
  assert.equal(f.buttons('保存')[0].props.disabled, true);
  f.click('保留我写的，按最新版本继续');
  assert.equal(f.field('textarea', '🎯 目标 内容'), '我写的字\n');
  f.field('input', '改动说明', '合并');
  f.click('保存');
  assert.deepEqual(args(f, 3)[1], { project_id: PROJECT, section_key: 'goals', expected_version: 4, body: '我写的字\n', note: '合并' });
  await f.answer(3, ok({ status: 'ok', content_version: 9, section: part('goals', 1, { title: '目标', version: 5, body: '我写的字\n' }) }));
  assert.equal(f.nodes('textarea').length, 0);
  assert.match(f.text(f.section(GOALS)), /我写的字/);
});

test('a failed save keeps the draft, and the latest text can be taken instead', async () => {
  const f = await loaded();
  f.click('编辑', f.section(GOALS));
  f.field('textarea', '🎯 目标 内容', '草稿');
  f.click('保存');
  await f.answer(2, { data: null, error: { message: 'boom' } });
  assert.match(f.text(), /没有保存成功/);
  assert.equal(f.field('textarea', '🎯 目标 内容'), '草稿');
  f.click('保存');
  await f.answer(3, ok({ status: 'rejected', error_code: 'board_read_only' }));
  assert.match(f.text(), /看板现在是只读/);
  f.click('刷新');
  await f.answer(4, boardParts());
  assert.equal(f.field('textarea', '🎯 目标 内容'), '草稿');
  f.click('保存');
  await f.answer(5, ok({ status: 'rejected', error_code: 'version_conflict',
    section: part('goals', 1, { title: '目标', version: 8, body: '最新的\n' }) }));
  f.click('放弃我写的，换成最新内容');
  assert.equal(f.field('textarea', '🎯 目标 内容'), '最新的\n');
});

test('a locked section has no edit entry until the Owner confirms unlocking', async () => {
  const f = await loaded(boardParts([part('rules', 0, { title: '规则', locked: true, body: '规则正文\n' })]));
  f.click('展开', f.section(RULES));
  assert.match(f.text(f.section(RULES)), /已锁定/);
  assert.equal(f.buttons('编辑').length, 0);
  // The body is already here, so expanding reads nothing.
  assert.equal(f.calls.length, 2);
  f.click('解除锁定');
  assert.equal(f.calls.length, 2);
  f.click('确认解除锁定');
  assert.deepEqual(args(f, 2), [SET, { project_id: PROJECT, section_key: 'rules', expected_version: 3, locked: false }]);
  await f.answer(2, ok({ status: 'ok', content_version: 8, section: part('rules', 0, { title: '规则', version: 4, body: '规则正文\n' }) }));
  assert.equal(f.buttons('编辑', f.section(RULES)).length, 1);
});

test('a read-only board says so and offers no change', async () => {
  const f = await loaded(boardParts(PARTS_LIST(), { board_state: 'read_only' }));
  assert.match(f.text(), /只读/);
  for (const label of ['编辑', '解除锁定']) assert.equal(f.buttons(label).length, 0, label);
  assert.equal(f.buttons('历史', f.section(GOALS)).length, 1);
});

test('history lists versions, shows an old one and restores it', async () => {
  const f = await loaded();
  const history = [{ version: 2, kind: 'import', actor: 'key:书房台式机', note: '导入说明', created_at: '2026-12-24T16:00:00Z' },
    { version: 3, kind: 'edit', actor: 'owner', note: '', created_at: '2026-12-25T02:00:00Z' }];
  f.click('历史', f.section(GOALS));
  assert.deepEqual(args(f, 2), [PARTS, { project_id: PROJECT, bodies: [], history: 'goals' }]);
  await f.answer(2, boardParts(PARTS_LIST(), { history }));
  assert.match(f.text(), /2026\/12\/25 00:00.*导入：导入说明/);
  assert.match(f.text(), /书房台式机/);
  assert.doesNotMatch(f.text(), /key:/);
  f.click('查看第 2 版');
  assert.equal(args(f, 3)[1].history_version, 2);
  await f.answer(3, boardParts(PARTS_LIST(), { history, history_body: '旧正文\n' }));
  assert.match(f.text(), /旧正文/);
  f.click('还原成这一版');
  f.click('确认还原');
  assert.deepEqual(args(f, 4), [SET, { project_id: PROJECT, section_key: 'goals', expected_version: 3, restore_version: 2 }]);
  await f.answer(4, ok({ status: 'ok', content_version: 8, section: part('goals', 1, { title: '目标', version: 4, body: '旧正文\n' }) }));
  assert.match(f.text(f.section(GOALS)), /旧正文/);
  assert.doesNotMatch(f.text(), /历史版本/);
});

const CARD = '允许设备读写看板', ALLOW = '允许这台设备读写本项目看板';
test('the access card shows the short code and computer, then allows and revokes', async () => {
  const f = fixture(HASH);
  await f.answer(0, generic('generic'));
  assert.deepEqual(args(f, 1), [PARTS, { project_id: PROJECT, bodies: [] }]);
  await f.answer(1, boardParts([], { view_kind: 'generic', board_state: 'read_only' }));
  const card = () => f.text(f.section(CARD));
  for (const words of [SHORT, '书房台式机', '可以读取和修改本项目的看板', '可以随时撤销']) assert.ok(card().includes(words), words);
  assert.match(f.text(), /通用任务一/);
  f.click(ALLOW);
  assert.deepEqual(args(f, 2), [KEY, { project_id: PROJECT, action: 'allow', public_jwk: JWK, label: '书房台式机' }]);
  await f.answer(2, ok({ status: 'ok', thumbprint: PRINT, revoked_at: null }));
  await f.answer(3, boardParts([], { view_kind: 'generic', keys: [allowedKey()] }));
  assert.equal(f.buttons(ALLOW).length, 0);
  f.click('撤销', f.section(CARD));
  assert.equal(f.calls.length, 4);
  f.click('确认撤销', f.section(CARD));
  assert.deepEqual(args(f, 4), [KEY, { project_id: PROJECT, action: 'revoke', thumbprint: PRINT }]);
  await f.answer(4, ok({ status: 'ok', thumbprint: PRINT, revoked_at: '2026-12-25T03:00:00Z' }));
  await f.answer(5, boardParts([], { view_kind: 'generic', keys: [allowedKey({ revoked_at: '2026-12-25T03:00:00Z' })] }));
  assert.match(card(), /2026\/12\/25 11:00 撤销/);
  assert.equal(f.buttons(ALLOW).length, 1);
});

test('a dedicated board lists allowed computers and revokes one', async () => {
  const f = await loaded(boardParts(PARTS_LIST(), { keys: [allowedKey()] }));
  const list = f.section('能读写看板的设备');
  assert.ok(f.text(list).includes(SHORT));
  assert.match(f.text(), /最后修改 .*书房台式机/);
  assert.doesNotMatch(f.text(), /key:/);
  f.click('撤销', list);
  f.click('确认撤销');
  assert.deepEqual(args(f, 2), [KEY, { project_id: PROJECT, action: 'revoke', thumbprint: PRINT }]);
});

test('a generic board lists allowed computers on request and revokes one', async () => {
  const f = fixture();
  await f.answer(0, generic('generic'));
  assert.equal(f.calls.length, 1);
  f.click('查看能读写看板的设备');
  assert.deepEqual(args(f, 1), [PARTS, { project_id: PROJECT, bodies: [] }]);
  await f.answer(1, boardParts([], { view_kind: 'generic', keys: [allowedKey()] }));
  assert.match(f.text(), /通用任务一/);
  f.click('撤销', f.section('能读写看板的设备'));
  f.click('确认撤销');
  assert.deepEqual(args(f, 2), [KEY, { project_id: PROJECT, action: 'revoke', thumbprint: PRINT }]);
});

test('a broken access link offers no allow button', async () => {
  const secret = Buffer.from(JSON.stringify({ ...JWK, d: 'private' })).toString('base64url');
  for (const hash of ['#key=not-a-key', '#key=' + secret]) {
    const f = fixture(hash);
    await f.answer(0, generic('generic'));
    assert.match(f.text(), /这条链接不完整/);
    assert.equal(f.buttons(ALLOW).length, 0);
    assert.equal(f.calls.length, 1);
  }
});

const SWITCH_CARD = '新看板';
const item = (title, before, after) => ({ task_id: title, title, before, after,
  state_changed: before.state !== after.state, level_changed: before.level !== after.level });
const receipt = (extra = {}) => ok({ status: 'ok', project_id: PROJECT, direction: 'to_new', dry_run: true, switched: false,
  problems: [], items: [item('不变的任务', { state: 'todo', level: 'P1', section: 'queue' }, { state: 'todo', level: 'P1', section: 'queue' }),
    item('变了的任务', { state: 'merging', level: null, section: 'queue' }, { state: 'todo', level: 'P2', section: 'queue' })],
  counts: { tasks: 2, updated: 2, occupancies_added: 1 }, ...extra });
const change = (direction, dry, key) => [SWITCH, { project_id: PROJECT, direction, dry_run: dry, ...(key ? { idempotency_key: key } : {}) }];

test('switching the board is previewed first, then confirmed, and nothing is asked on load', async () => {
  const f = await loaded();
  assert.equal(f.calls.length, 2);
  assert.equal(f.buttons('确认切换').length, 0);
  f.click('预演切换到新看板', f.section(SWITCH_CARD));
  assert.deepEqual(args(f, 2), change('to_new', true, 'uuid-1'));
  await f.answer(2, receipt());
  const card = () => f.text(f.section(SWITCH_CARD));
  assert.match(card(), /预演结果（还没有改动任何东西）/);
  assert.match(card(), /未完成任务 2 条，其中状态或级别会变的 1 条/);
  assert.match(card(), /补登记正在做的任务 1 条/);
  assert.match(card(), /变了的任务：等合入、未定级 → 待做、P2/);
  assert.match(card(), /不变的任务：待做、P1 → 待做、P1/);
  f.click('确认切换');
  assert.deepEqual(args(f, 3), change('to_new', false, 'uuid-1'));
  await f.answer(3, receipt({ dry_run: false, switched: true }));
  assert.match(card(), /已切换到新看板/);
  assert.equal(f.buttons('确认切换').length, 0);
  assert.equal(f.calls[4].name, PARTS);
  await f.answer(4, boardParts(PARTS_LIST(), { board_state: 'read_only' }));
  assert.match(f.text(), /只读/);
  assert.match(card(), /已切换到新看板/);
});

test('rows that could not be read are all listed and no confirmation is offered', async () => {
  const f = await loaded(boardParts([part('queue', 0, { title: '任务队列' })]));
  f.click('预演切换到新看板', f.section(SWITCH_CARD));
  await f.answer(2, receipt({ problems: [
    { section_key: 'queue', row: 3, kind: 'columns', text: '| 3 | 坏行 |' },
    { section_key: 'queue', row: 4, kind: 'level_unknown', text: '紫' },
    { section_key: 'queue', row: 5, kind: 'no_task', text: '没号的事' },
    { section_key: 'queue', row: 6, kind: 'task_ambiguous', text: 'aaaaaaaa' },
    { section_key: 'queue', row: 7, kind: 'task_not_found', text: 'bbbbbbbb' },
    { kind: 'write_refused', text: 'cccccccc version_conflict' },
    { kind: 'no_task_sections' }] }));
  const card = f.text(f.section(SWITCH_CARD));
  assert.match(card, /有 7 处没读懂或对不上，处理完才能继续/);
  for (const line of ['🎯 任务队列 第 3 行：列数不对', '第 4 行：级别认不出（紫）', '第 5 行：没有任务号（没号的事）',
    '第 6 行：短号对上多个任务（aaaaaaaa）', '第 7 行：找不到任务（bbbbbbbb）', '写入被拒绝（cccccccc version_conflict）',
    '看板里没有任务分段']) assert.ok(card.includes(line), line);
  assert.equal(f.buttons('确认切换').length, 0);
});

test('going back is previewed and confirmed the same way, and a refusal is said in plain words', async () => {
  const f = await loaded(boardParts(PARTS_LIST(), { board_state: 'read_only' }));
  f.click('预演切换到新看板', f.section(SWITCH_CARD));
  await f.answer(2, ok({ status: 'rejected', error_code: 'board_already_switched' }));
  assert.match(f.text(f.section(SWITCH_CARD)), /这个项目已经在用新看板了/);
  assert.equal(f.buttons('确认切换').length, 0);
  f.click('预演退回旧看板');
  assert.deepEqual(args(f, 3), change('to_old', true, 'uuid-2'));
  await f.answer(3, receipt({ direction: 'to_old', counts: { tasks: 2, occupancies_ended: 2, rows_appended: 3 } }));
  assert.match(f.text(f.section(SWITCH_CARD)), /结束正在做的任务登记 2 条，旧看板补写 3 行/);
  f.click('确认退回');
  assert.deepEqual(args(f, 4), change('to_old', false, 'uuid-2'));
  // A lost answer is retried with the same key, so it cannot be applied twice.
  await f.answer(4, { data: null, error: { message: 'boom' } });
  assert.match(f.text(f.section(SWITCH_CARD)), /没有收到结果/);
  f.click('确认退回');
  assert.deepEqual(args(f, 5), change('to_old', false, 'uuid-2'));
  await f.answer(5, receipt({ direction: 'to_old', dry_run: false, replayed: true,
    counts: { tasks: 2, occupancies_ended: 2, rows_appended: 3 } }));
  assert.match(f.text(f.section(SWITCH_CARD)), /已退回旧看板/);
});

test('a preview can be dropped, and claims that cannot be carried over are named', async () => {
  const f = await loaded();
  f.click('预演切换到新看板', f.section(SWITCH_CARD));
  await f.answer(2, receipt({ claims_without_session: [{ task_id: '变了的任务', holder_label: '书房会话' }] }));
  assert.match(f.text(f.section(SWITCH_CARD)), /变了的任务（书房会话）/);
  f.click('不做了');
  assert.doesNotMatch(f.text(f.section(SWITCH_CARD)), /预演结果/);
  assert.equal(f.buttons('确认切换').length, 0);
});

test('a dedicated board shows paused tasks and unpause words without opening the columns', async () => {
  const value = generic();
  value.data.pauses = [{ id: 'task-2', title: '停着的任务', pause_note: '等你定范围' },
    { id: 'task-3', title: '解开的任务', unpause_words: '解除吧' }];
  const f = fixture('');
  await f.answer(0, value);
  await f.answer(1, boardParts());
  for (const part of ['停着的任务', '暂停中', '等你定范围', '解开的任务', '解除暂停时你的原话：“解除吧”']) {
    assert.ok(f.text().includes(part), part);
  }
  assert.doesNotMatch(f.text(), /通用任务一/);
});
