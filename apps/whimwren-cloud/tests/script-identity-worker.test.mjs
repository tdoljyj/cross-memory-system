import assert from 'node:assert/strict';
import { webcrypto, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build, stop } from 'esbuild';
import { loadContinuityWorker } from './worker-continuity-loader.mjs';

// 脚本身份门的 HTTP 外壳（任务 7a226a65，PLAN-7a226a65-auto-credential-20261211 §4 块 B，§5 W1–W6）：
// 请求体由脚本的 P-256 私钥签名；验签不过、时间偏差超过 300 秒、指纹未登记，都不调 rpc。
// 数据库一侧在 script-identity-db.test.mjs。
const cloud = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = await build({ stdin: { contents: "export * from './worker/script-identity-v1.ts';", resolveDir: cloud, loader: 'ts' },
  bundle: true, platform: 'neutral', format: 'esm', write: false, logLevel: 'silent' });
stop();
const m = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const env = { SUPABASE_URL: 'https://db.example.test', SUPABASE_PUBLISHABLE_KEY: 'pk', WHIMWREN_DB_GATEWAY_TOKEN: 'gw' };
const NOW = 1800000000000;
const ANCHOR = '11111111-2222-4333-8444-555555555555';
const canon = (v) => v === null || typeof v !== 'object' ? JSON.stringify(v)
  : Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
    : '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const other = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const exported = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
const jwk = { kty: exported.kty, crv: exported.crv, x: exported.x, y: exported.y };
const thumbprint = createHash('sha256').update(canon(jwk)).digest('hex');
const input = { scope: 'global', claim_id: '22222222-2222-4222-8222-222222222222', fence: 1, lease_version: 3, progress_ref: 'p' };
async function signed(changes = {}, key = pair.privateKey) {
  const body = { v: 1, anchor_binding_id: ANCHOR, thumbprint, rpc: 'clued_work_renew_v1', input,
    issued_at: new Date(NOW).toISOString(), ...changes };
  const signature = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(canon(body), 'utf8'));
  return { ...body, signature: Buffer.from(signature).toString('base64url') };
}
function world({ trust = { script_identity: 'ok', public_jwk: jwk }, trustStatus = 200,
  reply = { script_identity: 'ok', result: { status: 'committed', claim: { claim_id: input.claim_id } }, anchor_binding_id: ANCHOR },
  replyStatus = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const rpc = /\/rest\/v1\/rpc\/([a-z0-9_]+)$/.exec(url)?.[1];
    calls.push({ rpc, authorization: init.headers.authorization, apikey: init.headers.apikey, body: JSON.parse(init.body) });
    return rpc === 'whimwren_script_identity_trust_v1' ? Response.json(trust, { status: trustStatus }) : Response.json(reply, { status: replyStatus });
  };
  return { calls, rpcs: () => calls.map(c => c.rpc), fetchImpl };
}
async function call(w, body, { method = 'POST', environment = env } = {}) {
  const response = await m.handleScriptIdentityV1(new Request('https://clued.test' + m.SCRIPT_IDENTITY_PATH, { method,
    headers: { 'content-type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body) : undefined }),
  environment, { fetchImpl: w.fetchImpl, now: () => NOW });
  return { status: response.status, door: response.headers.get('x-clued-script-identity'),
    store: response.headers.get('cache-control'), body: await response.json() };
}

test('B8-C 双认：脚本身份门的回执头新旧两个名字都发且值相同；导出名仍以旧名为准、新名另给', async () => {
  assert.equal(m.SCRIPT_IDENTITY_DOOR_HEADER, 'x-clued-script-identity');
  assert.equal(m.SCRIPT_IDENTITY_DOOR_HEADER_CURRENT, 'x-whimwren-script-identity');
  assert.deepEqual([...m.SCRIPT_IDENTITY_DOOR_HEADERS], ['x-whimwren-script-identity', 'x-clued-script-identity']);
  const send = async (body, w) => m.handleScriptIdentityV1(new Request('https://clued.test' + m.SCRIPT_IDENTITY_PATH, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), env, { fetchImpl: w.fetchImpl, now: () => NOW });
  const body = await signed();
  // 三个出口：成功答复、拒绝答复、内层报错原样透传。
  for (const [label, response] of [
    ['成功', await send(body, world())],
    ['拒绝', await send({ ...body, v: 2 }, world())],
    ['内层报错透传', await send(body, world({ reply: { code: 'P0001', message: 'work_claim_fence_stale' }, replyStatus: 400 }))],
  ]) {
    assert.equal(response.headers.get('x-clued-script-identity'), '1', label + '：旧名回执头');
    assert.equal(response.headers.get('x-whimwren-script-identity'), '1', label + '：新名回执头');
    assert.equal(response.headers.get('x-whimwren-script-identity'), response.headers.get('x-clued-script-identity'), label + '：两个头值相同');
  }
});

test('路由：/script-identity/v1 归脚本身份门，continuity 把它交给这个门', async () => {
  assert.equal(m.SCRIPT_IDENTITY_PATH, '/script-identity/v1');
  assert.equal(m.isScriptIdentityPath('/script-identity/v1'), true);
  assert.equal(m.isScriptIdentityPath('/script-identity/v1/x'), false);
  const continuity = await readFile(path.join(cloud, 'worker/continuity.ts'), 'utf8');
  assert.ok(continuity.includes('  if (isScriptIdentityPath(pathname)) return handleScriptIdentityV1(request, env);\n'));
});

test('W1 签名合法：先取公钥、再转发，原样返回结果', async () => {
  const w = world(), body = await signed();
  const r = await call(w, body);
  assert.deepEqual([r.status, r.door, r.store], [200, '1', 'no-store']);
  assert.deepEqual(r.body, { status: 'committed', claim: { claim_id: input.claim_id } });
  assert.deepEqual(w.rpcs(), ['whimwren_script_identity_trust_v1', 'whimwren_script_identity_rpc_v1']);
  assert.deepEqual(w.calls[0].body, { p_anchor: ANCHOR, p_thumbprint: thumbprint });
  assert.deepEqual(w.calls[1].body, { p_anchor: ANCHOR, p_thumbprint: thumbprint, p_rpc: 'clued_work_renew_v1', p_input: input });
  for (const c of w.calls) assert.deepEqual([c.authorization, c.apikey], ['Bearer gw', 'pk']);
  // 库拒绝（原因一次列全）：403 原样带回信封。
  const refused = { script_identity: 'refused', error_code: 'SCRIPT_IDENTITY_REFUSED', reasons: ['rpc_not_listed', 'scope_not_registered'] };
  const r2 = await call(world({ reply: refused }), await signed());
  assert.deepEqual([r2.status, r2.body], [403, refused]);
  // 内层 RPC 报错（非 200）原样透传。
  const r3 = await call(world({ reply: { code: 'P0001', message: 'work_claim_fence_stale' }, replyStatus: 400 }), await signed());
  assert.deepEqual([r3.status, r3.body.message], [400, 'work_claim_fence_stale']);
});

test('W2 改动 input 任一字段、换钥签名、换 rpc：验签失败 401，不调 rpc', async () => {
  const body = await signed();
  for (const tampered of [{ ...body, input: { ...input, fence: 2 } }, { ...body, input: { ...input, extra: 'x' } },
    { ...body, rpc: 'clued_work_release_v1' }, await signed({}, other.privateKey), { ...body, signature: 'A'.repeat(86) }]) {
    const w = world();
    const r = await call(w, tampered);
    assert.deepEqual([r.status, r.body.error_code, r.door], [401, 'SCRIPT_IDENTITY_SIGNATURE', '1'], JSON.stringify(tampered));
    assert.deepEqual(w.rpcs(), ['whimwren_script_identity_trust_v1']);
  }
});

test('W3 issued_at 偏差超过 300 秒即拒，不打数据库；300 秒以内放行', async () => {
  for (const ms of [301000, -301000]) {
    const w = world();
    const r = await call(w, await signed({ issued_at: new Date(NOW + ms).toISOString() }));
    assert.deepEqual([r.status, r.body.error_code], [400, 'SCRIPT_IDENTITY_TIME']);
    assert.deepEqual(w.calls, []);
  }
  const w = world();
  assert.equal((await call(w, await signed({ issued_at: new Date(NOW - 299000).toISOString() }))).status, 200);
});

test('W4 指纹未登记：只调信任查询，不调 rpc，403 带 SCRIPT_IDENTITY_NOT_REGISTERED', async () => {
  const refused = { script_identity: 'refused', error_code: 'SCRIPT_IDENTITY_NOT_REGISTERED', reasons: ['key_not_registered'] };
  const w = world({ trust: refused });
  const r = await call(w, await signed());
  assert.deepEqual([r.status, r.body], [403, refused]);
  assert.deepEqual(w.rpcs(), ['whimwren_script_identity_trust_v1']);
});

test('W5 函数未装：404 SCRIPT_IDENTITY_NOT_INSTALLED；形状、方法、网关令牌也各有其码', async () => {
  const notInstalled = { code: 'PGRST202', message: 'Could not find the function' };
  const w = world({ trust: notInstalled, trustStatus: 404 });
  const r = await call(w, await signed());
  assert.deepEqual([r.status, r.body.error_code], [404, 'SCRIPT_IDENTITY_NOT_INSTALLED']);
  const w2 = world({ reply: notInstalled, replyStatus: 404 });
  assert.deepEqual([(await call(w2, await signed())).body.error_code], ['SCRIPT_IDENTITY_NOT_INSTALLED']);
  const body = await signed();
  for (const bad of [{ ...body, v: 2 }, { ...body, extra: 1 }, { ...body, thumbprint: 'X'.repeat(64) },
    { ...body, anchor_binding_id: 'nope' }, { ...body, input: [] }, { ...body, issued_at: 'yesterday' }, (({ signature, ...rest }) => rest)(body)]) {
    const w3 = world();
    const res = await call(w3, bad);
    assert.deepEqual([res.status, res.body.error_code], [400, 'SCRIPT_IDENTITY_REQUEST'], JSON.stringify(bad));
    assert.deepEqual(w3.calls, []);
  }
  assert.deepEqual([(await call(world(), null, { method: 'GET' })).status], [405]);
  const noGateway = { SUPABASE_URL: env.SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY: 'pk' };
  const w4 = world();
  assert.deepEqual([(await call(w4, body, { environment: noGateway })).body.error_code, w4.calls.length], ['SCRIPT_IDENTITY_UNAVAILABLE', 0]);
});

// W6：MCP 登记工具。
const assets = { WHIMWREN_DB_GATEWAY_TOKEN: 'test-worker-gateway', ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) } };
const enabled = { ...assets, PROJECT_VIEWS_V2: 'true', WHIMWREN_WORK_CLAIMS_V1: 'true' };
const disabled = { ...assets, PROJECT_VIEWS_V2: 'true' };
const ctx = { waitUntil() {}, passThroughOnException() {} };
const bindingToken = `clued_bnd_${'w'.repeat(43)}`;
const rpcRequest = (token, method, params) => new Request('https://clued.test/mcp', { method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }) });

test('W6 clued_script_identity_register：schema 拒收带 d 的 JWK，并映射到 whimwren_script_identity_register_v1', async () => {
  const worker = await loadContinuityWorker();
  const on = (await (await worker.fetch(rpcRequest(bindingToken, 'tools/list'), enabled, ctx)).json()).result.tools;
  const off = (await (await worker.fetch(rpcRequest(bindingToken, 'tools/list'), disabled, ctx)).json()).result.tools;
  const tool = on.find(t => t.name === 'whimwren_script_identity_register');
  assert.ok(tool, 'advertised with work claims on');
  assert.ok(!off.some(t => t.name === 'whimwren_script_identity_register'), 'hidden with work claims off');
  assert.deepEqual(tool._meta['clued/requiredScopes'], ['context:write']);
  assert.deepEqual([tool.annotations.readOnlyHint, tool.annotations.destructiveHint, tool.annotations.idempotentHint], [false, false, true]);
  const Ajv = createRequire(import.meta.url)('ajv');
  const validate = new Ajv({ allErrors: true }).compile(tool.inputSchema);
  const args = { public_jwk: jwk, scopes: ['global'] };
  assert.equal(validate(args), true, JSON.stringify(validate.errors));
  const priv = await webcrypto.subtle.exportKey('jwk', pair.privateKey);
  for (const bad of [{ ...args, public_jwk: { ...jwk, d: priv.d } }, { ...args, public_jwk: { ...jwk, crv: 'P-384' } },
    { ...args, public_jwk: { ...jwk, x: jwk.x.slice(1) } }, { ...args, scopes: [] }, { ...args, scopes: ['project:x'] },
    { ...args, extra: 1 }, { public_jwk: jwk }])
    assert.equal(validate(bad), false, JSON.stringify(bad));
  const previous = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    calls.push({ rpc: /\/rpc\/([^/?]+)$/.exec(String(url))?.[1], body });
    return Response.json({ status: 'registered', anchor_binding_id: ANCHOR, thumbprint, scopes: ['global'] });
  };
  try {
    const result = (await (await worker.fetch(rpcRequest(bindingToken, 'tools/call',
      { name: 'whimwren_script_identity_register', arguments: args }), enabled, ctx)).json()).result;
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal(result.structuredContent.status, 'registered');
    const hit = calls.find(c => c.rpc === 'whimwren_script_identity_register_v1');
    assert.ok(hit, JSON.stringify(calls.map(c => c.rpc)));
    assert.deepEqual(hit.body.p_input, args);
    assert.match(hit.body.p_token_hash, /^[0-9a-f]{64}$/);
    const oauth = (await (await worker.fetch(rpcRequest('account-or-legacy-oauth-token', 'tools/call',
      { name: 'whimwren_script_identity_register', arguments: args }), enabled, ctx)).json()).result;
    assert.equal(oauth.isError, false, JSON.stringify(oauth));
    assert.deepEqual([calls.at(-1).rpc, calls.at(-1).body.p_tool], ['whimwren_oauth_call', 'clued_script_identity_register']);
    const before = calls.length;
    const hidden = await worker.fetch(rpcRequest(bindingToken, 'tools/call',
      { name: 'whimwren_script_identity_register', arguments: args }), disabled, ctx);
    const text = await hidden.text();
    assert.ok(hidden.status === 404 || /disabled/.test(text), text);
    assert.equal(calls.length, before, 'work claims off: nothing reaches the database');
  } finally { globalThis.fetch = previous; }
});
