// Release issuer step (framework revision 43): decisions only, with fake wrangler/psql executors. No network,
// no database; the SQL itself is exercised against PostgreSQL by kooyumi-issuer-provision.test.mjs.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readWranglerConfig } from '../scripts/projection-postflight.mjs';
import {
  declaredIssuers, ensureIssuers, buildStageSql, buildActivateSql, buildStateSql, proofOf, verifierOf, databaseUrl,
  renewProjectionBuilder, buildProjectionBuilderRegisterSql, PROJECTION_BUILDER_SECRET,
} from '../scripts/issuer-provision.mjs';
import { ISSUERS, verifierOf as legacyVerifierOf, validateMetadata, buildProvisionSql } from '../scripts/kooyumi-issuer-provision.mjs';

const ALT = ISSUERS.find(row => row.slot === 'alt');
const KV_ID = '84dba66392314bbf82856574f85122fc';
const OLD_KV_ID = 'd7e56a5789854d42b191333d8b545a97';
const COM_KV_ID = 'c'.repeat(32);
// The parsed configuration, as readWranglerConfig answers it (the release path reads the file only through it).
const config = ({ com = false, altKv = KV_ID } = {}) => ({
  name: 'whimwren-cloud',
  vars: { WHIMWREN_OAUTH_ORIGIN: 'https://clued.pixelgrav.com', WHIMWREN_ALT_OAUTH_ORIGIN: 'https://kooyumi.pixelgrav.com',
    ...(com ? { WHIMWREN_COM_OAUTH_ORIGIN: 'https://whimwren.com' } : {}) },
  kv_namespaces: [{ binding: 'OAUTH_KV', id: OLD_KV_ID }, { binding: 'WHIMWREN_ALT_OAUTH_KV', id: altKv },
    ...(com ? [{ binding: 'WHIMWREN_COM_OAUTH_KV', id: COM_KV_ID }] : [])],
});

// Fake world: Cloudflare KV ids and secret names, plus one database row per resource.
function world({ kv = [OLD_KV_ID, KV_ID], secrets = [], db = {}, failActivate = 0 } = {}) {
  const w = { kv, secrets: [...secrets], db, calls: [], logs: [], masks: [], puts: [], failActivate, stages: [], secretNames: [] };
  w.exec = async (command, args, { input } = {}) => {
    w.calls.push(command + ' ' + args.slice(0, 2).join(' '));
    if (command === 'wrangler') {
      if (args[0] === 'secret') {
        const at = args.indexOf('--name');
        w.secretNames.push(at < 0 ? null : args[at + 1]);
      }
      if (args[0] === 'kv') return { code: 0, stdout: JSON.stringify(w.kv.map(id => ({ id, title: 't' + id }))), stderr: '' };
      if (args[1] === 'list') return { code: 0, stdout: JSON.stringify(w.secrets.map(name => ({ name, type: 'secret_text' }))), stderr: '' };
      if (args[1] === 'put') { w.puts.push({ name: args[2], input, args }); w.secrets.push(args[2]); return { code: 0, stdout: '', stderr: '' }; }
    }
    if (command === 'psql') {
      const resource = ISSUERS.find(row => input.includes(row.resource))?.resource;
      const entry = w.db[resource] ??= { identity_key: null, active: 0, revoked: false, registrations: 0 };
      if (input.startsWith('BEGIN READ ONLY')) {
        return { code: 0, stdout: JSON.stringify({ registrations: entry.registrations, identity_key: entry.identity_key, revoked: entry.revoked, active: entry.active }) + '\n', stderr: '' };
      }
      if (input.includes('$issuer_stage$')) {
        w.stages.push(input);
        entry.registrations = 1; entry.identity_key = /identity_key constant text := '([0-9a-f]{64})'/.exec(input)[1];
        return { code: 0, stdout: '1\n', stderr: '' };
      }
      if (input.includes('$issuer_activate$')) {
        if (w.failActivate > 0) { w.failActivate -= 1; return { code: 1, stdout: '', stderr: 'ERROR: boom ' + input.slice(0, 40) }; }
        entry.active = 1; return { code: 0, stdout: '', stderr: '' };
      }
    }
    throw new Error('unexpected call ' + command + ' ' + args.join(' '));
  };
  w.deps = { exec: w.exec, log: line => w.logs.push(line), mask: value => w.masks.push(value) };
  return w;
}
const complete = () => world({ secrets: [ALT.secret_name], db: { [ALT.resource]: { registrations: 1, identity_key: 'a'.repeat(64), active: 1, revoked: false } } });
const run = (w, mode = 'deploy', cfg = config()) => ensureIssuers({ config: cfg, mode, deps: w.deps });
const writes = w => w.calls.filter(call => call.startsWith('wrangler secret put') || w.stages.length);

test('the issuer table is looked up by resource; the whimwren.com slot is reserved and inert', () => {
  assert.equal(new Set(ISSUERS.map(row => row.resource)).size, ISSUERS.length);
  assert.deepEqual(ISSUERS.map(row => row.slot), ['alt', 'com']);
  assert.equal(ISSUERS[1].secret_name, 'WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN');
  assert.deepEqual(declaredIssuers(config()).map(item => item.row.slot), ['alt']);
  assert.deepEqual(declaredIssuers(config({ com: true })).map(item => item.row.slot), ['alt', 'com']);
  // The manual offline path still accepts exactly the kooyumi metadata and nothing for the reserved row.
  const metadata = { ...ALT.manual, identity_key: 'a'.repeat(64), verifier: legacyVerifierOf('b'.repeat(64)) };
  assert.doesNotThrow(() => validateMetadata(metadata));
  assert.ok(buildProvisionSql(metadata).includes("'Kooyumi OAuth issuer'"));
  assert.throws(() => validateMetadata({ ...metadata, resource: ISSUERS[1].resource }));
});

test('verifier algorithm is the manual script algorithm', () => {
  const secret = crypto.randomBytes(32).toString('hex');
  const proof = crypto.createHash('sha256').update(secret).digest('hex');
  assert.equal(proofOf(secret), proof);
  assert.equal(verifierOf(proof), legacyVerifierOf(proof));
  assert.equal(verifierOf(proof), 'cv2:' + crypto.createHash('sha256').update('whimwren.credential-verifier.v2:' + proof).digest('hex'));
});

test('everything present: a no-op that writes nothing and says so', async () => {
  const w = complete();
  assert.deepEqual(await run(w), { changed: [] });
  assert.ok(w.logs.includes('签发步骤：无缺项'));
  assert.equal(w.puts.length, 0); assert.equal(w.stages.length, 0); assert.equal(w.masks.length, 0);
  assert.ok(w.calls.every(call => !/put|delete/.test(call)));
});

test('an undeclared whimwren.com slot does nothing', async () => {
  const w = complete();
  await run(w);
  assert.ok(!w.calls.some(call => call.includes('whimwren.com')));
  assert.equal(Object.keys(w.db).length, 1);
});

test('a declared KV id missing in Cloudflare fails before any write and never edits the repository', async () => {
  const w = world({ kv: [OLD_KV_ID] });
  await assert.rejects(run(w), error => error.code === 'kv_missing' && error.message.includes(KV_ID));
  assert.equal(w.puts.length + w.stages.length, 0);
});

test('a KV binding without an id fails and names the binding', () => {
  const text = { name: 'whimwren-cloud', vars: { WHIMWREN_ALT_OAUTH_ORIGIN: 'https://kooyumi.pixelgrav.com' }, kv_namespaces: [{ binding: 'WHIMWREN_ALT_OAUTH_KV' }] };
  assert.throws(() => declaredIssuers(text), error => error.code === 'kv_id_not_declared');
  assert.throws(() => declaredIssuers({ name: 'whimwren-cloud', vars: { WHIMWREN_ALT_OAUTH_ORIGIN: 'x' }, kv_namespaces: [] }), error => error.code === 'kv_binding_not_declared');
});

test('the production configuration is read only through readWranglerConfig', async () => {
  // The guard's intent: the parsed configuration (vars, kv_namespaces) comes from Wrangler's own JSONC reader.
  const parsed = await readWranglerConfig(fileURLToPath(new URL('../wrangler.production.jsonc', import.meta.url)));
  const declared = declaredIssuers(parsed);
  assert.ok(declared.length >= 1);
  for (const { row, kvId } of declared) {
    assert.ok(/^[0-9a-f]{32}$/.test(kvId));
    assert.ok(parsed.kv_namespaces.some(item => item?.binding === row.kv_binding && item.id === kvId));
  }
});

// ffef528b B6 PR-6b: the committed production configuration now declares the whimwren.com
// issuer slot, so the real file is what the step provisions against. 489152fa B8-I: the retired
// kooyumi.pixelgrav.com (alt) origin is no longer declared, so the step consults only whimwren.com.
test('PR-6b: the real production configuration declares only the whimwren.com slot with its own KV id', async () => {
  const parsed = await readWranglerConfig(fileURLToPath(new URL('../wrangler.production.jsonc', import.meta.url)));
  const declared = declaredIssuers(parsed);
  assert.deepEqual(declared.map(({ row }) => row.slot), ['com']);
  const com = declared.find(({ row }) => row.slot === 'com');
  assert.equal(com.row.origin_var, 'WHIMWREN_COM_OAUTH_ORIGIN');
  assert.equal(com.kvId, 'eecfdc365fd54653baa77e6b33c3c7cc');
  assert.equal(parsed.vars.WHIMWREN_COM_OAUTH_ORIGIN, 'https://whimwren.com');
  // The token stays out of the repository: only the origin and the KV id are declared.
  assert.ok(!Object.hasOwn(parsed.vars, com.row.secret_name));
  // A complete production (its secret and its active verifier) is a no-op; the retired alt slot's
  // namespace, secret and database row are not consulted.
  const w = world({ kv: [com.kvId], secrets: [com.row.secret_name],
    db: { [com.row.resource]: { registrations: 1, identity_key: 'b'.repeat(64), active: 1, revoked: false } } });
  assert.deepEqual(await run(w, 'deploy', parsed), { changed: [] });
  assert.equal(w.puts.length + w.stages.length, 0);
  assert.deepEqual(Object.keys(w.db), [com.row.resource]);
  // A missing whimwren.com secret and verifier are created before anything else is written, in deploy mode.
  const half = world({ kv: [com.kvId], secrets: [], db: {} });
  assert.deepEqual(await run(half, 'deploy', parsed), { changed: ['com'] });
  assert.equal(half.puts[0].name, com.row.secret_name);
});

test('PR-6b: issuer_state_conflict stops the step before any write and names the resource', async () => {
  for (const state of [{ registrations: 2, identity_key: null, active: 0, revoked: false },
    { registrations: 1, identity_key: 'a'.repeat(64), active: 0, revoked: true }]) {
    const w = world({ db: { [ALT.resource]: state } });
    await assert.rejects(run(w), error => {
      assert.equal(error.code, 'issuer_state_conflict');
      assert.ok(error.message.includes(ALT.resource), error.message);
      assert.ok(!error.message.includes('a'.repeat(64)), 'the conflict message carries no credential');
      return true;
    });
    assert.equal(w.puts.length + w.stages.length, 0);
    assert.ok(!w.calls.some(call => call.startsWith('wrangler secret put')));
  }
});

test('PR-6b: a failed state read stops the step with no write and keeps psql output out of the error', async () => {
  const isState = options => (options?.input ?? '').startsWith('BEGIN READ ONLY');
  const broken = world();
  const inner = broken.exec;
  broken.deps.exec = async (command, args, options) => isState(options)
    ? { code: 3, stdout: '', stderr: 'ERROR: permission denied for issuer_step_state_unreadable' }
    : inner(command, args, options);
  await assert.rejects(run(broken), error => {
    assert.equal(error.code, 'database_failed');
    assert.ok(error.message.includes('issuer_step_state_unreadable'), error.message);
    assert.ok(!error.message.includes('ERROR: permission denied'));
    return true;
  });
  assert.equal(broken.puts.length + broken.stages.length, 0);

  const garbage = world();
  const read = garbage.exec;
  garbage.deps.exec = async (command, args, options) => isState(options)
    ? { code: 0, stdout: 'not json\n', stderr: '' }
    : read(command, args, options);
  await assert.rejects(run(garbage), error => {
    assert.equal(error.code, 'unreadable_output');
    assert.ok(error.message.includes('state'), error.message);
    return true;
  });
  assert.equal(garbage.puts.length + garbage.stages.length, 0);
});

test('secret and database record both missing: stage, then put, then activate; secret never leaks', async () => {
  const w = world();
  const result = await run(w);
  assert.deepEqual(result, { changed: ['alt'] });
  const order = w.calls.filter(call => /psql|secret put/.test(call));
  assert.deepEqual(order, ['psql ', 'psql ', 'wrangler secret put', 'psql ']); // state, stage, put, activate
  assert.equal(w.puts.length, 1);
  assert.deepEqual(w.secretNames, ['whimwren-cloud', 'whimwren-cloud']); // list and put both name the production Worker
  assert.equal(w.puts[0].name, ALT.secret_name);
  const secret = w.puts[0].input;
  assert.match(secret, /^[0-9a-f]{64}$/);
  // The value travels on stdin only.
  assert.ok(!w.puts[0].args.some(arg => arg.includes(secret)));
  const proof = proofOf(secret); const verifier = verifierOf(proof);
  assert.ok(w.stages[0].includes(verifier));
  assert.ok(!w.stages[0].includes(secret) && !w.stages[0].includes(proof));
  assert.ok(!w.stages[0].includes(`'${proof}'`)); // identity is independent of the proof
  assert.deepEqual(new Set(w.masks), new Set([secret, proof, verifier]));
  for (const line of w.logs) for (const value of [secret, proof, verifier]) assert.ok(!line.includes(value), line);
  assert.equal(w.db[ALT.resource].active, 1);
});

test('secret missing, database holds identity with only a staged leftover: reuse the identity, stage a fresh generation', async () => {
  const identity = 'd'.repeat(64);
  const w = world({ db: { [ALT.resource]: { registrations: 1, identity_key: identity, active: 0, revoked: false } } });
  assert.deepEqual(await run(w), { changed: ['alt'] });
  assert.ok(w.stages[0].includes(`identity_key constant text := '${identity}'`));
  assert.ok(w.stages[0].includes('issuer_credential_retire_v1'));
});

test('secret present but no active verifier in the database: fails with operator instructions, writes nothing', async () => {
  const w = world({ secrets: [ALT.secret_name] });
  await assert.rejects(run(w), error => error.code === 'secret_without_verifier' && error.message.includes('never rotates'));
  assert.equal(w.puts.length + w.stages.length, 0);
});

test('active verifier but the secret is gone: fails, never rotates', async () => {
  const w = world({ db: { [ALT.resource]: { registrations: 1, identity_key: 'a'.repeat(64), active: 1, revoked: false } } });
  await assert.rejects(run(w), error => error.code === 'verifier_without_secret');
  assert.equal(w.puts.length + w.stages.length, 0);
});

test('release mode only reads: a missing secret stops it before any write', async () => {
  const w = world();
  await assert.rejects(run(w, 'release'), error => error.code === 'release_creates_nothing');
  assert.equal(w.puts.length + w.stages.length, 0);
  assert.deepEqual(await run(complete(), 'release'), { changed: [] });
});

test('every issuer is judged before the first write: a bad second issuer stops the first from being created', async () => {
  const w = world({ kv: [OLD_KV_ID, KV_ID, COM_KV_ID], secrets: ['WHIMWREN_COM_AUTHORIZATION_ISSUER_TOKEN'] });
  await assert.rejects(run(w, 'deploy', config({ com: true })), error => error.code === 'secret_without_verifier');
  assert.equal(w.puts.length + w.stages.length, 0);
});

test('activation is retried; when it keeps failing the error says what state is left and leaks nothing', async () => {
  const w = world({ failActivate: 2 });
  assert.deepEqual(await run(w), { changed: ['alt'] });
  const stuck = world({ failActivate: 9 });
  await assert.rejects(run(stuck), error => {
    const secret = stuck.puts[0].input;
    assert.equal(error.code, 'activate_failed');
    for (const value of [secret, proofOf(secret), verifierOf(proofOf(secret))]) assert.ok(!error.message.includes(value));
    assert.ok(!error.message.includes('ERROR: boom')); // psql output is never repeated
    return true;
  });
});

test('wrangler and database failures surface without the secret', async () => {
  const w = world();
  const inner = w.exec;
  w.deps.exec = async (command, args, options) => {
    if (command === 'wrangler' && args[1] === 'put') return { code: 1, stdout: '', stderr: 'denied ' + options.input };
    return inner(command, args, options);
  };
  await assert.rejects(run(w), error => {
    assert.equal(error.code, 'wrangler_failed');
    assert.ok(!error.message.includes(w.masks[0]));
    return true;
  });
});

test('SQL builders take only exact hex, a known resource and a positive generation', () => {
  const identityKey = 'a'.repeat(64); const verifier = verifierOf('b'.repeat(64));
  const resource = ALT.resource;
  assert.ok(buildStageSql({ resource, identityKey, verifier }).includes('issuer_credential_stage_v1'));
  assert.ok(buildActivateSql({ resource, identityKey, verifier, generation: 3 }).includes('generation=3'));
  assert.ok(buildStateSql(resource).startsWith('BEGIN READ ONLY'));
  for (const bad of [{ identityKey: "a'; drop table x; --" }, { identityKey: 'A'.repeat(64) }, { verifier: 'cv2:' + 'z'.repeat(64) }, { resource: 'https://x.test/mcp' }]) {
    assert.throws(() => buildStageSql({ resource, identityKey, verifier, ...bad }));
  }
  assert.throws(() => buildActivateSql({ resource, identityKey, verifier, generation: '3; drop' }));
  assert.throws(() => buildStateSql("x'"));
});

test('the database URL is normalised the way the migrate steps do', () => {
  assert.equal(databaseUrl('postgresql://u:p@h:5432/postgres?uselibpqcompat=true&sslmode=no-verify'), 'postgresql://u:p@h:5432/postgres?sslmode=require');
  assert.throws(() => databaseUrl('not a url'));
});

test('a configuration without a Worker name is rejected before any wrangler call', async () => {
  for (const bad of [{ ...config(), name: undefined }, { ...config(), name: '' }, { ...config(), name: 5 }]) {
    const w = world();
    await assert.rejects(run(w, 'deploy', bad), error => error.code === 'wrangler_config_invalid');
    assert.deepEqual(w.calls, []);
  }
  assert.throws(() => declaredIssuers({ ...config(), name: undefined }), error => error.code === 'wrangler_config_invalid');
});

// ---- the projection builder's token ----------------------------------------------------------------------------------
const OLD_BUILDER = '05effaa9-966d-43ad-904b-1f3426394410'; const NEW_BUILDER = '11111111-2222-4333-8444-555555555555';
function builderWorld({ old = [OLD_BUILDER], refreshed = false, registered = NEW_BUILDER, dbCode = 0, putCode = 0 } = {}) {
  const w = { calls: [], logs: [], masks: [], sql: [], put: null };
  w.deps = { log: line => w.logs.push(line), mask: value => w.masks.push(value), exec: async (command, args, { input } = {}) => {
    w.calls.push([command, ...args].join(' '));
    if (command === 'wrangler') { w.put = input; return { code: putCode, stdout: '', stderr: 'no ' + input }; }
    w.sql.push(input);
    if (input.startsWith('BEGIN READ ONLY')) return { code: dbCode, stdout: JSON.stringify({ old, refreshed }) + '\n', stderr: 'boom' };
    return { code: 0, stdout: registered + '\n', stderr: '' };
  } };
  return w;
}
const renew = (w, mode = 'release') => renewProjectionBuilder({ config: config(), mode, deps: w.deps });

test('an old-prefix projection token is registered first, then written to the Worker, and never shown', async () => {
  for (const mode of ['deploy', 'release']) {
    const w = builderWorld();
    assert.deepEqual(await renew(w, mode), { changed: true });
    assert.deepEqual(w.calls, ['psql', 'psql', `wrangler secret put ${PROJECTION_BUILDER_SECRET} --name whimwren-cloud`]);
    assert.match(w.put, /^whimwren_bnd_[A-Za-z0-9_-]{43}$/);
    assert.ok(w.sql[1].includes(verifierOf(proofOf(w.put))) && w.sql[1].includes(OLD_BUILDER));
    assert.ok(w.masks.includes(w.put));
    assert.ok(![...w.logs, ...w.calls, ...w.sql].some(text => text.includes(w.put) || text.includes(proofOf(w.put))));
  }
});

test('nothing is renewed once the new builder has refreshed or no old one is left', async () => {
  for (const state of [{ refreshed: true }, { old: [] }]) {
    const w = builderWorld(state);
    assert.deepEqual(await renew(w), { changed: false });
    assert.deepEqual(w.calls, ['psql']);
    assert.deepEqual(w.logs, ['投影令牌：无需更换']);
  }
});

test('a renewal that cannot finish warns, repeats no value and leaves the release running', async () => {
  for (const [state, code] of [[{ dbCode: 3 }, 'database_failed'], [{ putCode: 1 }, 'wrangler_failed'], [{ registered: '' }, 'not_registered'],
    [{ old: [OLD_BUILDER, NEW_BUILDER] }, 'several_old_builders']]) {
    const w = builderWorld(state);
    assert.deepEqual(await renew(w), { changed: false });
    assert.ok(w.logs.at(-1).startsWith('::warning') && w.logs.at(-1).endsWith(code));
    if (code !== 'wrangler_failed') assert.equal(w.put, null, 'an unregistered token never reaches the Worker');
    else assert.ok(!w.logs.join().includes(w.put));
  }
  await assert.rejects(renew(builderWorld(), 'preflight'), error => error.code === 'mode_invalid');
  assert.throws(() => buildProjectionBuilderRegisterSql({ oldId: "x'", verifier: verifierOf('b'.repeat(64)) }));
});
