// The merge control on the actual /projects page (Task b6882898) with controlled auth, RPC and fetch.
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
const id = n => `0000000${n}-0000-4000-8000-000000000000`;
const [TARGET, A, B, C] = [id(1), id(2), id(3), id(4)];
const entry = (projectId, name, version, extra = {}) => ({ id: projectId, name, version, aliases: [], progress_status: 'active', ...extra });
const listed = () => [entry(TARGET, 'clued', 4), entry(A, 'Alpha', 1), entry(B, 'Beta', 2), entry(C, 'Gamma', 3)];
const overview = projects => projects.map(project => ({ id: project.id, name: project.name, progress_status: project.progress_status,
  listing: 'normal', updated_at: '2026-12-22T19:15:10Z', counts: { in_progress: 0, blocked: 0, owner_waiting: 0 } }));
const committed = version => ({ status: 'committed', supplemental: { project: { version } } });

function fixture() {
  const instances = new Map(), effects = [], calls = [], requests = [];
  let current, authCallback, root, uuids = 0, seen = new Set();
  const slot = () => { const i = current.cursor++; current.slots[i] ??= {}; return current.slots[i]; };
  const equal = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const React = {
    useState(initial) { const held = slot(); if (!('value' in held)) held.value = typeof initial === 'function' ? initial() : initial;
      return [held.value, value => { held.value = typeof value === 'function' ? value(held.value) : value; }]; },
    useRef(value) { const held = slot(); if (!('current' in held)) held.current = value; return held; },
    useEffect(callback, deps) { const held = slot();
      if (!equal(held.deps, deps)) { held.deps = deps; effects.push(() => { held.cleanup = callback(); }); } },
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
    Error, Date, Number, String, Array, JSON, Intl, Object, Boolean, Map, Set };
  function load(file) {
    const exports = {};
    vm.runInNewContext(compile(file), { ...context, exports, require(name) {
      if (name === 'react') return React;
      if (name === 'react/jsx-runtime') { const jsx = (type, props, key) => ({ type, props, key }); return { jsx, jsxs: jsx, Fragment: 'fragment' }; }
      if (name.endsWith('/supabase-browser')) return { supabase };
      if (name.endsWith('.css')) return {};
      if (name === 'next/link') return { __esModule: true, default: 'a' };
      if (name === './rename-project') return { __esModule: true, default: () => null };
      if (name === './merge-projects') return load('merge-projects.tsx');
      throw Error(name);
    } });
    return exports;
  }
  const page = load('page.tsx').default;
  function mount(type, props, where) {
    let instance = instances.get(where);
    if (!instance) instances.set(where, instance = { slots: [] });
    seen.add(where);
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
  function render() {
    seen = new Set();
    root = mount(page, {}, 'page');
    for (const [where, instance] of instances) {
      if (seen.has(where)) continue;
      for (const held of instance.slots) held.cleanup?.();
      instances.delete(where);
    }
    while (effects.length) effects.shift()();
  }
  function nodes(type, from = root) { const out = []; (function visit(n) { if (Array.isArray(n)) return n.forEach(visit);
    if (!n || typeof n !== 'object') return; if (n.type === type) out.push(n); visit(n.props?.children); })(from); return out; }
  function text(n = root) { if (Array.isArray(n)) return n.map(text).join(''); if (n == null || typeof n === 'boolean') return '';
    return typeof n === 'object' ? text(n.props?.children ?? null) : String(n); }
  async function settle() { for (let i = 0; i < 30; i++) await Promise.resolve(); render(); }
  function button(label) { const node = nodes('button').find(n => text(n) === label); assert.ok(node, `button ${label}`); return node; }
  const click = async label => { assert.ok(!button(label).props.disabled, `${label} disabled`); button(label).props.onClick(); await settle(); };
  const input = (kind, value) => { const node = nodes('input').find(n => n.props.type === kind && (value === undefined || n.props.value === value));
    assert.ok(node, `input ${kind} ${value}`); return node; };
  const change = (node, target) => { node.props.onChange({ target }); render(); };
  const signIn = user => { authCallback('SIGNED_IN', { user: { id: user }, access_token: 'fixture-token' }); render(); };

  // Page signed in and the merge panel opened; its list request is still waiting.
  async function open(projects = listed()) {
    render();
    signIn('owner');
    calls[0].resolve({ data: { status: 'ok', projects: overview(projects), unassigned_owner_requests: 0 }, error: null }); await settle();
    await click('合并项目');
  }
  // Merge panel open on the given list, target and sources chosen.
  async function choose({ projects = listed(), target = TARGET, sources = [A, B, C], name } = {}) {
    await open(projects);
    requests[0].reply({ status: 'ok', projects }); await settle();
    change(input('radio', target), {});
    for (const source of sources) change(input('checkbox', source), { checked: true });
    if (name !== undefined) change(input('text'), { value: name });
    await click('下一步');
  }
  const agree = () => change(nodes('input').find(n => n.props.type === 'checkbox'), { checked: true });
  async function begin(options) { await choose(options); agree(); await click(options?.name === undefined ? '合并' : '合并并改名'); }
  return { calls, requests, nodes, text, settle, button, click, signIn, open, choose, agree, begin, input, change };
}
const patches = f => f.requests.filter(request => request.method === 'PATCH');
const sent = request => plain(JSON.parse(request.body));
const answer = async (f, index, value, status) => { patches(f)[index].reply(value, status); await f.settle(); };

test('merges one source at a time against the returned target version and renames last', async () => {
  const f = fixture();
  await f.begin({ name: 'Whimwren' });
  assert.equal(f.requests[0].url, '/v1/projects?limit=200');
  assert.equal(f.requests[0].headers.authorization, 'Bearer fixture-token');
  for (const [index, source, version, targetVersion] of [[0, A, 1, 4], [1, B, 2, 7], [2, C, 3, 9]]) {
    assert.equal(patches(f).length, index + 1, 'strictly one request at a time');
    assert.equal(patches(f)[index].url, `/v1/projects/${source}`);
    assert.deepEqual(sent(patches(f)[index]), { operation: 'merge', project_schema_version: 2, base_version: version,
      idempotency_key: `fixture-key-${index + 1}`, target_project_id: TARGET, target_base_version: targetVersion,
      merge_reason: '在项目页合并' });
    // A replayed receipt carries the committed versions only.
    await answer(f, index, index === 1 ? { status: 'committed', replayed: true, committed_versions: { [B]: 3, [TARGET]: 9 } }
      : committed(index === 0 ? 7 : 12));
  }
  assert.equal(patches(f)[3].url, `/v1/projects/${TARGET}`);
  assert.deepEqual(sent(patches(f)[3]), { operation: 'update', project_schema_version: 2, base_version: 12,
    idempotency_key: 'fixture-key-4', mutation: { name: 'Whimwren' } });
  await answer(f, 3, committed(13));
  assert.match(f.text(), /合并完成，现在叫“Whimwren”/);
  assert.match(f.text(), /已合并 3／3/);
  assert.equal(f.calls.at(-1).name, 'whimwren_project_overview_v1');
  assert.equal(f.calls.length, 2);
});

test('the confirmation says it cannot be undone and needs the box ticked', async () => {
  const f = fixture();
  await f.choose({ name: 'Whimwren' });
  assert.match(f.text(), /将把下面 3 个项目并进“clued”，并改名为“Whimwren”/);
  assert.match(f.text(), /合并后不能撤销/);
  assert.equal(f.button('合并并改名').props.disabled, true);
  f.button('合并并改名').props.onClick(); await f.settle();
  assert.equal(patches(f).length, 0);
  f.agree();
  assert.equal(f.button('合并并改名').props.disabled, false);
});

test('a lost reply stops the run and continuing resends the identical request', async () => {
  const f = fixture();
  await f.begin({});
  await answer(f, 0, committed(5));
  patches(f)[1].reject(new Error('offline')); await f.settle();
  assert.equal(patches(f).length, 2);
  assert.match(f.text(), /结果还不确定/);
  await f.click('继续');
  assert.equal(patches(f)[2].url, patches(f)[1].url);
  assert.equal(patches(f)[2].body, patches(f)[1].body);
  await answer(f, 2, { error: 'unavailable' }, 503);
  await f.click('继续');
  assert.equal(patches(f)[3].body, patches(f)[1].body);
});

test('HTTP 200 with a rejected status is not success', async () => {
  const f = fixture();
  await f.begin({});
  await answer(f, 0, { status: 'rejected', error_code: 'project_has_active_ci' });
  assert.equal(patches(f).length, 1);
  assert.match(f.text(), /合并“Alpha”：项目下还有在用的 CI 节点/);
  assert.match(f.text(), /已合并 0／3/);
  assert.match(f.text(), /Alpha：失败/);
  assert.doesNotMatch(f.text(), /合并完成/);
});

test('a version conflict reloads and continues with new versions and a new key', async () => {
  const f = fixture();
  await f.begin({});
  await answer(f, 0, committed(5));
  await answer(f, 1, { status: 'rejected', error_code: 'project_version_conflict' });
  f.requests.at(-1).reply({ status: 'ok', projects: [entry(TARGET, 'clued', 8), entry(B, 'Beta', 6), entry(C, 'Gamma', 3)] });
  await f.settle();
  assert.match(f.text(), /项目刚被别处修改，已载入最新内容/);
  assert.equal(patches(f).length, 2);
  await f.click('继续');
  assert.equal(patches(f)[2].url, `/v1/projects/${B}`);
  const retried = sent(patches(f)[2]);
  assert.deepEqual([retried.base_version, retried.target_base_version], [6, 8]);
  assert.notEqual(retried.idempotency_key, sent(patches(f)[1]).idempotency_key);
  assert.equal(patches(f).filter(request => request.url.endsWith(A)).length, 1);
});

test('everything that would be refused is listed at once and nothing is sent', async () => {
  const f = fixture();
  await f.choose({ name: 'Whimwren', projects: [
    entry(TARGET, 'clued', 4, { progress_status: 'archived' }),
    entry(A, 'Alpha', 1),
    entry(B, 'Beta', 2, { progress_status: 'completed' }),
    entry(C, 'Gamma', 3, { progress_status: 'archived', aliases: Array.from({ length: 20 }, (_, i) => `old ${i}`) })] });
  assert.match(f.text(), /已完成或归档，不能改名/);
  assert.match(f.text(), /“Alpha”还没结束/);
  assert.match(f.text(), /“Beta”和“clued”一个已完成、一个已归档/);
  assert.match(f.text(), /超过上限 20 个/);
  assert.equal(f.nodes('button').some(node => f.text(node) === '合并并改名'), false);
  assert.equal(patches(f).length, 0);
});

// The server keeps both spellings of a pair such as "a b 1" and "ab1": aliases differ unless equal ignoring case.
const pairs = count => {
  const sources = Array.from({ length: count }, (_, i) =>
    entry(`source-${i}`, `a b ${i}`, 1, { aliases: [`ab${i}`, `AB${i} `] }));
  return { projects: [entry(TARGET, 'clued', 4), ...sources], sources: sources.map(source => source.id) };
};
const offers = (f, label) => f.nodes('button').some(node => f.text(node) === label);

test('spellings that differ only by spaces each count towards the alias limit', async () => {
  for (const [name, total] of [[undefined, 22], ['Whimwren', 23]]) {
    const f = fixture();
    await f.choose({ ...pairs(11), name });
    assert.match(f.text(), new RegExp(`合并后旧名会有 ${total} 个，超过上限 20 个`), String(name));
    assert.equal(offers(f, '合并') || offers(f, '合并并改名'), false);
    assert.equal(patches(f).length, 0);
  }
});

test('exactly 20 aliases are let through', async () => {
  // Without a rename; renaming to a name already among the aliases, which the old name then replaces; and a
  // rename that keeps the old name both as written and without its spaces.
  const spaced = pairs(9);
  spaced.projects[0] = entry(TARGET, 'The Clued', 4);
  for (const [options, label] of [[pairs(10), '合并'], [{ ...pairs(10), name: 'AB0' }, '合并并改名'],
    [{ ...spaced, name: 'Whimwren' }, '合并并改名']]) {
    const f = fixture();
    await f.choose(options);
    assert.doesNotMatch(f.text(), /超过上限/);
    assert.equal(offers(f, label), true, label);
  }
  const over = pairs(9);
  over.projects[0] = entry(TARGET, 'The Clued', 4, { aliases: ['one more'] });
  const f = fixture();
  await f.choose({ ...over, name: 'Whimwren' });
  assert.match(f.text(), /合并后旧名会有 21 个/);
});

test('cancelling while the list is being read keeps the panel closed', async () => {
  for (const status of [200, 503]) {
    const f = fixture();
    await f.open();
    await f.click('取消');
    f.requests[0].reply({ status: 'ok', projects: listed() }, status); await f.settle();
    assert.equal(f.nodes('fieldset').length, 0);
    assert.equal(f.nodes('h2').some(node => f.text(node) === '合并项目'), false);
    assert.equal(offers(f, '合并项目'), true);
  }
});

test('a failed rename says the merge is done and can be continued', async () => {
  const f = fixture();
  await f.begin({ sources: [A], name: 'Whimwren' });
  await answer(f, 0, committed(5));
  await answer(f, 1, { status: 'rejected', error_code: `project_name_taken:${C}` });
  f.requests.at(-1).reply({ status: 'ok', projects: listed() }); await f.settle();
  assert.match(f.text(), /合并已完成，改名未成功/);
  assert.match(f.text(), /名称已被项目“Gamma”使用/);
  assert.match(f.text(), /已合并 1／1/);
  await f.click('继续');
  f.requests.at(-1).reply({ status: 'ok', projects: [entry(TARGET, 'clued', 6)] }); await f.settle();
  assert.equal(patches(f)[2].url, `/v1/projects/${TARGET}`);
  assert.equal(sent(patches(f)[2]).base_version, 6);
});

test('after the account changes no further request is sent', async () => {
  const f = fixture();
  await f.begin({});
  const count = f.requests.length;
  f.signIn('someone-else');
  await answer(f, 0, committed(5));
  assert.equal(f.requests.length, count);
  assert.doesNotMatch(f.text(), /已合并/);
});

test('one project offers no merge', async () => {
  const f = fixture();
  await assert.rejects(f.choose({ projects: [entry(TARGET, 'clued', 4)] }), /button 合并项目/);
});
