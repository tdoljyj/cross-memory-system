// Shared fixtures of fleet-self-pull.test.mjs and fleet-self-pull-2.test.mjs (task 09841669, PR-D). Helpers moved unchanged from the old
// test file, only exported; nothing here registers a test.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { until } from '../../../../scripts/ci/test-clock-guard.mjs';
import { acceptanceBytes } from '../../src/fleet-acceptance.mjs';
import { LINUX_SCRIPTS, prepareInstall, sourceHashOf } from '../fleet/install.mjs';
import { acceptanceOf, REQUEST_CONTRACT } from '../fleet/publish.mjs';
import { buildUniversal } from '../fleet/universal.mjs';
import { RES, fixtureRepo, fleetFacts, git, sha, tempDir } from '../fleet/test/fleet-fixtures.mjs';
import { fetchFleetReleaseAsset } from '../fleet/fetch.mjs';
import { readTar } from '../fleet/tar.mjs';
import { NODE_ENTRY } from '../fleet/delivery-assets.mjs';
import { Upgrader } from '../../upgrader/src/upgrader-main.mjs';
import { FakeDoor, FakeLinux, FakeResident, FakeWindows, fakeClock, installUpgradeOrdinal1, testConfig } from '../../upgrader/test/fixtures.mjs';

export const repository = 'tdoljyj/cross-memory-system';
export const now = Date.parse('2026-11-25T08:00:00Z');
export const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
export const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
export const exec = promisify(execFile);

export async function release(t, fleet, repo, commit, version) {
  const out = path.join(await tempDir(t, 'dpkg'), 'out');
  const built = await buildUniversal({ repo, commit, version, out });
  const { source } = await read(built.release);
  const request = { contract: REQUEST_CONTRACT, repository, version, commit, archive_sha256: source.archive_sha256,
    firstInstallKitSha256: 'd'.repeat(64), fleetRefs: { ...fleet, ownerAuthorizationRef: randomUUID(),
      publisherQualificationRef: randomUUID(), ownerPackageAcceptanceRef: randomUUID() } };
  const grant = { decision: randomUUID(), receipt: randomUUID(), acceptedAt: '2026-11-01T00:00:00.000Z' };
  request.ciSourceManifestSha256 = (await sourceHashOf({ artifactPath: built.tar, artifactSha256: source.archive_sha256,
    acceptance: acceptanceOf(request, grant) })).ciSourceManifestSha256;
  const requestBytes = json(request);
  const target = { repository, version, archive_sha256: source.archive_sha256, request_sha256: sha(requestBytes),
    grant_id: grant.decision, receipt_id: grant.receipt, accepted_at: grant.acceptedAt };
  const tag = `fleet-node-${version}`;
  const assets = new Map([[`${tag}.tar`, await fs.readFile(built.tar)], [`${tag}.acceptance-request.json`, requestBytes],
    ['SHA256SUMS', Buffer.from(`${target.archive_sha256}  ${tag}.tar\n`)]]);
  // The shared image store: role images kept once by digest, beside the version's own Release.
  const store = new Map();
  const server = http.createServer((req, res) => {
    const [map, prefix] = req.url?.startsWith(`/${repository}/releases/download/fleet-role-images/`)
      ? [store, `/${repository}/releases/download/fleet-role-images/`] : [assets, `/${repository}/releases/download/${tag}/`];
    const bytes = req.url?.startsWith(prefix) && map.get(decodeURIComponent(req.url.slice(prefix.length)));
    if (!bytes || req.headers.authorization) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-length': bytes.length }).end(bytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { target, request, assets, store, tag, tar: built.tar, url: `http://127.0.0.1:${server.address().port}` };
}

export function sealReinstallAssets(release, { sumsPad = 0, requestPad = 0 } = {}) {
  const { tag, assets, target, request } = release;
  const archive = readTar(assets.get(`${tag}.tar`));
  const entries = ['bootstrap.ps1', 'prereq-manifest.json'].map(suffix => [
    `${tag}.${suffix}`,
    archive.find(e => e.path === `tree/work/independent-ci-resident-v1/rollout/fleet/${suffix}`).data,
  ]);
  const image = '11'.repeat(32);
  const imageName = `role-image-${image}.tar.gz`;
  const kitName = `${tag}.first-install-kit.json`;
  const fixtureKit = json({ contract: 'whimwren.independent-ci.fleet-node-first-install-kit/1',
    images: { local: [{ id: image, asset: imageName }] } });
  const sums = pairs => Buffer.from(pairs.sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    .map(([name, bytes]) => `${sha(bytes)}  ${name}\n`).join(''));
  const kitFiles = [[kitName, fixtureKit], [imageName, Buffer.from('role image fixture')]];
  const delivery = [[`${tag}.tar`, assets.get(`${tag}.tar`)], ...entries,
    [`${tag}.release.json`, json({ version: target.version })], ...kitFiles,
    ['SHA256SUMS', padSums(sums([[`${tag}.tar`, assets.get(`${tag}.tar`)], ...entries]), sumsPad)],
    [`${tag}.first-install.SHA256SUMS`, sums(kitFiles)]];
  const manifest = sums(delivery);
  for (const [name, bytes] of delivery) assets.set(name, bytes);
  assets.set(`${tag}.candidate.SHA256SUMS`, manifest);
  request.deliveryAssetsSha256 = sha(manifest);
  request.firstInstallKitSha256 = sha(fixtureKit);
  if (requestPad) request.requestPad = 'x'.repeat(requestPad);
  const requestBytes = json(request);
  assets.set(`${tag}.acceptance-request.json`, requestBytes);
  target.request_sha256 = sha(requestBytes);
  return uploadAcceptance(release);
}

// Grows SHA256SUMS past `size` bytes with lines that name no asset.
export function padSums(bytes, size) {
  const lines = [bytes];
  for (let i = 0, total = bytes.length; total <= size && size > 0; i++) {
    const line = Buffer.from(`${'0'.repeat(64)}  pad-${i}
`);
    lines.push(line);
    total += line.length;
  }
  return Buffer.concat(lines);
}

// Import the lanes when present so the same test on the original resident verifies the observed upgrade ordinal.
export const lanes = () => import('../../src/fleet-self-pull.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/src/fleet-self-pull.mjs')) return {};
  throw error;
});

export async function fixtureLanes({ node, release, broker, onDuty = false, peers = [], failVerify = false,
  runBroker = args => exec(broker, args, { windowsHide: true }), upload, clockNow = () => now, deliveryRoot = null,
  loadLanes = lanes }) {
  const { companionSelfPull, residentSelfPull } = await loadLanes();
  if (!residentSelfPull) return null;
  const root = node.root;
  for (const parts of [['state'], ['broker', 'requests'], ['broker', 'responses'], ['upgrade', 'inbox']])
    await fs.mkdir(path.join(root, ...parts), { recursive: true });
  const observed = path.join(root, 'broker', 'renew-ci.json');
  const probe = async (fleetTarget = release.target, { active = onDuty, otherSources = peers, recheck = false } = {}) =>
    fs.writeFile(recheck ? path.join(root, 'broker', 'renew-ci-recheck.fixture.json') : observed,
      json({ at: new Date(clockNow()).toISOString(), code: null, onDuty: active,
      fleetTarget: fleetTarget && { ...fleetTarget, other_sources: otherSources } }));
  const clock = fakeClock(clockNow());
  const resident = new FakeResident(clock);
  const windows = new FakeWindows(root, resident, { failVerify: upgradeOrdinal => failVerify && upgradeOrdinal > 1 });
  const up = await new Upgrader({ root, clock: clock.fn,
    config: testConfig(root, { node: node.profile.nodeName, nodeProfileSha256: node.pkg.manifest.nodeProfileSha256, ownerSid: node.profile.ownerSid }),
    ports: { resident, windows, linux: new FakeLinux(root, clock), door: new FakeDoor(clock, { approveAt: 0 }) } }).open();
  const uploaded = [];
  const download = options => fetchFleetReleaseAsset({ ...options, releaseBase: release.url, now: clockNow });
  const companion = companionSelfPull({ root, repository, clock: clockNow, download,
    upload: upload ?? (async ({ file }) => { const bytes = await fs.readFile(file); uploaded.push(bytes); release.assets.set(path.basename(file), bytes); }) });
  const answers = [];
  const residentLane = residentSelfPull({ root, repository, clock: clockNow, deliveryRoot });
  const posted = [];
  const submitted = [];
  let step, canStart;
  return { probe, companion, uploaded, posted, submitted, up, clock, answers, fakeResident: resident,
    state: () => read(path.join(root, 'state', 'fleet-pull.json')),
    resident: { ...residentLane, tick: idle => { canStart = idle; step = residentLane.tick(idle); } },
    async tick({ downloadAssets = true } = {}) {
      await step;
      await residentLane.holdingIdle();
      if (downloadAssets) await companion();
      for (const file of await fs.readdir(path.join(root, 'broker', 'requests'))) {
        const id = path.basename(file, '.json');
        if (await fs.access(path.join(root, 'broker', 'responses', file)).then(() => true, () => false)) continue;
        submitted.push(id);
        const payload = await read(path.join(root, 'broker', 'requests', file));
        assert.deepEqual(Object.keys(payload).sort(), payload.kind === 'fleet-reinstall' ? ['grantId', 'kind', 'refusalId'] : ['grantId', 'kind']);
        let complete = false;
        const running = runBroker(['--fleet-pull-fixture', root, id, node.profile.nodeName, process.execPath,
          new Date(clockNow()).toISOString()]);
        running.then(() => { complete = true; }, () => { complete = true; });
        await until(async () => {
          if (complete) return true;
          if (!(await fs.stat(path.join(root, 'broker', 'responses', `${id}.idle`)).catch(() => null))) return false;
          await residentLane.confirmIdle(canStart);
          if (canStart?.queueEmpty) assert.equal(await residentLane.holdingIdle(), true, '确认发出后常驻须保留空闲');
          return true;
        }, 'Broker 完成或请求空闲确认');
        const { stdout } = await running;
        const answer = JSON.parse(stdout.trim());
        answers.push(answer);
        if (answer.delivered && answer.ok) posted.push(id);
        await fs.writeFile(path.join(root, 'broker', 'responses', file), stdout);
      }
      clock.advance(Math.max(await up.tick(), 1000));
    },
  };
}

export const source = release => release.request.ciSourceManifestSha256;
export const accepted = release => acceptanceOf(release.request,
  { decision: release.target.grant_id, receipt: release.target.receipt_id, acceptedAt: '2026-11-01T00:00:00Z' });
export const current = node => read(path.join(node.root, 'upgrade', 'current.json'));

export function uploadAcceptance(release) {
  const bytes = acceptanceBytes(accepted(release));
  release.assets.set(`${release.tag}.acceptance.json`, bytes);
  return { ...release.target, acceptance_sha256: sha(bytes) };
}

export const residentSid = 'S-1-5-80-1873410639-838332518-375536672-3951882173-2447812046'; // fixture principal with the Windows service SID shape
export const companionSid = 'S-1-5-21-1-2-3-2001';

export async function applyFixtureAcl(t, root) {
  const script = path.join(await tempDir(t, 'd2acl'), 'shape.ps1');
  await fs.writeFile(script, String.raw`param($FixtureRoot,$Installer,$Resident)
$ErrorActionPreference='Stop'
$ast=[System.Management.Automation.Language.Parser]::ParseFile($Installer,[ref]$null,[ref]$null)
$definition=$ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-AclPlan'},$false)
. ([scriptblock]::Create($definition.Extent.Text))
$OwnerSid='S-1-5-21-1-2-3-2001'
$OperatorSid='S-1-5-21-1-2-3-3001'
$ControllerSid='S-1-5-21-1-2-3-4001'
$mine=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$plan=Get-AclPlan $Resident
foreach ($part in @('work','bundles','broker','broker\requests','upgrade','upgrade\inbox','install')) {
  $dir=Join-Path $FixtureRoot $part
  [IO.Directory]::CreateDirectory($dir) | Out-Null
  $acl=Get-Acl -LiteralPath $dir
  $acl.SetSecurityDescriptorSddlForm($plan[$part]+"(A;OICI;FA;;;$mine)",[Security.AccessControl.AccessControlSections]::Access)
  Set-Acl -LiteralPath $dir -AclObject $acl
}
`);
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await exec(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, root,
    path.join(RES, 'windows', 'install-resident.ps1'), residentSid], { windowsHide: true,
    env: { ...process.env, PSModulePath: path.join(path.dirname(ps), 'Modules') } });
}

export async function checkFixtureAcl(t, broker) {
  const root = await tempDir(t, 'd2acl-check');
  await applyFixtureAcl(t, root);
  const answer = await exec(broker, ['--fleet-acl-fixture', root, residentSid, companionSid], { windowsHide: true });
  assert.match(answer.stdout, /D2 ACL: 5 AuthzAccessCheck cases/);
  t.diagnostic('Windows AuthzAccessCheck 验证夹具 DACL，companion 无权写 broker 或升级 inbox。');
}

export async function drive(lane, ticks = 5) {
  for (let i = 0; i < ticks; i++) { lane.resident.tick({ queueEmpty: true }); await lane.tick(); }
}

export async function refreshLinuxFacts(node) {
  const live = await current(node);
  const dir = path.join(node.root, 'upgrade', 'mailbox', 'responses');
  const facts = await read(path.join(dir, 'version-facts.json'));
  const roles = await read(path.join(dir, 'roles-public.json'));
  const at = new Date(now).toISOString();
  await fs.writeFile(path.join(dir, 'version-facts.json'), json({ ...facts, ...live.linux, observedAt: at }));
  await fs.writeFile(path.join(dir, 'roles-public.json'), json({ ...roles, upgradeOrdinal: live.linux.upgradeOrdinal, factsObservedAt: at, observedAt: at }));
}

// The installer assembles its actual package. The privileged launcher and its Linux operations
// are replaced by filesystem fixture ports, just as SCM and Linux are for the in-place upgrader.
export async function reinstallFixture(node, target) {
  const work = path.join(node.dir, 'reinstall');
  const python = (script, args) => {
    const option = key => args[args.indexOf(key) + 1];
    let body;
    switch (path.basename(script)) {
      case 'rehearse.py': {
        const current = JSON.parse(readFileSync(path.join(node.root, 'upgrade', 'current.json'), 'utf8'));
        const verify = readFileSync(path.join(node.root, 'resident', current.residentManifestSha256, 'windows', 'verify-resident.ps1'));
        body = { status: 'REHEARSAL_PASS', report: path.join(work, 'fixture-rehearsal.json') };
        writeFileSync(body.report, json({ status: body.status, checks: { verify: { sha256: sha(verify) } } }));
        break;
      }
      case 'prep.py': {
        const dir = path.join(work, 'linux');
        mkdirSync(dir, { recursive: true });
        const names = Object.values(LINUX_SCRIPTS);
        const paths = Object.fromEntries(names.map(name => [name, path.join(dir, name)]));
        const content = Buffer.from('# fixture Linux port\n');
        for (const file of Object.values(paths)) writeFileSync(file, content);
        body = { paths, scripts: Object.fromEntries(names.map(name => [name, sha(content)])) };
        break;
      }
      case 'pause-old-resident.py': {
        const cfg = JSON.parse(readFileSync(args[0], 'utf8'));
        const bytes = json({ source: { reason: cfg.launcher.w1PauseReason } });
        writeFileSync(path.join(node.root, 'state', 'PAUSED.json'), bytes);
        body = { status: 'OLD_RESIDENT_PAUSED_NO_OPEN_BATCH', pausedSha256: sha(bytes) };
        break;
      }
      case 'generate.py':
        if (!args.includes('--check')) writeFileSync(option('--out'), '# fixture launcher\n');
        body = { status: 'OK' }; break;
      default: throw new Error(`unexpected installer port ${script}`);
    }
    return { status: 0, stdout: JSON.stringify(body), stderr: '' };
  };
  const prepared = await prepareInstall({ artifactPath: target.tar, artifactSha256: target.target.archive_sha256,
    acceptance: accepted(target), root: node.root, workDir: work, now, python,
    scm: () => ({ sddl: 'D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)' }) });
  assert.equal(prepared.status, 'FLEET_NODE_INSTALL_PREPARED');
  const plan = await read(prepared.installPlan);
  assert.equal(plan.ciSourceManifestSha256, source(target));
  const manifest = await read(path.join(plan.packageDir, 'package-manifest.json'));
  const files = new Map(await Promise.all(manifest.files.map(async f => [f.path, await fs.readFile(path.join(plan.packageDir, ...f.path.split('/')))])));
  const reinstalled = path.join(node.dir, 'reinstalled');
  await installUpgradeOrdinal1(reinstalled, { manifest, files, sha: plan.packageManifestSha256, residentSha: manifest.residentManifestSha256,
    ciSource: manifest.ciSourceManifestSha256, policySha: sha(files.get('config/policy.json')), linuxSha: manifest.linux.manifestSha256 },
  { at: now, upgraderManifest: manifest.upgrader.manifestSha256, nodeProfile: manifest.nodeProfileSha256, nodeIdentity: manifest.nodeIdentitySha256 });
  const installed = await current({ root: reinstalled });
  assert.deepEqual([installed.ciSourceManifestSha256, installed.linux.ciSourceManifestSha256], [source(target), source(target)]);
}

// c8e981aa: a reinstall's node-entry assets are bounded by the verified tar entry's exact size, not by a 256 KiB cap.
// The release is really built; `pad` grows the fixture tree's bootstrap.ps1 to at least that many bytes before the build.
export async function entryRelease(t, { pad = 0, sumsPad = 0, requestPad = 0 } = {}) {
  const { repo } = await fixtureRepo(t);
  if (pad) {
    const file = path.join(repo, ...NODE_ENTRY['bootstrap.ps1'].slice('tree/'.length).split('/'));
    const bytes = await fs.readFile(file);
    const line = '# fixture padding past the 256 KiB cap\n';
    await fs.writeFile(file, Buffer.concat([bytes, Buffer.from(line.repeat(Math.ceil((pad - bytes.length) / line.length)))]));
    git(repo, '-c', 'core.autocrlf=false', 'commit', '-q', '-am', 'fixture: pad bootstrap.ps1');
  }
  const commit = git(repo, 'rev-parse', 'HEAD').toString('utf8').trim();
  const candidate = await release(t, fleetFacts(), repo, commit, 'g000037');
  const target = { ...sealReinstallAssets(candidate, { sumsPad, requestPad }), other_sources: [] };
  const entries = readTar(candidate.assets.get(`${candidate.tag}.tar`));
  const entry = suffix => entries.find(e => e.path === NODE_ENTRY[suffix]).data;
  const listed = new Map(candidate.assets.get(`${candidate.tag}.candidate.SHA256SUMS`).toString('utf8').trimEnd().split('\n')
    .map(line => [line.slice(66), line.slice(0, 64)]));
  return { candidate, target, entry, listed };
}

// The companion lane on a node whose ledger says NEEDS_REINSTALL for the target: the first pass fetches the tar, the second the
// reinstall assets (downloadReinstall).
export async function pullReinstall(t, { candidate, target }, prefix) {
  const { companionSelfPull, targetFingerprint, byTarget } = await lanes();
  const root = await tempDir(t, prefix);
  await fs.mkdir(path.join(root, 'state'));
  await fs.writeFile(path.join(root, 'state', 'fleet-target.json'),
    json({ at: new Date(now).toISOString(), code: null, onDuty: false, fleetTarget: target }));
  await fs.writeFile(path.join(root, 'state', 'fleet-pull.json'), json({ targetVersion: target.version, grantId: target.grant_id,
    phase: 'NEEDS_REINSTALL', code: 'COMPANION_SUPERVISOR_NEEDS_REINSTALL', requestId: null, targetFingerprint: targetFingerprint(target),
    reinstall: { repository, archiveSha256: target.archive_sha256, requestSha256: target.request_sha256, acceptanceSha256: target.acceptance_sha256 } }));
  const companion = companionSelfPull({ root, repository, clock: () => now,
    download: options => fetchFleetReleaseAsset({ ...options, releaseBase: candidate.url, now: () => now }) });
  const bundle = byTarget(root, target);
  await companion();
  assert.equal((await read(path.join(bundle, 'ready.json'))).grantId, target.grant_id);
  await companion();
  return { root, bundle, reinstall: path.join(bundle, 'reinstall'), state: await read(path.join(bundle, 'reinstall.json')) };
}

// efe16194：本节点自己的孤儿装后暂停按过时处理。夹具是节点自身的三份文件：回执（installedPackage.version 为现装包 g000036）、
// 指向它的 current.json、PAUSED.json；目标为第 37 代。只有 reason 等于现装包装后暂停、且回执是现行回执时才算自己的。
export const HOLDS = [
  { name: '本节点自己的装后暂停', reason: 'fleet-node-reinstall-g000036-hold-after-install', own: true },
  { name: 'Owner 暂停', reason: 'owner-maintenance', own: false },
  { name: '第 35 代留下的装后暂停', reason: 'fleet-node-reinstall-g000035-hold-after-install', own: false },
  { name: '回执不是现行回执', reason: 'fleet-node-reinstall-g000036-hold-after-install', staleReceipt: true, own: false },
];
export async function installHoldFixture(root, { reason, staleReceipt = false }) {
  const put = async (file, bytes) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  };
  const receipt = json({ contract: 'whimwren.independent-ci.resident-install-receipt/7', installedPackage: { version: 'g000036' } });
  await put(path.join(root, 'install', 'install-receipt.json'), receipt);
  await put(path.join(root, 'upgrade', 'current.json'), json({ upgradeOrdinal: 1,
    installReceiptSha256: staleReceipt ? sha(Buffer.from('an earlier receipt')) : sha(receipt) }));
  await put(path.join(root, 'state', 'PAUSED.json'), json({ source: { reason, requestSha256: 'f'.repeat(64) },
    at: '2026-12-04T14:34:00.000Z' }));
}
export const holdTime = Date.parse('2026-12-05T01:00:00Z');
export function sealedTarget(version) {
  const grant = { decision: randomUUID(), receipt: randomUUID(), acceptedAt: '2026-12-05T00:00:00Z' };
  const request = { contract: REQUEST_CONTRACT, repository, version, commit: 'a'.repeat(40), archive_sha256: 'b'.repeat(64),
    ciSourceManifestSha256: 'c'.repeat(64), firstInstallKitSha256: 'd'.repeat(64),
    fleetRefs: { ...fleetFacts(), ownerAuthorizationRef: randomUUID(), publisherQualificationRef: randomUUID(),
      ownerPackageAcceptanceRef: randomUUID() } };
  const requestBytes = json(request);
  const target = { repository, version, grant_id: grant.decision, receipt_id: grant.receipt, accepted_at: '2026-12-05T00:00:00.000000+00:00',
    archive_sha256: request.archive_sha256, request_sha256: sha(requestBytes),
    acceptance_sha256: sha(acceptanceBytes(acceptanceOf(request, grant))), other_sources: [],
    holder_package: { classification: 'legacy', maintenance: 'delisted' }, operation_id: randomUUID(), has_other_healthy: false,
    install_ready: false, reinstall_eligible: true, reinstall_busy: false };
  return { target, requestBytes };
}

