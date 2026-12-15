import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateRecipient, open, seal } from '../scripts/secret-migration/seal.mjs';
import { newSecretName } from '../scripts/secret-migration/secret-names.mjs';
import { buildExportModule, moveSecrets, planPuts } from '../scripts/secret-migration/migrate.mjs';
import { readWranglerConfig } from '../scripts/projection-postflight.mjs';

const sealPath = fileURLToPath(new URL('../scripts/secret-migration/seal.mjs', import.meta.url));
async function loadModule(source) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'export-module-'));
  await copyFile(sealPath, path.join(dir, 'seal.mjs'));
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

test('production configs name the new Workers, keep every old route, add whimwren.com, and send the producer to the new queue and bucket', async () => {
  const cloud = await readWranglerConfig(fileURLToPath(new URL('../wrangler.production.jsonc', import.meta.url)));
  assert.equal(cloud.name, 'whimwren-cloud');
  const patterns = cloud.routes.map((r) => r.pattern);
  for (const old of ['clued.pixelgrav.com', 'kooyumi.pixelgrav.com', 'kooyomi.com', 'whimwren.com', 'dev.whimwren.com']) assert.ok(patterns.includes(old), old);
  assert.ok(cloud.vars.WHIMWREN_WEB_ORIGINS.split(',').includes('https://whimwren.com'));
  assert.ok(cloud.vars.WHIMWREN_WEB_ORIGINS.split(',').includes('https://dev.whimwren.com'));
  assert.deepEqual(cloud.queues.producers, [{ binding: 'WHIMWREN_STORAGE_JOB_QUEUE', queue: 'whimwren-storage-jobs' }]);
  assert.deepEqual(cloud.queues.consumers.map((c) => c.queue), ['whimwren-storage-jobs']);
  assert.deepEqual(cloud.r2_buckets, [{ binding: 'WHIMWREN_STORAGE_STAGING', bucket_name: 'whimwren-storage-staging' }]);
  assert.deepEqual(cloud.services.map((s) => s.service), ['whimwren-connect', 'whimwren-storage-pdf']);
});
