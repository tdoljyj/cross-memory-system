// Task 99015598 cases 8-11 (PLAN 99015598 §4, layer two): the names clued-cloud carried as console plain-text vars do
// not travel with the secrets (secret migration carries secret_text only). assertConfigMoved compares the predecessor
// Worker's binding NAMES with the names whimwren-cloud will have (its secrets plus the vars of the wrangler config it
// is about to deploy). Names only: the settings endpoint returns plain values, and they must not reach any message.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readVarNames } from '../scripts/secret-migration/migrate.mjs';
// Namespace import on purpose: assertConfigMoved is new in Task 99015598 and a missing named export would fail the
// whole file at link time instead of turning only these tests red.
import * as versions from '../scripts/release-worker-versions.mjs';

const CF = 'https://api.cloudflare.com/client/v4';
const ENV = { CLOUDFLARE_ACCOUNT_ID: 'acc', CLOUDFLARE_API_TOKEN: 'fake-deploy-token-99015598' };
const configFile = fileURLToPath(new URL('../wrangler.production.jsonc', import.meta.url));

// The predecessor's settings as Cloudflare returns them: plain_text bindings carry a `text` field (the value).
const OLD_BINDINGS = [
  { name: 'CLUED_DELEGATED_OAUTH_V12', type: 'plain_text', text: 'true' },
  { name: 'CLUED_OAUTH_ORIGIN', type: 'plain_text', text: 'https://clued.pixelgrav.com' },
  { name: 'CLUED_AUTHORIZATION_ISSUER_TOKEN', type: 'secret_text' },
  { name: 'OAUTH_KV', type: 'kv_namespace', namespace_id: 'd7e56a5789854d42b191333d8b545a97' },
  { name: 'WHIMWREN_ALT_OAUTH_KV', type: 'kv_namespace', namespace_id: '84dba66392314bbf82856574f85122fc' },
];

function fakeCloudflare({ settings = OLD_BINDINGS, secrets = ['WHIMWREN_AUTHORIZATION_ISSUER_TOKEN'] } = {}) {
  const calls = [];
  const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url, init = {}) => {
    const at = String(url).slice(CF.length);
    calls.push(`${init.method ?? 'GET'} ${at}`);
    assert.equal(init.method ?? 'GET', 'GET', 'assertConfigMoved only reads, never writes');
    if (at === '/accounts/acc/workers/scripts/clued-cloud/settings') {
      return json({ success: true, result: { bindings: settings } });
    }
    if (at === '/accounts/acc/workers/scripts/whimwren-cloud/secrets') {
      return json({ success: true, result: secrets.map((name) => ({ name, type: 'secret_text' })) });
    }
    return json({ success: false }, 404);
  };
  return { fetchImpl, calls };
}

async function assertConfigMoved(options) {
  assert.equal(typeof versions.assertConfigMoved, 'function',
    'release-worker-versions.mjs must export assertConfigMoved so the record step can check the config names');
  return versions.assertConfigMoved(options);
}

test('8 a predecessor binding name with no mapped name on whimwren-cloud stops the release and is listed', async () => {
  const cloud = fakeCloudflare();
  await assert.rejects(
    assertConfigMoved({ fetchImpl: cloud.fetchImpl, env: ENV, configVars: ['WHIMWREN_WEB_ORIGINS'] }),
    (error) => {
      assert.equal(error.message, 'whimwren-cloud lacks 1 mapped configuration name(s) of clued-cloud: ' +
        'WHIMWREN_DELEGATED_OAUTH_V12; nothing was deployed');
      return true;
    });
  assert.ok(cloud.calls.includes('GET /accounts/acc/workers/scripts/clued-cloud/settings'));
  assert.ok(cloud.calls.includes('GET /accounts/acc/workers/scripts/whimwren-cloud/secrets'));
});

test('9 the same bindings pass once whimwren-cloud carries the live name as a config var or as a secret', async () => {
  const viaVars = fakeCloudflare();
  const result = await assertConfigMoved({ fetchImpl: viaVars.fetchImpl, env: ENV,
    configVars: ['WHIMWREN_DELEGATED_OAUTH_V12'] });
  // Only the three text bindings count: the two kv bindings are carried by the wrangler configuration, not by a var.
  // CLUED_OAUTH_ORIGIN maps to the retired WHIMWREN_OAUTH_ORIGIN (B8-I) and is checked but never required.
  assert.deepEqual(result, { checked: 3, mapped: 2 });
  const viaSecrets = fakeCloudflare({ secrets: ['WHIMWREN_AUTHORIZATION_ISSUER_TOKEN', 'WHIMWREN_DELEGATED_OAUTH_V12'] });
  assert.deepEqual(await assertConfigMoved({ fetchImpl: viaSecrets.fetchImpl, env: ENV, configVars: [] }),
    { checked: 3, mapped: 2 });
  // One present, one missing: still stops, and only the missing name is listed.
  await assert.rejects(assertConfigMoved({ fetchImpl: fakeCloudflare().fetchImpl, env: ENV, configVars: [] }),
    { message: 'whimwren-cloud lacks 1 mapped configuration name(s) of clued-cloud: WHIMWREN_DELEGATED_OAUTH_V12; nothing was deployed' });
});

test('B8-I: the retired issuer origins of the predecessor never stop the release', async () => {
  const cloud = fakeCloudflare({ settings: [
    { name: 'CLUED_OAUTH_ORIGIN', type: 'plain_text', text: 'https://clued.pixelgrav.com' },
    { name: 'WHIMWREN_OAUTH_ORIGIN', type: 'plain_text', text: 'https://clued.pixelgrav.com' },
    { name: 'WHIMWREN_ALT_OAUTH_ORIGIN', type: 'plain_text', text: 'https://kooyumi.pixelgrav.com' },
  ], secrets: [] });
  assert.deepEqual(await assertConfigMoved({ fetchImpl: cloud.fetchImpl, env: ENV, configVars: ['WHIMWREN_COM_OAUTH_ORIGIN'] }),
    { checked: 3, mapped: 0 });
});

test('10 the failure carries names only: no plain value of the predecessor ever enters the message or the result', async () => {
  const cloud = fakeCloudflare({ settings: [
    { name: 'CLUED_DELEGATED_OAUTH_V12', type: 'plain_text', text: 'true' },
    { name: 'CLUED_OAUTH_ORIGIN', type: 'plain_text', text: 'https://clued.pixelgrav.com' },
    { name: 'CLUED_ALLOWED_ORIGINS', type: 'plain_text', text: 'https://whimwren.com,https://beamingface.com' },
  ] });
  let message = '';
  await assert.rejects(assertConfigMoved({ fetchImpl: cloud.fetchImpl, env: ENV, configVars: [] }), (error) => {
    message = error.message;
    return true;
  });
  assert.match(message, /WHIMWREN_DELEGATED_OAUTH_V12, WHIMWREN_ALLOWED_ORIGINS/);
  for (const value of ['https://', 'clued.pixelgrav.com', 'beamingface.com', 'true']) {
    assert.ok(!message.includes(value), `the error carries a value (${value}): ${message}`);
  }
  // The settings payload is read for names only: a binder named `text` is never copied into the result either.
  const passed = fakeCloudflare();
  const result = await assertConfigMoved({ fetchImpl: passed.fetchImpl, env: ENV,
    configVars: ['WHIMWREN_DELEGATED_OAUTH_V12'] });
  for (const value of ['https://', 'clued.pixelgrav.com', 'true']) {
    assert.ok(!JSON.stringify(result).includes(value), `the result carries a value (${value}): ${JSON.stringify(result)}`);
  }
});

test('11 only names the predecessor has are checked: names that only whimwren-cloud has never fail', async () => {
  // Bindings that are not text configuration names (kv, assets) never take part; an unmappable plain name maps to
  // nothing, and a name only whimwren-cloud has (WHIMWREN_WEB_ORIGINS) has no predecessor name to be compared with.
  const cloud = fakeCloudflare({ settings: [
    { name: 'OAUTH_KV', type: 'kv_namespace' },
    { name: 'ASSETS', type: 'assets' },
    { name: 'SOMETHING_UNMAPPED', type: 'plain_text', text: 'value-never-printed' },
  ] });
  const result = await assertConfigMoved({ fetchImpl: cloud.fetchImpl, env: ENV,
    configVars: ['WHIMWREN_WEB_ORIGINS', 'WHIMWREN_OAUTH_ORIGIN', 'WHIMWREN_DELEGATED_OAUTH_V12'] });
  assert.deepEqual(result, { checked: 1, mapped: 0 });
});

// The real configuration is what the release will deploy, so the check reads its var names through the same reader
// the secret migration uses. Before Task 99015598 both names were absent from it and this case failed; since B8-I the
// retired WHIMWREN_OAUTH_ORIGIN is gone from it on purpose and the release still passes.
test('the real wrangler.production.jsonc carries the live mapped name for whimwren-cloud', async () => {
  const names = readVarNames(configFile);
  assert.ok(names.includes('WHIMWREN_DELEGATED_OAUTH_V12'), names.join(', '));
  assert.ok(!names.includes('WHIMWREN_OAUTH_ORIGIN'), names.join(', '));
  const cloud = fakeCloudflare();
  const result = await assertConfigMoved({ fetchImpl: cloud.fetchImpl, env: ENV });
  assert.deepEqual(result, { checked: 3, mapped: 2 });
});
