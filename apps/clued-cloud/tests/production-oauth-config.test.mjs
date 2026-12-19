// Task 99015598: the static gate that runs in wrangler's build.command before any deploy uploads.
// Cases 1-5 of PLAN 99015598 §4 (layer one): the two console plain-text vars that were lost in the rename
// (WHIMWREN_DELEGATED_OAUTH_V12, WHIMWREN_OAUTH_ORIGIN) are now required by the production config, in exactly the
// shape the Worker code reads them. Every message carries names only, never a value.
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

const valid = () => ({ vars: {
  WHIMWREN_DELEGATED_OAUTH_V12: 'true',
  WHIMWREN_OAUTH_ORIGIN: 'https://clued.pixelgrav.com',
  WHIMWREN_ALT_OAUTH_ORIGIN: 'https://kooyumi.pixelgrav.com',
  PROJECT_VIEWS_V2: 'true',
  WHIMWREN_DEVELOPMENT_CONTEXT_V14: 'true',
  WHIMWREN_OWNER_REQUESTS_V1: 'true',
  WHIMWREN_STORAGE_BINARY_V1: 'true',
} });
// The four tool flags that were console plain-text vars of the predecessor Worker and were lost in the rename, so
// clued_record_list/record_mutate, clued_context*, clued_owner_request and clued_storage_upload_begin vanished.
const TOOL_FLAGS = ['PROJECT_VIEWS_V2', 'WHIMWREN_DEVELOPMENT_CONTEXT_V14', 'WHIMWREN_OWNER_REQUESTS_V1',
  'WHIMWREN_STORAGE_BINARY_V1'];
const text = (vars) => JSON.stringify({ name: 'whimwren-cloud', vars });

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
  assert.equal(config.vars.WHIMWREN_OAUTH_ORIGIN, 'https://clued.pixelgrav.com');
  assert.equal(config.vars.WHIMWREN_ALT_OAUTH_ORIGIN, 'https://kooyumi.pixelgrav.com');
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
  assert.deepEqual(verify(text(valid().vars)), { name: 'whimwren-cloud', vars: valid().vars });
});

test('2 the delegated OAuth flag must be the exact string true', async () => {
  for (const value of ['TRUE', '1', 'yes', 'on', ' true', 'true ', '', undefined, null, true, 1]) {
    const vars = { ...valid().vars, WHIMWREN_DELEGATED_OAUTH_V12: value };
    if (value === undefined) delete vars.WHIMWREN_DELEGATED_OAUTH_V12;
    await blocked(text(vars), 'production_release_blocked:delegated_oauth_flag_missing:WHIMWREN_DELEGATED_OAUTH_V12');
  }
});

test('3 the main issuer address must be an exact https origin without a trailing slash, path or query', async () => {
  const base = 'https://clued.pixelgrav.com';
  for (const value of [base + '/', base + '/mcp', base + '/path', base + '?query=1', base + '#fragment',
    'http://clued.pixelgrav.com', 'https://user:password@clued.pixelgrav.com', 'https://CLUED.pixelgrav.com',
    'clued.pixelgrav.com', '', undefined, null, 42]) {
    const vars = { ...valid().vars, WHIMWREN_OAUTH_ORIGIN: value };
    if (value === undefined) delete vars.WHIMWREN_OAUTH_ORIGIN;
    await blocked(text(vars), 'production_release_blocked:oauth_origin_invalid:WHIMWREN_OAUTH_ORIGIN');
  }
});

test('4 the main and alternate issuer addresses must be different origins', async () => {
  const base = valid().vars;
  await blocked(text({ ...base, WHIMWREN_OAUTH_ORIGIN: base.WHIMWREN_ALT_OAUTH_ORIGIN }),
    'production_release_blocked:oauth_origin_not_distinct:WHIMWREN_ALT_OAUTH_ORIGIN');
});

test('5 the alternate issuer address is required too and must be an exact https origin', async () => {
  const missing = valid().vars;
  delete missing.WHIMWREN_ALT_OAUTH_ORIGIN;
  await blocked(text(missing), 'production_release_blocked:alt_oauth_origin_missing:WHIMWREN_ALT_OAUTH_ORIGIN');
  for (const value of ['https://kooyumi.pixelgrav.com/', 'https://kooyumi.pixelgrav.com/mcp', 'http://kooyumi.pixelgrav.com', '', 42]) {
    await blocked(text({ ...valid().vars, WHIMWREN_ALT_OAUTH_ORIGIN: value }),
      'production_release_blocked:alt_oauth_origin_invalid:WHIMWREN_ALT_OAUTH_ORIGIN');
  }
});

test('6 each tool flag lost in the rename must be the exact string true', async () => {
  for (const name of TOOL_FLAGS) {
    for (const value of ['TRUE', '1', 'on', 'false', ' true', '', undefined, null, true, 1]) {
      const vars = { ...valid().vars, [name]: value };
      if (value === undefined) delete vars[name];
      await blocked(text(vars), `production_release_blocked:tool_flag_missing:${name}`);
    }
  }
});

// 489152fa B6 PR-6a: the whimwren.com slot is inert until configured, then all-or-nothing.
const COM_ORIGIN = 'WHIMWREN_COM_OAUTH_ORIGIN';
const COM_KV = 'WHIMWREN_COM_OAUTH_KV';
const comKv = () => [{ binding: 'OAUTH_KV', id: 'd7e56a5789854d42b191333d8b545a97' },
  { binding: 'WHIMWREN_ALT_OAUTH_KV', id: '84dba66392314bbf82856574f85122fc' },
  { binding: COM_KV, id: 'a'.repeat(32) }];
const withBindings = (vars, kv_namespaces) => JSON.stringify({ name: 'whimwren-cloud', vars, kv_namespaces });

test('7 an unconfigured whimwren.com slot passes and changes nothing', async () => {
  const verify = await verifier();
  assert.deepEqual(verify(text(valid().vars)), { name: 'whimwren-cloud', vars: valid().vars });
  assert.deepEqual(verify(withBindings(valid().vars, comKv().slice(0, 2))),
    { name: 'whimwren-cloud', vars: valid().vars, kv_namespaces: comKv().slice(0, 2) });
});

test('8 the whimwren.com slot is all-or-nothing: a partial configuration is refused', async () => {
  // Its three variables are WHIMWREN_COM_OAUTH_ORIGIN, WHIMWREN_COM_OAUTH_KV and the issuer token,
  // which is a secret and never appears in this file. Origin without the binding is refused...
  await blocked(withBindings({ ...valid().vars, [COM_ORIGIN]: 'https://whimwren.com' }, comKv().slice(0, 2)),
    `production_release_blocked:com_oauth_kv_missing:${COM_KV}`);
  // ...and the binding without the origin is refused too.
  await blocked(withBindings(valid().vars, comKv()),
    `production_release_blocked:com_oauth_origin_missing:${COM_ORIGIN}`);
  // Both together are accepted.
  const verify = await verifier();
  const complete = { ...valid().vars, [COM_ORIGIN]: 'https://whimwren.com' };
  assert.equal(verify(withBindings(complete, comKv())).vars[COM_ORIGIN], 'https://whimwren.com');
});

test('9 a whimwren.com origin that is not an exact https origin is refused', async () => {
  const base = 'https://whimwren.com';
  for (const value of [base + '/', base + '/mcp', base + '?query=1', base + '#fragment', 'http://whimwren.com',
    'https://user:password@whimwren.com', 'https://WHIMWREN.com', 'whimwren.com', '', null, 42]) {
    await blocked(withBindings({ ...valid().vars, [COM_ORIGIN]: value }, comKv()),
      `production_release_blocked:com_oauth_origin_invalid:${COM_ORIGIN}`);
  }
  const missing = { ...valid().vars };
  delete missing[COM_ORIGIN];
  await blocked(withBindings(missing, comKv()), `production_release_blocked:com_oauth_origin_missing:${COM_ORIGIN}`);
});

test('10 a whimwren.com origin equal to the main or alternate issuer is refused', async () => {
  const base = valid().vars;
  for (const value of [base.WHIMWREN_OAUTH_ORIGIN, base.WHIMWREN_ALT_OAUTH_ORIGIN]) {
    await blocked(withBindings({ ...base, [COM_ORIGIN]: value }, comKv()),
      `production_release_blocked:oauth_origin_not_distinct:${COM_ORIGIN}`);
  }
});

test('a config that is not valid JSONC is refused before anything is read from it', async () => {
  const verify = await verifier();
  assert.throws(() => verify('{ "vars": '), { message: 'production_release_blocked:wrangler_config_invalid' });
  assert.throws(() => verify(JSON.stringify({ name: 'whimwren-cloud' })),
    { message: 'production_release_blocked:delegated_oauth_flag_missing:WHIMWREN_DELEGATED_OAUTH_V12' });
});
