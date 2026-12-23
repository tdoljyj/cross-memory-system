// Whimwren rename B7-1d (config/whimwren-rename-map.json b4-train-branch): the landing port and the shared train ports know the
// renamed staging refs (whimwren-train/staging, whimwren-train/staging-hosted, whimwren-train/staging.tmp) beside the old ones,
// by explicit enumeration. An intent without stagingRef still means the old refs/heads/clued-train/staging.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import * as L from '../src/independent-control-checks-v2/train-landing.mjs';
import { createLandingPort, LANDING_PERMISSIONS } from '../src/independent-control-checks-v2/train-landing-port.mjs';

const sha = n => n.toString(16).padStart(40, '0');
const T = sha(1), S2 = sha(6), G = sha(20), STAGED = sha(23), W = sha(30), WH = sha(31);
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

test('B7-1d constants: four staging refs by full name, the absent meaning is the old staging ref', () => {
  assert.deepEqual(L.STAGING_FULL_REFS, ['refs/heads/clued-train/staging', 'refs/heads/clued-train/staging-hosted',
    'refs/heads/whimwren-train/staging', 'refs/heads/whimwren-train/staging-hosted']);
  assert.deepEqual(L.HOSTED_STAGING_FULL_REFS, ['refs/heads/clued-train/staging-hosted', 'refs/heads/whimwren-train/staging-hosted']);
  assert.equal(L.LEGACY_STAGING_FULL_REF, 'refs/heads/clued-train/staging');
  assert.equal(L.GENERATION_REF, 'heads/clued-train/generation', 'the generation fence keeps its name');
});

test('B7-1d landing port: stageIntent pushes the recorded new ref; no stagingRef is the old ref; staging.tmp and others are refused', async () => {
  const { calls, port: p } = port();
  for (const [stagingRef, pushed] of [[undefined, 'refs/heads/clued-train/staging'], ['refs/heads/whimwren-train/staging', null],
    ['refs/heads/whimwren-train/staging-hosted', null], ['refs/heads/clued-train/staging-hosted', null]]) {
    assert.deepEqual(await p.stageIntent({ testSha: S2, stagingBeforeOid: T, generationRefOid: G, stagedRefOid: STAGED,
      effectId: 'a'.repeat(64), ...(stagingRef ? { stagingRef } : {}) }), { acknowledged: true });
    assert.deepEqual(calls.at(-1)[2].variables.input.refUpdates[0], { name: pushed ?? stagingRef, beforeOid: T, afterOid: S2, force: true });
  }
  const n = calls.length;
  for (const stagingRef of ['refs/heads/whimwren-train/staging.tmp', 'refs/heads/whimwren-train/generation', 'refs/heads/whimwren-train/x'])
    await assert.rejects(p.stageIntent({ testSha: S2, stagingBeforeOid: T, generationRefOid: G, stagedRefOid: STAGED, effectId: 'b'.repeat(64), stagingRef }),
      /LANDING_REF_REFUSED/);
  assert.equal(calls.length, n, 'refused before anything was sent');
});

test('B7-1d landing port: pointRef takes both staging names and both staging.tmp names, nothing else of whimwren-train/', async () => {
  const { calls, port: p } = port();
  for (const ref of [L.STAGING_REF, L.STAGING_TMP_REF, L.WHIMWREN_STAGING_REF, L.WHIMWREN_STAGING_TMP_REF]) {
    await p.pointRef(ref, S2);
    assert.deepEqual(calls.at(-1), ['PATCH', `/repos/${REPO}/git/refs/${ref}`, { sha: S2, force: true }]);
  }
  const n = calls.length;
  for (const ref of ['heads/whimwren-train/x', 'heads/whimwren-train/generation', L.WHIMWREN_STAGING_HOSTED_REF])
    await assert.rejects(p.pointRef(ref, S2), /LANDING_REF_REFUSED/);
  assert.equal(calls.length, n);
});

test('B7-1d landing port: readTrainRefs reads all four staging refs; stagingSha stays the old staging ref', async () => {
  const at = oid => ({ target: { oid } });
  const { port: p } = port({ graphqlRefs: { main: at(T), generation: at(G), staging: at(S2), stagingHosted: null,
    stagingWhimwren: at(W), stagingHostedWhimwren: at(WH) } });
  assert.deepEqual(await p.readTrainRefs(), { mainSha: T, generationRefOid: G, stagingSha: S2, stagingHostedSha: L.ABSENT_OID,
    stagingShas: { 'refs/heads/clued-train/staging': S2, 'refs/heads/clued-train/staging-hosted': L.ABSENT_OID,
      'refs/heads/whimwren-train/staging': W, 'refs/heads/whimwren-train/staging-hosted': WH } });
  const { port: missing } = port({ graphqlRefs: { main: at(T), generation: at(G), staging: at(S2), stagingHosted: null } });
  await assert.rejects(missing.readTrainRefs(), /LANDING_REF_UNCONFIRMED/, 'a reply without the new refs is not a complete read');
});
