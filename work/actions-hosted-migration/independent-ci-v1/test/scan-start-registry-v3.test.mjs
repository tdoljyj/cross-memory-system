// B7: registry-v3.json is the Whimwren-named scan-start registry derived from the frozen registry.json (/2).
// Both documents validate, each only under its own names; entry-runtime binds Native scan-start to v3's bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { validateRegistry, REGISTRY_CONTRACT_V2, REGISTRY_CONTRACT_V3, REGISTRY_V3_GENERATED_BY, RELAY_AUDIENCE_V3,
  SCAN_START_WORKFLOW_GATE, SCAN_START_WORKFLOW_GATE_LEGACY } from '../src/scan-start-v1/registry.mjs';
import { deriveRegistryV3, main as deriveMain } from '../src/scan-start-v1/derive-registry-v3.mjs';
import { controllerPorts } from '../src/resident-v2/entry-runtime.mjs';
import { REQUIRED_SOURCE_PATHS } from '../worker/protected-job-bridge-v4/boundary.mjs';

const V2_URL = new URL('../src/scan-start-v1/registry.json', import.meta.url);
const V3_URL = new URL('../src/scan-start-v1/registry-v3.json', import.meta.url);
const v2Bytes = fs.readFileSync(V2_URL), v3Bytes = fs.readFileSync(V3_URL);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const v2 = () => JSON.parse(v2Bytes.toString('utf8')), v3 = () => JSON.parse(v3Bytes.toString('utf8'));
const NAME_FIELDS = ['contract', 'audience', 'annotationTitle', 'generatedBy', 'scanStart'];

test('the frozen registry.json keeps its exact bytes and still validates as the /2 history document', () => {
  assert.equal(sha(v2Bytes), 'ed0965a16350ad8b43264dadc35d049d2ce9f91adaa148ac250742c261cde7fd');
  const r = validateRegistry(v2(), { domain: 'production' });
  assert.equal(r.contract, REGISTRY_CONTRACT_V2);
  assert.equal(r.audience, 'clued-hosted-relay-v1');
  assert.deepEqual({ ...r.scanStart }, { ...SCAN_START_WORKFLOW_GATE_LEGACY });
});

test('registry-v3.json validates under the new names and keeps every other pin of /2', () => {
  const r = validateRegistry(v3(), { domain: 'production' });
  assert.equal(r.contract, REGISTRY_CONTRACT_V3);
  assert.equal(r.contract, 'whimwren.independent-ci.hosted-relay-registry/3');
  assert.equal(r.audience, 'whimwren-hosted-relay-v1');
  assert.equal(r.annotationTitle, 'whimwren-hosted-relay-v1');
  assert.equal(r.generatedBy, REGISTRY_V3_GENERATED_BY);
  assert.ok(fs.existsSync(new URL('../../../../' + r.generatedBy, import.meta.url)), 'generatedBy names a real repository file');
  assert.deepEqual({ ...r.scanStart }, { ...SCAN_START_WORKFLOW_GATE });
  assert.equal(r.scanStart.contract, 'whimwren.ci-scan-start-workflow-gate/1');
  assert.equal(r.scanStart.endpoint, 'https://whimwren.com/v1/ci/scan-start');
  const old = v2(), next = v3();
  assert.deepEqual(Object.keys(next), Object.keys(old), 'same structure, same key order');
  for (const key of Object.keys(old)) if (!NAME_FIELDS.includes(key)) assert.deepEqual(next[key], old[key], key);
  for (const key of Object.keys(old.scanStart)) if (!['contract', 'endpoint'].includes(key)) assert.equal(next.scanStart[key], old.scanStart[key], key);
  assert.doesNotMatch(JSON.stringify({ contract: next.contract, audience: next.audience, scanStart: { contract: next.scanStart.contract, endpoint: next.scanStart.endpoint } }), /clued|kooyumi/i);
});

test('each version is refused under the other version names', () => {
  const swaps = [
    [v3, { audience: 'clued-hosted-relay-v1', annotationTitle: 'clued-hosted-relay-v1' }],
    [v3, { generatedBy: 'work/actions-hosted-migration/independent-ci-v1/src/hosted-relay-v1/build-registry.mjs' }],
    [v3, { scanStart: { ...SCAN_START_WORKFLOW_GATE_LEGACY } }],
    [v3, { scanStart: { ...SCAN_START_WORKFLOW_GATE, endpoint: SCAN_START_WORKFLOW_GATE_LEGACY.endpoint } }],
    [v2, { audience: RELAY_AUDIENCE_V3, annotationTitle: RELAY_AUDIENCE_V3 }],
    [v2, { generatedBy: REGISTRY_V3_GENERATED_BY }],
    [v2, { scanStart: { ...SCAN_START_WORKFLOW_GATE } }],
    [v2, { contract: REGISTRY_CONTRACT_V3 }],
    [v3, { contract: REGISTRY_CONTRACT_V2 }],
  ];
  for (const [base, patch] of swaps) assert.throws(() => validateRegistry({ ...base(), ...patch }), { code: 'RELAY_REGISTRY_INVALID' }, JSON.stringify(patch));
});

test('registry-v3.json is exactly what derive-registry-v3.mjs derives from registry.json (--check)', () => {
  assert.equal(deriveRegistryV3(v2Bytes.toString('utf8')), v3Bytes.toString('utf8'));
  const out = []; assert.equal(deriveMain(['--check'], { write: v => out.push(v) }), 0, out.join(''));
  assert.equal(deriveMain(['--bogus'], { write: v => out.push(v) }), 2);
  assert.throws(() => deriveRegistryV3(v3Bytes.toString('utf8')), { code: 'REGISTRY_V3_SOURCE_NOT_V2' });
});

test('entry-runtime binds Native scan-start to the sha256 of registry-v3.json, and the bridge pins that file', () => {
  const record = { config: { repository: 'tdoljyj/cross-memory-system', scope: `project:${randomUUID()}`, supabaseUrl: 'https://example.invalid', publishableKey: 'sb_publishable_test' },
    accepted: {}, ciTokenPinSha256: 'a'.repeat(64) };
  const ports = controllerPorts({ record, appKey: null, nativeToken: 'fixture-unused-token', policyText: '{}', sourceRoot: process.cwd(), live() {}, log() {},
    baseFetch: async () => { throw new Error('no network'); } });
  assert.equal(ports.scanStartRegistrySha256, sha(v3Bytes));
  assert.notEqual(ports.scanStartRegistrySha256, sha(v2Bytes));
  const prefix = 'work/actions-hosted-migration/independent-ci-v1/src/scan-start-v1/';
  assert.ok(REQUIRED_SOURCE_PATHS.includes(prefix + 'registry-v3.json'));
  assert.ok(!REQUIRED_SOURCE_PATHS.includes(prefix + 'registry.json'), 'the history document is not part of the running bridge');
});
