// Whimwren rename B7-1d (config/whimwren-rename-map.json b4-train-branch): the landing port and the shared train ports know the
// renamed staging refs (whimwren-train/staging, whimwren-train/staging-hosted, whimwren-train/staging.tmp) beside the old ones,
// by explicit enumeration. An intent without stagingRef still means the old refs/heads/clued-train/staging.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import * as L from '../src/independent-control-checks-v2/train-landing.mjs';
import { createLandingPort, LANDING_PERMISSIONS } from '../src/independent-control-checks-v2/train-landing-port.mjs';

const sha = n => n.toString(16).padStart(40, '0');
const T = sha(1), S2 = sha(6), G = sha(20), STAGED = sha(23), DONE = sha(24), W = sha(30), WH = sha(31);
const REPO = 'tdoljyj/cross-memory-system', HOSTED_EXECUTOR = 5164952, NOW = Date.parse('2026-12-23T00:00:00.000Z');

function port({ graphqlRefs = null, mutationReplies = [] } = {}) {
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
    if (url.endsWith('/graphql') && mutationReplies.length) return reply(...mutationReplies.shift());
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
  // B7-2: the generation fence and the batch tmp refs move to whimwren-train/; the old generation ref is read while it exists.
  assert.equal(L.GENERATION_REF, 'heads/whimwren-train/generation');
  assert.equal(L.LEGACY_GENERATION_REF, 'heads/clued-train/generation');
  assert.equal(L.BATCH_TMP_PREFIX, 'heads/whimwren-train/tmp/');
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
  const { port: p } = port({ graphqlRefs: { main: at(T), generation: at(G), generationLegacy: null, staging: at(S2), stagingHosted: null,
    stagingWhimwren: at(W), stagingHostedWhimwren: at(WH) } });
  assert.deepEqual(await p.readTrainRefs(), { mainSha: T, generationRefOid: G, stagingSha: S2, stagingHostedSha: L.ABSENT_OID,
    stagingShas: { 'refs/heads/clued-train/staging': S2, 'refs/heads/clued-train/staging-hosted': L.ABSENT_OID,
      'refs/heads/whimwren-train/staging': W, 'refs/heads/whimwren-train/staging-hosted': WH } });
  const { port: missing } = port({ graphqlRefs: { main: at(T), generation: at(G), generationLegacy: null, staging: at(S2), stagingHosted: null } });
  await assert.rejects(missing.readTrainRefs(), /LANDING_REF_UNCONFIRMED/, 'a reply without the new refs is not a complete read');
});

// B7-2（列车分支前缀 clued-train/ → whimwren-train/）：代次引用先新后旧，写入跟着读到的那条走；两条都不在即在新名下建；
// 每批临时引用和 staging.tmp 的写入都在新前缀下。
test('B7-2 landing port: the generation ref is the new one when present, the old one only while it alone exists', async () => {
  const at = oid => ({ target: { oid } });
  const rest = { main: at(T), staging: null, stagingHosted: null, stagingWhimwren: null, stagingHostedWhimwren: null };
  for (const [generation, generationLegacy, expectOid, expectRef] of [
    [at(G), null, G, 'refs/heads/whimwren-train/generation'],
    [null, at(G), G, 'refs/heads/clued-train/generation'],
    [at(G), at(sha(40)), G, 'refs/heads/whimwren-train/generation'],
    [null, null, L.ABSENT_OID, 'refs/heads/whimwren-train/generation']]) {
    const { calls, port: p } = port({ graphqlRefs: { ...rest, generation, generationLegacy } });
    assert.equal((await p.readTrainRefs()).generationRefOid, expectOid);
    await p.stageIntent({ testSha: S2, stagingBeforeOid: L.ABSENT_OID, generationRefOid: expectOid, stagedRefOid: STAGED,
      effectId: 'c'.repeat(64), stagingRef: 'refs/heads/whimwren-train/staging' });
    // 链在旧名上时，这一次更新建新名、删旧名；之后的写入都在新名上。
    const moves = expectRef === 'refs/heads/clued-train/generation';
    assert.deepEqual(calls.at(-1)[2].variables.input.refUpdates, [
      { name: 'refs/heads/whimwren-train/staging', beforeOid: L.ABSENT_OID, afterOid: S2, force: true },
      { name: 'refs/heads/whimwren-train/generation', beforeOid: moves ? L.ABSENT_OID : expectOid, afterOid: STAGED, force: false },
      ...(moves ? [{ name: expectRef, beforeOid: G, afterOid: L.ABSENT_OID, force: false }] : [])]);
    await p.activateGeneration({ beforeOid: STAGED, afterOid: DONE, effectId: 'd'.repeat(64) });
    assert.deepEqual(calls.at(-1)[2].variables.input.refUpdates.map(u => u.name), ['refs/heads/whimwren-train/generation']);
  }
  const { port: broken } = port({ graphqlRefs: { ...rest, generation: at(G) } });
  await assert.rejects(broken.readTrainRefs(), /LANDING_REF_UNCONFIRMED/, 'a reply without the old generation field is not a complete read');
});

test('B7-2 landing port: until the next staging push the old generation chain is finished on the old name', async () => {
  const at = oid => ({ target: { oid } });
  const graphqlRefs = { main: at(T), staging: null, stagingHosted: null, stagingWhimwren: at(S2), stagingHostedWhimwren: null,
    generation: null, generationLegacy: at(G) };
  const old = 'refs/heads/clued-train/generation';
  const { calls, port: p } = port({ graphqlRefs });
  await p.readTrainRefs();
  const names = () => calls.at(-1)[2].variables.input.refUpdates.map(u => u.name);
  await p.activateGeneration({ beforeOid: G, afterOid: STAGED, effectId: 'a'.repeat(64) });
  assert.deepEqual(names(), [old]);
  await p.invalidateGeneration({ beforeOid: G, afterOid: STAGED, effectId: 'a'.repeat(64) });
  assert.deepEqual(names(), [old]);
  await p.landIntent({ baseSha: T, testSha: S2, generationRefOid: G, landedRefOid: DONE, effectId: 'b'.repeat(64) });
  assert.deepEqual(names(), ['refs/heads/main', old]);
});

test('B7-2 landing port: a refused move stages the batch on the old name; an unclear answer is not sent twice', async () => {
  const at = oid => ({ target: { oid } });
  const graphqlRefs = { main: at(T), staging: null, stagingHosted: null, stagingWhimwren: at(S2), stagingHostedWhimwren: null,
    generation: null, generationLegacy: at(G) };
  const stage = { testSha: S2, stagingBeforeOid: S2, generationRefOid: G, stagedRefOid: STAGED, effectId: 'c'.repeat(64),
    stagingRef: 'refs/heads/whimwren-train/staging' };
  const sent = calls => calls.filter(c => c[2]?.variables?.input).map(c => c[2].variables.input.refUpdates.map(u => u.name));
  const move = ['refs/heads/whimwren-train/generation', 'refs/heads/clued-train/generation'];
  const refused = port({ graphqlRefs, mutationReplies: [[200, { data: null, errors: [{ type: 'FORBIDDEN', message: 'refused' }] }]] });
  await refused.port.readTrainRefs();
  assert.deepEqual(await refused.port.stageIntent(stage), { acknowledged: true });
  assert.deepEqual(sent(refused.calls), [move, ['refs/heads/clued-train/generation']]);
  const unclear = port({ graphqlRefs, mutationReplies: [[502, {}]] });
  await unclear.port.readTrainRefs();
  assert.deepEqual(await unclear.port.stageIntent(stage), { acknowledged: false });
  assert.deepEqual(sent(unclear.calls), [move]);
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
