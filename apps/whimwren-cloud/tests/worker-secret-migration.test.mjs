import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateRecipient, open, seal } from '../scripts/secret-migration/seal.mjs';
import { isMovableName, newSecretName } from '../scripts/secret-migration/secret-names.mjs';
import { buildExportModule, listSecretNames, moveSecrets, planPuts, putSecret, readVarNames, verifyMoved, wrangler } from '../scripts/secret-migration/migrate.mjs';
// Namespace import on purpose: runMove is new in Task 8d50334b and a missing named export would fail the whole file
// at link time instead of turning only the new tests red.
import * as migrate from '../scripts/secret-migration/migrate.mjs';

const sealPath = fileURLToPath(new URL('../scripts/secret-migration/seal.mjs', import.meta.url));
const namesPath = fileURLToPath(new URL('../scripts/secret-migration/secret-names.mjs', import.meta.url));
async function loadModule(source) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'export-module-'));
  await copyFile(sealPath, path.join(dir, 'seal.mjs'));
  await copyFile(namesPath, path.join(dir, 'secret-names.mjs'));
  await writeFile(path.join(dir, 'export.mjs'), source);
  try { return await import(pathToFileURL(path.join(dir, 'export.mjs')).href); } finally { await rm(dir, { recursive: true, force: true }); }
}
const exportSource = await readFile(new URL('../scripts/secret-migration/export-worker.mjs', import.meta.url), 'utf8');
// Look for the placeholders by name: a random base64url public key can itself contain '__' (Task 8bc3e7d4).
const PLACEHOLDERS = ['__RECIPIENT_PUBLIC_KEY__', '__NOT_AFTER_MS__', '__NONCE__'];
const unfilled = (source) => PLACEHOLDERS.filter((name) => source.includes(name));

test('a sealed box opens only with the one-time private key and carries no plain value', async () => {
  const a = await generateRecipient();
  const b = await generateRecipient();
  const box = await seal(a.publicKey, 'vault-key-value-123');
  assert.equal(await open(a.privateKey, box), 'vault-key-value-123');
  assert.ok(!JSON.stringify(box).includes('vault-key-value'));
  await assert.rejects(open(b.privateKey, box));
  assert.notDeepEqual(await seal(a.publicKey, 'x'), await seal(a.publicKey, 'x'));
});

test('old secret names map to new names without collisions', () => {
  assert.equal(newSecretName('CLUED_STORAGE_VAULT_KEYS'), 'WHIMWREN_STORAGE_VAULT_KEYS');
  assert.equal(newSecretName('CLUED_AUTHORIZATION_ISSUER_TOKEN'), 'WHIMWREN_AUTHORIZATION_ISSUER_TOKEN');
  assert.equal(newSecretName('KOOYUMI_AUTHORIZATION_ISSUER_TOKEN'), 'WHIMWREN_ALT_AUTHORIZATION_ISSUER_TOKEN');
  assert.equal(newSecretName('OAUTH_KV'), null);
  assert.throws(() => newSecretName('KOOYUMI_SOMETHING_NEW'), /no new name/);
  const plan = planPuts(['CLUED_OAUTH_ORIGIN', 'KOOYUMI_OAUTH_ORIGIN', 'CLUED_AUTHORIZATION_ISSUER_TOKEN', 'KOOYUMI_AUTHORIZATION_ISSUER_TOKEN', 'ASSETS']);
  assert.equal(new Set(plan.map((p) => p.newName)).size, 4);
});

// Task 489152fa B5a PR-B1: the Worker reads GITHUB_WEBHOOK_SECRET under that exact name on both sides
// (apps/clued-cloud/worker/github-events-v1.ts), so it moves under its own name and isMovableName must know it.
test('GITHUB_WEBHOOK_SECRET moves under its own name', () => {
  assert.equal(newSecretName('GITHUB_WEBHOOK_SECRET'), 'GITHUB_WEBHOOK_SECRET');
  assert.equal(isMovableName('GITHUB_WEBHOOK_SECRET'), true);
  assert.deepEqual(planPuts(['GITHUB_WEBHOOK_SECRET']), [{ oldName: 'GITHUB_WEBHOOK_SECRET', newName: 'GITHUB_WEBHOOK_SECRET' }]);
});

test('the export module seals GITHUB_WEBHOOK_SECRET too and still skips everything else', async () => {
  const { publicKey, privateKey } = await generateRecipient();
  const source = buildExportModule(exportSource, { publicKey, notAfterMs: 8.64e15, nonce: 'n1' });
  const mod = await loadModule(source);
  const env = { GITHUB_WEBHOOK_SECRET: 'whsec_never_printed', CLUED_X: 'x1', PLAIN: 'p' };
  const body = await (await mod.default.fetch(new Request('https://x/', { method: 'POST', headers: { 'x-export-nonce': 'n1' } }), env)).json();
  assert.deepEqual(Object.keys(body.boxes), ['GITHUB_WEBHOOK_SECRET', 'CLUED_X']);
  assert.ok(!JSON.stringify(body).includes('whsec_never_printed'));
  assert.equal(await open(privateKey, body.boxes.GITHUB_WEBHOOK_SECRET), 'whsec_never_printed');
});

test('names that the new Worker config already carries as vars are not put as secrets', () => {
  assert.deepEqual(planPuts(['CLUED_WEB_ORIGINS', 'CLUED_DB_GATEWAY_TOKEN'], ['WHIMWREN_WEB_ORIGINS']).map((p) => p.newName), ['WHIMWREN_DB_GATEWAY_TOKEN']);
});

test('moveSecrets puts every value under its new name from the sealed boxes and a dry run puts nothing', async () => {
  const { publicKey, privateKey } = await generateRecipient();
  const boxes = { CLUED_STORAGE_VAULT_KEYS: await seal(publicKey, 'k1'), KOOYUMI_OAUTH_ORIGIN: await seal(publicKey, 'k2') };
  const puts = [];
  const put = async (worker, name, value) => { puts.push([worker, name, value]); };
  const names = await moveSecrets({ newWorker: 'whimwren-cloud', boxes, privateKey, put });
  assert.deepEqual(names, ['WHIMWREN_ALT_OAUTH_ORIGIN', 'WHIMWREN_STORAGE_VAULT_KEYS']);
  assert.deepEqual(puts.sort(), [['whimwren-cloud', 'WHIMWREN_ALT_OAUTH_ORIGIN', 'k2'], ['whimwren-cloud', 'WHIMWREN_STORAGE_VAULT_KEYS', 'k1']]);
  puts.length = 0;
  await moveSecrets({ newWorker: 'whimwren-cloud', boxes, privateKey, put, dryRun: true });
  assert.equal(puts.length, 0);
});

// Task 489152fa B5a PR-B1: after the puts the job reads the new Worker's names back; a gap is a failure that
// names the missing names and nothing else (no value ever reaches the message).
test('a name missing on the new Worker fails the read-back and the error carries names only', async () => {
  const expected = ['WHIMWREN_STORAGE_VAULT_KEYS', 'GITHUB_WEBHOOK_SECRET'];
  await assert.doesNotReject(verifyMoved({ newWorker: 'whimwren-cloud', expected, list: async () => new Set(expected) }));
  await assert.rejects(
    verifyMoved({ newWorker: 'whimwren-cloud', expected, list: async () => new Set(['WHIMWREN_STORAGE_VAULT_KEYS']) }),
    (error) => {
      assert.match(error.message, /whimwren-cloud/);
      assert.match(error.message, /GITHUB_WEBHOOK_SECRET/);
      assert.ok(!/vault-key-value|whsec_|k1|k2/.test(error.message), `the error carries a value: ${error.message}`);
      return true;
    });
});

test('wrangler runs under $WHIMWREN_NODE_BIN and the lockfile cli.js, never through npx', () => {
  const cli = path.join('apps', 'whimwren-cloud', 'node_modules', 'wrangler', 'wrangler-dist', 'cli.js');
  const calls = [];
  const spawn = (bin, argv, options) => { calls.push({ bin, argv, options }); return { status: 0, stdout: '', stderr: '' }; };
  wrangler(['secret', 'list', '--name', 'whimwren-cloud'], { env: { WHIMWREN_NODE_BIN: '/opt/node/bin/node' }, input: 'v', spawn });
  const call = calls[0];
  assert.equal(call.bin, '/opt/node/bin/node', 'the node binary comes from $WHIMWREN_NODE_BIN');
  assert.equal(path.basename(call.argv[0]), 'cli.js');
  assert.ok(call.argv[0].endsWith(path.normalize(cli)), `not the lockfile cli.js: ${call.argv[0]}`);
  assert.deepEqual(call.argv.slice(1), ['secret', 'list', '--name', 'whimwren-cloud']);
  assert.ok(!call.argv.includes('npx') && !call.argv.includes('--yes'), 'no npx, no --yes');
  assert.notEqual(call.options.shell, true, 'no shell');
  assert.equal(call.options.input, 'v', 'the value still goes in on stdin');
  calls.length = 0;
  wrangler(['secret', 'list'], { env: {}, spawn });
  assert.equal(calls[0].bin, process.execPath, 'without $WHIMWREN_NODE_BIN the running node is used');
  // Whimwren rename: the old $CLUED_NODE_BIN is no longer read.
  calls.length = 0;
  wrangler(['secret', 'list'], { env: { CLUED_NODE_BIN: '/opt/old/bin/node' }, spawn });
  assert.equal(calls[0].bin, process.execPath, 'the old $CLUED_NODE_BIN is ignored');
});

test('the placeholder check accepts a public key with a double underscore and still catches each unfilled placeholder', () => {
  assert.deepEqual(exportSource.match(/__[A-Z_]+__/g), PLACEHOLDERS, 'the list names every placeholder of the template');
  const source = buildExportModule(exportSource, { publicKey: 'AB__cd-EF', notAfterMs: 1, nonce: 'n1' });
  assert.ok(source.includes('AB__cd-EF'));
  assert.deepEqual(unfilled(source), []);
  for (const name of PLACEHOLDERS) assert.deepEqual(unfilled(source + name), [name]);
});

test('the export module seals every movable string binding, refuses a wrong nonce and refuses after its expiry', async () => {
  const { publicKey, privateKey } = await generateRecipient();
  const source = buildExportModule(exportSource, { publicKey, notAfterMs: 8.64e15, nonce: 'n1' });
  assert.deepEqual(unfilled(source), []);
  const mod = await loadModule(source);
  const env = { CLUED_DB_GATEWAY_TOKEN: 'gw', KOOYUMI_OAUTH_KV: { get() {} }, ASSETS: 'not movable', PLAIN: 'x' };
  assert.equal((await mod.default.fetch(new Request('https://x/', { method: 'POST', headers: { 'x-export-nonce': 'bad' } }), env)).status, 404);
  assert.equal((await mod.default.fetch(new Request('https://x/', { method: 'GET', headers: { 'x-export-nonce': 'n1' } }), env)).status, 404);
  const ok = await mod.default.fetch(new Request('https://x/', { method: 'POST', headers: { 'x-export-nonce': 'n1' } }), env);
  const body = await ok.json();
  assert.deepEqual(Object.keys(body.boxes), ['CLUED_DB_GATEWAY_TOKEN']);
  assert.ok(!JSON.stringify(body).includes('"gw"'));
  assert.equal(await open(privateKey, body.boxes.CLUED_DB_GATEWAY_TOKEN), 'gw');
  const expired = buildExportModule(exportSource, { publicKey, notAfterMs: 1, nonce: 'n1' });
  const old = await loadModule(expired);
  assert.equal((await old.default.fetch(new Request('https://x/', { method: 'POST', headers: { 'x-export-nonce': 'n1' } }), env)).status, 410);
});

// Task 489152fa B5a PR-B1 fix1: the main-flow callbacks now live as exported functions with an injectable spawn, so
// the real call shape is testable. The put callback must reach spawnSync with the value on stdin (options.input) and
// no shell — the value must never travel as the options argument (that left stdin empty).
test('the put callback puts under the new name with the value on stdin and no shell', () => {
  const calls = [];
  const spawn = (bin, argv, options) => { calls.push({ bin, argv, options }); return { status: 0, stdout: '', stderr: '' }; };
  putSecret({ worker: 'whimwren-cloud', name: 'WHIMWREN_STORAGE_VAULT_KEYS', value: 'the-value', env: { WHIMWREN_NODE_BIN: '/opt/node/bin/node' }, spawn });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, '/opt/node/bin/node');
  assert.deepEqual(calls[0].argv.slice(1), ['secret', 'put', 'WHIMWREN_STORAGE_VAULT_KEYS', '--name', 'whimwren-cloud']);
  assert.equal(calls[0].options.input, 'the-value', 'the value goes in on stdin, not as the options argument');
  assert.notEqual(calls[0].options.shell, true, 'no shell');
  assert.throws(() => putSecret({ worker: 'whimwren-cloud', name: 'WHIMWREN_X', value: 'v', spawn: () => ({ status: 1, stdout: '', stderr: '' }) }),
    /secret put failed for WHIMWREN_X/, 'a non-zero put fails with the name only');
});

// Task 8d50334b fix 4: wrangler 4.169.1's `secret list` defaults to --format json and prints
// [{"name":…,"type":…}]. The table fixture this test used to carry is a format that version never prints, so the
// read-back now asks for JSON explicitly and parses it; a failure carries the wrangler output (names and types only).
test('the list callback reads the new Worker back as JSON and fails with the wrangler output on a non-zero status', () => {
  const calls = [];
  const json = '[\n  {\n    "name": "GITHUB_WEBHOOK_SECRET",\n    "type": "secret_text"\n  }\n]\n';
  const spawn = (bin, argv) => { calls.push(argv); return { status: 0, stdout: json, stderr: '' }; };
  const names = listSecretNames({ worker: 'whimwren-cloud', spawn });
  assert.deepEqual(calls[0].slice(1), ['secret', 'list', '--name', 'whimwren-cloud', '--format', 'json']);
  assert.deepEqual([...names], ['GITHUB_WEBHOOK_SECRET']);
  assert.throws(() => listSecretNames({ worker: 'whimwren-cloud', spawn: () => ({ status: 1, stdout: '', stderr: 'X [ERROR] Worker "w" not found' }) }),
    (error) => {
      assert.match(error.message, /secret list failed/);
      assert.match(error.message, /not found/);
      return true;
    });
});

// Task 489152fa B5a PR-B1 fix1: the five text vars in apps/clued-cloud/wrangler.production.jsonc are URLs/flags, not
// secrets. A name the Worker config carries as a var — under its old name or its new name — is never put as a secret.
test('text vars are skipped whether the config carries their old or their new name', () => {
  const textVars = ['KOOYUMI_OAUTH_ORIGIN', 'CLUED_WEB_ORIGINS', 'CLUED_MODEL_DOMAIN_SOURCE_V1',
    'CLUED_MODEL_DOMAIN_BOOTSTRAP_REQUEST_V1', 'CLUED_OWNER_NOTIFY_WAKE_URL'];
  assert.deepEqual(planPuts(textVars, textVars), [], 'old names in varNames are skipped');
  assert.deepEqual(planPuts(textVars, textVars.map(newSecretName)), [], 'new names in varNames are skipped too');
  assert.equal(planPuts(textVars).length, 5, 'without any varNames they would all move, so the skip is what holds them back');
});

// Task 99015598: the two console plain-text vars of clued-cloud (flag and main issuer address) are text vars too and
// now live in the config: seven names, not five. The four tool flags lost the same way (PROJECT_VIEWS_V2,
// WHIMWREN_DEVELOPMENT_CONTEXT_V14, WHIMWREN_OWNER_REQUESTS_V1, WHIMWREN_STORAGE_BINARY_V1) make it eleven.
// B6 PR-6b adds WHIMWREN_COM_OAUTH_ORIGIN (the whimwren.com issuer origin), making it twelve.
// B8-I (489152fa) retires WHIMWREN_OAUTH_ORIGIN and WHIMWREN_ALT_OAUTH_ORIGIN (the parked pixelgrav.com issuers): ten.
// Contract v81 (a8bc51fa) adds WHIMWREN_RESPONSE_REMINDERS_V1 (key reminders in responses): eleven.
// Task 1f0a73f9 (M2 issuance) adds WHIMWREN_MODEL_M2_ISSUANCE_V1 (production M2 qualification issuer switch): twelve.
test('readVarNames reads exactly the real wrangler.production.jsonc twelve text vars', () => {
  const names = readVarNames(fileURLToPath(new URL('../wrangler.production.jsonc', import.meta.url)));
  assert.deepEqual(names.slice().sort(), ['PROJECT_VIEWS_V2',
    'WHIMWREN_COM_OAUTH_ORIGIN', 'WHIMWREN_DELEGATED_OAUTH_V12', 'WHIMWREN_DEVELOPMENT_CONTEXT_V14', 'WHIMWREN_MODEL_DOMAIN_BOOTSTRAP_REQUEST_V1',
    'WHIMWREN_MODEL_DOMAIN_SOURCE_V1', 'WHIMWREN_MODEL_M2_ISSUANCE_V1', 'WHIMWREN_OWNER_NOTIFY_WAKE_URL',
    'WHIMWREN_OWNER_REQUESTS_V1', 'WHIMWREN_RESPONSE_REMINDERS_V1', 'WHIMWREN_STORAGE_BINARY_V1', 'WHIMWREN_WEB_ORIGINS']);
});

// Task 8d50334b fix 2: the old Worker consumes a queue and carries a cron trigger, and a version without the two
// handlers may be refused at upload (unconfirmed). This version is never deployed, so the platform never delivers
// queue messages or cron invocations to it; the handlers only answer a possible handler check.
test('the export module declares queue and scheduled handlers and queue only retries the batch', async () => {
  const { publicKey } = await generateRecipient();
  const source = buildExportModule(exportSource, { publicKey, notAfterMs: 8.64e15, nonce: 'n1' });
  const mod = await loadModule(source);
  assert.equal(typeof mod.default.queue, 'function', 'the export module must declare a queue handler');
  assert.equal(typeof mod.default.scheduled, 'function', 'the export module must declare a scheduled handler');
  const calls = [];
  const batch = { retryAll: () => calls.push('retryAll'), ack: () => calls.push('ack'), ackAll: () => calls.push('ackAll') };
  mod.default.queue(batch);
  assert.deepEqual(calls, ['retryAll'], 'queue only calls retryAll: never ack, never ackAll');
  assert.doesNotThrow(() => mod.default.scheduled());
});

// Task 8d50334b fixes 3/5/7: the whole main flow behind runMove, with a fake spawn and a fake fetch. Nothing here
// touches Cloudflare: the deploy token is fake and the preview POST runs the uploaded module locally.
const FAKE_TOKEN = 'fake-deploy-token-8d50334b';
const UPLOAD_STDOUT = 'Current Version ID: deadbeef-0000\nWorker Version ID: 1234abcd-1111\nTotal Upload: 1 KiB / gzip: 1 KiB\nVersion Preview URL: https://1234abcd-clued-cloud.acct.workers.dev\n';
async function moveFixture({ upload = { status: 0, stdout: UPLOAD_STDOUT, stderr: '' }, before = { enabled: false, previews_enabled: false } } = {}) {
  const sequence = [];
  const puts = [];
  const logged = [];
  const uploadedSources = {};
  const env = { CLOUDFLARE_API_TOKEN: FAKE_TOKEN, CLOUDFLARE_ACCOUNT_ID: 'acct-1', RUNNER_TEMP: await mkdtemp(path.join(os.tmpdir(), 'run-move-')) };
  const spawn = (bin, argv, options) => {
    const args = argv.slice(1);
    if (args[0] === 'versions' && args[1] === 'upload') {
      const configPath = args[args.indexOf('--config') + 1];
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      assert.deepEqual(Object.keys(config).sort(), ['compatibility_date', 'main', 'name'], 'the temporary config carries only name, main and compatibility_date');
      assert.equal(config.name, 'clued-cloud');
      const dir = path.dirname(configPath);
      uploadedSources.export = readFileSync(path.join(dir, 'export.mjs'), 'utf8');
      uploadedSources.seal = readFileSync(path.join(dir, 'seal.mjs'), 'utf8');
      uploadedSources['secret-names'] = readFileSync(path.join(dir, 'secret-names.mjs'), 'utf8');
      sequence.push('versions upload');
      return upload;
    }
    if (args[0] === 'secret' && args[1] === 'put') {
      sequence.push('secret put');
      puts.push([args[2], options.input]);
      return { status: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'secret' && args[1] === 'list') {
      sequence.push('secret list');
      return { status: 0, stdout: JSON.stringify(puts.map(([name]) => ({ name, type: 'secret_text' }))), stderr: '' };
    }
    throw new Error(`unexpected spawn: ${args.join(' ')}`);
  };
  const previewDir = await mkdtemp(path.join(os.tmpdir(), 'preview-module-'));
  const fetchImpl = async (url, options = {}) => {
    if (url.includes('/workers/scripts/clued-cloud/subdomain')) {
      assert.equal(options.headers.Authorization, `Bearer ${FAKE_TOKEN}`, 'the API request carries the deploy token');
      if ((options.method ?? 'GET') === 'GET') {
        sequence.push('subdomain GET');
        return new Response(JSON.stringify({ success: true, result: before }), { headers: { 'content-type': 'application/json' } });
      }
      const body = JSON.parse(options.body);
      sequence.push(`subdomain POST ${body.previews_enabled}`);
      return new Response(JSON.stringify({ success: true, result: { enabled: body.enabled, previews_enabled: body.previews_enabled } }), { headers: { 'content-type': 'application/json' } });
    }
    if (url.startsWith('https://1234abcd-clued-cloud.acct.workers.dev')) {
      sequence.push('preview POST');
      for (const [file, source] of Object.entries(uploadedSources)) await writeFile(path.join(previewDir, `${file}.mjs`), source);
      const mod = await import(pathToFileURL(path.join(previewDir, 'export.mjs')).href);
      return mod.default.fetch(new Request(url, { method: 'POST', headers: { 'x-export-nonce': options.headers['x-export-nonce'] } }),
        { CLUED_DB_GATEWAY_TOKEN: 'gw-value-1', GITHUB_WEBHOOK_SECRET: 'whsec_v2' });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  const cleanup = async () => {
    await rm(env.RUNNER_TEMP, { recursive: true, force: true });
    await rm(previewDir, { recursive: true, force: true });
  };
  return { sequence, puts, logged, env, spawn, fetchImpl, cleanup };
}

test('runMove uploads, opens the preview window only for the export, fetches the boxes, closes the switch before the first put and moves every name', async () => {
  assert.equal(typeof migrate.runMove, 'function', 'migrate.mjs must export runMove so the main flow is testable');
  const fixture = await moveFixture();
  const names = await migrate.runMove({ oldWorker: 'clued-cloud', newWorker: 'whimwren-cloud', env: fixture.env, spawn: fixture.spawn, fetchImpl: fixture.fetchImpl, log: (text) => fixture.logged.push(String(text)), sleep: async () => {} });
  assert.deepEqual(fixture.sequence, ['subdomain GET', 'subdomain POST true', 'versions upload', 'preview POST', 'subdomain POST false', 'secret put', 'secret put', 'secret list'],
    'the switch is closed again before the first put and the read-back follows');
  assert.deepEqual(fixture.puts, [['WHIMWREN_DB_GATEWAY_TOKEN', 'gw-value-1'], ['GITHUB_WEBHOOK_SECRET', 'whsec_v2']]);
  assert.deepEqual(names, ['GITHUB_WEBHOOK_SECRET', 'WHIMWREN_DB_GATEWAY_TOKEN']);
  for (const text of fixture.logged) {
    assert.ok(!text.includes('gw-value-1') && !text.includes('whsec_v2') && !text.includes(FAKE_TOKEN), `the log carries a secret or the token: ${text}`);
  }
  await fixture.cleanup();
});

// Task 8d50334b fix 1: when versions upload fails, the error carries the wrangler stdout and stderr in full, the
// preview window is still closed again, and no value is ever put.
test('a failed versions upload rejects with the wrangler output and still closes the preview window', async () => {
  assert.equal(typeof migrate.runMove, 'function', 'migrate.mjs must export runMove so the main flow is testable');
  const fixture = await moveFixture({ upload: { status: 1, stdout: 'Total Upload: 1 KiB', stderr: 'X [ERROR] A request to the Cloudflare API failed. [code: 10021]' } });
  await assert.rejects(migrate.runMove({ oldWorker: 'clued-cloud', newWorker: 'whimwren-cloud', env: fixture.env, spawn: fixture.spawn, fetchImpl: fixture.fetchImpl, log: () => {}, sleep: async () => {} }),
    (error) => {
      assert.match(error.message, /versions upload/);
      assert.match(error.message, /code: 10021/);
      assert.match(error.message, /Total Upload/);
      assert.ok(!error.message.includes(FAKE_TOKEN), `the error carries the token: ${error.message}`);
      return true;
    });
  assert.deepEqual(fixture.sequence, ['subdomain GET', 'subdomain POST true', 'versions upload', 'subdomain POST false'], 'the switch is closed again after the failure');
  assert.deepEqual(fixture.puts, [], 'nothing was put');
  await fixture.cleanup();
});

test('an upload without a preview URL fails with the full upload output and still closes the preview window', async () => {
  assert.equal(typeof migrate.runMove, 'function', 'migrate.mjs must export runMove so the main flow is testable');
  const fixture = await moveFixture({ upload: { status: 0, stdout: 'Current Version ID: deadbeef-0000\nTotal Upload: 1 KiB\n', stderr: '' } });
  await assert.rejects(migrate.runMove({ oldWorker: 'clued-cloud', newWorker: 'whimwren-cloud', env: fixture.env, spawn: fixture.spawn, fetchImpl: fixture.fetchImpl, log: () => {}, sleep: async () => {} }),
    (error) => {
      assert.match(error.message, /no preview URL/);
      assert.match(error.message, /Total Upload: 1 KiB/);
      return true;
    });
  assert.deepEqual(fixture.sequence, ['subdomain GET', 'subdomain POST true', 'versions upload', 'subdomain POST false'], 'the switch is closed again after the failure');
  await fixture.cleanup();
});

test('a preview window that is already open is never toggled', async () => {
  assert.equal(typeof migrate.runMove, 'function', 'migrate.mjs must export runMove so the main flow is testable');
  const fixture = await moveFixture({ before: { enabled: false, previews_enabled: true } });
  const names = await migrate.runMove({ oldWorker: 'clued-cloud', newWorker: 'whimwren-cloud', env: fixture.env, spawn: fixture.spawn, fetchImpl: fixture.fetchImpl, log: () => {}, sleep: async () => {} });
  assert.deepEqual(fixture.sequence, ['subdomain GET', 'versions upload', 'preview POST', 'secret put', 'secret put', 'secret list'], 'no subdomain POST at all when previews are already on');
  assert.deepEqual(names, ['GITHUB_WEBHOOK_SECRET', 'WHIMWREN_DB_GATEWAY_TOKEN']);
  await fixture.cleanup();
});

// Task 8d50334b fix 6: `secret put` trims a value's trailing whitespace, so one ragged value refuses the whole move
// before any put: better to stop than to alter a production secret silently.
test('moveSecrets refuses a value with trailing whitespace before any put and names it without the value', async () => {
  const { publicKey, privateKey } = await generateRecipient();
  const boxes = { CLUED_VAULT_KEY: await seal(publicKey, 'abc\n'), GITHUB_WEBHOOK_SECRET: await seal(publicKey, 'whsec_ok') };
  const puts = [];
  const put = async (worker, name, value) => { puts.push([name, value]); };
  await assert.rejects(moveSecrets({ newWorker: 'whimwren-cloud', boxes, privateKey, put }), (error) => {
    assert.match(error.message, /CLUED_VAULT_KEY/);
    assert.ok(!error.message.includes('abc'), `the error carries the value: ${error.message}`);
    return true;
  });
  assert.equal(puts.length, 0, 'nothing was put');
});