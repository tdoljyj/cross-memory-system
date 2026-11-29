import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import os from 'node:os';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acceptanceBytes } from '../../../src/fleet-acceptance.mjs';
import { firstInstallCheck, PLAN_CONTRACT, prepareInstall, readArchive, readKit, sourceHashOf } from '../install.mjs';
import { acceptanceOf, allocatePackageGeneration, readBuild, stageNodeEntry } from '../publish.mjs';
import { deliveryAssetManifestName, NODE_ENTRY, sumsText } from '../delivery-assets.mjs';
import { assertWindowsPreflight, checkCandidateBytes, checkCandidatePrerequisites, WINDOWS_PREFLIGHT_CONTRACT } from '../candidate-preflight.mjs';
import { buildUniversal } from '../universal.mjs';
import { extractTar } from '../tar.mjs';
import { fingerprintAppKey } from '../../../tools/secret-fingerprint.mjs';
import { fixtureId, releaseAssets } from './delivery-release-fixture.mjs';
import { CHECKOUT, fixtureRepo, git, nodeSite, sha, tempDir } from './fleet-fixtures.mjs';

const generatorHost = fileURLToPath(new URL('./launcher-check-host.py', import.meta.url));
const runnerSddl = 'D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)';
const readJson = file => JSON.parse(fsSync.readFileSync(file, 'utf8'));
const nonInteractive = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

export async function checkWindowsBoundary(t, w, acceptance, checked, now) {
  const scope = `project:${fixtureId(2)}`;
  const dir = await tempDir(t, 'fleet-win-');
  const from = path.join(dir, 'release'), script = path.join(dir, 'check.ps1');
  await fs.mkdir(from);
  // 按发布文档的下载模式筛选 bootstrap 的安装资产。
  const deliveryNames = new Set(['SHA256SUMS', w.acceptanceName,
    ...['tar', 'release.json', 'bootstrap.ps1', 'prereq-manifest.json'].map(suffix => `${w.tag}.${suffix}`)]);
  for (const { name } of w.assets()) {
    if (deliveryNames.has(name) || name.startsWith(`${w.tag}.first-install`) || /^role-image-.*\.tar\.gz$/.test(name)) {
      await fs.writeFile(path.join(from, name), w.asset(name));
    }
  }
  if (!w.assets().some(({ name }) => name === w.acceptanceName)) {
    await fs.writeFile(path.join(from, w.acceptanceName), acceptanceBytes(acceptance));
  }
  const pins = path.join(dir, 'pins.json');
  await fs.writeFile(pins, JSON.stringify(checked));
  await fs.writeFile(script, String.raw`
param([string]$AssetsDir, [string]$Pins, [string]$Runtime, [string]$Scratch)
$ErrorActionPreference = 'Stop'
$names = @(Get-ChildItem -LiteralPath $AssetsDir -File | ForEach-Object Name)
$boot = Join-Path $AssetsDir @($names -like '*.bootstrap.ps1')[0]
. $boot
$version = Get-ReleaseVersion $names
$tag = 'fleet-node-' + $version
$sums = Read-Sha256Sums ([IO.File]::ReadAllText((Join-Path $AssetsDir 'SHA256SUMS')))
$first = Read-Sha256Sums ([IO.File]::ReadAllText((Join-Path $AssetsDir "$tag.first-install.SHA256SUMS")))
foreach ($mode in @($true, $false)) {
  $codes = Test-AssetSet $names $sums $first $version $mode @()
  if ($codes.Count) { throw ($codes -join ',') }
}
foreach ($set in @($sums, $first)) {
  foreach ($name in $set.Keys) {
    if ((Sha256File (Join-Path $AssetsDir $name)) -cne $set[$name]) { throw "asset hash: $name" }
  }
}
$js = New-Object Web.Script.Serialization.JavaScriptSerializer
$check = $js.DeserializeObject([IO.File]::ReadAllText($Pins))
$tar = "$tag.tar"
$kit = "$tag.first-install-kit.json"
$prereq = "$tag.prereq-manifest.json"
$codes = Test-FirstInstallCheck $check $sums[$tar] $first[$kit] (Sha256File $Runtime)
if ($codes.Count) { throw ($codes -join ',') }
$bad = Test-FirstInstallCheck $check $sums[$tar] $first[$kit] ('0' * 64)
if ($bad -cnotcontains 'CONTROLLER_NODE_NOT_THE_FLEETS') { throw 'controller digest accepted' }
$localTar = Copy-ToWork (Join-Path $AssetsDir $tar) $Scratch $sums[$tar]
$localKit = Copy-ToWork (Join-Path $AssetsDir $kit) $Scratch $first[$kit]
$localPrereq = Copy-ToWork (Join-Path $AssetsDir $prereq) $Scratch $sums[$prereq]
$operatorSid = 'S-1-5-21-1-2-3-1001'
$hostArgs = Get-ElevatedArguments $boot @('-Stage', 'install', '-Tar', $localTar, '-ArchiveSha256', $sums[$tar],
  '-PrereqManifest', $localPrereq, '-PrereqManifestSha256', $sums[$prereq], '-Kit', $localKit,
  '-KitSha256', $first[$kit], '-ToolchainNodeSha256', $check['toolchainNodeSha256'],
  '-RegistrarSha256', $check['registrarSha256'], '-ExpectedOperatorSid', $operatorSid)
if ($hostArgs -cnotcontains $localKit -or $hostArgs -cnotcontains $check['registrarSha256']) { throw 'host argument pins' }
$sidFlag = [Array]::IndexOf($hostArgs, '-ExpectedOperatorSid')
if ($sidFlag -lt 0) { throw 'operator argument missing' }
$expectedSid = $hostArgs[$sidFlag + 1]
if ($expectedSid -cne $operatorSid -or $null -ne (Test-StageOperator $operatorSid $expectedSid)) { throw 'same operator refused' }
if ((Test-StageOperator 'S-1-5-21-1-2-3-1002' $expectedSid) -cne 'ELEVATED_ACCOUNT_IS_NOT_THE_OPERATOR') { throw 'switched operator accepted' }
if ((Test-StageOperator $operatorSid '') -cne 'EXPECTED_OPERATOR_SID_REQUIRED') { throw 'missing operator accepted' }
foreach ($local in @($localTar, $localKit, $localPrereq)) {
  if (-not (Test-UnderDirectory $local $Scratch)) { throw 'non-local host input' }
}
`);
  const ps = spawnSync('powershell.exe', [...nonInteractive,
    '-File', script, from, pins, path.join(w.template.root, 'runtime', 'node.exe'), path.join(dir, 'host-inputs')], { encoding: 'utf8' });
  assert.equal(ps.status, 0, ps.error?.message ?? ps.stderr);

  // 真正编制重装计划、生成 Linux 脚本并运行 --check，W1 调用记录后立即终止。
  // 已装节点的记录校验器要求固定的公开 App 编号，首装 kit 则保留独立的假编号。
  const installed = await nodeSite(t, 'b', w.fleet, { now,
    recordOverrides: { scope, appKeyId: 104, ciPrincipalBindingId: fixtureId(12), ciPrincipalRoleRef: fixtureId(15) } });
  const receiptFile = path.join(installed.root, 'install', 'install-receipt.json');
  const currentFile = path.join(installed.root, 'upgrade', 'current.json');
  const current = readJson(currentFile);
  const receipt = JSON.stringify({ ...readJson(receiptFile), residentManifestSha256: current.residentManifestSha256 });
  await fs.writeFile(receiptFile, receipt);
  await fs.writeFile(currentFile, JSON.stringify({ ...current, installReceiptSha256: sha(receipt) }));
  await fs.mkdir(path.join(installed.root, 'state', 'ledger'), { recursive: true });
  await fs.writeFile(path.join(installed.root, 'state', 'status.json'), JSON.stringify({ current: null, executor: { state: 'idle' } }));
  const workDir = path.join(dir, 'reinstall');
  const planFile = path.join(workDir, 'install-plan.json');
  const observedAt = new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const planBoundary = new Error('测试已到达 W1 调用边界');
  const calls = [];
  let launcherCheck;
  const runPython = argv => spawnSync('python', ['-I', '-B', ...argv], { encoding: 'utf8' });
  const checkedRun = argv => {
    const result = runPython(argv);
    assert.equal(result.status, 0, result.error?.message ?? (result.stderr || result.stdout));
    return result;
  };
  const python = (file, args) => {
    const name = path.basename(file);
    calls.push(name);
    if (name === 'rehearse.py') {
      const verify = path.join(installed.root, 'resident', current.residentManifestSha256, 'windows', 'verify-resident.ps1');
      const report = path.join(workDir, 'rehearsal', 'fixture.json');
      fsSync.writeFileSync(report, JSON.stringify({ contract: 'clued.independent-ci.reinstall-rehearsal/1',
        status: 'REHEARSAL_PASS', findings: [], commit: acceptance.commit, node: installed.profile.nodeName,
        configSha256: sha(fsSync.readFileSync(args[0])),
        packageManifestSha256: sha(fsSync.readFileSync(path.join(args[args.indexOf('--package') + 1], 'package-manifest.json'))),
        observedAt, checks: { verify: { sha256: sha(fsSync.readFileSync(verify)) } } }));
      return { status: 0, stdout: JSON.stringify({ status: 'REHEARSAL_PASS', report }) };
    }
    if (name === 'pause-old-resident.py') {
      assert.equal(launcherCheck?.status, 'FLEET_PLAN_CHECK_PASSED');
      throw planBoundary;
    }
    if (name === 'prep.py') return checkedRun([generatorHost, '--prep', observedAt, file, ...args]);
    assert.deepEqual([name, ...args], ['generate.py', '--fleet-plan', planFile, '--check']);
    const argv = [generatorHost, installed.root, runnerSddl, file, ...args];
    const result = checkedRun(argv);
    launcherCheck = JSON.parse(result.stdout);
    const linuxA = readJson(planFile).linux.scripts.A.path;
    const original = fsSync.readFileSync(linuxA);
    try {
      fsSync.appendFileSync(linuxA, '\n# fixture change\n');
      const refusal = runPython(argv);
      assert.equal(refusal.status, 1, refusal.error?.message ?? refusal.stderr);
      assert.match(refusal.stderr, /AssertionError: \('FLEET_SCRIPT_NOT_AS_PLANNED', 'A'\)/);
    } finally { fsSync.writeFileSync(linuxA, original); }
    return result;
  };
  await assert.rejects(prepareInstall({
    artifactPath: w.build.tar, artifactSha256: acceptance.archive_sha256, acceptance, root: installed.root,
    workDir, now, python, scm: () => ({ sddl: runnerSddl }),
    wslConfigPath: path.join(dir, '.wslconfig'),
  }), error => {
    if (error !== planBoundary) throw new Error(`重装计划编制失败：${error.message} ${JSON.stringify(error.detail ?? null)}`, { cause: error });
    return true;
  });
  assert.deepEqual(calls, ['rehearse.py', 'prep.py', 'generate.py', 'pause-old-resident.py']);
  const planBytes = await fs.readFile(planFile);
  const plan = JSON.parse(planBytes);
  assert.deepEqual([plan.contract, plan.node, plan.commit, plan.archive_sha256, plan.ciSourceManifestSha256],
    [PLAN_CONTRACT, installed.profile.nodeName, acceptance.commit, acceptance.archive_sha256, acceptance.ciSourceManifestSha256]);
  assert.equal(plan.installedPackage.packageGeneration, Number(w.version.slice(1)));
  assert.equal(plan.w1Paused, null);
  assert.equal(plan.launcher, null);
  assert.equal(launcherCheck.installPlanSha256, sha(planBytes));
  assert.equal(launcherCheck.packageManifestSha256, plan.packageManifestSha256);
  assert.equal(launcherCheck.operatorSid, installed.profile.ownerSid);
  assert.equal(launcherCheck.pausedNow, false);
  assert.equal(sha(await fs.readFile(path.join(plan.packageDir, 'package-manifest.json'))), plan.packageManifestSha256);
}

const run = promisify(execFile);
const historicalCommit = '5d6e535b8';
const aclBaselineCommit = '49774c62bec004259d3dd8d11e73e32ad40cd828';
const roleImage = 'role-image-01cc626818fddd860988da5d5b8cc1a7ba9150c0994a24fc371c5aeb47834540.tar.gz';
const historicalSums = new Map([
  ['fleet-node-g000029.first-install-kit.json', '684780a4833fade2e4669641d2a221eed53720119f3f17c4e317d19ca7d00e8b'],
  [roleImage, 'fc99dad79994f0e0eaff7356e9d43de7ef57219454646ed7ebf64a6e134a7051'],
]);
const psScript = fileURLToPath(new URL('./test-preserved-preflight.ps1', import.meta.url));
const R = 'work/independent-ci-resident-v1';
const prereqManifest = `${R}/rollout/fleet/prereq-manifest.json`;
const kitName = 'fleet-node-g000029.first-install-kit.json';
const acceptanceName = 'fleet-node-g000029.acceptance.json';

function preflightMaterial() {
  const root = path.join(os.tmpdir(), 'fleet-preflight-material');
  const contextFile = path.join(root, 'context.json');
  if (!fsSync.existsSync(contextFile)) return null;
  const context = readJson(contextFile);
  const kitDir = path.join(root, 'release');
  const buildDir = fsSync.existsSync(path.join(root, 'build')) ? path.join(root, 'build') : kitDir;
  return { kitDir, buildDir, prereq: path.join(root, 'prereqs'), runId: context.runId ?? null, version: context.version, allPrereqs: context.allPrereqs };
}

async function readPreflightSubject(t, build, kitDir, kitFile, imagePins, acceptance, prereq, mode, allPrereqs, previous) {
  const archive = path.join(build.assets[0].file);
  const tag = build.release.source.release_tag;
  const root = await tempDir(t, 'fwp-');
  const assets = path.join(root, 'a');
  await fs.mkdir(assets);
  await stageNodeEntry(build, assets);
  for (const asset of build.assets.slice(0, 2)) await fs.copyFile(asset.file, path.join(assets, asset.name));
  const kitBytes = await fs.readFile(path.join(kitDir, kitFile));
  const kit = readKit(kitBytes);
  const firstSums = new Map([[tag + '.first-install-kit.json', sha(kitBytes)]]);
  await fs.writeFile(path.join(assets, tag + '.first-install-kit.json'), kitBytes);
  for (const asset of new Set(kit.images.local.map(image => image.asset))) {
    assert.ok(imagePins.has(asset), `Missing fixture pin for ${asset}`);
    const copy = path.join(assets, asset);
    await fs.copyFile(path.join(kitDir, asset), copy);
    const digest = await fileSha(copy);
    assert.equal(digest, imagePins.get(asset));
    firstSums.set(asset, digest);
  }
  const firstInstallSums = sumsText(firstSums);
  await fs.writeFile(path.join(assets, tag + '.first-install.SHA256SUMS'), firstInstallSums);
  await fs.writeFile(path.join(assets, tag + '.acceptance.json'), acceptanceBytes(acceptance));
  const { entries } = readArchive(build.tarBytes, acceptance.archive_sha256, acceptance);
  const manifestBytes = entries.find(entry => entry.path === NODE_ENTRY['prereq-manifest.json']).data;
  const pins = await firstInstallCheck({ artifactPath: archive, artifactSha256: acceptance.archive_sha256, acceptance, from: assets });
  assert.equal(new Set([pins.controllerNodeSha256, pins.toolchainNodeSha256, pins.registrarSha256, pins.kitSha256, pins.archiveSha256]).size, 5);
  const manifest = JSON.parse(manifestBytes);
  await checkCandidatePrerequisites(manifest, prereq, pins, { all: false });
  if (mode === 'candidate') {
    for (const [field, wrong] of [['controllerNodeSha256', pins.toolchainNodeSha256], ['toolchainNodeSha256', pins.controllerNodeSha256]]) {
      await assert.rejects(checkCandidatePrerequisites(manifest, prereq, { ...pins, [field]: wrong }, { all: false }),
        error => error.code === 'PREPARE_PREREQ_EXECUTABLE_PIN_CHANGED' && error.detail.field === field);
    }
  }
  const extract = path.join(root, 'p');
  await extractTar(entries.filter(entry => entry.path.startsWith('tree/')), extract);
  const input = path.join(root, 'input.json');
  const keyFile = path.join(root, 'app-fixture.pem');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' } });
  await fs.writeFile(keyFile, privateKey);
  await fs.writeFile(input, JSON.stringify({ root, resident: path.join(extract, 'tree', R), assets,
    archive: path.join(assets, build.assets[0].name), prereq, tag, mode, pins, manifestSha: sha(manifestBytes),
    keyFile, appFingerprint: fingerprintAppKey(privateKey), previous }));
  const ps = await run('powershell.exe', [...nonInteractive, '-File', psScript, '-Inputs', input], {
    encoding: 'utf8', windowsHide: true,
  }).catch(error => { throw new Error(String(error.stderr || error.message)); });
  const result = JSON.parse(ps.stdout.trim().split(/\r?\n/).at(-1));
  t.diagnostic(JSON.stringify({ commit: acceptance.commit, archiveSha256: acceptance.archive_sha256, ...result }));
  assert.equal(result.firstInstall, 'FIRST_INSTALL_INPUTS_ACCEPTED');
  assert.equal(result.cleanup, 0);
  let byteSubject;
  if (allPrereqs && mode !== 'baseline-acl') {
    const releaseSums = await fs.readFile(path.join(assets, 'SHA256SUMS'));
    const parseSums = text => text.toString('utf8').trim().split('\n').map(line => [line.slice(66), line.slice(0, 64)]);
    const manifestDigests = new Map([...parseSums(releaseSums), ...firstSums, ['SHA256SUMS', sha(releaseSums)],
      [tag + '.first-install.SHA256SUMS', sha(firstInstallSums)]]);
    const manifestName = deliveryAssetManifestName(acceptance.version);
    const manifestBytes = Buffer.from(sumsText(manifestDigests));
    const manifestFile = path.join(root, manifestName);
    await fs.writeFile(manifestFile, manifestBytes);
    const staged = [...[...manifestDigests.keys()].map(name => ({ name, file: path.join(assets, name) })),
      { name: manifestName, file: manifestFile }];
    const request = { ...acceptance, deliveryAssetsSha256: sha(manifestBytes) };
    byteSubject = await checkCandidateBytes({ assets: staged, request, acceptance, directory: allPrereqs });
    t.diagnostic('FLEET_PREPARE_BYTES ' + JSON.stringify(byteSubject));
  }
  return { result, pins, byteSubject, manifestSha: sha(manifestBytes), firstInstallSumsSha: sha(firstInstallSums) };
}

async function fileSha(file) {
  const digest = createHash('sha256');
  for await (const bytes of fsSync.createReadStream(file)) digest.update(bytes);
  return digest.digest('hex');
}

function assertPreservedBoundary(result) {
  assert.equal(result.status, 'PRESERVED_CONNECTION_CARRIERS_VERIFIED');
  assert.equal(result.boundary, 'BEFORE_FLEET_CLEANUP');
  assert.equal(result.simulatedDelist, 1);
  assert.equal(result.longPath, 262);
}

// Required CI assembles a small, offline subject from the candidate. Windows
// really runs Node; the other archive members are only inspected or unpacked.
const makeFixturePrereqs = String.raw`
import hashlib, io, json, os, sys, tarfile, zipfile

manifest, directory, node = sys.argv[1:]
with open(manifest, encoding='utf-8') as source:
    data = json.load(source)
for item in data['items']:
    name = item['name']
    filename = os.path.join(directory, item['fileName'])
    if name == 'linux-node':
        payload = b'fixture Linux Node bytes\n'
        with tarfile.open(filename, 'w:xz') as archive:
            entry = tarfile.TarInfo('fixture/bin/node')
            entry.size = len(payload)
            archive.addfile(entry, io.BytesIO(payload))
    elif item['kind'] == 'zip':
        with zipfile.ZipFile(filename, 'w') as archive:
            if name == 'node':
                archive.write(node, 'node.exe')
            else:
                member = {'python': 'python.exe', 'git': 'cmd/git.exe', 'actions-runner': 'bin/fixture.txt'}[name]
                archive.writestr(member, 'fixture, never executed')
            item['maxEntryPathLength'] = max(len(member.rstrip('/')) for member in archive.namelist())
    else:
        continue
    with open(filename, 'rb') as source:
        item['sha256'] = hashlib.file_digest(source, 'sha256').hexdigest()
    item['bytes'] = os.path.getsize(filename)
with open(manifest, 'w', encoding='utf-8') as target:
    json.dump(data, target)
print(hashlib.sha256(payload).hexdigest())
`;

export async function checkOfflinePreservedPreflight(t) {
  const source = await fixtureRepo(t);
  const prereq = await tempDir(t, 'fleet-media-');
  const manifestFile = path.join(source.repo, prereqManifest);
  const { stdout } = await run('python', ['-I', '-B', '-c', makeFixturePrereqs, manifestFile, prereq, process.execPath],
    { windowsHide: true });
  // A release ZIP's longer path pin can falsely exhaust the bootstrap cache budget.
  const zipItems = readJson(manifestFile).items.filter(item => item.kind === 'zip');
  const tarExe = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
  for (const item of zipItems) {
    const { stdout: listing } = await run(tarExe, ['-tf', path.join(prereq, item.fileName)], { windowsHide: true });
    const members = listing.trimEnd().split(/\r?\n/);
    const longest = Math.max(...members.map(member => member.replace(/\/$/, '').length));
    assert.equal(item.maxEntryPathLength, longest, `Offline ZIP path pin: ${item.name}`);
  }
  git(source.repo, 'add', prereqManifest);
  git(source.repo, 'commit', '-qm', 'pin the offline runtime fixture');
  source.commit = git(source.repo, 'rev-parse', 'HEAD').toString().trim();

  const now = Date.parse('2026-11-01T00:00:00Z');
  const w = await releaseAssets(t, now, 'g000025', source, {
    nodeExe: await fs.readFile(process.execPath), toolchainSha: stdout.trim(),
  });
  const request = readJson(w.prepared.request);
  const acceptance = acceptanceOf(request, { decision: randomUUID(), receipt: randomUUID(), acceptedAt: new Date(now).toISOString() });
  const kitFile = w.tag + '.first-install-kit.json';
  const kitDir = await tempDir(t, 'fleet-kit-');
  const imagePins = new Map();
  for (const name of [kitFile, ...new Set(readKit(w.asset(kitFile)).images.local.map(image => image.asset))]) {
    const asset = w.asset(name);
    await fs.writeFile(path.join(kitDir, name), asset);
    imagePins.set(name, sha(asset));
  }
  const previous = { archiveSha256: sha('previous archive'), acceptanceSha256: sha('previous acceptance'), grantId: randomUUID() };
  const build = await readBuild(path.dirname(w.build.tar));
  const { result } = await readPreflightSubject(t, build, kitDir, kitFile, imagePins, acceptance, prereq, 'candidate', undefined, previous);
  assertPreservedBoundary(result);
}

export async function checkPreservedPreflight(t) {
  const material = preflightMaterial();
  if (!material) {
    t.skip('可选历史回放需要预置的 g000029 发布物与钉住的运行时');
    return;
  }
  const { kitDir, buildDir, prereq, runId, version: pinnedVersion, allPrereqs } = material;
  const hist = await readBuild(buildDir);
  assert.equal(hist.release.source.archive_sha256, '65bade1b81d0687be31d5192b06431e763b1a2262d3fdcb5b4ffb225dc88fef7');
  const historicalAcceptance = readJson(path.join(kitDir, acceptanceName));
  assert.ok(historicalAcceptance.commit.startsWith(historicalCommit));
  assert.equal(await fileSha(path.join(kitDir, kitName)), historicalSums.get(kitName));
  const tmp = await tempDir(t, 'fleet-new-');
  const formal = runId || !git(CHECKOUT, 'status', '--short').toString().trim();
  const { repo, commit } = formal
    ? { repo: CHECKOUT, commit: git(CHECKOUT, 'rev-parse', 'HEAD').toString().trim() }
    : await fixtureRepo(t);
  const version = pinnedVersion ?? await allocatePackageGeneration({
    list: async () => git(CHECKOUT, 'tag', '--list', 'fleet-node-*').toString().trim().split(/\r?\n/).filter(Boolean),
  });
  const built = await buildUniversal({ repo, commit, version, out: path.join(tmp, 'build') });
  const candidate = await readBuild(path.dirname(built.tar));
  const request = { ...historicalAcceptance, version, commit, archive_sha256: built.source.archive_sha256 };
  // Generate a test-only acceptance identity. Source data still comes from the exact tar.
  const acceptance = { ...request, acceptedAt: '2026-11-01T00:00:00Z', cluedDecision: randomUUID(), fleetRefs: { ...request.fleetRefs } };
  acceptance.fleetRefs.ownerDecisionRef = acceptance.cluedDecision;
  acceptance.fleetRefs.ownerReceiptRef = acceptance.fleetRefs.installationReceiptRef = randomUUID();
  delete acceptance.deliveryAssetsSha256;
  delete acceptance.ciSourceManifestSha256;
  const source = await sourceHashOf({ artifactPath: built.tar, artifactSha256: acceptance.archive_sha256, acceptance });
  acceptance.ciSourceManifestSha256 = source.ciSourceManifestSha256;
  assert.deepEqual([...new Set(readKit(await fs.readFile(path.join(kitDir, kitName))).images.local.map(image => image.asset))], [roleImage]);
  const readSubject = (build, acceptance, mode, previous) =>
    readPreflightSubject(t, build, kitDir, kitName, historicalSums, acceptance, prereq, mode, allPrereqs, previous);
  const historical = await readSubject(hist, historicalAcceptance, 'historical');
  assert.deepEqual(historical.result, {
    status: 'HISTORICAL_REPLAY', firstInstall: 'FIRST_INSTALL_INPUTS_ACCEPTED', code: 'FLEET_PRESERVED_INPUT_REFUSED',
    position: 'first-install-host.ps1:1090', exit: 1, cleanup: 0,
  });
  const baseline = await buildUniversal({ repo: CHECKOUT, commit: aclBaselineCommit, version, out: path.join(tmp, 'acl-baseline') });
  const aclAcceptance = { ...acceptance, commit: aclBaselineCommit, archive_sha256: baseline.source.archive_sha256 };
  const aclBuild = await readBuild(path.dirname(baseline.tar));
  const acl = await readSubject(aclBuild, aclAcceptance, 'baseline-acl');
  assert.equal(acl.result.code, 'FLEET_PRESERVED_CARRIER_REFUSED:ciToken');
  assert.equal(acl.result.exit, 1);
  const previous = { archiveSha256: historicalAcceptance.archive_sha256,
    acceptanceSha256: await fileSha(path.join(kitDir, acceptanceName)), grantId: historicalAcceptance.cluedDecision };
  const { result, pins, byteSubject, manifestSha, firstInstallSumsSha } = await readSubject(candidate, acceptance, 'candidate', previous);
  assertPreservedBoundary(result);
  const evidence = {
    contract: WINDOWS_PREFLIGHT_CONTRACT, ciTest: 'rollout/test/fleet-delivery-windows.test.mjs',
    runId, status: result.status, boundary: result.boundary, version, commit,
    archiveSha256: acceptance.archive_sha256, sourceSha256: acceptance.ciSourceManifestSha256, kitSha256: pins.kitSha256, controllerNodeSha256: pins.controllerNodeSha256,
    toolchainNodeSha256: pins.toolchainNodeSha256, registrarSha256: pins.registrarSha256, prereqManifestSha256: manifestSha,
    firstInstallSumsSha256: firstInstallSumsSha,
  };
  if (byteSubject) {
    assertWindowsPreflight(evidence, byteSubject);
    const digests = Object.keys(byteSubject).filter(field => field.endsWith('Sha256'));
    for (const [index, field] of digests.entries()) {
      const wrong = byteSubject[digests[(index + 1) % digests.length]];
      assert.notEqual(wrong, byteSubject[field]);
      assert.throws(() => assertWindowsPreflight({ ...evidence, [field]: wrong }, byteSubject),
        error => error.code === 'PREPARE_WINDOWS_PREFLIGHT_SUBJECT_CHANGED' && error.detail.field === field);
    }
    assert.throws(() => assertWindowsPreflight({ ...evidence, commit: historicalAcceptance.commit }, byteSubject),
      { code: 'PREPARE_WINDOWS_PREFLIGHT_SUBJECT_CHANGED' });
    assert.throws(() => assertWindowsPreflight({ ...evidence, boundary: null }, byteSubject), { code: 'PREPARE_WINDOWS_PREFLIGHT_REFUSED' });
  }
  t.diagnostic('FLEET_WINDOWS_PREFLIGHT ' + JSON.stringify(evidence));
}
