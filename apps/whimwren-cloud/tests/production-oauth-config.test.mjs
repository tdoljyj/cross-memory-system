// Task 99015598: the static gate that runs in wrangler's build.command before any deploy uploads.
// Cases 1-5 of PLAN 99015598 §4 (layer one): the console plain-text vars that were lost in the rename are now
// required by the production config, in exactly the shape the Worker code reads them. 489152fa B8-I: the issuer
// address is the whimwren.com slot's (WHIMWREN_COM_OAUTH_ORIGIN with its KV binding); the retired slot's names may
// no longer be declared. Every message carries names only, never a value.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/verify-production-oauth-config.mjs', import.meta.url));
const configFile = new URL('../wrangler.production.jsonc', import.meta.url);

// Loaded lazily so a missing script turns each case red on its own instead of failing the whole file at link time.
async function verifier() {
  const oauthConfigModule = await import('../scripts/verify-production-oauth-config.mjs');
  assert.equal(typeof oauthConfigModule.verifyProductionOAuthConfig, 'function',
    'verify-production-oauth-config.mjs must export verifyProductionOAuthConfig(text)');
  return oauthConfigModule.verifyProductionOAuthConfig;
}

const COM_ORIGIN = 'WHIMWREN_COM_OAUTH_ORIGIN';
const COM_KV = 'WHIMWREN_COM_OAUTH_KV';
const valid = () => ({ vars: {
  WHIMWREN_DELEGATED_OAUTH_V12: 'true',
  [COM_ORIGIN]: 'https://whimwren.com',
  PROJECT_VIEWS_V2: 'true',
  WHIMWREN_DEVELOPMENT_CONTEXT_V14: 'true',
  WHIMWREN_OWNER_REQUESTS_V1: 'true',
  WHIMWREN_STORAGE_BINARY_V1: 'true',
} });
const comKv = () => [{ binding: COM_KV, id: 'a'.repeat(32) }];
// The four tool flags that were console plain-text vars of the predecessor Worker and were lost in the rename, so
// clued_record_list/record_mutate, clued_context*, clued_owner_request and clued_storage_upload_begin vanished.
const TOOL_FLAGS = ['PROJECT_VIEWS_V2', 'WHIMWREN_DEVELOPMENT_CONTEXT_V14', 'WHIMWREN_OWNER_REQUESTS_V1',
  'WHIMWREN_STORAGE_BINARY_V1'];
const withBindings = (vars, kv_namespaces = comKv()) => JSON.stringify({ name: 'whimwren-cloud', vars, kv_namespaces });

async function blocked(input, message) {
  const verify = await verifier();
  assert.throws(() => verify(input), (error) => {
    assert.equal(error.message, message);
    assert.ok(!/https?:\/\//.test(error.message), `the message carries a value: ${error.message}`);
    assert.ok(!/\btrue\b/.test(error.message), `the message carries the flag value: ${error.message}`);
    return true;
  });
}

test('1 the real wrangler.production.jsonc passes the static gate and the build hook runs it first', async () => {
  const verify = await verifier();
  const body = await readFile(configFile, 'utf8');
  const config = verify(body);
  assert.equal(config.vars.WHIMWREN_DELEGATED_OAUTH_V12, 'true');
  assert.equal(config.vars[COM_ORIGIN], 'https://whimwren.com');
  for (const name of ['WHIMWREN_OAUTH_ORIGIN', 'WHIMWREN_ALT_OAUTH_ORIGIN']) assert.ok(!Object.hasOwn(config.vars, name), name);
  assert.deepEqual(config.kv_namespaces.map(item => item.binding), [COM_KV]);
  for (const name of TOOL_FLAGS) assert.equal(config.vars[name], 'true', `${name} must be on in production`);
  assert.ok(config.build.command.startsWith('node scripts/verify-production-oauth-config.mjs && '),
    `build.command must run the gate first: ${config.build.command}`);
  assert.ok(config.build.command.includes('node scripts/verify-production-renew-rate-limits.mjs && node scripts/production-release-gate.mjs --pre-deploy'));
  const run = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '');
});

test('1b the fixture the other cases mutate is accepted', async () => {
  const verify = await verifier();
  assert.deepEqual(verify(withBindings(valid().vars)), { name: 'whimwren-cloud', vars: valid().vars, kv_namespaces: comKv() });
});

test('2 the delegated OAuth flag must be the exact string true', async () => {
  for (const value of ['TRUE', '1', 'yes', 'on', ' true', 'true ', '', undefined, null, true, 1]) {
    const vars = { ...valid().vars, WHIMWREN_DELEGATED_OAUTH_V12: value };
    if (value === undefined) delete vars.WHIMWREN_DELEGATED_OAUTH_V12;
    await blocked(withBindings(vars), 'production_release_blocked:delegated_oauth_flag_missing:WHIMWREN_DELEGATED_OAUTH_V12');
  }
});

test('3 the whimwren.com issuer address must be an exact https origin without a trailing slash, path or query', async () => {
  const base = 'https://whimwren.com';
  for (const value of [base + '/', base + '/mcp', base + '/path', base + '?query=1', base + '#fragment',
    'http://whimwren.com', 'https://user:password@whimwren.com', 'https://WHIMWREN.com',
    'whimwren.com', '', null, 42]) {
    await blocked(withBindings({ ...valid().vars, [COM_ORIGIN]: value }),
      `production_release_blocked:com_oauth_origin_invalid:${COM_ORIGIN}`);
  }
});

test('4 the whimwren.com issuer is required: its origin and its KV binding must both be declared', async () => {
  const missing = { ...valid().vars };
  delete missing[COM_ORIGIN];
  await blocked(withBindings(missing), `production_release_blocked:com_oauth_origin_missing:${COM_ORIGIN}`);
  await blocked(withBindings(missing, []), `production_release_blocked:com_oauth_origin_missing:${COM_ORIGIN}`);
  await blocked(JSON.stringify({ name: 'whimwren-cloud', vars: valid().vars }), `production_release_blocked:com_oauth_kv_missing:${COM_KV}`);
  await blocked(withBindings(valid().vars, [{ binding: 'OTHER_KV', id: 'b'.repeat(32) }]),
    `production_release_blocked:com_oauth_kv_missing:${COM_KV}`);
});

// 489152fa B8-I: the retired clued.pixelgrav.com slot used the selected-issuer names themselves; the Worker fills
// them from the whimwren.com slot only, so declaring them again is refused.
test('5 the retired slot names WHIMWREN_OAUTH_ORIGIN and OAUTH_KV may not be declared', async () => {
  for (const value of ['https://clued.pixelgrav.com', 'https://whimwren.com', '']) {
    await blocked(withBindings({ ...valid().vars, WHIMWREN_OAUTH_ORIGIN: value }),
      'production_release_blocked:retired_oauth_origin_present:WHIMWREN_OAUTH_ORIGIN');
  }
  await blocked(withBindings(valid().vars, [{ binding: 'OAUTH_KV', id: 'd7e56a5789854d42b191333d8b545a97' }, ...comKv()]),
    'production_release_blocked:retired_oauth_kv_present:OAUTH_KV');
});

test('6 each tool flag lost in the rename must be the exact string true', async () => {
  for (const name of TOOL_FLAGS) {
    for (const value of ['TRUE', '1', 'on', 'false', ' true', '', undefined, null, true, 1]) {
      const vars = { ...valid().vars, [name]: value };
      if (value === undefined) delete vars[name];
      await blocked(withBindings(vars), `production_release_blocked:tool_flag_missing:${name}`);
    }
  }
});

test('a config that is not valid JSONC is refused before anything is read from it', async () => {
  const verify = await verifier();
  assert.throws(() => verify('{ "vars": '), { message: 'production_release_blocked:wrangler_config_invalid' });
  assert.throws(() => verify(JSON.stringify({ name: 'whimwren-cloud' })),
    { message: 'production_release_blocked:delegated_oauth_flag_missing:WHIMWREN_DELEGATED_OAUTH_V12' });
});
