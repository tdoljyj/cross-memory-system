// Whimwren rename B8: the release step that moves the Worker's gateway token to whimwren_worker_gateway.
// Decisions only, with a fake fetch and a fake wrangler executor; no network and no real token.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rotateGatewayToken, tokenClaims, committedPublishableKey, GATEWAY_SECRET, GATEWAY_ROLE, PROBE_RPC, PROBE_TIMEOUT_MS } from '../scripts/gateway-token-rotate.mjs';

const NOW = 1_798_000_000;
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = ({ alg = 'ES256', kid = 'kid-new', role = GATEWAY_ROLE, exp = NOW + 365 * 86400 } = {}) =>
  `${b64({ alg, kid, typ: 'JWT' })}.${b64({ role, exp, iat: NOW })}.c2lnbmF0dXJl`;

// What whimwren_worker_due_v1 answers when a gateway role calls it with its own token's hash.
const ACCEPTED = { status: 200, body: { status: 'ok', observed_at: '2026-12-27T00:00:00+00:00', due: {} } };

function world({ probe = ACCEPTED, putCode = 0 } = {}) {
  const calls = { fetch: [], exec: [], log: [] };
  const deps = {
    now: () => NOW,
    log: (line) => calls.log.push(line),
    fetch: async (url, init) => {
      calls.fetch.push({ url, init });
      if (probe instanceof Error) throw probe;
      return { status: probe.status, json: async () => probe.body };
    },
    exec: async (command, args, options) => { calls.exec.push({ command, args, options }); return { code: putCode }; },
  };
  return { calls, deps };
}
const run = (w, { token = jwt(), mode = 'release', apikey = 'sb_publishable_x' } = {}) =>
  rotateGatewayToken({ config: { name: 'whimwren-cloud' }, mode, token, apikey, deps: w.deps });
const leaked = (w, token) => [...w.calls.log, ...w.calls.exec.map((c) => c.args.join(' '))].some((line) => line.includes(token));

test('no staged token: nothing is called', async () => {
  const w = world();
  assert.deepEqual(await run(w, { token: '' }), { changed: false });
  assert.equal(w.calls.fetch.length, 0);
  assert.equal(w.calls.exec.length, 0);
});

test('a token the Data API accepts goes into the Worker secret through stdin only', async () => {
  const w = world();
  const token = jwt();
  assert.deepEqual(await run(w, { token }), { changed: true });
  assert.equal(w.calls.fetch.length, 1);
  assert.equal(w.calls.fetch[0].url, `https://ccxsikzwxlolxqlosril.supabase.co/rest/v1/rpc/${PROBE_RPC}`);
  assert.equal(w.calls.fetch[0].init.headers.authorization, `Bearer ${token}`);
  assert.deepEqual(JSON.parse(w.calls.fetch[0].init.body), { p_token_hash: createHash('sha256').update(token, 'utf8').digest('hex') });
  assert.deepEqual(w.calls.exec, [{ command: 'wrangler', args: ['secret', 'put', GATEWAY_SECRET, '--name', 'whimwren-cloud'], options: { input: token } }]);
  assert.equal(leaked(w, token), false);
});

for (const [name, probe] of [
  ['a JWT error', { status: 401, body: { code: 'PGRST301' } }],
  ['a permission error', { status: 403, body: { code: '42501' } }],
  ['a P0001 error', { status: 400, body: { code: 'P0001' } }],
  ['an unknown function or argument name', { status: 404, body: { code: 'PGRST202' } }],
  ['a 200 whose status is not ok', { status: 200, body: { status: 'unavailable' } }],
  ['an ok body without HTTP 200', { status: 502, body: { status: 'ok' } }],
  ['a network failure', new Error('offline')],
  ['an unreadable answer', { status: 502, body: undefined }],
]) {
  test(`${name} on the probe leaves the Worker alone and only warns`, async () => {
    const w = world({ probe });
    const token = jwt();
    assert.deepEqual(await run(w, { token }), { changed: false });
    assert.equal(w.calls.exec.length, 0);
    assert.match(w.calls.log.at(-1), /^::warning title=网关令牌::/);
    assert.equal(leaked(w, token), false);
  });
}

for (const [name, token, code] of [
  ['another role', jwt({ role: 'authenticated' }), 'role_unexpected'],
  ['less than 30 days left', jwt({ exp: NOW + 29 * 86400 }), 'expires_too_soon'],
  ['a symmetric signature', jwt({ alg: 'HS256' }), 'header_unexpected'],
  ['not a JWT', 'abc', 'not_a_jwt'],
]) {
  test(`${name}: refused before any call`, async () => {
    const w = world();
    assert.deepEqual(await run(w, { token }), { changed: false });
    assert.equal(w.calls.fetch.length, 0);
    assert.equal(w.calls.exec.length, 0);
    assert.ok(w.calls.log.at(-1).endsWith(code), w.calls.log.at(-1));
  });
}

test('no publishable key: refused before any call', async () => {
  const w = world();
  assert.deepEqual(await run(w, { apikey: '' }), { changed: false });
  assert.equal(w.calls.fetch.length, 0);
});

test('the probe gives up after its own timeout, and a timed-out probe leaves the Worker alone', async (t) => {
  const asked = [];
  t.mock.method(AbortSignal, 'timeout', (ms) => { asked.push(ms); return AbortSignal.abort(new DOMException('timed out', 'TimeoutError')); });
  const w = world();
  // Like the real fetch: an aborted signal rejects; without a signal the call would go through.
  w.deps.fetch = async (url, init) => { w.calls.fetch.push({ url, init }); init.signal?.throwIfAborted(); return { status: 200, json: async () => ACCEPTED.body }; };
  assert.deepEqual(await run(w), { changed: false });
  assert.deepEqual(asked, [PROBE_TIMEOUT_MS]);
  assert.ok(PROBE_TIMEOUT_MS < 120_000, 'shorter than the two-minute step');
  assert.equal(w.calls.exec.length, 0);
  assert.match(w.calls.log.at(-1), /probe_timeout$/);
});

test('an answer that stalls while its body is read counts as a timeout too', async () => {
  const w = world();
  w.deps.fetch = async () => ({ status: 200, json: async () => { throw new DOMException('timed out', 'TimeoutError'); } });
  assert.deepEqual(await run(w), { changed: false });
  assert.equal(w.calls.exec.length, 0);
  assert.match(w.calls.log.at(-1), /probe_timeout$/);
});

test('a token for the retired role is refused', async () => {
  const w = world();
  assert.deepEqual(await run(w, { token: jwt({ role: 'clued_worker_gateway' }) }), { changed: false });
  assert.equal(w.calls.exec.length, 0);
  assert.match(w.calls.log.at(-1), /role_unexpected$/);
});

test('a failed wrangler put reports and does not claim a change', async () => {
  const w = world({ putCode: 1 });
  assert.deepEqual(await run(w), { changed: false });
  assert.match(w.calls.log.at(-1), /wrangler_failed$/);
});

test('only deploy and release modes run it', async () => {
  await assert.rejects(run(world(), { mode: 'migrate' }), /mode_invalid/);
});

test('tokenClaims reads the header and claims without verifying', () => {
  assert.equal(tokenClaims(jwt()).claims.role, GATEWAY_ROLE);
  assert.equal(tokenClaims(jwt()).header.kid, 'kid-new');
});

test('the probe sends the argument the real function takes and the function answers status ok', async () => {
  const sql = readFileSync(fileURLToPath(new URL('../supabase/migrations/20261118090000_worker_due_v1.sql', import.meta.url)), 'utf8');
  const [, parameter, body] = /create function public\.clued_worker_due_v1\((\w+) text\)([\s\S]*?)end \$\$;/.exec(sql);
  assert.match(body, /jsonb_build_object\('status','ok'/);
  const w = world();
  await run(w);
  assert.deepEqual(Object.keys(JSON.parse(w.calls.fetch[0].init.body)), [parameter]);
});

test('the probe uses the publishable key the app and the Worker fall back to', async () => {
  const key = await committedPublishableKey(fileURLToPath(new URL('../app/supabase-public-config.ts', import.meta.url)));
  assert.match(key, /^sb_publishable_/);
  assert.equal(await committedPublishableKey('/nonexistent'), '');
});

test('the release job runs the step before the Worker deploy, in deploy and release modes, with the staged secret', () => {
  const workflow = readFileSync(fileURLToPath(new URL('../../../.github/workflows/whimwren-cloud-production-release.yml', import.meta.url)), 'utf8');
  const at = workflow.indexOf('- name: Rotate the database gateway token');
  assert.ok(at > workflow.indexOf('scripts/issuer-provision.mjs ensure --mode'), 'after the issuer step');
  assert.ok(at < workflow.indexOf('id: first_deploy'), 'before the first Worker deploy');
  const step = workflow.slice(at, workflow.indexOf('\n      - ', at + 10));
  assert.match(step, /if: \$\{\{ inputs\.mode == 'deploy' \|\| inputs\.mode == 'release' \}\}/);
  assert.match(step, /timeout-minutes: 2/);
  assert.match(step, /WHIMWREN_DB_GATEWAY_TOKEN_NEXT: \$\{\{ secrets\.WHIMWREN_DB_GATEWAY_TOKEN_NEXT \}\}/);
  assert.match(step, /scripts\/gateway-token-rotate\.mjs rotate --mode "\$RELEASE_MODE"/);
  assert.doesNotMatch(step, /GITHUB_(OUTPUT|ENV)|echo .*TOKEN/);
});
