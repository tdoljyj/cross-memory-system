import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build, stop } from 'esbuild';

// The hosted CI identity door's HTTP envelope: the GitHub OIDC token is verified here, and nothing reaches the
// database unless it verified. Database behaviour is in hosted-identity-db.test.mjs.
const cloud = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = await build({ stdin: { contents: "export * from './worker/ci-hosted-identity-v1.ts';", resolveDir: cloud, loader: 'ts' },
  bundle: true, platform: 'neutral', format: 'esm', write: false, logLevel: 'silent' });
stop();
const m = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
// 489152fa B8-C: p6.ts reads the version-affinity session header; bundled here because p6-shadow-canary.test.mjs
// is outside this task's editable files.
const p6Bundle = await build({ stdin: { contents: "export * from './worker/p6.ts';", resolveDir: cloud, loader: 'ts' },
  bundle: true, platform: 'neutral', format: 'esm', write: false, logLevel: 'silent' });
stop();
const p6 = await import('data:text/javascript;base64,' + Buffer.from(p6Bundle.outputFiles[0].text).toString('base64'));
const contract = JSON.parse(await readFile(path.join(cloud, 'worker/ci-hosted-identity.contract.json'), 'utf8'));
const env = { SUPABASE_URL: 'https://db.example.test', SUPABASE_PUBLISHABLE_KEY: 'pk', WHIMWREN_DB_GATEWAY_TOKEN: 'gw' };
const NOW = 1800000000000;
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const generate = () => webcrypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const pair = await generate(), stranger = await generate();
const jwk = { ...(await webcrypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k1', use: 'sig' };
const passedOn = { repository_id: '12345', repository: 'o/r', environment: contract.environment,
  job_workflow_ref: 'o/r/.github/workflows/whimwren-train-hosted.yml@refs/heads/main' };
const claimsOf = (changes = {}) => ({ iss: contract.issuer, aud: contract.audience, exp: NOW / 1000 + 300, nbf: NOW / 1000 - 60,
  sub: 'not passed on', ...passedOn, ...changes });
async function token(claims = claimsOf(), { kid = 'k1', key = pair.privateKey, alg = 'RS256' } = {}) {
  const signed = b64({ alg, typ: 'JWT', kid }) + '.' + b64(claims);
  return signed + '.' + Buffer.from(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', key, Buffer.from(signed))).toString('base64url');
}
function world(reply = { hosted_identity: 'ok', result: { status: 'ok', node_id: 'n' } }, status = 200) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    if (url === contract.jwks_uri) { calls.push('jwks'); return Response.json({ keys: [jwk] }); }
    calls.push({ url, authorization: init.headers.authorization, apikey: init.headers.apikey, body: JSON.parse(init.body) });
    return Response.json(reply, { status });
  };
  return { calls, db: () => calls.filter(each => each !== 'jwks'), fetchImpl };
}
const input = { action: 'hosted_train_command', command: { action: 'role_probe' } };
async function call(w, bearer, { rpc = 'whimwren_work_verify_v1', method = 'POST' } = {}) {
  const response = await m.handleCiHostedRpcV1(new Request(contract.endpoint + '/' + rpc, { method,
    headers: bearer ? { authorization: 'Bearer ' + bearer } : {}, body: method === 'POST' ? JSON.stringify({ p_input: input }) : undefined }),
    env, { fetchImpl: w.fetchImpl, now: () => NOW });
  return { status: response.status, door: response.headers.get('x-clued-hosted-identity'), body: await response.json() };
}

test('B8-C 双认：回执头新旧两个名字都发且值相同；导出名仍以旧名为准、新名另给', async () => {
  // 489152fa B8-C: 旧名照发（读侧 scripts/ci/whimwren-work-admission.mjs 仍按旧名读），新名同时发。
  assert.equal(m.CI_HOSTED_DOOR_HEADER, 'x-clued-hosted-identity');
  assert.equal(m.CI_HOSTED_DOOR_HEADER_CURRENT, 'x-whimwren-hosted-identity');
  assert.deepEqual([...m.CI_HOSTED_DOOR_HEADERS], ['x-whimwren-hosted-identity', 'x-clued-hosted-identity']);
  // 契约 json 的两个字段与代码常量一致（door_header 保持旧名）。
  assert.equal(m.CI_HOSTED_DOOR_HEADER, contract.door_header);
  assert.equal(m.CI_HOSTED_DOOR_HEADER_CURRENT, contract.door_header_current);
  const post = (reply, status, headers) => m.handleCiHostedRpcV1(new Request(contract.endpoint + '/whimwren_work_verify_v1', { method: 'POST',
    headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ p_input: input }) }), env,
  { fetchImpl: world(reply, status).fetchImpl, now: () => NOW });
  const good = await token();
  m.resetCiHostedKeys();
  // 三个出口：成功答复、拒绝答复、内层报错原样透传。
  for (const [label, response] of [
    ['成功', await post({ hosted_identity: 'ok', result: { status: 'ok' } }, 200, { authorization: 'Bearer ' + good })],
    ['拒绝', await post({ hosted_identity: 'ok', result: null }, 200, {})],
    ['内层报错透传', await post({ code: 'P0001', message: 'binding_not_found' }, 400, { authorization: 'Bearer ' + good })],
  ]) {
    assert.equal(response.headers.get('x-clued-hosted-identity'), '1', label + '：旧名回执头');
    assert.equal(response.headers.get('x-whimwren-hosted-identity'), '1', label + '：新名回执头');
    assert.equal(response.headers.get('x-whimwren-hosted-identity'), response.headers.get('x-clued-hosted-identity'), label + '：两个头值相同');
  }
});

test('B8-C 双认：会话 id 头只带新名与只带旧名结果相同；两个都带且值不同视同无效头，不静默取一个', () => {
  const affinity = headers => p6.resolveVersionAffinity(new Request('https://whimwren.test/healthz', { headers }));
  const key = 'session-key-0123456789', other = 'session-key-9876543210';
  assert.equal(affinity({ 'x-clued-session-id': key }).source, 'session_header');
  assert.deepEqual(affinity({ 'x-whimwren-session-id': key }), affinity({ 'x-clued-session-id': key }), '只带新名与只带旧名结果相同');
  assert.deepEqual(affinity({ 'x-whimwren-session-id': key, 'x-clued-session-id': key }), affinity({ 'x-clued-session-id': key }), '两个都带且值相同：仍是会话头');
  // 两个都带且值不同：与该处现有“头不合法”（会话头不安全/缺失）相同，不采用，回落到新生成的 cookie 亲和键。
  for (const headers of [{ 'x-whimwren-session-id': key, 'x-clued-session-id': other },
    { 'x-whimwren-session-id': other, 'x-clued-session-id': key }]) {
    const conflict = affinity(headers);
    assert.equal(conflict.source, 'generated_cookie', JSON.stringify(headers));
    assert.equal(conflict.set_cookie, true, JSON.stringify(headers));
  }
});

test('路由：契约里的入口前缀归托管身份门，continuity 把它交给这个门', async () => {
  assert.equal(m.isCiHostedRpcPath('/v1/ci/hosted/rpc/whimwren_work_verify_v1'), true);
  assert.equal(m.isCiHostedRpcPath('/v1/ci/node'), false);
  assert.deepEqual(contract.rpcs, [...contract.rpcs].sort());
  assert.ok(contract.rpcs.includes('whimwren_work_verify_v1'));
  // 契约的 environment 只给测试用（门不看它，环境由数据库判）：作业在 whimwren-admission 里跑（20261225005000）。
  assert.equal(contract.environment, 'whimwren-admission');
  const continuity = await readFile(path.join(cloud, 'worker/continuity.ts'), 'utf8');
  assert.ok(continuity.includes('  if (isCiHostedRpcPath(pathname)) return handleCiHostedRpcV1(request, env);\n'));
});

test('伪造签名、受众不对、已过期、未知 kid、算法不对、不带令牌：都 401，且不打数据库', async () => {
  const cases = {
    '伪造签名': await token(claimsOf(), { key: stranger.privateKey }),
    '受众不对': await token(claimsOf({ aud: 'someone-else' })),
    '已过期': await token(claimsOf({ exp: NOW / 1000 - 1 })),
    '尚未生效': await token(claimsOf({ nbf: NOW / 1000 + 60 })),
    '签发方不对': await token(claimsOf({ iss: 'https://example.test' })),
    '未知 kid': await token(claimsOf(), { kid: 'k2' }),
    '算法不对': await token(claimsOf(), { alg: 'none' }),
    '不带令牌': null,
  };
  for (const [name, bearer] of Object.entries(cases)) {
    m.resetCiHostedKeys();
    const w = world();
    const reply = await call(w, bearer);
    assert.deepEqual([reply.status, reply.door, reply.body], [401, '1', { error_code: 'HOSTED_IDENTITY_TOKEN' }], name);
    assert.equal(w.db().length, 0, name);
  }
});

test('合法令牌：恰打一次数据库，只带验过的固定声明，原样返回内层答复；公钥只取一次', async () => {
  m.resetCiHostedKeys();
  const w = world();
  const reply = await call(w, await token());
  assert.deepEqual([reply.status, reply.door, reply.body], [200, '1', { status: 'ok', node_id: 'n' }]);
  assert.deepEqual(w.db(), [{ url: 'https://db.example.test/rest/v1/rpc/whimwren_ci_hosted_rpc_v1', authorization: 'Bearer gw', apikey: 'pk',
    body: { p_claims: passedOn, p_rpc: 'whimwren_work_verify_v1', p_input: input } }]);
  await call(w, await token());
  assert.equal(w.calls.filter(each => each === 'jwks').length, 1);
});

test('数据库的拒绝与报错：身份被拒答 403 带原因；内层报错原样透传；函数未安装答 404 的未执行；清单外的 RPC 不出门', async () => {
  m.resetCiHostedKeys();
  const refused = { hosted_identity: 'refused', error_code: 'HOSTED_IDENTITY_UNREGISTERED', status: 'hosted_identity_unregistered',
    missing: [], confirm_path: '/confirm/x' };
  const a = await call(world(refused), await token());
  assert.deepEqual([a.status, a.door, a.body], [403, '1', refused]);
  const b = await call(world({ code: 'P0001', message: 'binding_not_found' }, 400), await token());
  assert.deepEqual([b.status, b.door, b.body], [400, '1', { code: 'P0001', message: 'binding_not_found' }]);
  const c = await call(world({ code: 'PGRST202', message: 'no function' }, 404), await token());
  assert.deepEqual([c.status, c.body], [404, { error_code: 'HOSTED_IDENTITY_NOT_INSTALLED' }]);
  const w = world();
  const e = await call(w, await token(), { rpc: 'clued_record_mutate' });
  assert.deepEqual([e.status, e.body, w.calls.length], [404, { error_code: 'HOSTED_IDENTITY_RPC' }, 0]);
  const f = await call(w, await token(), { method: 'GET' });
  assert.deepEqual([f.status, f.body, w.calls.length], [405, { error_code: 'HOSTED_IDENTITY_METHOD' }, 0]);
});
