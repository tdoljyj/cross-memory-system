// 一次性 runner 第 1 步：签发 Worker（任务 cbe653ca，PLAN-cbe653ca-jit-runner-20261211 第 2.1 节、第 3 节第 1 行）。
// GitHub REST 全部用桩；时钟是常量。签名合同与节点续期合同相同：节点 P-256 身份钥匙对“请求去掉 signature 后的规范 JSON”签名，
// 指纹是公钥 JWK 规范 JSON 的 SHA-256，时间窗 ±5 分钟。用例①还拿续期合同里的固定签名向量核一遍，证明两边是同一套验签。
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cloudAppPath } from '../cloud-app.mjs'; // Whimwren 改名 B5-T1 过渡

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..');
// 模块在用例里加载：修前它不存在，各条用例各自红。
const worker = () => import('./worker.ts');

const NOW = Date.parse('2026-12-11T04:00:00.000Z');
const REAL = JSON.parse(readFileSync(path.join(ROOT, 'scripts/ci/self-hosted/node-profiles.json'), 'utf8'));
const RENEW = JSON.parse(readFileSync(cloudAppPath(ROOT, 'worker/ci-connection-renew.contract.json'), 'utf8'));
const [OWNER, REPO] = REAL.repository.split('/');
const API = 'https://api.github.com';
const APP_ID = '123456';
const INSTALLATION = 4242;

const canonical = (value) => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
  : JSON.stringify(value);
const b64url = (buf) => Buffer.from(buf).toString('base64url');

function nodeKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { kty, crv, x, y } = publicKey.export({ format: 'jwk' });
  const jwk = { kty, crv, x, y };
  return { privateKey, jwk, fingerprint: createHash('sha256').update(canonical(jwk)).digest('hex') };
}
const KEY = nodeKey();
const OTHER = nodeKey();
// GitHub 下发的 App 私钥是 PKCS#1（BEGIN RSA PRIVATE KEY），Worker 要原样能用。
const APP = generateKeyPairSync('rsa', { modulusLength: 2048 });
const APP_PEM = APP.privateKey.export({ format: 'pem', type: 'pkcs1' });

// 槽表取真实登记，只把指定槽打开、把节点指纹钉成测试钥匙的。
function profiles({ enable = [], fingerprint = KEY.fingerprint } = {}) {
  const copy = structuredClone(REAL);
  for (const host of copy.hosts) {
    host.identity_fingerprint = fingerprint;
    for (const r of [host.windows_runner, host.linux_runner, ...(host.additional_linux_runners ?? [])]) {
      if (r) r.jit_enabled = enable.includes(r.name);
    }
  }
  return copy;
}
const active = REAL.hosts.flatMap((h) => [h.windows_runner, h.linux_runner, ...(h.additional_linux_runners ?? [])]
  .filter((r) => r && (r.state ?? h.state) !== 'retired').map((r) => ({ host: h, runner: r })));
const LINUX = active.find(({ runner }) => runner.route_label && runner.profile.startsWith('linux')).runner.name;

function request(slot, { key = KEY, issuedAt = NOW, extra = {}, fingerprint } = {}) {
  const unsigned = { contract: 'whimwren.ci-runner-jit/1', slot, identity_fingerprint: fingerprint ?? key.fingerprint,
    identity_public_jwk: key.jwk, issued_at: new Date(issuedAt).toISOString(), ...extra };
  const signature = b64url(sign('sha256', Buffer.from(canonical(unsigned)), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }));
  return new Request('https://jit.example/v1/runner/jit', { method: 'POST', body: JSON.stringify({ ...unsigned, signature }),
    headers: { 'content-type': 'application/json' } });
}

// GitHub REST 桩：按调用记账，runners 为当前注册。
function github(runners = []) {
  const calls = [];
  let nextId = 900;
  const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : undefined;
    const headers = new Headers(init.headers);
    calls.push({ method, path: url.pathname, search: url.search, body, auth: headers.get('authorization') });
    const repoBase = `/repos/${OWNER}/${REPO}`;
    if (method === 'GET' && url.pathname === `${repoBase}/installation`) return reply(200, { id: INSTALLATION });
    if (method === 'POST' && url.pathname === `/app/installations/${INSTALLATION}/access_tokens`) return reply(201, { token: 'ghs_stub', permissions: body.permissions });
    if (method === 'GET' && url.pathname === `${repoBase}/actions/runners`) {
      const page = Number(url.searchParams.get('page') ?? 1), per = Number(url.searchParams.get('per_page') ?? 30);
      return reply(200, { total_count: runners.length, runners: runners.slice((page - 1) * per, page * per) });
    }
    const del = url.pathname.match(new RegExp(`^${repoBase}/actions/runners/(\\d+)$`));
    if (method === 'DELETE' && del) { runners = runners.filter((r) => r.id !== Number(del[1])); return reply(204); }
    if (method === 'POST' && url.pathname === `${repoBase}/actions/runners/generate-jitconfig`) {
      const id = nextId++;
      runners = [...runners, { id, name: body.name, status: 'offline', busy: false, ephemeral: true, labels: body.labels.map((name) => ({ name })) }];
      return reply(201, { runner: { id, name: body.name }, encoded_jit_config: 'ZW5jb2RlZA==' });
    }
    return reply(404, { message: 'stub: no route' });
  };
  return { fetch, calls, generated: () => calls.filter((c) => c.path.endsWith('/generate-jitconfig')) };
}

async function call(req, { table = profiles(), gh = github() } = {}) {
  const { handle, slotTable } = await worker();
  const res = await handle(req, { fetch: gh.fetch, now: () => NOW, appId: APP_ID, privateKey: APP_PEM, table: slotTable(table) });
  return { status: res.status, body: await res.json(), gh };
}

test('①不是钉给该槽的钥匙签名 → 403，generate-jitconfig 调用 0；验签与续期合同是同一套（固定向量）', async () => {
  const { verifyIdentitySignature } = await worker();
  const vector = RENEW.yield_signature_vector;
  const { signature, ...unsigned } = vector.request;
  assert.equal(canonical(unsigned), vector.canonical_utf8);
  assert.equal(await verifyIdentitySignature(vector.public_jwk, unsigned.identity_fingerprint, signature, new TextEncoder().encode(vector.canonical_utf8)), true);
  assert.equal(await verifyIdentitySignature(vector.public_jwk, unsigned.identity_fingerprint, signature, new TextEncoder().encode(vector.canonical_utf8 + ' ')), false);

  const table = profiles({ enable: [LINUX] });
  // 别的钥匙、自报别的指纹：指纹不符。
  let r = await call(request(LINUX, { key: OTHER }), { table });
  assert.equal(r.status, 403);
  assert.ok(r.body.codes.includes('IDENTITY_MISMATCH'), JSON.stringify(r.body));
  assert.equal(r.gh.generated().length, 0);
  assert.equal(r.gh.calls.length, 0, 'a refused request reaches GitHub not at all');
  // 自报钉住的指纹，却用别的钥匙签：验签不过。
  r = await call(request(LINUX, { key: OTHER, fingerprint: KEY.fingerprint }), { table });
  assert.equal(r.status, 403);
  assert.ok(r.body.codes.includes('SIGNATURE_INVALID'), JSON.stringify(r.body));
  assert.equal(r.gh.generated().length, 0);
  // 判定一次报全：钥匙不对且超窗，两项都报。
  r = await call(request(LINUX, { key: OTHER, issuedAt: NOW - 301_000 }), { table });
  assert.equal(r.status, 403);
  assert.deepEqual([...r.body.codes].sort(), ['IDENTITY_MISMATCH', 'TIME_INVALID']);
});

test('②issued_at 超出 ±5 分钟 → 403；窗口边上照签', async () => {
  const table = profiles({ enable: [LINUX] });
  for (const skew of [-301_000, 301_000]) {
    const r = await call(request(LINUX, { issuedAt: NOW + skew }), { table });
    assert.equal(r.status, 403, String(skew));
    assert.deepEqual(r.body.codes, ['TIME_INVALID']);
    assert.equal(r.gh.generated().length, 0);
  }
  const r = await call(request(LINUX, { issuedAt: NOW - 300_000 }), { table });
  assert.equal(r.status, 201, JSON.stringify(r.body));
});

test('③同前缀有在线 runner → 409、调用 0；只有离线的 → 先删再签；别的槽与 -010 不算同前缀', async () => {
  const table = profiles({ enable: [LINUX] });
  const others = [
    { id: 1, name: `${LINUX}0-j1765000000`, status: 'online', busy: true, ephemeral: true },
    { id: 2, name: 'whimwren-ci-other-linux-99', status: 'online', busy: false, ephemeral: false },
  ];
  let r = await call(request(LINUX), { table, gh: github([...others, { id: 3, name: `${LINUX}-j1765000000`, status: 'online', busy: true, ephemeral: true }]) });
  assert.equal(r.status, 409);
  assert.deepEqual(r.body.codes, ['RUNNER_ONLINE']);
  assert.equal(r.gh.generated().length, 0);
  assert.equal(r.gh.calls.filter((c) => c.method === 'DELETE').length, 0);
  // 常驻旧注册本身在线：同样 409（一个槽最多一个活着的注册）。
  r = await call(request(LINUX), { table, gh: github([{ id: 4, name: LINUX, status: 'online', busy: false, ephemeral: false }]) });
  assert.equal(r.status, 409);
  assert.equal(r.gh.generated().length, 0);

  const gh = github([...others, { id: 5, name: `${LINUX}-j1765000000`, status: 'offline', busy: false, ephemeral: true },
    { id: 6, name: LINUX, status: 'offline', busy: false, ephemeral: false }]);
  r = await call(request(LINUX), { table, gh });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const deletes = gh.calls.filter((c) => c.method === 'DELETE').map((c) => c.path.split('/').pop());
  assert.deepEqual(deletes, ['5'], 'only the offline JIT leftover; the resident registration stays for rollback, other slots untouched');
  const order = gh.calls.map((c) => (c.method === 'DELETE' ? 'delete' : c.path.endsWith('/generate-jitconfig') ? 'generate' : null)).filter(Boolean);
  assert.deepEqual(order, ['delete', 'generate']);
  assert.equal(r.body.runner_id, 900);
  assert.equal(r.body.encoded_jit_config, 'ZW5jb2RlZA==');
});

test('④请求体带 labels 或 name → 发给 GitHub 的仍恰好是槽表里的值', async () => {
  for (const { runner, host } of active) {
    const table = profiles({ enable: [runner.name] });
    const gh = github();
    // 请求体里的 name、labels 等一律不认：照签，但发给 GitHub 的只取槽表。
    const r = await call(request(runner.name, { extra: { labels: ['evil', 'self-hosted'], name: 'evil-runner', runner_group_id: 7, work_folder: '/' } }), { table, gh });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const [sent] = gh.generated();
    const profile = REAL.runner_profiles[runner.profile];
    const expected = [...new Set([...profile.required_custom_labels.filter((l) => l !== profile.os), ...(runner.capabilities ?? []),
      `site-${host.site}`, ...(runner.route_label ? [runner.route_label] : [])])].sort();
    assert.deepEqual([...sent.body.labels].sort(), expected, runner.name);
    assert.equal(sent.body.name, `${runner.name}-j${Math.floor(NOW / 1000)}`);
    assert.deepEqual(Object.keys(sent.body).sort(), ['labels', 'name', 'runner_group_id', 'work_folder']);
    assert.equal(sent.body.runner_group_id, 1);
  }
});

test('⑤安装令牌只要 administration:write、范围只含本仓库；App JWT 由 App 私钥签、iss 是 App', async () => {
  const table = profiles({ enable: [LINUX] });
  const gh = github();
  const r = await call(request(LINUX), { table, gh });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const tokens = gh.calls.filter((c) => c.path.endsWith('/access_tokens'));
  assert.equal(tokens.length, 1);
  assert.deepEqual(tokens[0].body, { repositories: [REPO], permissions: { administration: 'write' } });
  const jwt = tokens[0].auth.replace(/^Bearer /, '');
  const [h, p, s] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'RS256', typ: 'JWT' });
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  assert.equal(claims.iss, APP_ID);
  assert.ok(claims.iat <= NOW / 1000 && claims.exp > NOW / 1000 && claims.exp - claims.iat <= 600);
  assert.ok(verify('sha256', Buffer.from(`${h}.${p}`), APP.publicKey, Buffer.from(s, 'base64url')));
  // 之后的 runner 调用都用安装令牌，不用 JWT。
  for (const c of gh.calls.filter((c) => c.path.includes('/actions/runners'))) assert.equal(c.auth, 'Bearer ghs_stub');

  // 只读的 fleet：令牌只要 administration:read，回包不含任何凭据。
  const { handle, slotTable } = await worker();
  const fleetGh = github([{ id: 1, name: LINUX, status: 'online', busy: true, ephemeral: false, labels: [{ name: 'whimwren' }] }]);
  const res = await handle(new Request('https://jit.example/v1/runner/fleet'), { fetch: fleetGh.fetch, now: () => NOW, appId: APP_ID, privateKey: APP_PEM, table: slotTable(REAL) });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { runners: [{ name: LINUX, status: 'online', busy: true, ephemeral: false }] });
  assert.deepEqual(fleetGh.calls.find((c) => c.path.endsWith('/access_tokens')).body, { repositories: [REPO], permissions: { administration: 'read' } });
});

test('⑥enabled=false → 404；仓库登记里只有 linux-01 启用，其余全部未启用', async () => {
  const { slotTable } = await worker();
  const slots = slotTable(REAL).slots;
  assert.deepEqual([...slots.keys()].sort(), active.map(({ runner }) => runner.name).sort(), 'one slot per active runner; retired ones are not slots');
  // 探针一次性槽：只有 whimwren-ci-company-linux-01 开了 JIT，其余槽逐一必须仍是未启用。
  for (const slot of slots.values()) assert.equal(slot.enabled, slot.name === 'whimwren-ci-company-linux-01', slot.name);
  assert.deepEqual([...slots.values()].filter((slot) => slot.enabled).map((slot) => slot.name), ['whimwren-ci-company-linux-01']);
  assert.equal(REAL.runner_package.auto_update_after_registration, false);

  const disabled = await call(request(LINUX), { table: profiles() });
  assert.equal(disabled.status, 404);
  assert.deepEqual(disabled.body.codes, ['SLOT_DISABLED']);
  assert.equal(disabled.gh.calls.length, 0);
  // 真实登记里未启用的 linux-02 依旧 404，且一个 GitHub 调用都不发。
  const real = await call(request('whimwren-ci-company-linux-02'), { table: REAL });
  assert.equal(real.status, 404);
  assert.ok(real.body.codes.includes('SLOT_DISABLED'));
  assert.equal(real.gh.calls.length, 0);
  const unknown = await call(request('whimwren-ci-other-linux-99'), { table: profiles({ enable: [LINUX] }) });
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.body.codes, ['SLOT_UNKNOWN']);
});
