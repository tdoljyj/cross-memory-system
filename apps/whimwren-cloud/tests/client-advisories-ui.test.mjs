// Client advisories Owner page (batch 1), under controlled hooks/auth/RPC;
// no browser or live API calls.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';

const compile = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText;
const PAGE = compile('../app/client-advisories/page.tsx');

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
  const auth = { onAuthStateChange(cb) { authCallback = cb; return { data: { subscription: { unsubscribe() { authCallback = null; } } } }; } };
  const supabase = { auth, rpc(name, args) { let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    calls.push({ name, args, resolve, reject });
    return promise; } };
  const exports = {};
  vm.runInNewContext(PAGE, { exports, require(name) {
    if (name === 'react') return React;
    if (name === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: 'fragment' };
    if (name.endsWith('/supabase-browser')) return { supabase };
    if (name.endsWith('.css')) return {};
    if (name === 'next/link') return { __esModule: true, default: 'a' };
    throw Error(name);
  }, Error, Date, Number, String, Math, Array });
  function render() { cursor = 0; root = exports.default({}); while (effects.length) effects.shift()(); return root; }
  function nodes(type, from = root) { const out = []; (function visit(n) { if (Array.isArray(n)) return n.forEach(visit);
    if (!n || typeof n !== 'object') return; if (n.type === type) out.push(n); visit(n.props?.children); })(from); return out; }
  function text(n = root) { if (Array.isArray(n)) return n.map(text).join(''); if (n == null || typeof n === 'boolean') return '';
    return typeof n === 'object' ? text(n.props?.children ?? null) : String(n); }
  async function settle() { for (let i = 0; i < 12; i++) await Promise.resolve(); render(); }
  function emit(e, s) { authCallback(e, s); render(); }
  function button(t) { const n = nodes('button').find(n => text(n) === t); assert.ok(n, t); return n; }
  render();
  return { calls, render, text, settle, emit, button };
}

const session = { user: { id: 'owner', email: 'owner@example.test' }, access_token: 'fixture' };
const LIST = { data: { status: 'ok', installations: [{
  binding_id: 'b1', installation_id: 'install-1', host_kind: 'claude-code', source: 'observed',
  skill_summary: [{ id: 'whimwren', version: '1.0.37', origin: 'standalone' }],
  vendor: 'synthetic', agent_name: 'DESK Claude', first_seen_at: '2027-01-01T00:00:00Z',
  last_seen_at: '2027-01-01T01:00:00Z', last_report_at: '2027-01-01T01:00:00Z', expired: false,
  advisories: [{
    id: 'skill_update:standalone:abc', row_id: 'row-1', installation_id: 'install-1',
    kind: 'skill_update', classification: 'standalone', severity: 'normal', action: 'update_skill',
    owner_message: 'Whimwren Skill 有新版 1.0.39，这台装的是 1.0.37。',
    source: 'observed', state: 'active', owner_state: 'none', notify: true,
    first_seen_at: '2027-01-01T00:00:00Z', last_seen_at: '2027-01-01T01:00:00Z',
  }],
}] }, error: null };

test('page lists installations and advisories, and confirm goes through the owner RPC', async () => {
  const f = fixture();
  assert.match(f.text(), /正在确认登录状态|请先登录/);
  f.emit('INITIAL_SESSION', session);
  await f.settle();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].name, 'whimwren_client_advisories_owner_v1');
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls[0].args)), { p_input: { action: 'list' } });
  f.calls[0].resolve(LIST);
  await f.settle();
  assert.match(f.text(), /DESK Claude/);
  assert.match(f.text(), /有 1 条提醒待处理/);
  assert.match(f.text(), /Whimwren Skill 有新版 1\.0\.39/);
  assert.match(f.text(), /whimwren 1\.0\.37/);

  f.button('知道了，7 天后再说').props.onClick();
  await f.settle();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls[1].args)),
    { p_input: { action: 'confirm', row_id: 'row-1' } });
  const confirmed = JSON.parse(JSON.stringify(LIST));
  confirmed.data.installations[0].advisories[0].owner_state = 'acknowledged';
  confirmed.data.installations[0].advisories[0].notify = false;
  f.calls[1].resolve(confirmed);
  await f.settle();
  assert.match(f.text(), /已确认，7 天内不再提醒/);
  assert.match(f.text(), /没有待处理的提醒/);
  // Suppression can be undone from the same page.
  assert.ok(f.button('撤销标记'));
});

test('page says so when nothing has reported yet, and surfaces RPC failure', async () => {
  const f = fixture();
  f.emit('INITIAL_SESSION', session);
  await f.settle();
  f.calls[0].resolve({ data: { status: 'ok', installations: [] }, error: null });
  await f.settle();
  assert.match(f.text(), /还没有设备上报过客户端状态/);

  const g = fixture();
  g.emit('INITIAL_SESSION', session);
  await g.settle();
  g.calls[0].resolve({ data: null, error: { message: 'direct_human_session_required' } });
  await g.settle();
  assert.match(g.text(), /请求被拒绝/);
});
