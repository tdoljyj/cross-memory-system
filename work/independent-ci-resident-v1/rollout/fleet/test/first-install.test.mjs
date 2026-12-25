// The first install (prepare on a node WITHOUT an install receipt; PLAN-first-install-20261116 PR1, tests 1 and 2): the same command
// as a reinstall, the node's values from this machine's facts (<CI root>\first-install\facts.json, the host preparation's) and the
// version's first-install kit (install.mjs first-install-kit, read-only on any installed node; accepted with the version). Before this
// change the command refused every such node (NODE_HAS_NO_INSTALL_FIRST_INSTALL_PATH) and a new node needed a hand-written
// configuration, a template node's export and README section 8c by hand.
//   1. a fresh node: FLEET_NODE_FIRST_INSTALL_PREPARED; the record's node profile is exactly the facts' (derived from the machine name),
//      its only signer the node's own; the package, the Linux inputs (template, role image archives), the scripts of the package's
//      first-install.py (--in-dir form; for real when Python is here), the plan (firstInstall, no W1, the host preparation's tokens).
//   2. residue (a resident service or root, no receipt) is refused by name before anything is written; and the kit, the facts and the
//      controller runtime are held to what was accepted and derived.
// Nothing here touches a real host directory, a service, the network or a secret.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';
import { CI_ROOT, DEBUG_INPUT_CONTRACT, FIRST_INSTALL_VHDX_DIRECTORY, RESIDENT_SERVICE_SID, companionWslMismatches, firstInstallCheck, LINUX_SCRIPTS, PLAN_CONTRACT, firstInstallKitOf, imageAssetOf, installedFleetMaterial, main, prepareInstall, readFirstInstallFacts, readKit, sourceHashOf } from '../install.mjs';
import { buildUniversal } from '../universal.mjs';
import { pyDumps } from '../pyjson.mjs';
import { readPackageOnce } from '../../../upgrader/src/package.mjs';
import { roles } from '../../../../actions-hosted-migration/independent-ci-v1/test/resident-v2-fixtures.mjs';
import * as publishModule from '../publish.mjs';
import { FAKE_GH, fixtureRepo, fleetFacts, nodeSite, sha, tempDir } from './fleet-fixtures.mjs';

const VERSION = '2026.11.16-1';
const PY = ['python', 'python3'].find(c => spawnSync(c, ['-I', '-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' }).stdout?.trim() === '3') ?? null;
const cleanups = [];
const keep = { after: f => cleanups.push(f) };
after(async () => { for (const f of cleanups.reverse()) await f(); });
const readJson = f => JSON.parse(fsSync.readFileSync(f, 'utf8'));
const SCM = () => ({ sddl: 'D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)' });
const HOST = 'FIXTURE-F';
const CI_CRED = 'C:\\ProgramData\\CluedIndependentCI\\first-install\\credentials';

// The fresh machine's facts as the host preparation writes them (first-install-host.ps1): every name derived from the machine name.
function freshFacts({ toolchainNodeSha256, host = HOST }) {
  const nodeName = host.toLowerCase(), controllerRid = 1015;
  const pem = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  return { contract: 'whimwren.independent-ci.first-install-facts/1', observedAt: '2026-11-16T00:00:00Z',
    node: { contract: 'whimwren.independent-ci.node-profile/1', nodeName, hostname: host, ownerSid: 'S-1-5-21-7-8-9-1016', ownerProfileDirectory: 'C:\\Users\\whimwren-companion',
      controllerSid: `S-1-5-21-7-8-9-${controllerRid}`, runnerService: `actions.runner.tdoljyj-cross-memory-system.whimwren-ci-${nodeName}`,
      mutationMutex: `Global\\WhimwrenControlControllerMutationV1-${host}-${controllerRid}`, wslDistribution: 'WhimwrenResident-Linux' },
    operatorSid: 'S-1-5-21-7-8-9-1001', companionWsl: { distribution: 'WhimwrenResident-Linux', vhdxDirectory: FIRST_INSTALL_VHDX_DIRECTORY },
    nodeRecord: { appKeyId: 7654321, appPublicKeySha256Base64: Buffer.alloc(32, 7).toString('base64'), ciPrincipalBindingId: randomUUID(), ciPrincipalRoleRef: randomUUID(),
      ciPrincipalQualificationRef: randomUUID(), ciTokenPinSha256: 'c'.repeat(64) },
    credentials: { upgradeToken: { fingerprint: 'a'.repeat(64) }, heartbeatToken: { fingerprint: 'b'.repeat(64), bindingId: randomUUID() } },
    signer: { keyId: `${nodeName}-first-run-20261116`, runtimeId: `${host}-whimwrenresident-independent-ci-v1`, publicKeyPem: pem },
    linuxHost: { toolchainNodeSha256, resultPublicKeySha256: sha(Buffer.from(pem, 'ascii')) } };
}

// B7 control rename, step 1: the carrier runner named after the node may carry either brand's prefix (node-profile.mjs CONTROL_NAMES);
// the host preparation still derives the Clued name (first-install-host.ps1), which is read exactly as before. Any other prefix, or the
// node's name under the Whimwren prefix spelled otherwise, is not derived.
test('first-install facts: the carrier runner under the Clued or the Whimwren prefix, nothing else', () => {
  const f = freshFacts({ toolchainNodeSha256: 'd'.repeat(64) });
  const read = node => readFirstInstallFacts(Buffer.from(JSON.stringify({ ...f, node: { ...f.node, ...node } })), { hostname: HOST });
  assert.equal(read({}).node.runnerService, 'actions.runner.tdoljyj-cross-memory-system.whimwren-ci-fixture-f');
  // B7 rename: facts written before the rename carry the node profile's clued name; it is still read
  assert.equal(read({ contract: 'whimwren.independent-ci.node-profile/1' }).node.contract, 'whimwren.independent-ci.node-profile/1');
  assert.throws(() => read({ contract: 'whimwren.independent-ci.node-profile/2' }), { code: 'FIRST_INSTALL_FACTS_REFUSED' });
  const renamed = { runnerService: 'actions.runner.tdoljyj-cross-memory-system.whimwren-ci-fixture-f', mutationMutex: 'Global\\WhimwrenControlControllerMutationV1-FIXTURE-F-1015' };
  assert.deepEqual(read(renamed).node, { ...f.node, ...renamed });
  for (const runnerService of ['actions.runner.tdoljyj-cross-memory-system.kooyumi-ci-fixture-f', 'actions.runner.tdoljyj-cross-memory-system.whimwren-ci-other',
    'actions.runner.tdoljyj-cross-memory-system.Whimwren-ci-fixture-f', 'actions.runner.tdoljyj-cross-memory-system.whimwren-ci-FIXTURE-F'])
    assert.throws(() => read({ runnerService }), { code: 'FIRST_INSTALL_PROFILE_NOT_DERIVED' }, runnerService);
});

// first-install.py stub (its real run is the second test) and generate.py stubs; every call recorded with the plan generate.py read
function pythonTools({ real = [] } = {}) {
  const calls = [];
  const fn = (script, args) => {
    const name = path.basename(script) + (path.basename(script) === 'generate.py' && args.includes('--check') ? ' --check' : '');
    calls.push({ name, script, args, plan: name.startsWith('generate.py') ? readJson(args[args.indexOf('--fleet-plan') + 1]) : null });
    if (real.includes(path.basename(script))) {
      const r = spawnSync(PY, ['-I', script, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr, last: r.stdout.trim().split(/\r?\n/).at(-1) };
    }
    if (name === 'first-install.py') {
      const w = readJson(args[0]).workDir, out = { scripts: {}, paths: {} };
      fsSync.mkdirSync(path.join(w, 'linux'), { recursive: true });
      for (const n of Object.values(LINUX_SCRIPTS)) {
        const p = path.join(w, 'linux', n), b = Buffer.from(`#!/usr/bin/bash\n# ${n === 'B-resume.sh' ? 'B.sh' : n}\n`);
        fsSync.writeFileSync(p, b, { flag: 'wx' }); out.scripts[n] = sha(b); out.paths[n] = p;
      }
      return { status: 0, stdout: JSON.stringify(out), stderr: '' };
    }
    if (name === 'generate.py --check') return { status: 0, stdout: '{"status":"FLEET_PLAN_CHECK_PASSED"}', stderr: '' };
    if (name === 'generate.py') { fsSync.writeFileSync(args[args.indexOf('--out') + 1], '# first-install launcher\n', { flag: 'wx' }); return { status: 0, stdout: '{}', stderr: '' }; }
    throw new Error(`no ${name} in a first install`);
  };
  return { calls, fn };
}

let world = null;
async function getWorld() {
  if (world) return world;
  const { repo, commit } = await fixtureRepo(keep);
  const template = await nodeSite(keep, 'a', fleetFacts());   // the installed node the kit is taken from
  const d = await tempDir(keep, 'fleetfirst');
  const built = await buildUniversal({ repo, commit, version: VERSION, out: path.join(d, 'out') });
  const release = JSON.parse(await fs.readFile(built.release, 'utf8'));
  // the version's assets (bootstrap.ps1 -From): the kit (first-install-kit on the template node) and its role image archives
  const from = path.join(d, 'from');
  await fs.mkdir(from);
  const kit = await main(['first-install-kit'], { root: template.root });
  const kitBytes = Buffer.from(JSON.stringify(kit));
  await fs.writeFile(path.join(from, `fleet-node-${VERSION}.first-install-kit.json`), kitBytes);
  for (const l of kit.images.local) await fs.writeFile(path.join(from, l.asset), `docker save of ${l.id}\n`);
  const decision = randomUUID(), receipt = randomUUID();
  const draft = { contract: 'whimwren.independent-ci.fleet-node-acceptance/1', version: VERSION, archive_sha256: release.source.archive_sha256, commit,
    repository: 'tdoljyj/cross-memory-system', cluedDecision: decision.slice(0, 8), acceptedAt: '2026-11-12T00:00:00Z',
    fleetRefs: { sourceAcceptanceRef: decision, hostQualificationRef: randomUUID(), ownerAuthorizationRef: decision, publisherQualificationRef: decision,
      ownerPackageAcceptanceRef: decision, installationReceiptRef: receipt, ownerDecisionRef: decision, ownerReceiptRef: receipt, formalRoles: roles() },
    firstInstallKitSha256: sha(kitBytes) };
  const sh = await sourceHashOf({ artifactPath: built.tar, artifactSha256: release.source.archive_sha256, acceptance: draft });
  world = { repo, commit, template, d, tar: built.tar, release, from, kit, kitBytes, acceptance: { ...draft, ciSourceManifestSha256: sh.ciSourceManifestSha256 } };
  return world;
}

// A fresh machine: no resident root, the CI root holding only the host preparation's facts.
async function freshSite(t, w, over = {}) {
  const d = await tempDir(t, 'fleetfresh');
  const base = freshFacts({ toolchainNodeSha256: w.kit.template.toolchainNodeSha256 });
  const ciRoot = path.join(d, 'ci'), facts = { ...base, ...(typeof over === 'function' ? over(base) : over) };
  await fs.mkdir(path.join(ciRoot, 'first-install'), { recursive: true });
  await fs.writeFile(path.join(ciRoot, 'first-install', 'facts.json'), JSON.stringify(facts));
  return { d, ciRoot, facts, root: path.join(ciRoot, 'resident') };
}
const prepareFresh = (w, site, work, over = {}) => prepareInstall({ artifactPath: w.tar, artifactSha256: w.release.source.archive_sha256, acceptance: w.acceptance,
  root: site.root, ciRoot: site.ciRoot, from: w.from, workDir: work, scm: SCM, serviceState: () => 'absent', hostname: () => HOST, ciRootSddl: () => '',
  controllerNode: path.join(w.template.root, 'runtime', 'node.exe'), ...over });

test('debug prepare consumes the committed archive and produces the real install package without a sealed identity', async t => {
  const w = await getWorld();
  const directory = 'D:\\whimwren-resident\\wsl\\WhimwrenResident-Linux';
  const site = await freshSite(t, w, f => ({ companionWsl: { ...f.companionWsl, vhdxDirectory: directory } }));
  const factsFile = path.join(site.ciRoot, 'first-install', 'facts.json');
  const preserved = path.join(site.d, 'preserved-connection.json');
  const wslRecord = { contract: 'whimwren.independent-ci.companion-wsl/1', stage: 'qualified',
    companionSid: site.facts.node.ownerSid, distro: site.facts.node.wslDistribution, target: directory + '\\ext4.vhdx' };
  const check = ['first-install-facts-check', '--facts', factsFile];
  await assert.rejects(main(check, { hostname: () => HOST }), { code: 'FIRST_INSTALL_FACTS_REFUSED' });
  await fs.writeFile(preserved, JSON.stringify({ companionWsl: wslRecord }));
  assert.equal((await main([...check, '--preserved-connection', preserved], { hostname: () => HOST })).status, 'FIRST_INSTALL_FACTS_VALID');
  // A stage the writer left behind is a location hint, not a refusal (PLAN-reinstall-cleanup §2.1/§4.6): the
  // first-install reading takes the record's directory whatever stage the move stopped at.
  for (const stage of ['moved', 'imported', 'new']) {
    await fs.writeFile(preserved, JSON.stringify({ companionWsl: { ...wslRecord, stage } }));
    assert.equal((await main([...check, '--preserved-connection', preserved], { hostname: () => HOST })).status, 'FIRST_INSTALL_FACTS_VALID', `stage ${stage}`);
    assert.equal(readFirstInstallFacts(await fs.readFile(factsFile), { hostname: HOST, preservedCompanionWsl: { ...wslRecord, stage } }).companionWsl.vhdxDirectory, directory);
  }
  for (const bad of [{ companionSid: site.facts.operatorSid }, { target: directory + '\\other\\ext4.vhdx' }]) {
    await fs.writeFile(preserved, JSON.stringify({ companionWsl: { ...wslRecord, ...bad } }));
    await assert.rejects(main([...check, '--preserved-connection', preserved], { hostname: () => HOST }), { code: 'FIRST_INSTALL_FACTS_REFUSED' });
  }
  await fs.writeFile(preserved, JSON.stringify({ companionWsl: wslRecord }));
  const version = `debug-${w.commit.slice(0, 12)}`;
  const from = path.join(site.d, 'debug');
  const built = await buildUniversal({ repo: w.repo, commit: w.commit, version, out: from });
  const digest = built.source.archive_sha256;
  const input = { ...w.acceptance, contract: DEBUG_INPUT_CONTRACT, version, archive_sha256: digest };
  delete input.ciSourceManifestSha256;
  const computed = await sourceHashOf({ artifactPath: built.tar, artifactSha256: digest, acceptance: input, debug: true });
  input.ciSourceManifestSha256 = computed.ciSourceManifestSha256;
  const inputFile = path.join(from, 'debug.json');
  await fs.writeFile(inputFile, JSON.stringify(input));
  await fs.writeFile(path.join(from, `fleet-node-${version}.first-install-kit.json`), w.kitBytes);
  for (const image of w.kit.images.local) await fs.copyFile(path.join(w.from, image.asset), path.join(from, image.asset));
  const work = path.join(site.d, 'prepare'), py = pythonTools();
  const args = ['prepare', '--artifact', built.tar, '--artifact-sha', digest, '--acceptance', inputFile, '--from', from, '--work', work];
  const deps = { root: site.root, ciRoot: site.ciRoot, hostname: () => HOST, scm: SCM, serviceState: () => 'absent',
    ciRootSddl: () => '', controllerNode: path.join(w.template.root, 'runtime', 'node.exe'), python: py.fn,
    wslConfigPath: path.join(site.d, 'wslconfig') };
  await assert.rejects(main(args, deps), { code: 'FLEET_ACCEPTANCE_REFUSED' });
  const prepared = await main([...args, '--debug', '--preserved-connection', preserved], deps);
  assert.equal(prepared.status, 'FLEET_NODE_FIRST_INSTALL_PREPARED');
  const plan = readJson(prepared.installPlan);
  assert.deepEqual([plan.commit, plan.archive_sha256, plan.ciSourceManifestSha256], [w.commit, digest, input.ciSourceManifestSha256]);
  assert.equal(plan.installedPackage, undefined);
  assert.equal(plan.firstInstall.wslVhdxDirectory, directory);
  assert.equal(readJson(py.calls[0].args[0]).companionAccount.wslVhdxDirectory, directory);
  assert.equal(py.calls.at(-1).plan.firstInstall.wslVhdxDirectory, directory);
  const builtPackage = await readPackageOnce(plan.packageDir, plan.packageManifestSha256);
  assert.equal(builtPackage.manifest.linux.sourceV2.commit, w.commit);
});

test('first install: no receipt, the same command: the node from this machine\'s facts and the accepted kit, one package, the first-install scripts, no W1',
  { timeout: 600_000 }, async t => {
    const w = await getWorld();
    // the kit: the template's files, held to its own version facts; the images its roles name
    const kit = readKit(w.kitBytes);
    assert.deepEqual(kit.images.local.map(l => l.asset), kit.images.local.map(l => imageAssetOf(l.id)));
    const site = await freshSite(t, w);
    const work = path.join(site.d, 'work'), py = pythonTools();
    const r = await prepareFresh(w, site, work, { python: py.fn });
    assert.equal(r.status, 'FLEET_NODE_FIRST_INSTALL_PREPARED');
    assert.equal(r.node, site.facts.node.nodeName);
    assert.ok(r.runCommand.includes(`'${r.launcher.sha256}'`) && r.runCommand.endsWith('-RunApprovedInstall'));
    assert.deepEqual(py.calls.map(c => c.name), ['first-install.py', 'generate.py --check', 'generate.py'], 'no rehearsal, no prep.py, no W1: nothing is installed');
    // the plan
    const plan = readJson(r.installPlan);
    assert.equal(plan.contract, PLAN_CONTRACT);
    assert.deepEqual(plan.firstInstall, { factsSha256: sha(await fs.readFile(path.join(site.ciRoot, 'first-install', 'facts.json'))), operatorSid: site.facts.operatorSid,
      wslVhdxDirectory: FIRST_INSTALL_VHDX_DIRECTORY, kitSha256: w.acceptance.firstInstallKitSha256 });
    assert.deepEqual([plan.w1Paused, plan.expectedInstalledLinux, plan.companionAccount], [null, null, false]);
    assert.deepEqual(Object.keys(plan.reasons).sort(), ['pause', 'rearm']);
    // the host preparation's directory under the CI root (on a node CI_CRED, which generate.py holds the plan to)
    const cred = path.join(site.ciRoot, 'first-install', 'credentials');
    assert.equal(path.join(CI_ROOT, 'first-install', 'credentials'), CI_CRED);
    assert.deepEqual(plan.secrets, { source: 'first-install', upgradeToken: { target: path.join(cred, 'resident-upgrade.token'), fingerprint: 'a'.repeat(64) },
      heartbeatToken: { target: path.join(cred, 'ci-node-heartbeat.token'), fingerprint: 'b'.repeat(64), bindingId: site.facts.credentials.heartbeatToken.bindingId } });
    assert.equal(plan.ciSourceManifestSha256, w.acceptance.ciSourceManifestSha256, 'the accepted Source, as on every node');
    assert.deepEqual(py.calls[1].plan, { ...plan, launcher: null });
    // the package: a fresh install whose record is this machine's profile, values and signer (the node's own only)
    const pkg = await readPackageOnce(plan.packageDir, plan.packageManifestSha256);
    const acc = JSON.parse(pkg.bytesByPath.get('record/acceptance.json').toString('utf8'));
    const inst = JSON.parse(pkg.bytesByPath.get('record/installation.json').toString('utf8'));
    assert.deepEqual(acc.node, site.facts.node);
    assert.equal(acc.ciPrincipalQualificationRef, site.facts.nodeRecord.ciPrincipalQualificationRef);
    for (const k of ['appKeyId', 'appPublicKeySha256Base64', 'ciPrincipalBindingId', 'ciPrincipalRoleRef', 'ciTokenPinSha256']) assert.deepEqual(inst[k], site.facts.nodeRecord[k], k);
    for (const k of ['appId', 'installationId', 'repositoryId', 'supabaseUrl', 'publishableKey', 'controllerNodeSha256']) assert.deepEqual(inst[k], w.kit.record[k], k);
    const signers = JSON.parse(pkg.bytesByPath.get('record/signers.json').toString('utf8')).signers;
    assert.deepEqual(signers.map(s => [s.keyId, s.runtimeId, s.publicKeyPem, s.sourceAcceptanceRef, s.qualificationRef]),
      [[site.facts.signer.keyId, site.facts.signer.runtimeId, site.facts.signer.publicKeyPem, w.acceptance.fleetRefs.sourceAcceptanceRef, w.acceptance.fleetRefs.hostQualificationRef]]);
    const policy = JSON.parse(pkg.bytesByPath.get(pkg.manifest.files.find(f => f.target === 'config\\policy.json').path).toString('utf8'));
    assert.deepEqual([policy.node, policy.companion.userSid, policy.linux.distribution], [site.facts.node, site.facts.node.ownerSid, 'WhimwrenResident-Linux']);
    assert.ok(pkg.manifest.files.some(f => f.target === 'upgrader\\config\\upgrader.json'));
    // the Linux inputs: the kit's template and every local role image's archive, as the version shipped them
    const linuxIn = plan.linux.inDir;
    for (const l of w.kit.images.local) assert.equal(sha(await fs.readFile(path.join(linuxIn, 'images', `${l.id}.tar.gz`))), sha(await fs.readFile(path.join(w.from, l.asset))));
    const fiArgs = py.calls[0].args;
    assert.deepEqual(fiArgs.slice(4, 8), ['--in-dir', linuxIn, '--out-dir', plan.linux.outDir]);
    assert.equal(sha(await fs.readFile(fiArgs[fiArgs.indexOf('--template-facts') + 1])), sha(Buffer.from(w.kit.template.versionFacts, 'base64')));
    const cfg = readJson(fiArgs[0]);
    assert.deepEqual([cfg.linux.installedRoles, cfg.linux.host, cfg.signer, cfg.operatorSid], [null, site.facts.linuxHost, site.facts.signer, site.facts.operatorSid]);
    if (PY) {   // first-install.py takes it (rconfig.load + need_first_install_linux)
      const load = spawnSync(PY, ['-I', '-c', 'import importlib.util,sys; s=importlib.util.spec_from_file_location("c",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); m.need_first_install_linux(m.load(sys.argv[2]))',
        path.join(work, `tree-${w.commit.slice(0, 8)}`, 'work', 'independent-ci-resident-v1', 'reinstall', 'tools', 'rconfig.py'), fiArgs[0]], { encoding: 'utf8' });
      assert.equal(load.status, 0, load.stderr);
    }
  });

test('first install, the package\'s first-install.py for real: A.sh, B.sh, B-resume.sh in the launcher\'s form, every pinned byte of the version',
  { timeout: 600_000, skip: PY ? false : 'no Python 3 here' }, async t => {
    const w = await getWorld();
    const site = await freshSite(t, w);
    const work = path.join(site.d, 'work'), py = pythonTools({ real: ['first-install.py'] });
    const r = await prepareFresh(w, site, work, { python: py.fn });
    assert.equal(r.status, 'FLEET_NODE_FIRST_INSTALL_PREPARED');
    const plan = readJson(r.installPlan);
    const wsl = p => `/mnt/${p[0].toLowerCase()}/${p.slice(3).replace(/\\/g, '/')}`;
    const text = {};
    for (const [k, file] of Object.entries(LINUX_SCRIPTS)) {
      const b = await fs.readFile(path.join(work, 'linux', file));
      assert.equal(sha(b), plan.linux.scripts[k].sha256); assert.ok(!b.includes(0x0d), file);
      text[file] = b.toString('utf8');
      // what generate.py --fleet-plan requires of a package run script
      assert.ok(text[file].includes(`\nW=${wsl(plan.linux.inDir)}\nO=${wsl(plan.linux.outDir)}\n`) && text[file].includes('\nDRAFT=0\n'), file);
      assert.ok(!text[file].includes('R4_CLEAN_ENV') && !text[file].includes('${1'), file);
      assert.ok(text[file].includes(site.facts.linuxHost.toolchainNodeSha256) && text[file].includes(site.facts.linuxHost.resultPublicKeySha256), file);
    }
    assert.equal(text['B-resume.sh'], text['B.sh'], 'B continues where it stopped: the resume is B');
    assert.ok(text['A.sh'].includes('refuse "NOT_A_FIRST_INSTALL:$p"'));
    assert.ok(text['B.sh'].includes('LINUX_FIRST_INSTALLED_RESIDENT_UPGRADE_TOOL_UPGRADE_ORDINAL_1') && text['B.sh'].includes('"$O/linux-version-facts.') && text['B.sh'].includes('"$O/linux-live-manifest.'));
    assert.ok(text['B.sh'].includes(`KEY_ID=${site.facts.signer.keyId}`) && text['B.sh'].includes(`RUNTIME_ID=${site.facts.signer.runtimeId}`));
    for (const l of w.kit.images.local) {   // every local image from the version's archive, pinned; none waits for a person
      assert.match(text['B.sh'], new RegExp(`^${l.id} ${l.id}\\.tar\\.gz ${sha(await fs.readFile(path.join(w.from, l.asset)))}$`, 'm'));
    }
    assert.ok(!/^[0-9a-f]{64} - -$/m.test(text['B.sh']));

    // A stopped first install continues: a prepare again finds this commit's staging (one per commit, never per prepare) and A, when
    // the staging is this package's and unchanged and the new in-directory carries exactly the staged inputs, stages nothing; B goes
    // on from where it stopped. Run the continuation of the real A.sh in Git's own bash (never WSL), in a sandbox.
    assert.match(text['A.sh'], new RegExp(`^BASE=/root/whimwren-ci-first-install-${w.commit.slice(0, 8)}$`, 'm'));
    assert.ok(text['A.sh'].includes('mv -n -T "$BASE" "$BASE.cut-'), 'an A cut off before it completed is kept aside, not refused for ever');
    const gitBash = path.resolve(spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim(), '..', '..', '..', 'bin', 'bash.exe');
    if (!fsSync.existsSync(gitBash)) return t.diagnostic('no Git bash: the continuation is checked as text only');
    const after = text['A.sh'].split('# ---- continue a stopped first install')[1];
    const snippet = after?.slice(after.indexOf(String.fromCharCode(10)) + 1).split('# ---- end continue')[0];
    assert.ok(snippet, 'A.sh continues a stopped first install');
    const listed = [...snippet.split("<<'STAGED_EOF'")[1].split('STAGED_EOF')[0].matchAll(/^([0-9a-f]{64})  (.+)$/gm)].map(x => x[2]);
    assert.ok(listed.length > 20);
    const pkgSha = /^PKG_SHA=([0-9a-f]{64})$/m.exec(text['A.sh'])[1];
    const box = path.join(site.d, 'box'), fwd = p => p.replace(/\\/g, '/');
    const stage = async (dir) => { for (const f of listed) { await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true }); await fs.copyFile(path.join(plan.linux.inDir, ...f.split('/')), path.join(dir, f)); } };
    const runContinue = (w2, base) => {
      const script = `refuse() { echo "{\\"status\\":\\"REFUSED\\",\\"code\\":\\"$1\\"}"; exit 1; }\nset -euo pipefail\nW='${fwd(w2)}'\nBASE='${fwd(base)}'\nSTG="$BASE/stg"\nPKG_SHA=${pkgSha}\n${snippet}\necho '{"status":"NOT_CONTINUED"}'\n`;
      const r = spawnSync(gitBash, ['--noprofile', '--norc', '-c', script], { encoding: 'utf8' });
      assert.ok(r.stdout.trim(), `the continuation printed nothing: ${r.stderr}`);
      return JSON.parse(r.stdout.trim().split(/\r?\n/).at(-1)).code ?? JSON.parse(r.stdout.trim().split(/\r?\n/).at(-1)).status;
    };
    const fresh = async (name) => {
      const base = path.join(box, name), stg = path.join(base, 'stg'), w2 = path.join(box, `${name}-in`);
      await stage(stg); await stage(w2);
      await fs.writeFile(path.join(stg, 'phaseA.sha256'), listed.map(f => `${sha(fsSync.readFileSync(path.join(stg, f)))}  ${f}\n`).join(''));
      await fs.writeFile(path.join(base, 'package.sha256'), `${pkgSha}\n`);
      return { base, stg, w2 };
    };
    let s = await fresh('ok');
    assert.equal(runContinue(s.w2, s.base), 'PHASE_A_DONE_NOTHING_SIGNED_NOTHING_INSTALLED', 'the same package, unchanged: A done, B continues');
    s = await fresh('other'); await fs.writeFile(path.join(s.base, 'package.sha256'), `${'0'.repeat(64)}\n`);
    assert.equal(runContinue(s.w2, s.base), 'STAGED_FIRST_INSTALL_OF_ANOTHER_PACKAGE');
    s = await fresh('changed'); await fs.appendFile(path.join(s.stg, listed[0]), 'x');
    assert.equal(runContinue(s.w2, s.base), 'STAGED_BYTES_CHANGED_SINCE_PHASE_A');
    s = await fresh('in'); await fs.appendFile(path.join(s.w2, listed.at(-1)), 'x');
    assert.equal(runContinue(s.w2, s.base), 'IN_DIR_NOT_THE_STAGED_INPUTS');
    s = await fresh('cut'); await fs.rm(path.join(s.stg, 'phaseA.sha256'));
    assert.equal(runContinue(s.w2, s.base), 'NOT_CONTINUED', 'no completed A: the first install starts again (its cut-off staging kept aside)');
  });

// Review L2: the host preparation gives the operator no right to list the CI root (first-install-host.ps1 Get-CiRootSddl, 0x120080),
// so prepare (not elevated) cannot see kept roots there. That is said, never taken for "none": the output names what was not checked
// (P1 and the launcher check it elevated); any other error reading the CI root is residue, refused by name.
test('first install: a CI root this account may not list is named as not checked, never taken for one without kept roots; another read error refuses',
  { timeout: 600_000 }, async t => {
    const w = await getWorld();
    const site = await freshSite(t, w);
    const failing = code => () => Promise.reject(Object.assign(new Error(`${code}: scandir`), { code }));
    for (const code of ['EACCES', 'EPERM']) {
      const r = await prepareFresh(w, site, path.join(site.d, `work-${code}`), { python: pythonTools().fn, listDir: failing(code) });
      assert.equal(r.status, 'FLEET_NODE_FIRST_INSTALL_PREPARED');
      assert.deepEqual(r.residueUnchecked, [`kept-roots:not-listable:${site.ciRoot}:${code}`]);
    }
    const work = path.join(site.d, 'work-eio');
    await assert.rejects(prepareFresh(w, site, work, { python: () => { throw new Error('not reached'); }, listDir: failing('EIO') }),
      e => e.code === 'FIRST_INSTALL_RESIDUE_PRESENT' && e.detail.residue.join() === `ci-root:unreadable:${site.ciRoot}:EIO`);
    await assert.rejects(fs.access(work), 'nothing written');
    const listed = await prepareFresh(w, site, path.join(site.d, 'work-listed'), { python: pythonTools().fn });
    assert.deepEqual(listed.residueUnchecked, []);
  });

test('first install refuses: residue by name, a kit not accepted, facts not this machine\'s or not derived, another controller runtime, a missing image archive',
  { timeout: 600_000 }, async t => {
    const w = await getWorld();
    const notReached = () => { throw new Error('not reached'); };
    let k = 0;
    const attempt = async (site, over, check) => {
      const work = path.join(site.d, `w${k++}`);
      await assert.rejects(prepareFresh(w, site, work, { python: notReached, ...over }), check);
      await assert.rejects(fs.access(work), 'nothing written');
    };
    const site = await freshSite(t, w);
    // residue: a resident service, or the root, without a receipt; and a service whose state is not known
    await attempt(site, { serviceState: n => (n === 'CluedCISwapBroker' ? 'present' : 'absent') },
      e => e.code === 'FIRST_INSTALL_RESIDUE_PRESENT' && e.detail.residue.join() === 'service:CluedCISwapBroker:present');
    await attempt(site, { serviceState: () => 'unknown' }, e => e.code === 'FIRST_INSTALL_RESIDUE_PRESENT' && e.detail.residue.length === 3);
    await fs.mkdir(site.root);
    await attempt(site, {}, e => e.code === 'FIRST_INSTALL_RESIDUE_PRESENT' && e.detail.residue.join() === `directory:${site.root}`);
    await fs.rm(site.root, { recursive: true });
    // what an uninstall leaves is residue too, named: a kept root, the installer's read ACE for the resident's service SID on the CI
    // root (sc.exe showsid CluedCIResident gives this SID; the old-brand root's derived name), and a CI root whose ACL cannot be read is not taken for a clean one
    assert.equal(RESIDENT_SERVICE_SID, 'S-1-5-80-692288205-3332018704-1695520346-2980220175-3625982629');
    const kept = path.join(site.ciRoot, 'resident-uninstalled-20261101T000000Z-abcdef012345');
    await fs.mkdir(kept);
    await attempt(site, {}, e => e.code === 'FIRST_INSTALL_RESIDUE_PRESENT' && e.detail.residue.join() === `kept-root:${kept}` && /clean machine/.test(e.detail.next));
    await fs.rm(kept, { recursive: true });
    await attempt(site, { ciRootSddl: () => `O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x120080;;;${RESIDENT_SERVICE_SID})` },
      e => e.code === 'FIRST_INSTALL_RESIDUE_PRESENT' && e.detail.residue.join() === `ci-root-ace:${RESIDENT_SERVICE_SID}`);
    await attempt(site, { ciRootSddl: () => null }, e => e.code === 'FIRST_INSTALL_RESIDUE_PRESENT' && e.detail.residue[0].startsWith('ci-root-acl:unreadable:'));
    // the kit: the accepted one only; an acceptance without one is no first install
    const { firstInstallKitSha256, ...noKit } = w.acceptance;
    await attempt(site, { acceptance: noKit }, { code: 'FLEET_ACCEPTANCE_HAS_NO_FIRST_INSTALL_KIT' });
    await attempt(site, { acceptance: { ...w.acceptance, firstInstallKitSha256: 'e'.repeat(64) } }, { code: 'FIRST_INSTALL_KIT_NOT_THE_ACCEPTED' });
    await attempt(site, { from: null }, { code: 'FIRST_INSTALL_NEEDS_THE_RELEASE_DIRECTORY' });
    // the facts: this machine, the derivation rules, the signer
    await attempt(site, { hostname: () => 'OTHER-HOST' }, { code: 'FIRST_INSTALL_FACTS_NOT_THIS_MACHINE' });
    const nodeOver = n => ({ node: { ...site.facts.node, ...n } });
    for (const [over, code] of [[nodeOver({ runnerService: 'actions.runner.tdoljyj-cross-memory-system.whimwren-ci-company-win-02' }), 'FIRST_INSTALL_PROFILE_NOT_DERIVED'],
      [nodeOver({ wslDistribution: 'Ubuntu-24.04' }), 'FIRST_INSTALL_PROFILE_NOT_DERIVED'], [nodeOver({ nodeName: 'another' }), 'FIRST_INSTALL_PROFILE_NOT_DERIVED'],
      [{ signer: { ...site.facts.signer, keyId: 'template-key-20261116' } }, 'FIRST_INSTALL_SIGNER_NOT_DERIVED'],
      [{ linuxHost: { ...site.facts.linuxHost, resultPublicKeySha256: 'f'.repeat(64) } }, 'FIRST_INSTALL_SIGNER_NOT_THE_RESULT_KEY'],
      [{ operatorSid: site.facts.node.ownerSid }, 'FIRST_INSTALL_FACTS_REFUSED'], [{ extra: 1 }, 'FIRST_INSTALL_FACTS_REFUSED'],
      // one token for two connections (the ci-admission pin is the upgrade token's fingerprint)
      [{ nodeRecord: { ...site.facts.nodeRecord, ciTokenPinSha256: site.facts.credentials.upgradeToken.fingerprint } }, 'FIRST_INSTALL_FACTS_REFUSED'],
      // the toolchain node in place is not the one the template's roles run
      [f => ({ linuxHost: { ...f.linuxHost, toolchainNodeSha256: 'd'.repeat(64) } }), 'FIRST_INSTALL_TOOLCHAIN_NODE_NOT_THE_KITS']]) {
      const bad = await freshSite(t, w, over);
      await attempt(bad, {}, { code });
    }
    await fs.rm(path.join(site.ciRoot, 'first-install', 'facts.json'));
    await attempt(site, {}, { code: 'FIRST_INSTALL_FACTS_MISSING' });
    // the controller runtime is the fleet's (the bootstrap's, by hash); every image archive the kit names is there
    const site2 = await freshSite(t, w);
    await attempt(site2, { controllerNode: process.execPath }, { code: 'FIRST_INSTALL_CONTROLLER_NODE_NOT_THE_FLEETS' });
    const from2 = path.join(site2.d, 'from');
    await fs.cp(w.from, from2, { recursive: true });
    await fs.rm(path.join(from2, w.kit.images.local[0].asset));
    await attempt(site2, { from: from2 }, { code: 'FIRST_INSTALL_ROLE_IMAGE_ASSET_MISSING' });
    // the read-only checks the bootstrap runs before any UAC (the host preparation takes its pins from them, never computes them)
    const accFile = path.join(site2.d, 'acceptance.json'); await fs.writeFile(accFile, JSON.stringify(w.acceptance));
    const chk = await main(['first-install-check', '--artifact', w.tar, '--artifact-sha', w.release.source.archive_sha256, '--acceptance', accFile, '--from', w.from]);
    assert.deepEqual([chk.status, chk.kitSha256, chk.toolchainNodeSha256, chk.controllerNodeSha256, chk.archiveSha256],
      ['FIRST_INSTALL_INPUTS_ACCEPTED', w.acceptance.firstInstallKitSha256, w.kit.template.toolchainNodeSha256, w.kit.record.controllerNodeSha256, w.release.source.archive_sha256]);
    assert.match(chk.registrarSha256, /^[0-9a-f]{64}$/);
    await assert.rejects(firstInstallCheck({ artifactPath: w.tar, artifactSha256: w.release.source.archive_sha256, acceptance: { ...w.acceptance, firstInstallKitSha256: 'e'.repeat(64) }, from: w.from }),
      { code: 'FIRST_INSTALL_KIT_NOT_THE_ACCEPTED' });
    await assert.rejects(firstInstallCheck({ artifactPath: w.tar, artifactSha256: 'e'.repeat(64), acceptance: w.acceptance, from: w.from }), { code: 'FLEET_ARTIFACT_SHA_NOT_THE_ACCEPTED' });
    const factsFile = path.join(site2.ciRoot, 'first-install', 'facts.json');
    assert.equal((await main(['first-install-facts-check', '--facts', factsFile], { hostname: () => HOST })).status, 'FIRST_INSTALL_FACTS_VALID');
    await assert.rejects(main(['first-install-facts-check', '--facts', factsFile], { hostname: () => 'ANOTHER' }), { code: 'FIRST_INSTALL_FACTS_NOT_THIS_MACHINE' });
    // a kit that names an image its roles do not: refused whole
    const forged = { ...w.kit, images: { ...w.kit.images, pull: [...w.kit.images.pull, `ghcr.io/x/y@sha256:${'1'.repeat(64)}`] } };
    assert.throws(() => readKit(Buffer.from(JSON.stringify(forged))), { code: 'FIRST_INSTALL_KIT_IMAGES_NOT_THE_POLICIES' });
  });


// ---- naming PR-F (task b886f783): the sealed kit of the previous Release carries linux-version-facts/1 (`generation`) in its template ----
// publish's sealedTemplate takes the last sealed Release's kit; its bytes cannot change (PREPARE_SEALED_TEMPLATE_REFUSED), so readKit reads the old
// facts the way readNode reads a node's own (readLegacyLinuxFacts), and what goes on to the new node's inputs is the /2 form. The refusals are
// the same: only the old FORMAT is let through, never an unsettled template. The real kit this was found on: g20261211015616 (facts keys as below,
// sorted, compact, `generation` 19).
const LEGACY_FACTS = 'clued.independent-ci.linux-version-facts/1';
const LEGACY_KEY = 'generation';   // LEGACY: the old name of upgradeOrdinal in /1 (vocabulary: legacy-sealed-kit-facts-v1)
function legacyKitBytes(w, over = {}) {
  const k = JSON.parse(w.kitBytes.toString('utf8'));
  const { upgradeOrdinal, contract: _c, ...rest } = JSON.parse(Buffer.from(k.template.versionFacts, 'base64').toString('utf8'));
  const old = { ...rest, contract: LEGACY_FACTS, generation: upgradeOrdinal, ...over };
  for (const [key, value] of Object.entries(old)) if (value === undefined) delete old[key];
  k.template.versionFacts = Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(old).sort(([a], [b]) => (a < b ? -1 : 1))))).toString('base64');
  return Buffer.from(JSON.stringify(k));
}
const factsOfKit = bytes => JSON.parse(Buffer.from(JSON.parse(bytes.toString('utf8')).template.versionFacts, 'base64').toString('utf8'));

test('readKit reads a kit whose template facts are linux-version-facts/1: the facts and the bytes handed on are /2 (the sealed bytes are not touched)', async () => {
  const w = await getWorld();
  const oldBytes = legacyKitBytes(w);
  const old = factsOfKit(oldBytes), now = factsOfKit(w.kitBytes);
  assert.equal(old.contract, LEGACY_FACTS);
  assert.ok(Object.hasOwn(old, LEGACY_KEY) && !Object.hasOwn(old, 'upgradeOrdinal'), 'the fixture is the old shape');
  const kit = readKit(oldBytes);
  assert.equal(kit.facts.contract, 'whimwren.independent-ci.linux-version-facts/2');
  assert.equal(kit.facts.upgradeOrdinal, old.generation);
  assert.ok(!Object.hasOwn(kit.facts, LEGACY_KEY));
  assert.equal(kit.factsBytes.toString('utf8'), pyDumps(kit.facts), 'the bytes handed on are the /2 document, written as readNode writes a node\'s own');
  assert.deepEqual(JSON.parse(kit.factsBytes.toString('utf8')), now, 'the same facts the /2 kit of this node carries');
  // everything else of the kit reads as before
  const same = readKit(w.kitBytes);
  assert.deepEqual([kit.record, kit.configCi, kit.images, kit.keyId, kit.toolchainNodeSha256], [same.record, same.configCi, same.images, same.keyId, same.toolchainNodeSha256]);
  // B7 rename: a kit sealed before the rename carries the clued contract name; it reads the same
  const k = JSON.parse(w.kitBytes.toString('utf8'));
  assert.equal(k.contract, 'whimwren.independent-ci.fleet-node-first-install-kit/1');
  const whimwrenKit = readKit(Buffer.from(JSON.stringify({ ...k, contract: 'clued.independent-ci.fleet-node-first-install-kit/1' })));
  assert.deepEqual([whimwrenKit.record, whimwrenKit.configCi, whimwrenKit.images], [same.record, same.configCi, same.images]);
  assert.throws(() => readKit(Buffer.from(JSON.stringify({ ...k, contract: 'whimwren.independent-ci.fleet-node-first-install-kit/2' }))), { code: 'FIRST_INSTALL_KIT_REFUSED' });
});

test('readKit: only the old FORMAT is let through, never an unsettled template or another format', async () => {
  const w = await getWorld();
  const REFUSED = { code: 'FIRST_INSTALL_KIT_TEMPLATE_NOT_A_SETTLED_UPGRADE_ORDINAL' };
  assert.throws(() => readKit(legacyKitBytes(w, { staged: { generation: 20, manifestSha256: 'a'.repeat(64) } })), REFUSED, '/1 with a staged upgrade');
  assert.throws(() => readKit(legacyKitBytes(w, { pinsOk: false })), REFUSED, '/1 whose pins are not ok');
  assert.throws(() => readKit(legacyKitBytes(w, { pinsOk: undefined })), REFUSED, '/1 without pinsOk');
  assert.throws(() => readKit(legacyKitBytes(w, { generation: undefined })), REFUSED, '/1 without a generation');
  assert.throws(() => readKit(legacyKitBytes(w, { generation: 0 })), REFUSED, '/1 with an ordinal that is not one');
  assert.throws(() => readKit(legacyKitBytes(w, { contract: 'whimwren.independent-ci.linux-version-facts/3' })), REFUSED, 'a format that is neither');
  assert.throws(() => readKit(legacyKitBytes(w, { contract: 'whimwren.independent-ci.linux-version-facts/0' })), REFUSED, 'a format that is neither');
  // the later checks still hold on the converted facts
  assert.throws(() => readKit(legacyKitBytes(w, { ciSourceManifestSha256: 'b'.repeat(64) })), { code: 'FIRST_INSTALL_KIT_MANIFEST_NOT_THE_FACTS' });
  const rolesOf = factsOfKit(w.kitBytes).roles;
  assert.throws(() => readKit(legacyKitBytes(w, { roles: { ...rolesOf, gitleaks: { ...rolesOf.gitleaks, policySha256: 'c'.repeat(64) } } })), { code: 'FIRST_INSTALL_KIT_ROLE_NOT_THE_FACTS' });
  // /2 as it was: staged and pins judged the same
  const k = JSON.parse(w.kitBytes.toString('utf8'));
  k.template.versionFacts = Buffer.from(JSON.stringify({ ...factsOfKit(w.kitBytes), pinsOk: false })).toString('base64');
  assert.throws(() => readKit(Buffer.from(JSON.stringify(k))), REFUSED);
});

test('the publish side takes the sealed kit of the previous Release with /1 template facts: checkDeliveryKit (sealedTemplate, the candidate gate) passes it', async () => {
  const w = await getWorld();
  const oldBytes = legacyKitBytes(w);
  const candidate = { kitSha256: sha(oldBytes), repository: w.acceptance.repository };
  assert.doesNotThrow(() => publishModule.checkDeliveryKit(oldBytes, candidate));
  // the hash of the sealed bytes is still what the gate holds (a converted copy is never what is compared)
  assert.throws(() => publishModule.checkDeliveryKit(oldBytes, { ...candidate, kitSha256: sha(w.kitBytes) }), { code: 'FLEET_DELIVERY_KIT_REFUSED' });
});

test('first install from a kit with /1 template facts: the template facts the new node is given are /2 (first-install.py asserts it), the sealed kit is unchanged', async t => {
  const w = await getWorld();
  const oldBytes = legacyKitBytes(w);
  const d = await tempDir(t, 'fleetlegacykit');
  const from = path.join(d, 'from');
  await fs.mkdir(from);
  await fs.writeFile(path.join(from, `fleet-node-${VERSION}.first-install-kit.json`), oldBytes);
  for (const l of w.kit.images.local) await fs.copyFile(path.join(w.from, l.asset), path.join(from, l.asset));
  const { ciSourceManifestSha256: _s, ...draft } = w.acceptance;
  const accepted = { ...draft, firstInstallKitSha256: sha(oldBytes) };
  const sh = await sourceHashOf({ artifactPath: w.tar, artifactSha256: w.release.source.archive_sha256, acceptance: accepted });
  const w2 = { ...w, from, kitBytes: oldBytes, acceptance: { ...accepted, ciSourceManifestSha256: sh.ciSourceManifestSha256 } };
  const chk = await firstInstallCheck({ artifactPath: w.tar, artifactSha256: w.release.source.archive_sha256, acceptance: w2.acceptance, from });
  assert.equal(chk.status, 'FIRST_INSTALL_INPUTS_ACCEPTED');
  const site = await freshSite(t, w2), py = pythonTools();
  const r = await prepareFresh(w2, site, path.join(site.d, 'work'), { python: py.fn });
  assert.equal(r.status, 'FLEET_NODE_FIRST_INSTALL_PREPARED');
  const fiArgs = py.calls[0].args;
  const given = readJson(fiArgs[fiArgs.indexOf('--template-facts') + 1]);
  assert.equal(given.contract, 'whimwren.independent-ci.linux-version-facts/2');
  assert.equal(given.upgradeOrdinal, factsOfKit(oldBytes).generation);
  assert.ok(!Object.hasOwn(given, LEGACY_KEY));
  assert.equal(given.staged, null);
  assert.equal(given.pinsOk, true);
  assert.equal(sha(await fs.readFile(path.join(from, `fleet-node-${VERSION}.first-install-kit.json`))), sha(oldBytes), 'the kit as sealed is read, not rewritten');
});

// The acceptance in two halves, end to end on a real installed template node (Fable 3bc571a6 ruling section 3, Task 758989fa): prepare with
// the node's own kit, readKit, record material and the archive's own source-hash, making the Release it needs (there is no release step:
// FABLE-drill-release-step-20261121.md), then seal; gh is the fake one, its state empty at the start.
// The two defects as they were found on 3bc571a6 were red here before the fix: the entry needed a real Decision before it wrote anything
// (FLEET_ACCEPTANCE_REFUSED "cluedDecision"), and its second run after a stop took a new kit from the node, whose version facts carry
// observedAt, and was refused (PUBLISH_FIRST_INSTALL_KIT_ALREADY_ATTACHED_DIFFERENT, acceptance-draft.1.log).
async function releaseWorld(t, w) {
  const d = await tempDir(t, 'fleetaccept');
  const fake = path.join(d, 'fake-gh.mjs'), state = path.join(d, 'gh-state.json');
  await fs.writeFile(fake, FAKE_GH);
  await fs.writeFile(state, JSON.stringify({ calls: [], assets: [] }));
  const saved = process.env.FAKE_GH_STATE;
  process.env.FAKE_GH_STATE = state;
  t.after(() => { if (saved === undefined) delete process.env.FAKE_GH_STATE; else process.env.FAKE_GH_STATE = saved; });
  // the retries' waits are the fake ones (PLAN-9a53e7c8 §3.1, §3.4): a failing upload asks again for the whole 600 s budget without sleeping
  const ghCommand = Object.assign([process.execPath, fake], { retry: { sleep: async () => {}, random: () => 1 } });
  const outDir = path.join(w.d, 'out');   // the build output (tar, release.json, SHA256SUMS)
  const assets = () => JSON.parse(fsSync.readFileSync(state, 'utf8')).assets;
  const kitName = `fleet-node-${VERSION}.first-install-kit.json`;
  const out = path.join(d, 'accept');
  const prepare = (over = {}) => publishModule.prepare({ version: VERSION, dir: outDir, out, images: w.kit.images.local.map(l => path.join(w.from, l.asset)),
    root: w.template.root, ghCommand, ...over,
    deps: { kitOf: firstInstallKitOf, fleetMaterial: installedFleetMaterial, ...over.deps } });
  // the Owner's acceptance: a stand-in of the acceptance door's anonymous read (accept-door.mjs) answering the fleet.accept Grant of 3bc571a6's
  // values (Grant c556370f, receipt 7ccaefca) for the resource read, naming its request; the door replays the same row on every read
  const readStatus = async resource => ({ status: 'accepted', request_sha256: resource.split('/').pop(), resources: [resource],
    grant_id: 'c556370f-b0fc-404b-b164-0f06699e4c7a', receipt_id: '7ccaefca-5fda-4bc8-9747-2a8101b92342', accepted_at: '2026-11-19T12:22:39.628169+00:00' });
  const seal = async (request, over = {}) => publishModule.seal({ request, ghCommand, deps: { readStatus }, ...over });
  return { d, assets, kitName, out, prepare, seal, outDir };
}
// the companion writes its version facts again (a new observedAt): the next kit taken from this node is other bytes
async function factsObservedAgain(w, at) {
  const f = path.join(w.template.root, 'upgrade', 'mailbox', 'responses', 'version-facts.json');
  await fs.writeFile(f, JSON.stringify({ ...readJson(f), observedAt: at }));
}
const isoNow = (ms = 0) => new Date(Date.now() + ms).toISOString().replace(/\.\d+Z$/, 'Z');

test('3bc571a6 end to end: prepare on the installed node with no Decision, the Owner\'s acceptance, seal; the directory passes first-install-check, and so does the drill\'s stand-in',
  { timeout: 600_000 }, async t => {
    const w = await getWorld();
    const r0 = await releaseWorld(t, w);
    await factsObservedAgain(w, isoNow());
    const p = await r0.prepare();
    assert.equal(p.status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
    assert.equal(p.kitFrom, 'fixture');
    const request = readJson(p.request);
    assert.ok(!('cluedDecision' in request) && !('acceptedAt' in request), 'no Decision, no time');
    // the request names the kit on the Release, this package and the references the node carries
    assert.equal(request.firstInstallKitSha256, r0.assets().find(a => a.name === r0.kitName).sha256);
    assert.deepEqual([request.archive_sha256, request.commit], [w.release.source.archive_sha256, w.commit]);
    const material = await installedFleetMaterial(w.template.root);
    assert.deepEqual(request.fleetRefs, { sourceAcceptanceRef: material.installed.sourceAcceptanceRef, hostQualificationRef: material.installed.hostQualificationRef,
      ownerAuthorizationRef: material.installed.ownerAuthorizationRef, publisherQualificationRef: material.installed.publisherQualificationRef,
      ownerPackageAcceptanceRef: material.installed.ownerPackageAcceptanceRef, formalRoles: material.formalRoles });
    // the request's Source well formed but not the Release's: seal no longer downloads the tar (Source 改由 open 运行重算); the request is not
    // the one prepare put on the Release, refused with every differing field named, nothing up
    const requestBytes = await fs.readFile(p.request);
    await fs.writeFile(p.request, JSON.stringify({ ...request, ciSourceManifestSha256: sha(Buffer.from('another Source')) }, null, 2) + '\n');
    await assert.rejects(r0.seal(p.request), e => {
      assert.equal(e.code, 'SEAL_REQUEST_NOT_ON_RELEASE', e.message);
      assert.deepEqual(e.detail.fields, ['ciSourceManifestSha256']);
      return true;
    });
    assert.ok(!r0.assets().some(a => a.name === `fleet-node-${VERSION}.acceptance.json`));
    await fs.writeFile(p.request, requestBytes);
    // the Owner approves the fleet.accept Grant on the confirm page; seal takes no node root and no kit: the request and the door's answer
    const decision = 'c556370f-b0fc-404b-b164-0f06699e4c7a', receipt = '7ccaefca-5fda-4bc8-9747-2a8101b92342';
    assert.equal(p.requestSha256, sha(requestBytes));
    assert.ok(!('decisionLine' in p), 'no Decision line: the acceptance is the Grant of the door');
    const sealed = await r0.seal(p.request);
    assert.equal(sealed.status, 'FLEET_ACCEPTANCE_SEALED');
    const accepted = readJson(sealed.acceptance);
    assert.deepEqual(accepted, publishModule.acceptanceOf(request, { decision, receipt, acceptedAt: '2026-11-19T12:22:39Z' }));
    assert.equal(r0.assets().find(a => a.name === `fleet-node-${VERSION}.acceptance.json`).sha256, sha(await fs.readFile(sealed.acceptance)));
    // the Source prepare computed with the drill's stand-ins is the Source of the real acceptance: the archive's own source-hash says so
    const { ciSourceManifestSha256, ...draft } = accepted;
    assert.equal((await sourceHashOf({ artifactPath: w.tar, artifactSha256: w.release.source.archive_sha256, acceptance: draft })).ciSourceManifestSha256, request.ciSourceManifestSha256);
    // the directory goes through first-install-check as it is (kit by the accepted hash, every image archive there)
    const chk = await firstInstallCheck({ artifactPath: w.tar, artifactSha256: w.release.source.archive_sha256, acceptance: accepted, from: r0.out });
    assert.equal(chk.status, 'FIRST_INSTALL_INPUTS_ACCEPTED');
    assert.equal(chk.kitSha256, accepted.firstInstallKitSha256);
    // the candidate drill's acceptance (the same request, the stand-in Decision): a new node reads it as it reads the real one
    const stand = publishModule.acceptanceOf(request, publishModule.DRILL_RESERVED);
    assert.equal((await firstInstallCheck({ artifactPath: w.tar, artifactSha256: w.release.source.archive_sha256, acceptance: stand, from: r0.out })).status, 'FIRST_INSTALL_INPUTS_ACCEPTED');
    // the same seal again changes nothing; prepare after the acceptance is refused (no kit afterwards)
    assert.equal((await r0.seal(p.request)).already, true);
    await assert.rejects(r0.prepare(), { code: 'PREPARE_VERSION_ALREADY_ACCEPTED' });
  });

test('3bc571a6 end to end: a second prepare after a stop, the node\'s version facts observed again: the kit on the Release is used, uploaded once, and seals',
  { timeout: 600_000 }, async t => {
    const w = await getWorld();
    const r0 = await releaseWorld(t, w);
    // the Release is made without its assets and every asset goes up on its own (§3.2): the five Release assets first, then the kit, then the
    // image — the kit goes up, the role image does not (acceptance-draft.log: the network stopped it)
    process.env.FAKE_GH_FAIL_UPLOAD_FROM = '7';
    t.after(() => { delete process.env.FAKE_GH_FAIL_UPLOAD_FROM; });
    await factsObservedAgain(w, isoNow(-60_000));
    await assert.rejects(r0.prepare(), { code: 'PUBLISH_GH_RELEASE_UPLOAD_FAILED' });
    delete process.env.FAKE_GH_FAIL_UPLOAD_FROM;
    const attached = r0.assets().find(a => a.name === r0.kitName).sha256;
    await factsObservedAgain(w, isoNow());
    assert.notEqual(sha(Buffer.from(JSON.stringify(await firstInstallKitOf({ root: w.template.root })) + '\n')), attached, 'the node now gives other kit bytes');
    const p = await r0.prepare();   // acceptance-draft.1.log: PUBLISH_FIRST_INSTALL_KIT_ALREADY_ATTACHED_DIFFERENT
    assert.equal(p.kitFrom, 'release');
    assert.equal(readJson(p.request).firstInstallKitSha256, attached, 'the Release\'s kit');
    assert.equal(r0.assets().filter(a => a.name === r0.kitName).length, 1);
    const sealed = await r0.seal(p.request);
    const chk = await firstInstallCheck({ artifactPath: w.tar, artifactSha256: w.release.source.archive_sha256, acceptance: readJson(sealed.acceptance), from: r0.out });
    assert.equal(chk.kitSha256, attached);
  });

test('prepare is not run on a node that already runs this version (the template\'s Source is the package\'s): refused, nothing written', { timeout: 600_000 }, async t => {
  const w = await getWorld();
  const r0 = await releaseWorld(t, w);
  await factsObservedAgain(w, isoNow());
  const first = await r0.prepare();
  const source = readJson(first.request).ciSourceManifestSha256;
  const r1 = await releaseWorld(t, w);
  const kit = await firstInstallKitOf({ root: w.template.root });
  const out = path.join(r1.d, 'other');
  await assert.rejects(r1.prepare({ out, deps: { kitOf: async () => ({ ...kit, config: { ...kit.config, ciSourceManifestSha256: source } }) } }), { code: 'PREPARE_TEMPLATE_IS_THIS_SOURCE' });
  await assert.rejects(fs.access(out));
  assert.ok(!r1.assets().some(a => a.name === r1.kitName));
});

// The shared table (PLAN-reinstall-cleanup §4.4): one file, two judgements — Get-FleetCompanionWslRecordMismatch in
// package-lifecycle.ps1 and companionWslMismatches here. test-debug-install.ps1 iterates the same cases, so a rule
// changed on one side alone turns one of the two suites red.
test('companion WSL record: every case of the shared table gives the same mismatch items here and in the PowerShell judgement', async () => {
  const table = readJson(fileURLToPath(new URL('./companion-wsl-record-cases.json', import.meta.url)));
  assert.equal(table.contract, 'whimwren.independent-ci.companion-wsl-record-cases/1');
  assert.ok(table.cases.length > 0, 'the table names no case');
  for (const c of table.cases) {
    const record = { ...table.base, ...(c.set ?? {}) };
    for (const key of c.remove ?? []) delete record[key];
    const got = companionWslMismatches(record, table.sid, table.distribution).sort();
    assert.deepEqual(got, [...c.mismatches].sort(), `SHARED_RECORD_CASES: ${c.name}`);
  }
});
