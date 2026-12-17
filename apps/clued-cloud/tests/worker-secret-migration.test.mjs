import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateRecipient, open, seal } from '../scripts/secret-migration/seal.mjs';
import { isMovableName, newSecretName } from '../scripts/secret-migration/secret-names.mjs';
import { buildExportModule, moveSecrets, planPuts, verifyMoved, wrangler } from '../scripts/secret-migration/migrate.mjs';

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

test('wrangler runs under $CLUED_NODE_BIN and the lockfile cli.js, never through npx', () => {
  const cli = path.join('apps', 'clued-cloud', 'node_modules', 'wrangler', 'wrangler-dist', 'cli.js');
  const calls = [];
  const spawn = (bin, argv, options) => { calls.push({ bin, argv, options }); return { status: 0, stdout: '', stderr: '' }; };
  wrangler(['secret', 'list', '--name', 'whimwren-cloud'], { env: { CLUED_NODE_BIN: '/opt/node/bin/node' }, input: 'v', spawn });
  const call = calls[0];
  assert.equal(call.bin, '/opt/node/bin/node', 'the node binary comes from $CLUED_NODE_BIN');
  assert.equal(path.basename(call.argv[0]), 'cli.js');
  assert.ok(call.argv[0].endsWith(path.normalize(cli)), `not the lockfile cli.js: ${call.argv[0]}`);
  assert.deepEqual(call.argv.slice(1), ['secret', 'list', '--name', 'whimwren-cloud']);
  assert.ok(!call.argv.includes('npx') && !call.argv.includes('--yes'), 'no npx, no --yes');
  assert.notEqual(call.options.shell, true, 'no shell');
  assert.equal(call.options.input, 'v', 'the value still goes in on stdin');
  calls.length = 0;
  wrangler(['secret', 'list'], { env: {}, spawn });
  assert.equal(calls[0].bin, process.execPath, 'without $CLUED_NODE_BIN the running node is used');
});

test('the export module seals every movable string binding, refuses a wrong nonce and refuses after its expiry', async () => {
  const { publicKey, privateKey } = await generateRecipient();
  const source = buildExportModule(exportSource, { publicKey, notAfterMs: 8.64e15, nonce: 'n1' });
  assert.ok(!source.includes('__'));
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