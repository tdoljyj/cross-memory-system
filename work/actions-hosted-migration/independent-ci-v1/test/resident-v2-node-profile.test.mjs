// Node profile /1 (resident active/standby design v0.4 §9 C1, Task 410a9397): the host identity an install is
// pinned to, carried by the install record and read from there by the installers, the controller read lease and
// the v2 entries' secret reads. Every node's profile lives only in its own install record; the repository holds none.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonical } from '../src/proof.mjs';
import { CONTROL_NAMES, LEGACY_CONTROL_BRAND, NODE_PROFILE_KEYS, assembleRecord, controlBrandOf, controllerAccountOf, hash, validateNodeProfile, validateRecordInputs } from '../src/resident-v2/prepare-record.mjs';
import { validateRecordV2 } from '../src/resident-v2/record.mjs';
import { decodeHeldRecord } from '../src/resident-v2/held-record.mjs';
import { NOW, fixtureRecord, nodeProfile, recordInputs, sourceFiles, tempDir } from './resident-v2-fixtures.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const read = rel => fs.readFileSync(path.join(REPO, ...rel.split('/')), 'utf8');
const CI = 'work/actions-hosted-migration/independent-ci-v1/';
const RESIDENT = 'work/independent-ci-resident-v1/';

test('node profile: the fixture profile passes; its hash is the hash of its canonical text', () => {
  const p = validateNodeProfile(nodeProfile());
  assert.equal(p.nodeName, 'fixture-node');
  assert.equal(hash(canonical(p)), hash(p));
  assert.deepEqual(Object.keys(p).sort(), [...NODE_PROFILE_KEYS].sort());
});

test('node profile: the repository holds no node\'s profile (each node\'s is in its install record)', () => {
  const files = execFileSync('git', ['ls-files', '--', `${RESIDENT}config`], { cwd: REPO, encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.deepEqual(files.filter(f => /\/node-profile\.[^/]+\.json$/.test(f)), []);
});

// The cases install-resident.ps1#Assert-NodeProfile is held to as well (windows/test-resident-windows.ps1, section 4c).
const CASES = JSON.parse(read(`${CI}test/fixtures/node-profile-cases.json`));
function applyCase(base, c) {
  const p = { ...base, ...(c.set ?? {}), ...(c.add ?? {}) };
  if (c.remove) delete p[c.remove];
  return p;
}

test('node profile: the shared cases: every field is held to its shape, the key set is exact, the mutex is derived', () => {
  assert.equal(CASES.contract, 'whimwren.independent-ci.node-profile-cases/1');
  assert.deepEqual(CASES.base, nodeProfile());
  assert.ok(CASES.accepted.length >= 5 && CASES.refused.length >= 40);
  for (const c of CASES.accepted) assert.doesNotThrow(() => validateNodeProfile(applyCase(CASES.base, c)), JSON.stringify(c));
  for (const c of CASES.refused) assert.throws(() => validateNodeProfile(applyCase(CASES.base, c)), { code: c.code }, JSON.stringify(c));
  assert.throws(() => validateNodeProfile(null), { code: 'NODE_PROFILE_FIELDS_REQUIRED' });
});

test('record inputs /2: `node` replaces `hostname`; the acceptance carries the profile whole and the manifest its hash', () => {
  assert.doesNotThrow(() => validateRecordInputs(recordInputs(), NOW));
  const { node, ...legacy } = recordInputs();
  assert.throws(() => validateRecordInputs({ ...legacy, hostname: 'NODE-B' }, NOW), { code: 'EXACT_RECORD_INPUT_FIELDS_REQUIRED' });
  assert.throws(() => validateRecordInputs(recordInputs({ node: nodeProfile({ hostname: 'lower' }) }), NOW), { code: 'NODE_PROFILE_INVALID' });
  const r = fixtureRecord({ node: nodeProfile({ nodeName: 'company-01', hostname: 'CO-01', mutationMutex: 'Global\\CluedControlControllerMutationV1-CO-01-1015' }) });
  const accepted = JSON.parse(r.files['acceptance.json']);
  assert.deepEqual(accepted.node, r.inputs.node);
  assert.equal(accepted.hostname, 'CO-01');
  assert.equal(accepted.contract, 'whimwren.independent-ci.accepted-installation/2');
  assert.equal(r.recordManifest.nodeProfileSha256, hash(r.inputs.node));
  assert.equal(validateRecordV2(r.docs, { now: NOW }).accepted.node.nodeName, 'company-01');
});

// A record whose acceptance is changed and every binding re-made (installation.json names the acceptance by hash).
function rebound(files, mutate) {
  const accepted = mutate(JSON.parse(files['acceptance.json'])), acceptanceText = canonical(accepted);
  const config = { ...JSON.parse(files['installation.json']), acceptanceSha256: hash(acceptanceText) };
  return { ...Object.fromEntries(Object.entries(files).map(([n, t]) => [n, Buffer.from(t)])), 'acceptance.json': Buffer.from(acceptanceText), 'installation.json': Buffer.from(canonical(config)) };
}

test('install record: a missing, invalid or inconsistent node profile is refused by every reader', () => {
  const r = fixtureRecord();
  assert.doesNotThrow(() => validateRecordV2(rebound(r.files, a => a), { now: NOW }));
  for (const mutate of [
    a => { const { node, ...rest } = a; return rest; },
    a => ({ ...a, node: { ...a.node, controllerSid: 'S-1-5-18' } }),
    a => ({ ...a, node: { ...a.node, extra: true } }),
    a => ({ ...a, hostname: 'OTHER-HOST' }),
    a => ({ ...a, controllerAccount: 'other' }),
  ]) assert.throws(() => validateRecordV2(rebound(r.files, mutate), { now: NOW }), { code: 'RECORD_NODE_PROFILE_REQUIRED' });
  // assembled from bad inputs (assembleRecord does not validate), the record is still refused
  const bad = assembleRecord({ ...r.inputs, node: nodeProfile({ runnerService: 'svc' }) }, sourceFiles());
  assert.throws(() => validateRecordV2(Object.fromEntries(Object.entries(bad.files).map(([n, t]) => [n, Buffer.from(t)])), { now: NOW }), { code: 'RECORD_NODE_PROFILE_REQUIRED' });
  // the host identity of an entry is still the record's hostname, now the profile's
  assert.doesNotThrow(() => validateRecordV2(r.docs, { now: NOW, identity: { arch: 'x64', account: 'clued-control', hostname: 'fixture-node' } }));
  assert.throws(() => validateRecordV2(r.docs, { now: NOW, identity: { arch: 'x64', account: 'clued-control', hostname: 'NODE-B' } }), { code: 'RECORD_HOST_IDENTITY_REQUIRED' });
});

function heldBytes(docs, controllerSid, o = {}) {
  const policy = Buffer.from('{"fixture":true}');
  return Buffer.from(JSON.stringify({ contract: 'clued.independent-ci.held-record-bytes/1', controllerSid, sourceRoot: `C:\\ProgramData\\CluedIndependentCI\\resident\\source\\${'a'.repeat(64)}`,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(), documents: Object.fromEntries(Object.entries(docs).map(([n, b]) => [n, b.toString('base64')])),
    sourceHashes: { 'config/merge-admission-policy.json': hash(policy) }, policyBase64: policy.toString('base64'), ...o }));
}

test('held record: the lease process ran as the controller the record itself pins, no other', () => {
  const r = fixtureRecord();
  const docs = Object.fromEntries(['installation.json', 'acceptance.json', 'source-manifest.json', 'signers.json'].map(n => [n, r.docs[n]]));
  assert.equal(decodeHeldRecord(heldBytes(docs, 'S-1-5-21-1-2-3-1015')).sourceHashes.size, 1);
  assert.throws(() => decodeHeldRecord(heldBytes(docs, 'S-1-5-21-4-5-6-1015')), { code: 'HELD_RECORD_CONTROLLER_REFUSED' });
  assert.throws(() => decodeHeldRecord(heldBytes(docs, 'S-1-5-21-1-2-3-1001')), { code: 'HELD_RECORD_CONTROLLER_REFUSED' });
  assert.throws(() => decodeHeldRecord(heldBytes(docs, 'S-1-5-18')), { code: 'HELD_RECORD_REFUSED' });
  const noNode = rebound(r.files, a => { const { node, ...rest } = a; return rest; });
  assert.throws(() => decodeHeldRecord(heldBytes({ ...docs, 'acceptance.json': noNode['acceptance.json'] }, 'S-1-5-21-1-2-3-1015')), { code: 'HELD_RECORD_CONTROLLER_REFUSED' });
});

// C1b moves the current /2 provider's identity to its pinned node.
test('current node consumers contain no host constant', () => {
  const current=[`${RESIDENT}windows/install-resident.ps1`,`${RESIDENT}windows/verify-resident.ps1`,`${RESIDENT}windows/uninstall-resident.ps1`,
    `${CI}src/resident-v2/hold-record.ps1`,`${CI}src/resident-v2/held-record.mjs`,`${CI}src/resident-v2/entry-runtime.mjs`,
    `${CI}runtime/verify-install-acl.ps1`,`${CI}runtime/protected-files.mjs`,`${CI}src/resident-v2/prepare-record.mjs`,`${CI}src/resident-v2/record.mjs`,
    `${CI}src/resident-v2/windows/ResidentScmV2.cs`,`${CI}src/resident-v2/windows/FormalSession0V2.cs`,`${CI}src/resident-v2/windows/FormalPublicBoundaryV2.cs`,
    `${CI}src/resident-v2/windows/ScmPidHandshakeV2.cs`,`${CI}src/resident-v2/windows/NodeProfileV2.cs`,`${CI}src/resident-v2/invoke-stage.mjs`,
    `${CI}src/resident-v2/archive-windows-spool.ps1`,`${CI}src/resident-v2/layout.mjs`,`${CI}worker/protected-job-bridge-v4/relay-public.ps1`,
    `${CI}worker/protected-job-bridge-v4/formal-spool-acl.ps1`,`${RESIDENT}src/policy.mjs`,
    `${RESIDENT}src/companion.mjs`,`${RESIDENT}src/runner.mjs`];
  for(const f of current){
    const code=read(f).split(/\r?\n/).filter(l=>!/^\s*(#|\/\/)/.test(l)).join('\n');
    assert.doesNotMatch(code,/S-1-5-21-\d+-\d+-\d+-\d+|clued-ci-[a-z]+-win-\d+|Ubuntu-24\.04/,f);
  }
});

test('resident and Source validators use the same actual shared vectors and canonical profile hash', async () => {
  const resident=await import('../../../independent-ci-resident-v1/src/node-profile.mjs');
  for(const p of [nodeProfile(),...CASES.accepted.map(c=>applyCase(CASES.base,c))]){
    assert.equal(resident.nodeProfileSha256(p),hash(p));
    assert.deepEqual(resident.pinnedNodeProfile(p,hash(p)),p);
  }
  for(const c of CASES.refused)assert.throws(()=>resident.validateNodeProfile(applyCase(CASES.base,c)),{code:c.code},JSON.stringify(c));
});

test('verify-install-acl.ps1: a secret read needs the pinned controller SID, given in its exact shape', { skip: process.platform !== 'win32' }, async t => {
  const dir = await tempDir(t, 'clued-acl-');
  const secrets = path.join(dir, 'secrets'), file = path.join(secrets, 'x.token');
  fs.mkdirSync(secrets); fs.writeFileSync(file, 'x');
  const run = extra => {
    try { execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-NonInteractive', '-File', path.join(REPO, ...`${CI}runtime/verify-install-acl.ps1`.split('/')),
      '-LiteralTarget', file, '-ReadFile', '-SecretRoot', secrets, '-ProtectedRoot', dir, ...extra], { windowsHide: true, timeout: 30000, stdio: 'pipe' }); return 0; }
    catch (e) { return e.status; }
  };
  // the argument gate has its own exit code (3): no SID, another kind of SID, a trailing space or newline, non-ASCII digits
  assert.equal(run([]), 3);
  for (const bad of ['S-1-5-18', 'S-1-5-21-1-2-3-1015 ', 'S-1-5-21-1-2-3-1015\n', 'S-1-5-21-1-2-3-١٠١٥']) assert.equal(run(['-ControllerSid', bad]), 3, JSON.stringify(bad));
  // a well-formed SID passes the gate; this temp directory then fails the real ACL checks (2, never 0 here)
  assert.equal(run(['-ControllerSid', 'S-1-5-21-1-2-3-1015']), 2);
});

test('hold-record.ps1: the record is read and held before the identity check, and no Source file before it', () => {
  const text = read(`${CI}src/resident-v2/hold-record.ps1`);
  const records = text.indexOf("foreach($name in @('installation.json','acceptance.json','source-manifest.json','signers.json'))");
  const identity = text.indexOf("throw 'EXACT_CONTROLLER_REQUIRED'");
  const source = text.indexOf('Hold-Read (Join-Path $Source');
  assert.ok(records > 0 && identity > records && source > identity, `${records} < ${identity} < ${source}`);
  assert.equal(text.split("throw 'EXACT_CONTROLLER_REQUIRED'").length, 2);
  assert.match(text, /\$Controller=\[string\]\$accepted\.node\.controllerSid/);
});

// B7 control-machine rename, step 1: the validators accept the Whimwren controller names next to the Clued ones the live control
// nodes run (clued-ci-home-win-02 on TURING, clued-ci-company-win-02; account clued-control; mutex Global\CluedControlControllerMutationV1-…).
// A profile is all one brand, and the record's controller account is that brand's. Nothing a live node reads changes: its profile
// still resolves to the Clued row and to clued-control, the very value the old fixed check compared.
const WHIMWREN_PROFILE = { runnerService: 'actions.runner.tdoljyj-cross-memory-system.whimwren-ci-fixture-win-02', mutationMutex: 'Global\\WhimwrenControlControllerMutationV1-FIXTURE-NODE-1015' };

test('control names: one row per brand, the legacy row is the live nodes\' names, and the resident twin carries the same rows', async () => {
  assert.equal(LEGACY_CONTROL_BRAND, 'clued');
  assert.deepEqual(Object.keys(CONTROL_NAMES).sort(), ['clued', 'whimwren']);
  assert.deepEqual(CONTROL_NAMES.clued, { controllerAccount: 'clued-control', runnerServicePrefix: 'actions.runner.tdoljyj-cross-memory-system.clued-ci-', mutationMutexPrefix: 'Global\\CluedControlControllerMutationV1-' });
  assert.deepEqual(CONTROL_NAMES.whimwren, { controllerAccount: 'whimwren-control', runnerServicePrefix: 'actions.runner.tdoljyj-cross-memory-system.whimwren-ci-', mutationMutexPrefix: 'Global\\WhimwrenControlControllerMutationV1-' });
  assert.ok(Object.isFrozen(CONTROL_NAMES) && Object.values(CONTROL_NAMES).every(Object.isFrozen));
  const resident = await import('../../../independent-ci-resident-v1/src/node-profile.mjs');
  assert.deepEqual(resident.CONTROL_NAMES, CONTROL_NAMES);
  assert.equal(resident.LEGACY_CONTROL_BRAND, LEGACY_CONTROL_BRAND);
});

test('control names: today\'s TURING and company profiles resolve to the Clued row and clued-control, unchanged', () => {
  const turing = nodeProfile({ nodeName: 'turing', hostname: 'TURING', runnerService: 'actions.runner.tdoljyj-cross-memory-system.clued-ci-home-win-02', mutationMutex: 'Global\\CluedControlControllerMutationV1-TURING-1015' });
  const company = nodeProfile({ nodeName: 'desk-w-591', hostname: 'DESK-W-591', runnerService: 'actions.runner.tdoljyj-cross-memory-system.clued-ci-company-win-02', mutationMutex: 'Global\\CluedControlControllerMutationV1-DESK-W-591-1015' });
  for (const p of [turing, company, nodeProfile()]) {
    assert.doesNotThrow(() => validateNodeProfile(p));
    assert.equal(controlBrandOf(p), 'clued');
    assert.equal(controllerAccountOf(p), 'clued-control');
  }
});

test('control names: a renamed profile is accepted only whole (service, mutex and record account of one brand)', () => {
  const renamed = nodeProfile(WHIMWREN_PROFILE);
  assert.doesNotThrow(() => validateNodeProfile(renamed));
  assert.equal(controlBrandOf(renamed), 'whimwren');
  assert.equal(controllerAccountOf(renamed), 'whimwren-control');
  for (const mixed of [nodeProfile({ runnerService: WHIMWREN_PROFILE.runnerService }), nodeProfile({ mutationMutex: WHIMWREN_PROFILE.mutationMutex })]) {
    assert.equal(controlBrandOf(mixed), null);
    assert.equal(controllerAccountOf(mixed), null);
    assert.throws(() => validateNodeProfile(mixed), { code: 'NODE_PROFILE_INVALID' });
  }
  for (const bad of [null, {}, nodeProfile({ controllerSid: 'S-1-5-18' }), nodeProfile({ runnerService: 7 })]) assert.equal(controlBrandOf(bad), null);
  // record inputs: the account must be the profile's brand's
  assert.doesNotThrow(() => validateRecordInputs(recordInputs({ node: renamed, controllerAccount: 'whimwren-control' }), NOW));
  assert.throws(() => validateRecordInputs(recordInputs({ node: renamed }), NOW), { code: 'EXISTING_PUBLIC_IDENTITY_REQUIRED' });
  assert.throws(() => validateRecordInputs(recordInputs({ controllerAccount: 'whimwren-control' }), NOW), { code: 'EXISTING_PUBLIC_IDENTITY_REQUIRED' });
  // the install record: read as the renamed controller, refused with the other brand's account
  const r = fixtureRecord({ node: renamed, controllerAccount: 'whimwren-control' });
  assert.equal(validateRecordV2(r.docs, { now: NOW }).accepted.controllerAccount, 'whimwren-control');
  assert.doesNotThrow(() => validateRecordV2(r.docs, { now: NOW, identity: { arch: 'x64', account: 'whimwren-control', hostname: 'FIXTURE-NODE' } }));
  assert.throws(() => validateRecordV2(r.docs, { now: NOW, identity: { arch: 'x64', account: 'clued-control', hostname: 'FIXTURE-NODE' } }), { code: 'RECORD_HOST_IDENTITY_REQUIRED' });
  assert.throws(() => validateRecordV2(rebound(r.files, a => ({ ...a, controllerAccount: 'clued-control' })), { now: NOW }), { code: 'RECORD_NODE_PROFILE_REQUIRED' });
  assert.throws(() => validateRecordV2(rebound(fixtureRecord().files, a => ({ ...a, controllerAccount: 'whimwren-control' })), { now: NOW }), { code: 'RECORD_NODE_PROFILE_REQUIRED' });
});

test('control names: the C# and PowerShell twins carry the same rows and take the controller account from the profile', () => {
  const rows = Object.entries(CONTROL_NAMES);
  const cs = read(`${CI}src/resident-v2/windows/NodeProfileV2.cs`);
  for (const [brand, r] of rows) assert.ok(cs.includes(`new[]{"${brand}","${r.controllerAccount}","${r.runnerServicePrefix}","${r.mutationMutexPrefix.replace('\\', '\\\\')}"}`), `NodeProfileV2.cs row ${brand}`);
  assert.match(cs, /\|\|ControlBrand\(\(string\)v\["runnerService"\],\(string\)v\["mutationMutex"\],host,c\.Groups\[1\]\.Value\)==null\n/);
  assert.match(cs, /ControllerAccount=ControllerAccountOf\(ControlBrandName\);/);
  const scm = read(`${CI}src/resident-v2/windows/ResidentScmV2.cs`), boundary = read(`${CI}src/resident-v2/windows/FormalPublicBoundaryV2.cs`);
  assert.ok(!scm.includes('"clued-control"') && !scm.includes('\\\\clued-control'), 'ResidentScmV2.cs names no fixed controller account');
  assert.match(scm, /new NTAccount\(NodeProfileV2\.Current\.Hostname,NodeProfileV2\.Current\.ControllerAccount\)/);
  assert.match(boundary, /Exact\(accepted,"controllerAccount",NodeProfileV2\.Current\.ControllerAccount\);/);
  for (const f of ['install-resident.ps1', 'verify-resident.ps1']) {
    const ps = read(`${RESIDENT}windows/${f}`);
    for (const [brand, r] of rows) assert.ok(ps.includes(`@('${brand}', '${r.controllerAccount}', '${r.runnerServicePrefix}', '${r.mutationMutexPrefix}')`), `${f} row ${brand}`);
    assert.match(ps, /\n    \$null -eq \(Get-ControlNames \$n \$rid\) -or\n/, `${f}: Assert-NodeProfile asks the rows`);
    assert.ok(!/\\\\clued-control[$')]/.test(ps.split('\n').filter(l => !/^\s*#/.test(l)).join('\n')), `${f}: no fixed controller account in a check`);
  }
});
