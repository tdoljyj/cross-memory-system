// Fixtures for the fleet tests: a small git repository whose one commit is this checkout's universal tree subset (plus fixture node
// profiles), and node sites: a REAL /4 package built by this checkout's build-package.mjs from a fixture record (each node its own
// profile, identity, signer and policy; the fleet record facts shared), installed as generation 1 into a temporary root
// (upgrader/test/fixtures.mjs installUpgradeOrdinal1), with the companion's roles-public.json copy and fresh version facts.
// Nothing here touches a real host directory, the network or a secret.
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { selectTree } from '../universal.mjs';
import { runnerSlotSourcesSha256 } from '../upgrade.mjs';
import { TRUSTED_SOURCE, canonicalBytes } from '../ports.mjs';
import { PyFloat } from '../pyjson.mjs';
import { buildPackage } from '../../../tools/build-package.mjs';
import { nodeProfileSha256 } from '../../../src/node-profile.mjs';
import { installUpgradeOrdinal1 } from '../../../upgrader/test/fixtures.mjs';
import { assembleRecord, writeRecord } from '../../../../actions-hosted-migration/independent-ci-v1/src/resident-v2/prepare-record.mjs';
import { nodeProfile, recordInputs, roles, signerKeys, sourceFiles } from '../../../../actions-hosted-migration/independent-ci-v1/test/resident-v2-fixtures.mjs';
import { removeTestDirectory } from '../../../../../scripts/ci/test-temp-cleanup.mjs';

export const RES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const CHECKOUT = path.resolve(RES, '..', '..');
export const sha = b => createHash('sha256').update(b).digest('hex');
const hex = n => randomBytes(n).toString('hex');
const ENTRY = 'work/actions-hosted-migration/independent-ci-v1/worker/protected-job-bridge-v4/linux-worker.mjs';
const TOOL = path.join(RES, 'linux', 'bin', 'whimwren-ci-upgrade-linux');

export async function tempDir(t, prefix = 'fleet') {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => removeTestDirectory(d));
  return d;
}
export async function brokerFixture(t) {
  const out = path.join(await tempDir(t, 'd2broker'), 'broker-fixture.exe');
  const v2 = path.join(CHECKOUT, 'work', 'actions-hosted-migration', 'independent-ci-v1', 'src', 'resident-v2', 'windows');
  const files = ['SwapBroker.cs', 'ResidentServiceHost.cs', 'BrokerPureTests.cs'].map(name => path.join(RES, 'windows', name));
  const sourceV2 = ['ResidentScmV2.cs', 'ScmPidHandshakeV2.cs', 'NodeProfileV2.cs'].map(name => path.join(v2, name));
  const csc = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  await promisify(execFile)(csc, ['/nologo', '/noconfig', '/target:exe', '/main:BrokerPureTests', '/r:System.dll', '/r:System.Core.dll',
    '/r:System.ServiceProcess.dll', '/r:System.Web.Extensions.dll', `/out:${out}`, ...files, ...sourceV2], { windowsHide: true });
  return out;
}
const put = async (file, data) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, data); };

export const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_AUTHOR_DATE: '2026-11-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-11-01T00:00:00Z', GIT_CONFIG_NOSYSTEM: '1' };
export function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, env: GIT_ENV, maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

// node profiles of the fixture fleet (prepare-record.mjs#validateNodeProfile shapes)
export function profileOf(letter) {
  const name = `fixture-${letter}`, host = `FIXTURE-${letter.toUpperCase()}`;
  return nodeProfile({ nodeName: name, hostname: host, ownerSid: `S-1-5-21-1-2-3-${2000 + letter.charCodeAt(0)}`, ownerProfileDirectory: `C:\\Users\\owner-${letter}`,
    runnerService: `actions.runner.tdoljyj-cross-memory-system.whimwren-ci-${name}`, mutationMutex: `Global\\WhimwrenControlControllerMutationV1-${host}-1015` });
}

// The checkout's universal subset (tracked files and this assembler's untracked ones), as one commit. No node profile:
// a package carries none (each node's comes from its installed record).
export async function fixtureRepo(t) {
  const d = await tempDir(t, 'fleetrepo');
  const listing = new Map();
  for (const rec of git(CHECKOUT, 'ls-files', '-s', '-z').toString('utf8').split('\0').filter(Boolean)) {
    const tab = rec.indexOf('\t'); const [mode, oid] = rec.slice(0, tab).split(' ');
    listing.set(rec.slice(tab + 1), { mode, oid });
  }
  for (const p of git(CHECKOUT, 'ls-files', '-z', '--others', '--exclude-standard', '--', 'work/independent-ci-resident-v1').toString('utf8').split('\0').filter(Boolean)) {
    listing.set(p, { mode: '100644', oid: null });
  }
  const read = async paths => new Map(await Promise.all(paths.map(async p => [p, await fs.readFile(path.join(CHECKOUT, ...p.split('/')))])));
  const selected = await selectTree(listing, read);
  const repo = path.join(d, 'repo');
  for (const p of selected) await put(path.join(repo, ...p.split('/')), await fs.readFile(path.join(CHECKOUT, ...p.split('/'))));
  await put(path.join(repo, 'README.fixture'), 'not part of the universal subset\n');
  git(repo, '-c', 'core.autocrlf=false', 'init', '-q', '--initial-branch=main');
  git(repo, '-c', 'core.autocrlf=false', 'add', '-A');
  git(repo, '-c', 'core.autocrlf=false', 'commit', '-q', '-m', 'fixture');
  return { repo, commit: git(repo, 'rev-parse', 'HEAD').toString('utf8').trim(), selected };
}

export function fleetFacts() {
  return { sourceAcceptanceRef: randomUUID(), hostQualificationRef: randomUUID(), formalRoles: roles() };
}

function rolePolicy(role, letter, fleet, installedCi, { toolchainSha = hex(32), resultPublicKeySha256 = hex(32), image = hex(32) } = {}) {
  const p = { schema: 'independent-ci.linux-policy.v3', role, formalEnabled: true, runtimeIdentity: `fixture-${letter}-runtime`, keyId: 'fixture-key', workspaceRoot: '/var/lib/whimwren-independent-ci/workspaces', runsRoot: '/var/lib/whimwren-independent-ci/runs',
    image: `sha256:${image}`, executionMode: role === 'contract-placement' ? 'node-entry' : 'scanner', dockerExecutable: '/usr/bin/docker', dockerExecutableSha256: hex(32),
    nodeExecutable: '/var/lib/whimwren-independent-ci/toolchain-build-legacy-v1/node', nodeExecutableSha256: toolchainSha, gitExecutable: '/usr/bin/git', gitExecutableSha256: hex(32),
    cpus: new PyFloat(1.5), entryFile: `${TRUSTED_SOURCE}/${ENTRY}`, trustedSourceDirectory: TRUSTED_SOURCE, hostAcceptanceRef: fleet.hostQualificationRef,
    sourceAcceptanceRef: fleet.sourceAcceptanceRef, sourceManifestSha256: installedCi, entrySha256: hex(32), qualificationSha256: hex(32), workerSha256: hex(32),
    proofSha256: hex(32), jobSha256: hex(32) };
  const BIND = ['runtimeIdentity', 'sourceManifestSha256', 'image', 'entrySha256', 'qualificationSha256', 'executionMode', 'workerSha256', 'proofSha256', 'jobSha256',
    'nodeExecutable', 'keyId', 'hostAcceptanceRef', 'sourceAcceptanceRef'];
  const q = { schema: 'independent-ci.runtime-qualification.v2', fixture: false, role, qualifiedAt: '2026-11-01T00:00:00.000Z', expiresAt: null, resultPublicKeySha256,
    ...Object.fromEntries(BIND.map(k => [k, p[k]])) };
  return { policy: canonicalBytes(p), qualification: canonicalBytes({ payload: q, signature: 'c2lnbmVk' }) };
}

// One node: its installed package (generation 1) and its root. `fleet`: the shared record facts (another value: a node outside the fleet).
// companionAccount: the node runs its companion under its own account (install\companion-account.json, the profile's ownerSid).
// policyContract: the installed policy's contract (default policy.example.json's /7; the policy has no train block, a key that is gone and
// dropped when read).
export async function nodeSite(t, letter, fleet, { now = Date.now(), companionAccount = false, heartbeat = false, policyContract = null,
  recordOverrides = {}, roleImages = {}, recordSourceFiles = sourceFiles(),
  nodeExe = Buffer.from(`fixture node runtime ${letter}\n`), toolchainSha = hex(32) } = {}) {
  const d = await tempDir(t, `fleetnode${letter}`);
  const profile = profileOf(letter);
  const signer = signerKeys();
  const references = Object.fromEntries(['ownerAuthorizationRef', 'publisherQualificationRef', 'ciPrincipalQualificationRef', 'ownerPackageAcceptanceRef', 'installationReceiptRef']
    .map(k => [k, randomUUID()]));
  Object.assign(references, { sourceAcceptanceRef: fleet.sourceAcceptanceRef, hostQualificationRef: fleet.hostQualificationRef });
  // the record's controllerNodeSha256 is the installed runtime's (reinstall README section 8); the role policies share the node's toolchain node
  const resultPublicKeySha256 = sha(Buffer.from(signer.publicKeyPem, 'ascii'));
  const inputs = recordInputs({ node: profile, formalRoles: fleet.formalRoles, sourceCommit: 'c'.repeat(40), controllerNodeSha256: sha(nodeExe),
    publishableKey: 'sb_publishable_0000000000' }, references, signer);   // the upgrader configuration's shape (a fresh install writes one)
  Object.assign(inputs, recordOverrides);
  const record = path.join(d, 'record');
  writeRecord(record, assembleRecord(inputs, recordSourceFiles));
  const policy = JSON.parse(await fs.readFile(path.join(RES, 'config', 'policy.example.json'), 'utf8'));
  Object.assign(policy, { node: profile, nodeProfileSha256: nodeProfileSha256(profile) });
  if (policyContract !== null) policy.contract = policyContract;
  policy.companion.userSid = profile.ownerSid; policy.linux.distribution = profile.wslDistribution;
  const companion = JSON.parse(await fs.readFile(path.join(RES, 'config', 'companion.example.json'), 'utf8'));
  Object.assign(companion.companion, { node: profile, nodeProfileSha256: nodeProfileSha256(profile), distribution: profile.wslDistribution });
  await put(path.join(d, 'in', 'policy.json'), JSON.stringify(policy));
  await put(path.join(d, 'in', 'companion.json'), JSON.stringify(companion));
  await put(path.join(d, 'in', 'node.exe'), nodeExe);
  await put(path.join(d, 'in', 'old.bundle'), `old bundle ${letter}\n`);
  const pkgDir = path.join(d, 'packages', 'g1');
  await fs.mkdir(path.dirname(pkgDir), { recursive: true });
  const built = await buildPackage({ out: pkgDir, policyFile: path.join(d, 'in', 'policy.json'), companionFile: path.join(d, 'in', 'companion.json'), nodeExe: path.join(d, 'in', 'node.exe'),
    recordDir: record, sourceRoot: CHECKOUT, sourceFiles: ['work/actions-hosted-migration/independent-ci-v1/src/resident-v2/derive-batch.mjs'],
    linuxExternalPins: [{ installedPath: `${TRUSTED_SOURCE}/${ENTRY}`, sha256: hex(32) }, { installedPath: '/var/lib/whimwren-independent-ci/toolchain-build-legacy-v1/node', sha256: toolchainSha }],
    sourceV2: { commit: 'c'.repeat(40), bundle: path.join(d, 'in', 'old.bundle'), rolesDerivedSha256: { gitleaks: hex(32), trivy: hex(32), 'contract-placement': hex(32) } } });
  const mBytes = await fs.readFile(path.join(pkgDir, 'package-manifest.json'));
  const m = JSON.parse(mBytes.toString('utf8'));
  const files = new Map();
  for (const f of m.files) files.set(f.path, await fs.readFile(path.join(pkgDir, ...f.path.split('/'))));
  const pkg = { dir: pkgDir, sha: sha(mBytes), manifest: m, files, residentSha: m.residentManifestSha256, ciSource: m.ciSourceManifestSha256,
    policySha: sha(files.get('config/policy.json')), linuxSha: m.linux.manifestSha256 };
  const root = path.join(d, 'root');
  await installUpgradeOrdinal1(root, pkg, { upgraderManifest: m.upgrader.manifestSha256, nodeProfile: m.nodeProfileSha256, nodeIdentity: m.nodeIdentitySha256 });
  // the companion's copy of the installed roles-v3 and the version facts it sits next to
  const at = new Date(now).toISOString();
  const copy = {}, factsRoles = {};
  for (const role of ['gitleaks', 'trivy', 'contract-placement']) {
    const { policy: pb, qualification: qb } = rolePolicy(role, letter, fleet, m.ciSourceManifestSha256,
      { toolchainSha, resultPublicKeySha256, image: roleImages[role] });
    copy[`${role}.json`] = { sha256: sha(pb), base64: pb.toString('base64') };
    copy[`${role}.qualification.json`] = { sha256: sha(qb), base64: qb.toString('base64') };
    factsRoles[role] = { policySha256: sha(pb), qualificationSha256: sha(qb) };
  }
  const responses = path.join(root, 'upgrade', 'mailbox', 'responses');
  await put(path.join(responses, 'version-facts.json'), JSON.stringify({ contract: 'whimwren.independent-ci.linux-version-facts/2', upgradeOrdinal: 1, ciSourceManifestSha256: m.ciSourceManifestSha256,
    sourceCommit: 'c'.repeat(40), manifestSha256: m.linux.manifestSha256, roles: factsRoles, pinsOk: true, staged: null, upgradeToolSha256: sha(await fs.readFile(TOOL)), observedAt: at }));
  await put(path.join(responses, 'roles-public.json'), JSON.stringify({ contract: 'whimwren.independent-ci.linux-roles-public/2', upgradeOrdinal: 1, factsObservedAt: at, observedAt: at, files: copy }));
  if (companionAccount) {
    await put(path.join(root, 'install', 'companion-account.json'), JSON.stringify({ contract: 'whimwren.independent-ci.companion-account/1',
      companionSid: profile.ownerSid, operatorSid: `S-1-5-21-1-2-3-${3000 + letter.charCodeAt(0)}` }));
    await put(path.join(root, 'install', 'companion-wsl.json'), JSON.stringify({ contract: 'whimwren.independent-ci.companion-wsl/1', distro: profile.wslDistribution,
      target: `D:\\fixture-resident\\wsl\\${profile.wslDistribution}\\ext4.vhdx`, companionSid: profile.ownerSid, stage: 'qualified', imported: true }));
  }
  // the receipt names the installed upgrade token (install-resident.ps1 receipt /6) and, with `heartbeat`, the heartbeat token (DESIGN
  // section 41.6a): targets and fingerprints only; current.json pins the receipt's bytes
  const receiptFile = path.join(root, 'install', 'install-receipt.json');
  const receipt = JSON.parse(await fs.readFile(receiptFile, 'utf8'));
  const supervisor = Buffer.from('offline fixture supervisor');
  await put(path.join(root, 'bin', 'WhimwrenCompanionSupervisor.exe'), supervisor);
  receipt.companionSupervisorSha256 = sha(supervisor);
  receipt.companionSupervisorSourceSha256 = sha(await fs.readFile(new URL('../../../windows/CompanionSupervisor.cs', import.meta.url)));
  // the runner slot supervisor (cbe653ca step 3) as install-resident.ps1 step runner-slots pins it
  const slots = Buffer.from('offline fixture runner slot supervisor');
  await put(path.join(root, 'bin', 'WhimwrenRunnerSlots.exe'), slots);
  receipt.runnerSlotSupervisorSha256 = sha(slots);
  receipt.runnerSlotSupervisorSourceSha256 = runnerSlotSourcesSha256(await fs.readFile(new URL('../../../windows/RunnerSlotSupervisor.cs', import.meta.url)),
    await fs.readFile(new URL('../../../windows/CompanionJobHost.cs', import.meta.url)));
  receipt.upgradeToken = { target: 'C:\\ProgramData\\WhimwrenIndependentCI\\resident\\secrets\\resident-upgrade.token', placed: true, fingerprint: hex(32) };
  if (heartbeat) receipt.heartbeatToken = { target: 'C:\\ProgramData\\WhimwrenIndependentCI\\resident\\secrets\\heartbeat\\ci-node-heartbeat.token', placed: true, fingerprint: hex(32), bindingId: randomUUID() };
  const receiptBytes = Buffer.from(JSON.stringify(receipt));
  await fs.writeFile(receiptFile, receiptBytes);
  const currentFile = path.join(root, 'upgrade', 'current.json');
  const current = JSON.parse(await fs.readFile(currentFile, 'utf8'));
  current.installReceiptSha256 = sha(receiptBytes);
  await fs.writeFile(currentFile, JSON.stringify(current));
  return { dir: d, letter, profile, root, pkgDir, pkg, built, signer, toolchainSha, resultPublicKeySha256, references, nodeExe };
}

export const targetOf = (release, over = {}) => ({ id: randomUUID(), receipt_id: randomUUID(), ...release.source, ...over });

// publish.mjs's fake gh (as a Node script or a fixture command; never the real gh or the network). It records its argv
// and whether a token variable reached it; "release view" answers from what "release create" and "release upload" put into FAKE_GH_STATE
// (assets of the release being published), or from state.other[<tag>] (the assets of another, earlier release, seeded by the test);
// "release download --pattern <name> --dir <dir>" writes that asset (its bytes kept as base64) into <dir>.
// FAKE_GH_FAIL_DOWNLOAD=<asset name>: that one download fails as a dropped connection does (acceptance-draft.log).
// A download into a --dir that already holds a file of that name fails, as the real gh does without --clobber (review r2).
// The Release being published exists once it has assets (made by "release create", or seeded by the test): before that "release view",
// "upload" and "download" of its tag answer "release not found" (exit 1) as the real gh does, and a second "release create" of a Release
// that exists is refused. FAKE_GH_FAIL_CREATE=1: "release create" fails. "gh api repos/<repo>/commits/<sha>": the commit, unless the
// state's commitMissing is true (HTTP 404, exit 1), '422' (no commit found for the SHA, HTTP 422, exit 1) or 'fail' (no answer: a
// dropped connection, exit 1).
// Both the executable fixture and the in-process command use this implementation.
export function runFakeGh(args, env, { fs, path, createHash }) {
  // every asset carries the id and apiUrl a release view answers with: the byte-range read (gh api -H "Range: bytes=N-") names an asset
  // by that id, not by its tag
  const asset = f => { const b = fs.readFileSync(f), name = f.split(/[\\/]/).pop();
    // the id follows the asset's name and this state: no two states answer one id for their own assets, so a case with two worlds can route a
    // byte-range read by the id the earlier Release's view gave it
    const id = idOfName(name);
    return { id, name, size: b.length, sha256: createHash('sha256').update(b).digest('hex'), b64: b.toString('base64'), ...(name.endsWith('SHA256SUMS') ? { text: b.toString('utf8') } : {}) }; };
  const state = env.FAKE_GH_STATE;
  const log = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : { calls: [], assets: [] };
  // every asset answers a view with an id and an apiUrl (PLAN-9a53e7c8 §3.4: the download reads the asset by that apiUrl); a state a test
  // seeded by hand (state.assets / state.other) may carry only bytes, so it gets an id derived from its name. The id is also derived from
  // this state (its own file), so two worlds never hold an asset of the same name under one id: a case with two worlds routes a byte-range
  // read by the id the view it asked gave it (its own SHA256SUMS is not the earlier Release's, though both assets have that name)
  const salt = String(env.FAKE_GH_STATE ?? '');
  const nameId = name => String(900_000_000_000 + Number.parseInt(createHash('sha256').update(`${salt}\0${String(name)}`).digest('hex').slice(0, 9), 16));
  const idOfName = nameId;
  for (const a of [...(log.assets ?? []), ...Object.values(log.other ?? {}).flat()]) if (!a.id) a.id = nameId(a.name);
  let stdout = '';
  log.calls.push({ args, tokenSeen: ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'].filter(k => env[k] !== undefined) });

  const assetsOf = tag => (log.other && log.other[tag]) || log.assets;
  // a Release exists once it is created (with or without the assets sent in the same call) or seeded by the test
  const listed = tag => (log.releases ?? []).includes(tag);
  const absent = tag => !listed(tag) && !(log.other && log.other[tag]) && log.assets.length === 0;
  const refuse = stderr => {
    fs.writeFileSync(state, JSON.stringify(log));
    return { status: 1, stdout: '', stderr };
  };
  if (env.FAKE_GH_FAIL === '1') return refuse('HTTP 422: fake failure');
  const nth = Number(env.FAKE_GH_FAIL_UPLOAD_NTH || 0);
  const from = Number(env.FAKE_GH_FAIL_UPLOAD_FROM || 0);
  if ((nth || from) && args[0] === 'release' && args[1] === 'upload') {
    const count = log.calls.filter(c => c.args[1] === 'upload').length;
    if (count === nth || (from > 0 && count >= from)) return refuse('HTTP 502: fake upload failure');
  }
  // FAKE_GH_UPLOAD_DROPS=N: the first N uploads reach nothing and the connection dies as it did in r1 (a transient, never a refusal)
  const uploadDrops = Number(env.FAKE_GH_UPLOAD_DROPS || 0);
  if (uploadDrops && args[0] === 'release' && args[1] === 'upload'
    && log.calls.filter(c => c.args[0] === 'release' && c.args[1] === 'upload').length <= uploadDrops) {
    const repo = args[args.indexOf('--repo') + 1] ?? 'tdoljyj/cross-memory-system';
    return refuse(`Post "https://uploads.github.com/repos/${repo}/releases/474626264/assets?name=${args[3].split(/[\\/]/).pop()}": net/http: TLS handshake timeout`);
  }
  if (args[0] === 'release' && args[1] === 'delete-asset') log.assets = log.assets.filter(a => a.name !== args[3]);
  // "gh workflow run ...": recorded only (the release workflow's fleet-accept mode, PLAN-accept-binding-20261125); the state's workflowFail: gh refuses it
  if (args[0] === 'workflow' && log.workflowFail) return refuse('HTTP 403: Resource not accessible by integration');
  // "a lost response happens once" (as FAKE_GH_CREATE_LOST_REPLY does): the first dispatch of this state loses its reply, the next one answers
  if (args[0] === 'workflow' && log.workflowLostReply && log.calls.filter(c => c.args[0] === 'workflow').length === 0) {
    return refuse('connection closed before the dispatch response');
  }
  if (args[0] === 'release' && ['view', 'upload', 'download', 'delete-asset'].includes(args[1]) && absent(args[2])) return refuse('release not found');
  if (args[0] === 'release' && args[1] === 'create') {
    if (env.FAKE_GH_FAIL_CREATE === '1') return refuse('HTTP 422: fake create failure');
    if (!absent(args[2])) return refuse('HTTP 422: Validation Failed (Release.tag_name already_exists)');
    const files = args.slice(3, args.indexOf('--repo'));
    log.assets = files.map(asset);
    (log.releases ??= []).push(args[2]);
    // FAKE_GH_CREATE_LOST_REPLY=1: the Release is made, the reply never arrives (the first create only, as a lost response happens once)
    if (env.FAKE_GH_CREATE_LOST_REPLY === '1'
      && log.calls.filter(c => c.args[0] === 'release' && c.args[1] === 'create').length === 1) return refuse('unexpected EOF');
    stdout = 'https://github.com/' + args[args.indexOf('--repo') + 1] + '/releases/tag/' + args[2];
  }
  if (args[0] === 'release' && args[1] === 'upload') log.assets.push(asset(args[3]));
  // "gh api repos/<repo>/compare/main...<commit>": where the commit stands against main, from the state's compare (default behind: on main);
  // fail: the call fails; garbled: an answer that is not the API's
  if (args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/compare\/main\.\.\.[0-9a-f]{40}$/.test(args[1] ?? '')) {
    // state.compareDrops: the first N compare calls drop as r3's did (unexpected EOF); afterwards the state's answer, as before
    const compareAsked = log.calls.filter(c => c.args[0] === 'api'
      && /^repos\/[^/]+\/[^/]+\/compare\/main\.\.\.[0-9a-f]{40}$/.test(c.args[1] ?? '')).length;
    if (compareAsked <= Number(log.compareDrops ?? 0)) return refuse(`Get "https://api.github.com/${args[1]}": unexpected EOF`);
    const c = log.compare || 'behind';
    if (c === 'fail') return refuse('HTTP 502: fake compare failure');
    stdout = c === 'garbled' ? '<html>' : JSON.stringify({ status: c, ahead_by: c === 'ahead' || c === 'diverged' ? 1 : 0 });
  }
  if (args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/commits\/[0-9a-f]{40}$/.test(args[1] ?? '')) {
    // state.commitDrops: the first N commit lookups drop (error connecting to api.github.com), as a stopped network does
    const looked = log.calls.filter(c => c.args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/commits\/[0-9a-f]{40}$/.test(c.args[1] ?? '')).length;
    if (looked <= Number(log.commitDrops ?? 0)) return refuse('error connecting to api.github.com');
    if (log.commitMissing === true) return refuse('gh: Not Found (HTTP 404)');
    if (log.commitMissing === '422') return refuse('gh: No commit found for SHA: ' + args[1].split('/').pop() + ' (HTTP 422)');
    if (log.commitMissing === 'fail') return refuse('error connecting to api.github.com');
    stdout = JSON.stringify({ sha: args[1].split('/').pop() });
  }
  // the api routes of what a Release's asset bytes are (PLAN-9a53e7c8 §3.4): "gh api -H "Accept: application/octet-stream" -H "Range:
  // bytes=N-" repos/<repo>/releases/assets/<id>" answers the bytes from N on (gh exits 0 on 206). With FAKE_GH_DOWNLOAD_DROPS naming that
  // asset the first N such reads hand back the few bytes that reached the pipe and then drop (unexpected EOF), so a read that continues
  // from the bytes it has is visible as a Range start that grows.
  const assetRoute = args[0] === 'api' ? args[1] ?? '' : '';
  if (/^(?:https:\/\/api\.github\.com\/)?repos\/[^/]+\/[^/]+\/releases\/assets\/[0-9]+$/.test(assetRoute)) {
    const id = assetRoute.split('/').pop();
    const a = [...(log.assets ?? []), ...Object.values(log.other ?? {}).flat()].find(x => String(x.id) === id);
    if (!a) return refuse('gh: Not Found (HTTP 404)');
    // FAKE_GH_FAIL_DOWNLOAD names one asset whose download dies (acceptance-draft.log): the byte-range read of it fails the same way a
    // `release download` of it does (a transfer error, never a missing asset)
    if (env.FAKE_GH_FAIL_DOWNLOAD === a.name) return refuse('net/http: TLS handshake timeout');
    const bytes = Buffer.from(a.b64, 'base64');
    const range = /^Range: bytes=(\d+)-$/.exec(String(args.find(x => /^Range: bytes=\d+-$/.test(String(x))) ?? ''));
    const from = Math.min(Number(range?.[1] ?? 0), bytes.length);
    // GitHub answers a Range that starts at or past the end of a non-empty asset with 416 (Range Not Satisfiable), a refusal: never an empty body
    if (bytes.length > 0 && Number(range?.[1] ?? 0) >= bytes.length) return refuse('gh: Range Not Satisfiable (HTTP 416)');
    const [dropName, dropTimes] = String(env.FAKE_GH_DOWNLOAD_DROPS ?? '').split(':');
    // the api read's byte range: the first N reads of *this asset* hand back the few bytes that reached the pipe and then drop
    // (unexpected EOF), so a read that continues from what it has is visible as a Range start that grows; other assets are untouched
    const ranged = log.calls.filter(c => c.args[0] === 'api' && String(c.args[1] ?? '').endsWith(`/releases/assets/${id}`)).length;
    const rest = bytes.subarray(from);
    if (dropName === a.name && Number(dropTimes) > 0 && ranged <= Number(dropTimes)) {
      const arrived = rest.subarray(0, Math.min(4, Math.max(0, rest.length - 1)));
      fs.writeFileSync(state, JSON.stringify(log));
      return { status: 1, stdout: arrived.toString('utf8'), stderr: 'unexpected EOF' };
    }
    fs.writeFileSync(state, JSON.stringify(log));
    // the bytes go back as they are (a tar, an image): a string would round-trip them through UTF-8 and the wrapper's console.log would
    // add a newline, so an asset would come back one byte longer (or corrupted) than the Release says it is
    return { status: 0, stdout: rest, stderr: '' };
  }
  // a version claim on GitHub (publish.mjs githubVersionTags): the annotated tag object, the ref naming it, and the two create-only
  // POSTs. state.tagClaims[<name>] seeds the claim a read answers with; state.refReadDrops holds back the first N ref reads as a dropped
  // connection does (unexpected EOF), never as an answer.
  const claimTags = () => (log.tags ??= {});
  const claimRoute = args[0] === 'api' && args[2] === 'POST' ? args[3] ?? '' : args[1] ?? '';
  const fieldOf = argv => Object.fromEntries(argv.flatMap((value, i) => value === '-f' && /^[^=]+=/.test(String(argv[i + 1] ?? ''))
    ? [[String(argv[i + 1]).slice(0, String(argv[i + 1]).indexOf('=')), String(argv[i + 1]).slice(String(argv[i + 1]).indexOf('=') + 1)]] : []));
  if (args[0] === 'api' && args[2] !== 'POST' && /^repos\/[^/]+\/[^/]+\/git\/ref\/tags\/[^/]+$/.test(claimRoute)) {
    const name = claimRoute.split('/').pop();
    const asked = log.calls.filter(c => c.args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/git\/ref\/tags\/[^/]+$/.test(c.args[1] ?? '')).length;
    if (asked <= Number(log.refReadDrops ?? 0)) return refuse(`Get "https://api.github.com/${claimRoute}": unexpected EOF`);
    const seeded = (log.tagClaims ?? {})[name];
    const held = seeded ? (claimTags()[name] ?? { claim: seeded }) : claimTags()[name];
    if (!held) return refuse('gh: Not Found (HTTP 404)');
    held.sha ??= createHash('sha256').update(JSON.stringify(held.claim)).digest('hex').slice(0, 40);
    claimTags()[name] = held;
    (log.tagObjects ??= {})[held.sha] = { tag: name, message: JSON.stringify(held.claim), object: { type: 'commit', sha: held.claim.commit } };
    stdout = JSON.stringify({ ref: `refs/tags/${name}`, object: { type: 'tag', sha: held.sha } });
  } else if (args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/git\/tags\/[0-9a-f]{40}$/.test(claimRoute)) {
    const sha = claimRoute.split('/').pop();
    const tag = (log.tagObjects ?? {})[sha];
    if (!tag) return refuse('gh: Not Found (HTTP 404)');
    stdout = JSON.stringify({ sha, ...tag });
  } else if (args[0] === 'api' && args[2] === 'POST' && args[3]?.endsWith('/git/tags')) {
    const fields = fieldOf(args);
    let claim = null;
    try { claim = JSON.parse(fields.message ?? ''); } catch { claim = null; }
    if (!claim || !/^[0-9a-f]{40}$/.test(fields.object ?? '')) return refuse('HTTP 422: Validation Failed');
    const sha = createHash('sha256').update(String(fields.message)).digest('hex').slice(0, 40);
    (log.tagObjects ??= {})[sha] = { tag: fields.tag, message: String(fields.message), object: { type: 'commit', sha: fields.object } };
    claimTags()[fields.tag] = { claim, sha };
    stdout = JSON.stringify({ sha });
  } else if (args[0] === 'api' && args[2] === 'POST' && args[3]?.endsWith('/git/refs')) {
    const fields = fieldOf(args);
    const ref = String(fields.ref ?? ''), name = ref.replace(/^refs\/tags\//, '');
    if (!ref.startsWith('refs/tags/')) return refuse('HTTP 422: Validation Failed');
    if (claimTags()[name]) return refuse('HTTP 422: Validation Failed (Reference already exists)');
    const tag = (log.tagObjects ?? {})[String(fields.sha)];
    if (!tag) return refuse('HTTP 422: Validation Failed');
    claimTags()[name] = { claim: JSON.parse(tag.message), sha: String(fields.sha) };
    stdout = JSON.stringify({ ref, object: { type: 'tag', sha: fields.sha } });
  }
  // the state's digests: true answers each asset's digest as gh 2.97.0 does ("sha256:<hex>" of the stored bytes); digestOf[<name>] replaces
  // that one (null: GitHub reports none for it)
  const digestOf = a => !log.digests ? {} : { digest: log.digestOf && a.name in log.digestOf ? log.digestOf[a.name] : 'sha256:' + a.sha256 };
  if (args[0] === 'release' && args[1] === 'view') stdout = JSON.stringify({ url: 'https://github.com/' + args[args.indexOf('--repo') + 1] + '/releases/tag/' + args[2], tagName: args[2],
    assets: assetsOf(args[2]).map(a => ({ name: a.name, size: a.size, ...digestOf(a),
      ...(a.id ? { id: Number(a.id), apiUrl: `https://api.github.com/repos/${args[args.indexOf('--repo') + 1]}/releases/assets/${a.id}` } : {}) })) });
  if (args[0] === 'release' && args[1] === 'download') {
    const name = args[args.indexOf('--pattern') + 1], dir = args[args.indexOf('--dir') + 1];
    if (env.FAKE_GH_FAIL_DOWNLOAD === name) return refuse('net/http: TLS handshake timeout');
    const a = assetsOf(args[2]).find(x => x.name === name);
    if (!a) return refuse('no assets match the file pattern');
    // FAKE_GH_DOWNLOAD_DROPS=<name>:<N>: the first N downloads of that asset come down half-written and then drop (unexpected EOF); the
    // bytes already on disk are where the byte-range read below (gh api -H "Range: bytes=N-") continues
    const [dropName, dropTimes] = String(env.FAKE_GH_DOWNLOAD_DROPS ?? '').split(':');
    if (dropName === name && Number(dropTimes) > 0
      && log.calls.filter(c => c.args[1] === 'download' && c.args[c.args.indexOf('--pattern') + 1] === name).length <= Number(dropTimes)) {
      fs.mkdirSync(dir, { recursive: true });
      const bytes = Buffer.from(a.b64, 'base64');
      fs.writeFileSync(path.join(dir, name), bytes.subarray(0, Math.max(1, bytes.length >> 1)));
      return refuse('unexpected EOF');
    }
    // as gh 2.97.0 does: a file of that name already in --dir is an error unless --clobber or --skip-existing is given
    if (fs.existsSync(path.join(dir, name)) && !args.includes('--clobber') && !args.includes('--skip-existing')) {
      return refuse(name + ' already exists (use --clobber to overwrite file or --skip-existing to skip file)');
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), Buffer.from(a.b64, 'base64'));
  }
  fs.writeFileSync(state, JSON.stringify(log));
  return { status: 0, stdout, stderr: '' };
}

export const FAKE_GH = `import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
const runFakeGh = ${runFakeGh.toString()};
const result = runFakeGh(process.argv.slice(2), process.env, { fs, path, createHash });
if (Buffer.isBuffer(result.stdout)) process.stdout.write(result.stdout);
else if (result.stdout) console.log(result.stdout);
if (result.stderr) console.error(result.stderr);
process.exitCode = result.status;
`;
