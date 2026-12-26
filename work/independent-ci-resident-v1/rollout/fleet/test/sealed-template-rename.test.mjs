// The first publish after the rename (task e9fee7fc): the previous version's sealed first-install kit carries the clued names throughout and
// every reader takes only the whimwren ones, so prepare refused it (FIRST_INSTALL_KIT_REFUSED). prepare renames a fixed list of fields of
// that kit and of its request's formal role material; the template signatures stay, and first-install signing accepts the one restored path.
//   1. publish: a previous Release with a clued-name kit; prepare with the real readKit writes a request bound to the whimwren-name kit
//   2. first install from that kit: first-install-check, prepare (the package's own first-install.py when Python is here), the validators
//   3. the version after: the whimwren-name kit is taken byte for byte
//   4. refusals: a clued name outside the list (all named at once), a broken template signature, a kit that is not the previous request's
// The fixture is a real kit of a fixture node turned back to the old spelling, signed with that node's test key. No network, no host state.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { after, mock } from 'node:test';
import { FIRST_INSTALL_VHDX_DIRECTORY, LINUX_SCRIPTS, firstInstallCheck, firstInstallKitOf, prepareInstall, readKit } from '../install.mjs';
import { buildUniversal } from '../universal.mjs';
import { pyCanonical, pyLoads } from '../pyjson.mjs';
import * as publishModule from '../publish.mjs';
import { acceptanceBytes, acceptanceOf, REQUEST_CONTRACT } from '../../../src/fleet-acceptance.mjs';
import { validatePolicy } from '../../../src/policy.mjs';
import { validateCompanionConfig } from '../../../src/companion.mjs';
import { canonicalJson } from '../../../reinstall/linux/tools/sign-qualification.mjs';
import { roles } from '../../../../actions-hosted-migration/independent-ci-v1/test/resident-v2-fixtures.mjs';
import { FAKE_GH, fixtureRepo, fleetFacts, nodeSite, sha, tempDir } from './fleet-fixtures.mjs';

// the node's facts are read as fresh against this process's clock: a fixed one
mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-19T12:30:00Z') });
const PY = ['python', 'python3'].find(c => spawnSync(c, ['-I', '-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' }).stdout?.trim() === '3') ?? null;
const cleanups = [];
const keep = { after: f => cleanups.push(f) };
after(async () => { for (const f of cleanups.reverse()) await f(); });
const REPO = 'tdoljyj/cross-memory-system';
const ROLES = ['gitleaks', 'trivy', 'contract-placement'];
const HOST = 'FIXTURE-F';
const OLD_NODE = '/var/lib/clued-independent-ci/toolchain-build-legacy-v1/node';
const NEW_NODE = '/var/lib/whimwren-independent-ci/toolchain-build-legacy-v1/node';
const b64 = x => Buffer.from(x).toString('base64');
const text = x => Buffer.from(x, 'base64').toString('utf8');
const json = x => JSON.parse(text(x));

// the formal role material as sealed before the rename; the esbuild paths are inside the fixed image and keep their name
function oldRoles() {
  const r = roles();
  r.trivy.formalTrivy.cacheRoot = '/var/lib/clued-independent-ci-trivy-cache';
  r['contract-placement'].command.executable = OLD_NODE;
  r['contract-placement'].formalContractPlacement.tools.esbuildJs.path = '/opt/clued-tools/esbuild/bin/esbuild';
  r['contract-placement'].formalContractPlacement.tools.esbuildBinary.path = '/opt/clued-tools/esbuild/bin/esbuild-linux';
  return r;
}

// The kit a clued-name node sealed: the new-name kit of the fixture node with every field the rename touched put back.
function oldNameKit(kit, privateKey, edit = {}) {
  const k = structuredClone(kit);
  k.contract = 'clued.independent-ci.fleet-node-first-install-kit/1';
  k.record.controllerAccount = 'clued-control';
  const hashes = {};
  for (const role of ROLES) {
    const p = pyLoads(text(k.template.roles[`${role}.json`]));
    const q = pyLoads(text(k.template.roles[`${role}.qualification.json`]));
    const etc = '/etc/clued-independent-ci';
    Object.assign(p, { runtimeIdentity: 'a-cluedresident-independent-ci-v1', nodeExecutable: OLD_NODE,
      entryFile: p.entryFile.replace('/opt/whimwren-independent-ci/', '/opt/clued-independent-ci/'), trustedSourceDirectory: '/opt/clued-independent-ci/source-v2',
      workspaceRoot: '/var/lib/clued-independent-ci/workspaces', runsRoot: '/var/lib/clued-independent-ci/runs', signingKeyFile: `${etc}/verify-result-key.pem`,
      publicKeyFile: `${etc}/verify-result-public.pem`, qualificationFile: `${etc}/roles-v3/${role}.qualification.json`, sourceManifestFile: `${etc}/roles-v3/formal-source-manifest-v2.json` });
    Object.assign(q.payload, { runtimeIdentity: p.runtimeIdentity, nodeExecutable: OLD_NODE });
    edit.policy?.(role, p);
    q.signature = sign(null, Buffer.from(canonicalJson(q.payload)), privateKey).toString('base64');
    edit.qualification?.(role, q);
    const pb = Buffer.from(pyCanonical(p) + '\n'), qb = Buffer.from(pyCanonical(q) + '\n');
    k.template.roles[`${role}.json`] = b64(pb);
    k.template.roles[`${role}.qualification.json`] = b64(qb);
    hashes[role] = { policySha256: sha(pb), qualificationSha256: sha(qb) };
  }
  const { contract: _c, upgradeOrdinal, staged, ...facts } = json(k.template.versionFacts);
  k.template.versionFacts = b64(JSON.stringify({ ...facts, contract: 'clued.independent-ci.linux-version-facts/1', generation: upgradeOrdinal, staged, roles: hashes }));
  const policy = JSON.parse(text(k.config.policy)), companion = JSON.parse(text(k.config.companion));
  const oldNode = n => ({ ...n, contract: 'clued.independent-ci.node-profile/1', wslDistribution: 'CluedResident-Linux', ownerProfileDirectory: 'C:\\Users\\clued-companion',
    runnerService: 'actions.runner.tdoljyj-cross-memory-system.clued-ci-fixture-a', mutationMutex: 'Global\\CluedControlControllerMutationV1-FIXTURE-A-1015' });
  policy.contract = policy.contract.replace(/^whimwren\./, 'clued.');
  Object.assign(policy.linux, { distribution: 'CluedResident-Linux', workerUnit: 'clued-ci-worker@.service', wsprepUnit: 'clued-ci-wsprep@.service', archiveUnit: 'clued-ci-archive@.service' });
  policy.node = oldNode(policy.node);
  const c = companion.companion;
  for (const key of ['relayScript', 'bundleScript', 'windowsSpool']) c[key] = c[key].replace('\\WhimwrenIndependentCI\\', '\\CluedIndependentCI\\');
  Object.assign(c, { contract: c.contract.replace(/^whimwren\./, 'clued.'), linuxTool: '/opt/clued-independent-ci/resident-v1/bin/clued-ci-resident-linux',
    distribution: 'CluedResident-Linux', node: oldNode(c.node) });
  edit.config?.(policy, companion);
  k.config.policy = b64(JSON.stringify(policy));
  k.config.companion = b64(JSON.stringify(companion));
  return Buffer.from(JSON.stringify(k) + '\n');
}

let world = null;
async function getWorld() {
  if (world) return world;
  const { repo, commit } = await fixtureRepo(keep);
  const fleet = { ...fleetFacts(), formalRoles: oldRoles() };
  const template = await nodeSite(keep, 'a', fleet);
  const builds = {};
  for (const version of ['g000025', 'g000026']) {
    const out = path.join(await tempDir(keep, 'renamebuild'), 'out');
    const built = await buildUniversal({ repo, commit, version, out });
    builds[version] = { out, built, release: JSON.parse(await fs.readFile(built.release, 'utf8')) };
  }
  const kit = await firstInstallKitOf({ root: template.root });
  const images = path.join(await tempDir(keep, 'renameimages'), 'images');
  await fs.mkdir(images);
  for (const l of kit.images.local) await fs.writeFile(path.join(images, l.asset), `docker save of ${l.id}\n`);
  const R = template.references;
  const fleetRefs = { sourceAcceptanceRef: R.sourceAcceptanceRef, hostQualificationRef: R.hostQualificationRef, ownerAuthorizationRef: R.ownerAuthorizationRef,
    publisherQualificationRef: R.publisherQualificationRef, ownerPackageAcceptanceRef: R.ownerPackageAcceptanceRef, formalRoles: fleet.formalRoles };
  world = { repo, commit, template, builds, kit, fleetRefs, imageFiles: kit.images.local.map(l => path.join(images, l.asset)) };
  return world;
}

const ANSWER = { grant: 'c556370f-b0fc-404b-b164-0f06699e4c7a', receipt: '7ccaefca-5fda-4bc8-9747-2a8101b92342', acceptedAt: '2026-11-19T12:22:39Z' };
const assetOf = (name, bytes) => ({ name, size: bytes.length, b64: bytes.toString('base64'), sha256: sha(bytes), digest: `sha256:${sha(bytes)}` });

// prepare of `version` with the previous version `prior` sealed on the fake GitHub: its request, acceptance and kit; no kit or fleet
// material from a node, and the real readKit and source-hash
async function publishFrom(t, w, { version, prior, priorKit, priorFleetRefs, requestKitSha256 = sha(priorKit) }) {
  const d = await tempDir(t, 'renamepublish');
  const fake = path.join(d, 'fake-gh.mjs'), state = path.join(d, 'gh-state.json');
  await fs.writeFile(fake, FAKE_GH);
  const request = { contract: REQUEST_CONTRACT, version: prior, archive_sha256: '9'.repeat(64), commit: '9'.repeat(40), repository: REPO,
    ciSourceManifestSha256: JSON.parse(priorKit.toString('utf8')).config.ciSourceManifestSha256, firstInstallKitSha256: requestKitSha256, fleetRefs: priorFleetRefs };
  const acceptance = acceptanceBytes(acceptanceOf(request, { decision: ANSWER.grant, receipt: ANSWER.receipt, acceptedAt: ANSWER.acceptedAt }));
  const priorTag = `fleet-node-${prior}`;
  await fs.writeFile(state, JSON.stringify({ calls: [], assets: [], other: { [priorTag]: [
    assetOf(`${priorTag}.acceptance-request.json`, Buffer.from(JSON.stringify(request, null, 2) + '\n')),
    assetOf(`${priorTag}.acceptance.json`, acceptance), assetOf(`${priorTag}.first-install-kit.json`, priorKit)] } }));
  const saved = process.env.FAKE_GH_STATE;
  process.env.FAKE_GH_STATE = state;
  t.after(() => { if (saved === undefined) delete process.env.FAKE_GH_STATE; else process.env.FAKE_GH_STATE = saved; });
  const ghCommand = Object.assign([process.execPath, fake], { retry: { sleep: async () => {}, random: () => 1 } });
  const readStatus = async resource => ({ status: 'accepted', request_sha256: resource.split('/').pop(), resources: [resource], grant_id: ANSWER.grant,
    receipt_id: ANSWER.receipt, accepted_at: '2026-11-19T12:22:39.628169+00:00', sealed_acceptance_sha256: sha(acceptance) });
  // the generation tags up to the version being published: the baseline, then every number without a gap
  const tags = new Map([['fleet-node-2026.11.26-5444c2ac', null]]);
  for (let n = 23; n < Number(version.slice(1)); n += 1) tags.set(`fleet-node-g0000${n}`, null);
  const claim = tag => ({ contract: 'clued.independent-ci.fleet-package-generation/1', version: tag.slice('fleet-node-'.length), release_tag: tag, commit: '9'.repeat(40), archive_sha256: '9'.repeat(64) });
  const deps = { readStatus, isAncestor: () => false, versionPrefix: async () => ({ prefix: 'g', source: 'server', code: null }),
    versionTags: { list: async () => [...tags.keys()], read: async name => tags.get(name) ?? claim(name), create: async c => !tags.has(c.release_tag) && !!tags.set(c.release_tag, c) } };
  const out = path.join(d, 'accept'), index = path.join(d, 'index.md');
  await fs.writeFile(index, '| 版本 | Release | tar sha256 | commit | 接受时间 |\r\n|---|---|---|---|---|\r\n');
  const run = () => publishModule.prepare({ version, dir: w.builds[version].out, out, images: w.imageFiles, index, ghCommand, deps });
  const assets = () => JSON.parse(fsSync.readFileSync(state, 'utf8')).assets;
  return { d, out, run, assets };
}

let first = null;
// step 1, once: g000025 published over the clued-name kit of g000023
async function firstPublish(t, w) {
  if (first) return first;
  const priorKit = oldNameKit(w.kit, w.template.signer.privateKey);
  const p = await publishFrom(keep, w, { version: 'g000025', prior: 'g000023', priorKit, priorFleetRefs: w.fleetRefs });
  const r = await p.run();
  assert.equal(r.status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  const request = JSON.parse(await fs.readFile(r.request, 'utf8'));
  const kitBytes = await fs.readFile(path.join(p.out, 'fleet-node-g000025.first-install-kit.json'));
  first = { priorKit, request, kitBytes, assets: p.assets() };
  return first;
}

test('publish over a previous Release whose sealed kit carries the clued names: the request binds the renamed kit and role material', async t => {
  const w = await getWorld();
  const { priorKit, request, kitBytes, assets } = await firstPublish(t, w);
  assert.equal(request.firstInstallKitSha256, sha(kitBytes));
  assert.equal(assets.find(a => a.name === 'fleet-node-g000025.first-install-kit.json').sha256, sha(kitBytes));
  assert.notEqual(sha(kitBytes), sha(priorKit));
  const kit = readKit(kitBytes), old = JSON.parse(priorKit.toString('utf8')), now = JSON.parse(kitBytes.toString('utf8'));
  assert.equal(kit.record.controllerAccount, 'whimwren-control');
  assert.equal(kit.facts.contract, 'whimwren.independent-ci.linux-version-facts/2');
  for (const role of ROLES) {
    assert.equal(kit.roles[role].policy.nodeExecutable, NEW_NODE);
    assert.equal(kit.roles[role].payload.nodeExecutable, NEW_NODE);
    // signatures as the template signed them; the template's node history stays
    assert.equal(json(now.template.roles[`${role}.qualification.json`]).signature, json(old.template.roles[`${role}.qualification.json`]).signature);
    assert.equal(kit.roles[role].policy.runtimeIdentity, 'a-cluedresident-independent-ci-v1');
  }
  assert.equal(now.template.formalSourceManifest, old.template.formalSourceManifest);
  assert.deepEqual([kit.policy.node, kit.policy.linux.distribution, kit.companion.companion.node, kit.companion.companion.distribution],
    [json(old.config.policy).node, 'CluedResident-Linux', json(old.config.companion).companion.node, 'CluedResident-Linux']);
  const want = oldRoles(), got = request.fleetRefs.formalRoles;
  assert.equal(got.trivy.formalTrivy.cacheRoot, '/var/lib/whimwren-independent-ci-trivy-cache');
  assert.equal(got['contract-placement'].command.executable, NEW_NODE);
  assert.deepEqual(got['contract-placement'].formalContractPlacement.tools.esbuildBinary.path, want['contract-placement'].formalContractPlacement.tools.esbuildBinary.path);
  assert.deepEqual(got['contract-placement'].formalContractPlacement.tools.esbuildJs.path, want['contract-placement'].formalContractPlacement.tools.esbuildJs.path);
});

// the fresh machine's facts, as first-install.test.mjs writes them
function freshFacts(toolchainNodeSha256) {
  const nodeName = HOST.toLowerCase();
  const pem = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  return { contract: 'whimwren.independent-ci.first-install-facts/1', observedAt: '2026-11-16T00:00:00Z',
    node: { contract: 'whimwren.independent-ci.node-profile/1', nodeName, hostname: HOST, ownerSid: 'S-1-5-21-7-8-9-1016', ownerProfileDirectory: 'C:\\Users\\whimwren-companion',
      controllerSid: 'S-1-5-21-7-8-9-1015', runnerService: `actions.runner.tdoljyj-cross-memory-system.whimwren-ci-${nodeName}`,
      mutationMutex: `Global\\WhimwrenControlControllerMutationV1-${HOST}-1015`, wslDistribution: 'WhimwrenResident-Linux' },
    operatorSid: 'S-1-5-21-7-8-9-1001', companionWsl: { distribution: 'WhimwrenResident-Linux', vhdxDirectory: FIRST_INSTALL_VHDX_DIRECTORY },
    nodeRecord: { appKeyId: 7654321, appPublicKeySha256Base64: Buffer.alloc(32, 7).toString('base64'), ciPrincipalBindingId: randomUUID(), ciPrincipalRoleRef: randomUUID(),
      ciPrincipalQualificationRef: randomUUID(), ciTokenPinSha256: 'c'.repeat(64) },
    credentials: { upgradeToken: { fingerprint: 'a'.repeat(64) }, heartbeatToken: { fingerprint: 'b'.repeat(64), bindingId: randomUUID() } },
    signer: { keyId: `${nodeName}-first-run-20261116`, runtimeId: `${HOST}-whimwrenresident-independent-ci-v1`, publicKeyPem: pem },
    linuxHost: { toolchainNodeSha256, resultPublicKeySha256: sha(Buffer.from(pem, 'ascii')) } };
}

// first-install.py runs for real when Python is here; generate.py is stubbed (no launcher is run)
function pythonTools() {
  const calls = [];
  const fn = (script, args) => {
    const name = path.basename(script);
    calls.push({ name, args });
    if (name === 'first-install.py' && PY) {
      const r = spawnSync(PY, ['-I', script, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr, last: r.stdout.trim().split(/\r?\n/).at(-1) };
    }
    if (name === 'first-install.py') {
      const dir = JSON.parse(fsSync.readFileSync(args[0], 'utf8')).workDir, out = { scripts: {}, paths: {} };
      fsSync.mkdirSync(path.join(dir, 'linux'), { recursive: true });
      for (const n of Object.values(LINUX_SCRIPTS)) {
        const p = path.join(dir, 'linux', n), bytes = Buffer.from(`#!/usr/bin/bash\n# ${n === 'B-resume.sh' ? 'B.sh' : n}\n`);
        fsSync.writeFileSync(p, bytes, { flag: 'wx' }); out.scripts[n] = sha(bytes); out.paths[n] = p;
      }
      return { status: 0, stdout: JSON.stringify(out), stderr: '' };
    }
    if (args.includes('--check')) return { status: 0, stdout: '{"status":"FLEET_PLAN_CHECK_PASSED"}', stderr: '' };
    fsSync.writeFileSync(args[args.indexOf('--out') + 1], '# first-install launcher\n', { flag: 'wx' });
    return { status: 0, stdout: '{}', stderr: '' };
  };
  return { calls, fn };
}

test('first install from the renamed kit: the check, prepare and the node\'s validators pass', async t => {
  const w = await getWorld();
  const { request, kitBytes } = await firstPublish(t, w);
  const { built, release } = w.builds.g000025;
  const acceptance = acceptanceOf(request, publishModule.DRILL_RESERVED);
  const d = await tempDir(t, 'renamefresh');
  const from = path.join(d, 'from'), ciRoot = path.join(d, 'ci');
  await fs.mkdir(from);
  await fs.mkdir(path.join(ciRoot, 'first-install'), { recursive: true });
  await fs.writeFile(path.join(from, 'fleet-node-g000025.first-install-kit.json'), kitBytes);
  for (const f of w.imageFiles) await fs.copyFile(f, path.join(from, path.basename(f)));
  await fs.writeFile(path.join(ciRoot, 'first-install', 'facts.json'), JSON.stringify(freshFacts(w.kit.template.toolchainNodeSha256)));
  const artifactSha256 = release.source.archive_sha256;
  assert.equal((await firstInstallCheck({ artifactPath: built.tar, artifactSha256, acceptance, from })).status, 'FIRST_INSTALL_INPUTS_ACCEPTED');
  const py = pythonTools(), workDir = path.join(d, 'work');
  const r = await prepareInstall({ artifactPath: built.tar, artifactSha256, acceptance, root: path.join(ciRoot, 'resident'), ciRoot, from, workDir,
    scm: () => ({ sddl: 'D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)' }), serviceState: () => 'absent', hostname: () => HOST, ciRootSddl: () => '',
    controllerNode: path.join(w.template.root, 'runtime', 'node.exe'), python: py.fn });
  assert.equal(r.status, 'FLEET_NODE_FIRST_INSTALL_PREPARED');
  const input = async name => JSON.parse(await fs.readFile(path.join(workDir, 'inputs', name), 'utf8'));
  validatePolicy(await input('policy.input.json'));
  const companion = (await input('companion.input.json')).companion;
  const manifest = acceptance.ciSourceManifestSha256;
  const installed = JSON.parse(JSON.stringify(companion).replaceAll('<sourceManifestSha256>', manifest));
  // what tools/build-package.mjs adds to the input before it validates the installed config
  if (release.bridgeManifestSha256) installed.bridgeManifestSha256 = release.bridgeManifestSha256;
  validateCompanionConfig(installed, { ciSourceManifestSha256: manifest });
  assert.ok(py.calls.some(c => c.name === 'first-install.py'));
});

test('the version after: the renamed kit of the previous Release is taken byte for byte', async t => {
  const w = await getWorld();
  const { request, kitBytes } = await firstPublish(t, w);
  const p = await publishFrom(t, w, { version: 'g000026', prior: 'g000025', priorKit: kitBytes, priorFleetRefs: request.fleetRefs });
  const r = await p.run();
  const next = JSON.parse(await fs.readFile(r.request, 'utf8'));
  assert.ok((await fs.readFile(path.join(p.out, 'fleet-node-g000026.first-install-kit.json'))).equals(kitBytes));
  assert.equal(next.firstInstallKitSha256, sha(kitBytes));
  assert.deepEqual(next.fleetRefs, request.fleetRefs);
});

async function refused(t, w, over, expected) {
  const priorKit = over.priorKit ?? oldNameKit(w.kit, w.template.signer.privateKey);
  const p = await publishFrom(t, w, { version: 'g000025', prior: 'g000023', priorKit, priorFleetRefs: w.fleetRefs, ...over });
  await assert.rejects(p.run(), expected);
  assert.ok(!p.assets().some(a => a.name.endsWith('.first-install-kit.json') || a.name.endsWith('.acceptance-request.json')), 'nothing published');
}

test('a clued name outside the rename list is refused, every place named at once', async t => {
  const w = await getWorld();
  const priorKit = oldNameKit(w.kit, w.template.signer.privateKey, {
    policy: (role, p) => { if (role === 'trivy') p.dockerExecutable = '/opt/clued-independent-ci/bin/docker'; },
    config: (policy, companion) => { companion.companion.ghExe = 'C:\\ProgramData\\CluedIndependentCI\\gh.exe'; },
  });
  const priorFleetRefs = structuredClone(w.fleetRefs);
  priorFleetRefs.formalRoles.gitleaks.hostTools.python.path = '/opt/clued-independent-ci/python';
  await refused(t, w, { priorKit, priorFleetRefs }, e => {
    assert.equal(e.code, 'PREPARE_SEALED_TEMPLATE_OLD_NAME_REFUSED', e.message);
    assert.deepEqual([...e.detail.left].sort(), ['companion.companion.ghExe', 'fleetRefs.formalRoles.gitleaks.hostTools.python.path', 'roles.trivy.policy.dockerExecutable']);
    return true;
  });
});

test('a template signature that does not verify over what was sealed is refused', async t => {
  const w = await getWorld();
  const priorKit = oldNameKit(w.kit, w.template.signer.privateKey, { qualification: (role, q) => { if (role !== 'gitleaks') q.payload.qualifiedAt = '2026-11-02T00:00:00.000Z'; } });
  await refused(t, w, { priorKit }, e => {
    assert.equal(e.code, 'PREPARE_SEALED_TEMPLATE_SIGNATURE_REFUSED', e.message);
    assert.deepEqual(e.detail.roles, ['trivy', 'contract-placement']);
    return true;
  });
});

test('a kit that is not the one the previous request names is refused before it is renamed', async t => {
  const w = await getWorld();
  await refused(t, w, { requestKitSha256: '8'.repeat(64) }, { code: 'FLEET_DELIVERY_KIT_REFUSED' });
});

test('a kit whose role bytes are not the ones its version facts name is refused, and so is one that cannot be read', async t => {
  const w = await getWorld();
  const edited = change => {
    const kit = JSON.parse(oldNameKit(w.kit, w.template.signer.privateKey).toString('utf8'));
    change(kit);
    return Buffer.from(JSON.stringify(kit) + '\n');
  };
  const swapped = edited(k => { k.template.roles['trivy.json'] = b64(text(k.template.roles['trivy.json']) + '\n'); });
  await refused(t, w, { priorKit: swapped }, e => {
    assert.equal(e.code, 'PREPARE_SEALED_TEMPLATE_REFUSED', e.message);
    assert.deepEqual(e.detail.roles, ['trivy']);
    return true;
  });
  const unreadable = edited(k => { k.template.versionFacts = b64('not json'); });
  await refused(t, w, { priorKit: unreadable }, e => {
    assert.equal(e.code, 'PREPARE_SEALED_TEMPLATE_REFUSED', e.message);
    assert.equal(e.detail.where, 'the sealed kit cannot be read');
    return true;
  });
});
