// The landing port writes and reads the train's refs under whimwren-train/ only, by explicit enumeration.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import * as L from '../src/independent-control-checks-v2/train-landing.mjs';
import { createLandingPort, LANDING_PERMISSIONS } from '../src/independent-control-checks-v2/train-landing-port.mjs';

const sha = n => n.toString(16).padStart(40, '0');
const T = sha(1), S2 = sha(6), G = sha(20), STAGED = sha(23), DONE = sha(24);
const REPO = 'tdoljyj/cross-memory-system', HOSTED_EXECUTOR = 5164952, NOW = Date.parse('2026-12-23T00:00:00.000Z');

function port({ graphqlRefs = null } = {}) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const calls = [];
  const reply = (status, body) => ({ status, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, o) => {
    const body = o.body ? JSON.parse(o.body) : null;
    calls.push([o.method, url.replace('https://api.github.com', ''), body]);
    if (url.endsWith('/app')) return reply(200, { id: HOSTED_EXECUTOR });
    if (url.includes('/access_tokens')) return reply(201, { token: 't', expires_at: new Date(NOW + 3_000_000).toISOString(),
      permissions: { ...LANDING_PERMISSIONS, metadata: 'read' }, repositories: [{ id: 11, full_name: REPO, node_id: 'R_fixture' }] });
    if (url.endsWith('/graphql') && body.query.startsWith('query')) return reply(200, { data: { repository: { id: 'R_fixture', ...graphqlRefs } } });
    if (url.endsWith('/graphql')) return reply(200, { data: { updateRefs: { clientMutationId: body.variables.input.clientMutationId } } });
    if (url.endsWith('/merges')) return reply(201, { sha: S2 });
    return reply(200, { object: { sha: body.sha } });
  };
  return { calls, port: createLandingPort({ repository: REPO, repositoryId: 11, appId: HOSTED_EXECUTOR, installationId: 22,
    privateKeyProvider: async () => pem, fetchImpl, clock: () => NOW, hostedExecutor: true }) };
}

test('the staging refs: two by full name, the absent meaning is the node one', () => {
  assert.deepEqual(L.STAGING_FULL_REFS, ['refs/heads/whimwren-train/staging', 'refs/heads/whimwren-train/staging-hosted']);
  assert.equal(L.STAGING_FULL_REF, 'refs/heads/whimwren-train/staging');
  assert.equal(L.GENERATION_REF, 'heads/whimwren-train/generation');
  assert.equal(L.BATCH_TMP_PREFIX, 'heads/whimwren-train/tmp/');
});

test('stageIntent pushes the recorded ref; no stagingRef is the node one; every other ref is refused before anything is sent', async () => {
  const { calls, port: p } = port();
  for (const stagingRef of [undefined, ...L.STAGING_FULL_REFS]) {
    assert.deepEqual(await p.stageIntent({ testSha: S2, stagingBeforeOid: T, generationRefOid: G, stagedRefOid: STAGED,
      effectId: 'a'.repeat(64), ...(stagingRef ? { stagingRef } : {}) }), { acknowledged: true });
    assert.deepEqual(calls.at(-1)[2].variables.input.refUpdates, [
      { name: stagingRef ?? L.STAGING_FULL_REF, beforeOid: T, afterOid: S2, force: true },
      { name: 'refs/heads/whimwren-train/generation', beforeOid: G, afterOid: STAGED, force: false }]);
  }
  const n = calls.length;
  for (const stagingRef of ['refs/heads/whimwren-train/staging.tmp', 'refs/heads/whimwren-train/generation', 'refs/heads/other-train/staging'])
    await assert.rejects(p.stageIntent({ testSha: S2, stagingBeforeOid: T, generationRefOid: G, stagedRefOid: STAGED, effectId: 'b'.repeat(64), stagingRef }),
      /LANDING_REF_REFUSED/);
  assert.equal(calls.length, n);
});

test('pointRef takes the staging ref and staging.tmp, nothing else', async () => {
  const { calls, port: p } = port();
  for (const ref of [L.STAGING_REF, L.STAGING_TMP_REF]) {
    await p.pointRef(ref, S2);
    assert.deepEqual(calls.at(-1), ['PATCH', `/repos/${REPO}/git/refs/${ref}`, { sha: S2, force: true }]);
  }
  const n = calls.length;
  for (const ref of ['heads/whimwren-train/x', L.GENERATION_REF, L.STAGING_HOSTED_REF, 'heads/other-train/staging'])
    await assert.rejects(p.pointRef(ref, S2), /LANDING_REF_REFUSED/);
  assert.equal(calls.length, n);
});

test('readTrainRefs reads main, the generation and the two staging refs; a reply without one of them is not a complete read', async () => {
  const at = oid => ({ target: { oid } });
  const full = { main: at(T), generation: at(G), staging: at(S2), stagingHosted: null };
  assert.deepEqual(await port({ graphqlRefs: full }).port.readTrainRefs(),
    { mainSha: T, generationRefOid: G, stagingSha: S2, stagingHostedSha: L.ABSENT_OID });
  assert.equal((await port({ graphqlRefs: { ...full, generation: null } }).port.readTrainRefs()).generationRefOid, L.ABSENT_OID);
  for (const name of Object.keys(full)) {
    const { [name]: _, ...rest } = full;
    await assert.rejects(port({ graphqlRefs: rest }).port.readTrainRefs(), /LANDING_REF_UNCONFIRMED/, name);
  }
});

test('activate, invalidate and land move the one generation ref; no update deletes a ref', async () => {
  const { calls, port: p } = port();
  const names = () => calls.at(-1)[2].variables.input.refUpdates.map(u => u.name);
  await p.activateGeneration({ beforeOid: G, afterOid: STAGED, effectId: 'a'.repeat(64) });
  assert.deepEqual(names(), [`refs/${L.GENERATION_REF}`]);
  await p.invalidateGeneration({ beforeOid: G, afterOid: STAGED, effectId: 'a'.repeat(64) });
  assert.deepEqual(names(), [`refs/${L.GENERATION_REF}`]);
  await p.landIntent({ baseSha: T, testSha: S2, generationRefOid: G, landedRefOid: DONE, effectId: 'b'.repeat(64) });
  assert.deepEqual(names(), ['refs/heads/main', `refs/${L.GENERATION_REF}`]);
  await assert.rejects(p.invalidateGeneration({ beforeOid: G, afterOid: L.ABSENT_OID, effectId: 'c'.repeat(64) }), /LANDING_REF_REFUSED/);
});

test('B7-2 landing port: batch tmp refs and staging.tmp merges are written under whimwren-train/', async () => {
  const { calls, port: p } = port();
  const batchId = 'e'.repeat(64);
  await p.prepareBatchTmp({ batchId, generation: 2, baseSha: T });
  assert.deepEqual(calls.at(-1)[2].variables.input.refUpdates, [{ name: `refs/heads/whimwren-train/tmp/${batchId}/2`,
    beforeOid: L.ABSENT_OID, afterOid: T, force: false }]);
  await p.mergeIntoBatchTmp({ batchId, generation: 2, headSha: S2, message: 'm' });
  assert.equal(calls.at(-1)[2].base, `whimwren-train/tmp/${batchId}/2`);
  await p.mergeIntoTmp(S2, 'm');
  assert.equal(calls.at(-1)[2].base, 'whimwren-train/staging.tmp');
});
