import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { until } from '../../../../scripts/ci/test-clock-guard.mjs';
import { acceptanceBytes } from '../../src/fleet-acceptance.mjs';
import { serviceLoop } from '../../src/service-main.mjs';
import { LINUX_SCRIPTS, prepareInstall, reasonsOf, sourceHashOf } from '../fleet/install.mjs';
import { installHoldReason, ownInstallHold } from '../../src/install-hold.mjs';
import { acceptanceOf, REQUEST_CONTRACT } from '../fleet/publish.mjs';
import { buildUniversal } from '../fleet/universal.mjs';
import { CHECKOUT, RES, brokerFixture, fixtureRepo, fleetFacts, git, nodeSite, sha, tempDir } from '../fleet/test/fleet-fixtures.mjs';
import { fetchFleetReleaseAsset, sha256File, transportAssetNames } from '../fleet/fetch.mjs';
import { stageTransport } from '../fleet/transport-assets.mjs';
import { readTar } from '../fleet/tar.mjs';
import { NODE_ENTRY, NODE_ENTRY_LIMIT_BEFORE_G37 } from '../fleet/delivery-assets.mjs';
import { Upgrader } from '../../upgrader/src/upgrader-main.mjs';
import { FakeDoor, FakeLinux, FakeResident, FakeWindows, fakeClock, installGeneration1, testConfig } from '../../upgrader/test/fixtures.mjs';
import { renewalWatch } from '../../src/connection-renewal.mjs';
import { parseVersions, readVersionState, versionNotices } from '../../src/status.mjs';

const repository = 'tdoljyj/cross-memory-system';
const now = Date.parse('2026-11-25T08:00:00Z');
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const exec = promisify(execFile);

test('第 25 代已批准待封存时，companion 不下载或补传接受文件', async t => {
  const { companionSelfPull } = await lanes();
  const root = await tempDir(t, 'fleet-pending-seal');
  await fs.mkdir(path.join(root, 'state'), { recursive: true });
  const at = new Date(now).toISOString();
  const target = { repository, version: 'g000025', archive_sha256: 'a'.repeat(64), request_sha256: 'b'.repeat(64),
    grant_id: randomUUID(), receipt_id: randomUUID(), accepted_at: at, other_sources: [] };
  await fs.writeFile(path.join(root, 'state', 'fleet-target.json'), json({ at, code: null, onDuty: false, fleetTarget: target }));
  const calls = [];
  await companionSelfPull({ root, repository, clock: () => now,
    download: async arg => { calls.push(arg.name); return false; }, upload: async arg => { calls.push(arg.tag); } })();
  assert.deepEqual(calls, []);
});

// 任务 d81efffe：带外重装（bootstrap -From）不产生 Broker 投递证据链，台账到不了 CURRENT；已装包名已达目标版本时写端必须收口。
test('d81efffe：带外重装无投递证据、已装已达目标版本，一次 tick 后台账为 CURRENT', async t => {
  const { residentSelfPull, targetFingerprint } = await lanes();
  const root = await tempDir(t, 'fleet-out-of-band-current');
  for (const parts of [['state'], ['broker', 'requests'], ['broker', 'responses'], ['config']])
    await fs.mkdir(path.join(root, ...parts), { recursive: true });
  const version = 'g000028';
  const target = { repository, version, archive_sha256: 'a'.repeat(64), request_sha256: 'b'.repeat(64),
    acceptance_sha256: 'c'.repeat(64), grant_id: randomUUID(), receipt_id: randomUUID(),
    accepted_at: new Date(now).toISOString(), other_sources: [] };
  await fs.writeFile(path.join(root, 'broker', 'renew-ci.json'),
    json({ at: new Date(now).toISOString(), code: null, onDuty: false, fleetTarget: target }));
  // 带外重装已把目标版本装上（安装回执/已装包标记都写着它），但没有任何投递证据（deliveryRoot 为 null）。
  await fs.writeFile(path.join(root, 'config', 'installed-package.json'),
    json({ installedPackage: { version, packageGeneration: 28 }, packageManifestSha256: 'd'.repeat(64), installReceiptSha256: 'e'.repeat(64) }));
  await fs.writeFile(path.join(root, 'state', 'fleet-pull.json'), json({ targetVersion: version, grantId: target.grant_id,
    phase: 'NEEDS_REINSTALL', code: 'FLEET_NEEDS_REINSTALL', requestId: null,
    targetFingerprint: targetFingerprint(target), reinstall: { repository, archiveSha256: target.archive_sha256,
      requestSha256: target.request_sha256, acceptanceSha256: target.acceptance_sha256 } }));
  const pull = residentSelfPull({ root, repository, clock: () => now, deliveryRoot: null });
  await pull.tick({ queueEmpty: true });
  assert.equal((await read(path.join(root, 'state', 'fleet-pull.json'))).phase, 'CURRENT');
});

test('d81efffe：Broker 观测失配且已装达标，台账不再是 NEEDS_REINSTALL/VERIFYING', async t => {
  const { residentSelfPull, targetFingerprint } = await lanes();
  const root = await tempDir(t, 'fleet-mismatch-current');
  for (const parts of [['state'], ['broker', 'requests'], ['broker', 'responses'], ['config']])
    await fs.mkdir(path.join(root, ...parts), { recursive: true });
  const ledgerVersion = 'g000028';
  const ledgerTarget = { repository, version: ledgerVersion, archive_sha256: 'a'.repeat(64), request_sha256: 'b'.repeat(64),
    acceptance_sha256: 'c'.repeat(64), grant_id: randomUUID(), receipt_id: randomUUID(),
    accepted_at: new Date(now).toISOString(), other_sources: [] };
  // Broker 观测换成了另一个目标：台账的 reinstall 与观测失配。
  const observed = { ...ledgerTarget, version: 'g000029', request_sha256: 'f'.repeat(64), grant_id: randomUUID() };
  await fs.writeFile(path.join(root, 'broker', 'renew-ci.json'),
    json({ at: new Date(now).toISOString(), code: null, onDuty: false, fleetTarget: observed }));
  // 已装已达台账的目标版本（带外重装到位）：失配分支必须收口 CURRENT，而不是原样保留 NEEDS_REINSTALL。
  await fs.writeFile(path.join(root, 'config', 'installed-package.json'),
    json({ installedPackage: { version: ledgerVersion, packageGeneration: 28 }, packageManifestSha256: 'd'.repeat(64), installReceiptSha256: 'e'.repeat(64) }));
  await fs.writeFile(path.join(root, 'state', 'fleet-pull.json'), json({ targetVersion: ledgerVersion, grantId: ledgerTarget.grant_id,
    phase: 'NEEDS_REINSTALL', code: 'FLEET_NEEDS_REINSTALL', requestId: null,
    targetFingerprint: targetFingerprint(ledgerTarget), reinstall: { repository, archiveSha256: ledgerTarget.archive_sha256,
      requestSha256: ledgerTarget.request_sha256, acceptanceSha256: ledgerTarget.acceptance_sha256 } }));
  const pull = residentSelfPull({ root, repository, clock: () => now, deliveryRoot: null });
  await pull.tick({ queueEmpty: true });
  const ledger = await read(path.join(root, 'state', 'fleet-pull.json'));
  assert.equal(ledger.phase, 'CURRENT');
  assert.ok(!['NEEDS_REINSTALL', 'VERIFYING'].includes(ledger.phase));
});

// d81efffe 返修①：有 pending.json 交付指针、current.json 源摘要等于指针且回执已变（构成 VERIFYING）、无 Broker 结果；
// 已装包名已达目标且本机 Linux 实况合格 → 一拍后台账收口 CURRENT。修前（a53d69a14）必红：停在 NEEDS_REINSTALL/VERIFYING。
test('d81efffe：VERIFYING 无 Broker 结果、已装达标且 Linux 实况合格，一拍收口 CURRENT', async t => {
  const { residentSelfPull, targetFingerprint } = await lanes();
  const root = await tempDir(t, 'fleet-verifying-current');
  for (const parts of [['state'], ['broker', 'requests'], ['broker', 'responses'], ['config'],
    ['delivery', 'claims'], ['upgrade', 'mailbox', 'responses']])
    await fs.mkdir(path.join(root, ...parts), { recursive: true });
  const version = 'g000028';
  const sourceSha256 = '1'.repeat(64);
  const target = { repository, version, archive_sha256: 'a'.repeat(64), request_sha256: 'b'.repeat(64),
    acceptance_sha256: 'c'.repeat(64), grant_id: randomUUID(), receipt_id: randomUUID(),
    accepted_at: new Date(now).toISOString(), other_sources: [] };
  await fs.writeFile(path.join(root, 'broker', 'renew-ci.json'),
    json({ at: new Date(now).toISOString(), code: null, onDuty: false, fleetTarget: target }));
  await fs.writeFile(path.join(root, 'delivery', 'pending.json'), json({
    contract: 'clued.independent-ci.fleet-reinstall/1', operationId: randomUUID(), requestSha256: target.request_sha256,
    sourceSha256, nodeId: 'node-1', bindingGeneration: 28, installReceiptSha256: '7'.repeat(64),
    targetFingerprint: targetFingerprint(target), expiresAt: new Date(now + 600_000).toISOString() }));
  // 带外重装已把目标版本装上（标记写着它）；current.json 源摘要等于指针且回执已变 → 构成 VERIFYING，但没有 result.json（无 Broker 结果）。
  await fs.writeFile(path.join(root, 'config', 'installed-package.json'),
    json({ installedPackage: { version, packageGeneration: 28 } }));
  await fs.writeFile(path.join(root, 'upgrade', 'current.json'),
    json({ generation: 28, ciSourceManifestSha256: sourceSha256, installReceiptSha256: '9'.repeat(64), linux: { generation: 28 } }));
  await fs.writeFile(path.join(root, 'upgrade', 'mailbox', 'responses', 'version-facts.json'),
    json({ contract: 'clued.independent-ci.linux-version-facts/1', ciSourceManifestSha256: sourceSha256, generation: 28,
      staged: null, pinsOk: true, liveMatchesCurrent: true, observedAt: new Date(now).toISOString() }));
  await fs.writeFile(path.join(root, 'state', 'fleet-pull.json'), json({ targetVersion: version, grantId: target.grant_id,
    phase: 'NEEDS_REINSTALL', code: 'FLEET_NEEDS_REINSTALL', requestId: null,
    targetFingerprint: targetFingerprint(target), reinstall: { repository, archiveSha256: target.archive_sha256,
      requestSha256: target.request_sha256, acceptanceSha256: target.acceptance_sha256 } }));
  const pull = residentSelfPull({ root, repository, clock: () => now, deliveryRoot: path.join(root, 'delivery') });
  await pull.tick({ queueEmpty: true });
  assert.equal((await read(path.join(root, 'state', 'fleet-pull.json'))).phase, 'CURRENT');
});

// d81efffe 返修②：同一交付指针、已装达标，但 Linux 实况缺失（null）或 staged 非空 → 必须仍停在 VERIFYING，不得收口。
test('d81efffe：VERIFYING 而 Linux 实况缺失或 staged 非空，仍停在 VERIFYING', async t => {
  const { residentSelfPull, targetFingerprint } = await lanes();
  const root = await tempDir(t, 'fleet-verifying-stays');
  for (const parts of [['state'], ['broker', 'requests'], ['broker', 'responses'], ['config'], ['delivery', 'claims'],
    ['upgrade', 'mailbox', 'responses']])
    await fs.mkdir(path.join(root, ...parts), { recursive: true });
  const version = 'g000028';
  const sourceSha256 = '1'.repeat(64);
  const target = { repository, version, archive_sha256: 'a'.repeat(64), request_sha256: 'b'.repeat(64),
    acceptance_sha256: 'c'.repeat(64), grant_id: randomUUID(), receipt_id: randomUUID(),
    accepted_at: new Date(now).toISOString(), other_sources: [] };
  await fs.writeFile(path.join(root, 'broker', 'renew-ci.json'),
    json({ at: new Date(now).toISOString(), code: null, onDuty: false, fleetTarget: target }));
  await fs.writeFile(path.join(root, 'delivery', 'pending.json'), json({
    contract: 'clued.independent-ci.fleet-reinstall/1', operationId: randomUUID(), requestSha256: target.request_sha256,
    sourceSha256, nodeId: 'node-1', bindingGeneration: 28, installReceiptSha256: '7'.repeat(64),
    targetFingerprint: targetFingerprint(target), expiresAt: new Date(now + 600_000).toISOString() }));
  await fs.writeFile(path.join(root, 'config', 'installed-package.json'),
    json({ installedPackage: { version, packageGeneration: 28 } }));
  await fs.writeFile(path.join(root, 'upgrade', 'current.json'),
    json({ generation: 28, ciSourceManifestSha256: sourceSha256, installReceiptSha256: '9'.repeat(64), linux: { generation: 28 } }));
  const linuxFile = path.join(root, 'upgrade', 'mailbox', 'responses', 'version-facts.json');
  const pull = residentSelfPull({ root, repository, clock: () => now, deliveryRoot: path.join(root, 'delivery') });
  await pull.tick({ queueEmpty: true });
  assert.equal((await read(path.join(root, 'state', 'fleet-pull.json'))).reinstall.phase, 'VERIFYING', 'Linux 实况缺失不得收口');
  await fs.writeFile(linuxFile, json({ contract: 'clued.independent-ci.linux-version-facts/1', ciSourceManifestSha256: sourceSha256,
    generation: 28, staged: '2'.repeat(64), pinsOk: true, liveMatchesCurrent: true, observedAt: new Date(now).toISOString() }));
  await pull.tick({ queueEmpty: true });
  assert.equal((await read(path.join(root, 'state', 'fleet-pull.json'))).reinstall.phase, 'VERIFYING', 'staged 非空不得收口');
});

test('自拉重启后用已验上一代走增量，坏运输资产和坏完整 tar 不触发组装', async t => {
  const { companionSelfPull, residentSelfPull, byTarget, names } = await lanes();
  const root = await tempDir(t, 'fleet-transport-lanes');
  await fs.mkdir(path.join(root, 'state'));
  await fs.mkdir(path.join(root, 'broker'));
  const releases = new Map();
  const downloaded = [];
  const server = http.createServer((req, res) => {
    const prefix = `/${repository}/releases/download/`;
    const [tag, name] = req.url.startsWith(prefix) ? req.url.slice(prefix.length).split('/') : [];
    const bytes = releases.get(tag)?.get(name);
    if (!bytes || req.headers.authorization) return res.writeHead(404).end();
    downloaded.push(name);
    res.writeHead(200, { 'content-length': bytes.length }).end(bytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const releaseBase = `http://127.0.0.1:${server.address().port}`;
  const companion = () => companionSelfPull({ root, repository, clock: () => now,
    download: options => fetchFleetReleaseAsset({ ...options, releaseBase, now: () => now }) });

  const makeTarget = async (version, tar, base) => {
    const archive_sha256 = sha(tar);
    const request = { contract: REQUEST_CONTRACT, repository, version, commit: '1'.repeat(40), archive_sha256,
      firstInstallKitSha256: '2'.repeat(64), ciSourceManifestSha256: '3'.repeat(64),
      fleetRefs: { ...fleetFacts(), ownerAuthorizationRef: randomUUID(), publisherQualificationRef: randomUUID(), ownerPackageAcceptanceRef: randomUUID() } };
    const grant = { decision: randomUUID(), receipt: randomUUID(), acceptedAt: new Date(now).toISOString().replace('.000Z', 'Z') };
    const sealed = acceptanceBytes(acceptanceOf(request, grant));
    const requestBytes = json(request);
    const target = { repository, version, archive_sha256, request_sha256: sha(requestBytes), acceptance_sha256: sha(sealed),
      grant_id: grant.decision, receipt_id: grant.receipt, accepted_at: grant.acceptedAt, other_sources: [] };
    const files = names(target);
    const assets = new Map([[files.tar, tar], [files.request, requestBytes], [files.acceptance, sealed],
      ['SHA256SUMS', Buffer.from(`${archive_sha256}  ${files.tar}\n`)]]);
    if (base) {
      const stage = await tempDir(t, 'fleet-transport-assets');
      const previous = { version: base.target.version, sha256: base.target.archive_sha256, bytes: base.tar };
      for (const { name, file } of await stageTransport({ repository, version, archiveSha256: archive_sha256, archive: tar, stage, previous }))
        assets.set(name, await fs.readFile(file));
    }
    releases.set(files.tag, assets);
    return { target, files, tar, assets, dir: byTarget(root, target) };
  };
  const observe = async ({ target }) => {
    const probe = json({ at: new Date(now).toISOString(), onDuty: false, code: null, fleetTarget: target });
    await fs.writeFile(path.join(root, 'state', 'fleet-target.json'), probe);
    await fs.writeFile(path.join(root, 'broker', 'renew-ci.json'), probe);
  };
  const old = await makeTarget('g000024', Buffer.alloc(512_000, 4));
  const next = await makeTarget('g000025', Buffer.concat([old.tar, Buffer.from('second package')]), old);
  await observe(old);
  await companion()();
  assert.equal(await sha256File(path.join(old.dir, old.files.tar)), old.target.archive_sha256);
  // An old companion already put the tar in its request-SHA directory.
  const pointer = path.join(path.dirname(old.dir), 'transport-base.json');
  await fs.rm(pointer);
  await observe(next);
  await companion()();
  assert.equal((await read(path.join(next.dir, 'ready.json'))).grantId, next.target.grant_id);
  assert.equal((await read(pointer)).request_sha256, next.target.request_sha256);
  assert.equal(await sha256File(path.join(next.dir, next.files.tar)), next.target.archive_sha256);
  assert.ok(downloaded.includes(transportAssetNames(next.target.version, 'delta').payload));
  assert.ok(!downloaded.includes(next.files.tar));

  const bad = await makeTarget('g000026', Buffer.concat([next.tar, Buffer.from('third package')]), next);
  for (const name of [bad.files.tar, ...['delta', 'gzip'].map(kind => transportAssetNames(bad.target.version, kind).payload)]) {
    bad.assets.set(name, Buffer.from('corrupted'));
  }
  await observe(bad);
  await companion()();
  assert.ok(downloaded.includes(bad.files.tar));
  assert.equal((await read(path.join(bad.dir, 'download.json'))).code, 'FLEET_ARCHIVE_SHA_MISMATCH');
  await assert.rejects(fs.access(path.join(bad.dir, 'ready.json')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(bad.dir, bad.files.tar)), { code: 'ENOENT' });
  const requests = [];
  const resident = residentSelfPull({ root, repository, clock: () => now, submit: (...args) => requests.push(args) });
  await resident.tick({ queueEmpty: true });
  assert.deepEqual(requests, []);
  assert.equal((await read(path.join(root, 'state', 'fleet-pull.json'))).phase, 'DOWNLOADING');
});

async function release(t, fleet, repo, commit, version) {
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

function sealReinstallAssets(release, { sumsPad = 0 } = {}) {
  const { tag, assets, target, request } = release;
  const archive = readTar(assets.get(`${tag}.tar`));
  const entries = ['bootstrap.ps1', 'prereq-manifest.json'].map(suffix => [
    `${tag}.${suffix}`,
    archive.find(e => e.path === `tree/work/independent-ci-resident-v1/rollout/fleet/${suffix}`).data,
  ]);
  const image = '11'.repeat(32);
  const imageName = `role-image-${image}.tar.gz`;
  const kitName = `${tag}.first-install-kit.json`;
  const fixtureKit = json({ contract: 'clued.independent-ci.fleet-node-first-install-kit/1',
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
  const requestBytes = json(request);
  assets.set(`${tag}.acceptance-request.json`, requestBytes);
  target.request_sha256 = sha(requestBytes);
  return uploadAcceptance(release);
}

// Grows SHA256SUMS past `size` bytes with lines that name no asset.
function padSums(bytes, size) {
  const lines = [bytes];
  for (let i = 0, total = bytes.length; total <= size && size > 0; i++) {
    const line = Buffer.from(`${'0'.repeat(64)}  pad-${i}
`);
    lines.push(line);
    total += line.length;
  }
  return Buffer.concat(lines);
}

// Import the lanes when present so the same test on the original resident verifies the observed generation.
const lanes = () => import('../../src/fleet-self-pull.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/src/fleet-self-pull.mjs')) return {};
  throw error;
});

test('T1：Broker 解析层拒绝旧式自拉请求形状', { skip: process.platform !== 'win32' }, async t => {
  const broker = await brokerFixture(t);
  const legacy = { kind: 'fleet-pull', grantId: randomUUID(), requestSha256: '1'.repeat(64),
    sourceSha256: '2'.repeat(64), packageManifestSha256: '3'.repeat(64), fromGeneration: 1,
    packageDirectory: 'unused-fixture-directory' };
  const { stdout } = await exec(broker, ['--fleet-request-shape-fixture', JSON.stringify(legacy)], { windowsHide: true });
  assert.equal(stdout.trim(), 'FLEET_BROKER_REQUEST_REFUSED');
  t.diagnostic(stdout.trim());
});

test('组装入口接受带 UTF-8 BOM 的 Broker 握手，拒绝其他内容', async () => {
  const script = path.join(RES, 'src', 'fleet-assemble-main.mjs');
  for (const [input, expected] of [
    ['assemble\n', '{"code":"FLEET_BROKER_PATH_REFUSED"}'],
    ['\uFEFFassemble\n', '{"code":"FLEET_BROKER_PATH_REFUSED"}'],
    ['\uFEFFassemble\r\n', ''],
  ]) {
    // Relative paths make an accepted handshake reach the path guard without touching the filesystem.
    const child = exec(process.execPath, [script, '--root', 'fixture-root', '--run', 'fixture-run'], { windowsHide: true });
    child.child.stdin.end(input);
    assert.equal((await child).stdout.trim(), expected, JSON.stringify(input));
  }
});

async function fixtureLanes({ node, release, broker, onDuty = false, peers = [], failVerify = false,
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
  const windows = new FakeWindows(root, resident, { failVerify: generation => failVerify && generation > 1 });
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

test('场景 1：登记目标后，无人发命令，待命节点升到目标 Source，代次加一', { skip: process.platform !== 'win32' }, async t => {
  const fleet = fleetFacts();
  const { repo, commit } = await fixtureRepo(t);
  const node = await nodeSite(t, 'a', fleet, { now });
  const targetRelease = await release(t, fleet, repo, commit, '2026.11.25-d2');
  const current = path.join(node.root, 'upgrade', 'current.json');
  const before = await read(current);
  assert.equal(before.generation, 1);
  assert.notEqual(before.ciSourceManifestSha256, targetRelease.request.ciSourceManifestSha256);

  // The service ticks with an empty queue. The fake gate advertises a target after the service starts.
  let ticks = 0;
  const broker = await brokerFixture(t);
  const automatic = (await lanes()).residentSelfPull ? await fixtureLanes({ node, release: targetRelease, broker }) : null;
  await applyFixtureAcl(t, node.root);
  await serviceLoop({
    exec: { tick: async () => { ticks += 1; return { state: 'IDLE' }; } }, lock: { touch: async () => {} },
    stopRequested: async () => ticks >= 8 || automatic?.up.recent.some(row => row.outcome === 'SUCCEEDED'),
    acknowledgeStop: async () => {}, onLoopException: error => { throw error; },
    betweenBatches: async () => {}, selfPull: automatic?.resident,
    sleep: async () => { if (ticks === 1) await automatic?.probe(); await automatic?.tick(); },
  });
  const after = await read(current);
  assert.deepEqual([after.generation, after.ciSourceManifestSha256, after.linux.ciSourceManifestSha256],
    [before.generation + 1, targetRelease.request.ciSourceManifestSha256, targetRelease.request.ciSourceManifestSha256],
    '目标获批后，节点应自动切换两侧 Source 并增加代次');
  assert.equal(automatic.posted.length, 1);
  assert.deepEqual(automatic.uploaded, [json(acceptanceOf(targetRelease.request,
    { decision: targetRelease.target.grant_id, receipt: targetRelease.target.receipt_id, acceptedAt: '2026-11-01T00:00:00Z' }))]);
  // current.json 不带包名（fixtures.mjs:98-101 只有 generation 与各 sha），所以诊断只写代号，不写“第 N 代”。
  t.diagnostic(`generation ${before.generation} → ${after.generation}，两侧 Source ${after.ciSourceManifestSha256}，请求 ${automatic.posted.length} 条`);
  const processed = path.join(node.root, 'upgrade', 'inbox-archive', 'processed');
  const [requestFile] = await fs.readdir(processed);
  const { packageDirectory } = await read(path.join(processed, requestFile));
  const { stdout } = await exec(broker, ['--fleet-package-acl-fixture', node.root, packageDirectory, residentSid, companionSid],
    { windowsHide: true });
  t.diagnostic(`T2：${stdout.trim()}`);
  const archive = readTar(await fs.readFile(targetRelease.tar));
  const brokerEntry = archive.find(entry => entry.path === 'tree/work/independent-ci-resident-v1/windows/SwapBroker.cs');
  const staged = path.join(node.root, 'upgrade', 'staged', after.packageManifestSha256);
  const manifest = await read(path.join(staged, 'package-manifest.json'));
  const brokerSlot = manifest.files.find(file => file.target === 'bin\\SwapBroker.cs');
  const stagedBroker = path.join(staged, brokerSlot.path);
  assert.equal(sha(await fs.readFile(stagedBroker)), sha(brokerEntry.data));
  t.diagnostic('T3：升级暂存包的 Broker 源码哈希与已接受 tar 一致。');

  const duplicate = randomUUID();
  const runParent = path.join(node.root, 'broker', 'fleet-pull');
  const runs = await fs.readdir(runParent);
  await fs.writeFile(path.join(node.root, 'broker', 'requests', duplicate + '.json'),
    json({ kind: 'fleet-pull', grantId: targetRelease.target.grant_id }));
  const repeated = JSON.parse((await exec(broker, ['--fleet-pull-fixture', node.root, duplicate, node.profile.nodeName,
    process.execPath, new Date(now).toISOString()], { windowsHide: true })).stdout);
  assert.equal(repeated.delivered, true);
  assert.equal(repeated.code, 'FLEET_TARGET_ALREADY_REQUESTED');
  assert.deepEqual(await fs.readdir(runParent), runs, '已投递的目标不能再次创建组装目录');
  assert.deepEqual(await fs.readdir(path.join(node.root, 'upgrade', 'inbox')), []);
});

const source = release => release.request.ciSourceManifestSha256;
const accepted = release => acceptanceOf(release.request,
  { decision: release.target.grant_id, receipt: release.target.receipt_id, acceptedAt: '2026-11-01T00:00:00Z' });
const current = node => read(path.join(node.root, 'upgrade', 'current.json'));

function uploadAcceptance(release) {
  const bytes = acceptanceBytes(accepted(release));
  release.assets.set(`${release.tag}.acceptance.json`, bytes);
  return { ...release.target, acceptance_sha256: sha(bytes) };
}

test('正式第 27 代从封存经自拉到位，逐次复核目标、同伴和队列', { skip: process.platform !== 'win32' }, async t => {
  const fleet = fleetFacts();
  const { repo, commit } = await fixtureRepo(t);
  const candidate = await release(t, fleet, repo, commit, 'g000027');
  const standbyNode = await nodeSite(t, 'j', fleet, { now });
  const dutyNode = await nodeSite(t, 'k', fleet, { now });
  const broker = await brokerFixture(t);
  let time = now;
  const standby = await fixtureLanes({ node: standbyNode, release: candidate, broker, clockNow: () => time });
  const duty = await fixtureLanes({ node: dutyNode, release: candidate, broker, onDuty: true, peers: [null], clockNow: () => time });
  const pending = { ...candidate.target };
  const sealed = uploadAcceptance(candidate);

  await standby.probe(pending);
  await duty.probe({ status: 'pending_seal' });
  await drive(standby, 2);
  await drive(duty, 2);
  assert.deepEqual(standby.submitted, []);
  assert.deepEqual(duty.submitted, []);

  await standby.probe(sealed);
  await duty.probe(sealed);
  // The first signed probe is sealed. The Broker's after-assembly probe reports a different seal.
  await standby.probe({ ...sealed, acceptance_sha256: 'f'.repeat(64) }, { recheck: true });
  await drive(standby, 3);
  assert.equal(standby.answers[0]?.code, 'FLEET_TARGET_CHANGED');
  assert.equal(standby.answers[0]?.delivered, false);
  assert.deepEqual(standby.posted, []);
  assert.deepEqual(await fs.readdir(path.join(standbyNode.root, 'upgrade', 'inbox')), []);

  await drive(duty, 3);
  assert.equal((await duty.state()).phase, 'WAITING_FOR_PEERS');
  assert.deepEqual(duty.submitted, []);
  await duty.probe(sealed, { otherSources: [standbyNode.pkg.ciSource] });
  await drive(duty, 2);
  assert.equal((await duty.state()).phase, 'WAITING_FOR_PEERS');
  assert.deepEqual(duty.submitted, []);

  time += 61_000;
  await standby.probe(sealed);
  await standby.probe(sealed, { recheck: true });
  await drive(standby, 12);
  const ready = await current(standbyNode);
  assert.equal(ready.ciSourceManifestSha256, source(candidate));
  assert.equal(ready.linux.ciSourceManifestSha256, source(candidate));
  assert.equal(standby.posted.length, 1);
  assert.equal((await standby.state()).reinstall, undefined);

  await duty.probe(sealed, { otherSources: [ready.ciSourceManifestSha256] });
  let ticks = 0;
  await serviceLoop({
    exec: { tick: async () => { ticks += 1; return { state: 'IDLE' }; } }, lock: { touch: async () => {} },
    stopRequested: async () => ticks >= 12 || (await duty.state()).phase === 'CURRENT',
    acknowledgeStop: async () => {}, onLoopException: error => { throw error; },
    betweenBatches: async () => {}, selfPull: duty.resident,
    upgradeIdle: async () => ({ queueEmpty: ticks > 3 }),
    sleep: async () => {
      await duty.tick();
      if (ticks <= 3) assert.deepEqual(duty.submitted, [], '当班队列未空时不能投递');
    },
  });
  assert.equal(duty.posted.length, 1);
  assert.equal((await duty.state()).phase, 'CURRENT');
  assert.equal((await duty.state()).reinstall, undefined);
  const upgraded = await current(dutyNode);
  assert.equal(upgraded.ciSourceManifestSha256, source(candidate));
  assert.equal(upgraded.linux.ciSourceManifestSha256, source(candidate));
  assert.deepEqual([...standby.uploaded, ...duty.uploaded], []);
});
const residentSid = 'S-1-5-80-1873410639-838332518-375536672-3951882173-2447812046'; // fixture principal with the Windows service SID shape
const companionSid = 'S-1-5-21-1-2-3-2001';

async function applyFixtureAcl(t, root) {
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

async function checkFixtureAcl(t, broker) {
  const root = await tempDir(t, 'd2acl-check');
  await applyFixtureAcl(t, root);
  const answer = await exec(broker, ['--fleet-acl-fixture', root, residentSid, companionSid], { windowsHide: true });
  assert.match(answer.stdout, /D2 ACL: 5 AuthzAccessCheck cases/);
  t.diagnostic('Windows AuthzAccessCheck 验证夹具 DACL，companion 无权写 broker 或升级 inbox。');
}

async function drive(lane, ticks = 5) {
  for (let i = 0; i < ticks; i++) { lane.resident.tick({ queueEmpty: true }); await lane.tick(); }
}

async function refreshLinuxFacts(node) {
  const live = await current(node);
  const dir = path.join(node.root, 'upgrade', 'mailbox', 'responses');
  const facts = await read(path.join(dir, 'version-facts.json'));
  const roles = await read(path.join(dir, 'roles-public.json'));
  const at = new Date(now).toISOString();
  await fs.writeFile(path.join(dir, 'version-facts.json'), json({ ...facts, ...live.linux, observedAt: at }));
  await fs.writeFile(path.join(dir, 'roles-public.json'), json({ ...roles, generation: live.linux.generation, factsObservedAt: at, observedAt: at }));
}

// The installer assembles its actual package. The privileged launcher and its Linux operations
// are replaced by filesystem fixture ports, just as SCM and Linux are for the in-place upgrader.
async function reinstallFixture(node, target) {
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
  await installGeneration1(reinstalled, { manifest, files, sha: plan.packageManifestSha256, residentSha: manifest.residentManifestSha256,
    ciSource: manifest.ciSourceManifestSha256, policySha: sha(files.get('config/policy.json')), linuxSha: manifest.linux.manifestSha256 },
  { at: now, upgraderManifest: manifest.upgrader.manifestSha256, nodeProfile: manifest.nodeProfileSha256, nodeIdentity: manifest.nodeIdentitySha256 });
  const installed = await current({ root: reinstalled });
  assert.deepEqual([installed.ciSourceManifestSha256, installed.linux.ciSourceManifestSha256], [source(target), source(target)]);
}

test('节点自拉场景 2–6 与旧内容回切', { skip: process.platform !== 'win32' }, async t => {
  const fleet = fleetFacts();
  const { repo, commit } = await fixtureRepo(t);
  const broker = await brokerFixture(t);
  const olderContent = await release(t, fleet, repo, commit, '2026.11.25-aaa');
  const content = path.join(repo, 'work', 'independent-ci-resident-v1', 'src', 'fleet-self-pull.mjs');
  await fs.appendFile(content, '\n// Alternate fixture commit.\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'advance fixture content');
  const newerCommit = git(repo, 'rev-parse', 'HEAD').toString().trim();
  const target = await release(t, fleet, repo, newerCommit, '2026.11.25-zzz');
  olderContent.target.accepted_at = '2026-11-02T00:00:00.000Z';

  await t.test('当班队列在组装期间转忙，升级 inbox 和投递标记保持为空', async t => {
    const node = await nodeSite(t, 'l', fleet, { now });
    const childScript = path.join(await tempDir(t, 'fleet-queue-race'), 'assemble.mjs');
    const started = path.join(path.dirname(childScript), 'started');
    const proceed = path.join(path.dirname(childScript), 'proceed');
    const guard = pathToFileURL(path.join(CHECKOUT, 'scripts', 'ci', 'test-clock-guard.mjs')).href;
    await fs.writeFile(childScript, `import fs from 'node:fs/promises';
      import path from 'node:path';
      import { createHash } from 'node:crypto';
      import { until } from ${JSON.stringify(guard)};
      for await (const chunk of process.stdin) {}
      await fs.writeFile(${JSON.stringify(started)}, '');
      await until(() => fs.stat(${JSON.stringify(proceed)}).catch(() => null), '夹具允许完成组装');
      const packageDir = path.join(process.argv.at(-1), 'package');
      await fs.mkdir(packageDir);
      await fs.writeFile(path.join(packageDir, 'package-manifest.json'), '{}');
      console.log(JSON.stringify({ status: 'FLEET_NODE_UPGRADE_PREPARED_NOT_REQUESTED', packageDir,
        fromGeneration: 1, packageManifestSha256: createHash('sha256').update('{}').digest('hex') }));
    `);
    const lane = await fixtureLanes({ node, release: target, broker, onDuty: true, peers: [source(target)],
      runBroker: async args => {
        const running = exec(broker, [...args, childScript], { windowsHide: true });
        await until(() => fs.stat(started).catch(() => null), 'Broker 组装已开始');
        lane.resident.tick({ queueEmpty: false });
        await fs.writeFile(proceed, '');
        return running;
      } });
    await lane.probe();
    lane.resident.tick({ queueEmpty: true }); await lane.tick();
    lane.resident.tick({ queueEmpty: true }); await lane.tick();
    assert.equal(lane.submitted.length, 1);
    assert.equal(lane.answers[0].delivered, false);
    assert.equal(lane.answers[0].code, 'FLEET_WAITING_FOR_IDLE');
    assert.deepEqual(await fs.readdir(path.join(node.root, 'upgrade', 'inbox')), []);
    assert.equal((await fs.readdir(path.join(node.root, 'broker', 'responses'))).includes(`fleet-${target.target.grant_id}.taken`), false);
  });

  await t.test('无需投递的结果也复核目标与本机安装身份', async t => {
    for (const [status, expected] of [
      ['FLEET_NODE_ALREADY_AT_THIS_PACKAGE', 'FLEET_TARGET_CHANGED'],
      ['FLEET_NODE_UPGRADE_NEEDS_REINSTALL', 'FLEET_GENERATION_CHANGED'],
    ]) {
      await t.test(status, async t => {
        const node = await nodeSite(t, 'm', fleet, { now });
        const childScript = path.join(await tempDir(t, 'fleet-final-check'), 'assemble.mjs');
        const currentFile = path.join(node.root, 'upgrade', 'current.json');
        await fs.writeFile(childScript, `import fs from 'node:fs/promises';
          for await (const chunk of process.stdin) {}
          ${expected === 'FLEET_GENERATION_CHANGED' ? `const file = ${JSON.stringify(currentFile)};
            const current = JSON.parse(await fs.readFile(file, 'utf8'));
            await fs.writeFile(file, JSON.stringify({ ...current, generation: current.generation + 1 }));` : ''}
          console.log(JSON.stringify({ status: ${JSON.stringify(status)} }));
        `);
        const lane = await fixtureLanes({ node, release: target, broker,
          runBroker: args => exec(broker, [...args, childScript], { windowsHide: true }) });
        await lane.probe();
        if (expected === 'FLEET_TARGET_CHANGED') await lane.probe(null, { recheck: true });
        await drive(lane, 3);
        assert.equal(lane.answers[0].code, expected);
        assert.equal(lane.answers[0].delivered, false);
        assert.equal((await lane.state()).phase, 'PREPARE_FAILED');
      });
    }
  });

  await t.test('T4：组装期间 Broker 中断，重启答未投递，常驻换编号且只投递一次', async t => {
    const node = await nodeSite(t, 'i', fleet, { now });
    const childScript = path.join(await tempDir(t, 'd2interrupted'), 'pause.mjs');
    await fs.writeFile(childScript, `import fs from 'node:fs';
      import path from 'node:path';
      for await (const chunk of process.stdin) {}
      fs.writeFileSync(path.join(process.argv.at(-1), 'fixture-started'), '');
      setInterval(() => {}, 1000);
    `);
    const runParent = path.join(node.root, 'broker', 'fleet-pull');
    let time = now;
    let interruptedRun;
    const lane = await fixtureLanes({ node, release: target, broker, clockNow: () => time, runBroker: async args => {
      if (!interruptedRun) {
        const running = exec(broker, [...args, childScript], { windowsHide: true });
        let exited = false;
        const outcome = running.catch(error => error);
        outcome.then(() => { exited = true; });
        try {
          interruptedRun = await until(async () => {
            assert.equal(exited, false, 'Broker 须保持运行至测试触发中断');
            const runs = await fs.readdir(runParent).catch(() => []);
            for (const run of runs) {
              if (await fs.stat(path.join(runParent, run, 'fixture-started')).then(() => true, () => false)) return run;
            }
            return null;
          }, '组装子进程写入夹具标记');
        } finally { running.child.kill(); }
        assert.ok((await outcome) instanceof Error);
      }
      return exec(broker, args, { windowsHide: true });
    } });
    await lane.probe();
    await drive(lane, 3);
    assert.equal(lane.answers[0].delivered, false);
    assert.equal(lane.answers[0].code, 'BROKER_REQUEST_INTERRUPTED_NOT_REPEATED');
    assert.equal((await lane.state()).phase, 'PREPARE_FAILED');
    assert.deepEqual(await fs.readdir(path.join(node.root, 'upgrade', 'inbox')), []);
    time += 61_000;
    await lane.probe();
    await drive(lane, 6);
    assert.ok(lane.answers[1]?.delivered, JSON.stringify(lane.answers));
    assert.equal(lane.submitted.length, 2);
    assert.notEqual(lane.submitted[0], lane.submitted[1]);
    assert.equal(lane.posted.length, 1);
    assert.equal((await fs.readdir(path.join(node.root, 'upgrade', 'inbox-archive', 'processed'))).length, 1);
    assert.equal((await fs.readdir(runParent)).includes(interruptedRun), false);
    t.diagnostic('Broker 重启答 delivered:false，常驻以新编号重投，升级服务只处理一个请求。');
  });

  await t.test('场景 2：Release 文件不授予升级权，坏哈希在运行包内代码之前被拒', async t => {
    await checkFixtureAcl(t, broker);
    const node = await nodeSite(t, 'b', fleet, { now });
    const lane = await fixtureLanes({ node, release: target, broker });
    target.assets.set(`${target.tag}.acceptance.json`, json(accepted(target)));
    await lane.probe(null);
    await drive(lane, 2);
    assert.equal(lane.posted.length, 0);
    await lane.probe();
    lane.resident.tick({ queueEmpty: true });
    await lane.tick(); // Valid bytes and a ready marker from the companion.
    assert.equal(lane.uploaded.length, 0, 'Release 已有接受文件时不上传');
    const tar = path.join(node.root, 'bundles', 'fleet-pull', target.target.request_sha256, `${target.tag}.tar`);
    await fs.appendFile(tar, Buffer.alloc(512)); // A valid ustar with a different digest.
    lane.resident.tick({ queueEmpty: true });
    await lane.tick({ downloadAssets: false });
    await drive(lane, 1);
    assert.equal(lane.answers[0].status, null, '哈希不符的包未进入组装入口');
    assert.equal((await lane.state()).code, 'FLEET_ARCHIVE_SHA_MISMATCH');
    assert.equal(lane.posted.length, 0);
    assert.deepEqual(await fs.readdir(path.join(node.root, 'upgrade', 'inbox')), []);
    t.diagnostic('哈希不符，包内代码运行 0 次，升级 inbox 为空。');
  });

  await t.test('场景 3：当班等到待命报告目标 Source 才投递，旧内容用新版本号', async t => {
    const a = await nodeSite(t, 'c', fleet, { now });
    const b = await nodeSite(t, 'd', fleet, { now });
    const active = await fixtureLanes({ node: a, release: target, broker, onDuty: true, peers: [b.pkg.ciSource] });
    const standby = await fixtureLanes({ node: b, release: target, broker });
    await active.probe(); await standby.probe();
    await drive(active, 3);
    assert.equal((await active.state()).phase, 'WAITING_FOR_PEERS');
    assert.equal(active.posted.length, 0);
    await drive(standby, 12);
    assert.equal((await current(b)).ciSourceManifestSha256, source(target));
    assert.ok(standby.up.recent.some(row => row.outcome === 'SUCCEEDED'), JSON.stringify(standby.up.recent));
    assert.equal(active.posted.length, 0, '待命已升级，但还有待服务端报告');
    await active.probe(target.target, { active: true, otherSources: [(await current(b)).ciSourceManifestSha256] });
    await drive(active);
    assert.equal(active.posted.length, 1);
    assert.equal((await current(a)).ciSourceManifestSha256, source(target));
    // The later approval has a lexicographically smaller but previously unused version.
    assert.ok(olderContent.target.version < target.target.version);
    assert.notEqual(source(olderContent), source(target));
    let failedUploads = 0;
    const back = await fixtureLanes({ node: b, release: olderContent, broker,
      upload: async () => { failedUploads++; throw new Error('fixture Release upload refused'); } });
    await refreshLinuxFacts(b);
    await back.probe(); await drive(back, 12);
    assert.equal(back.posted.length, 1, JSON.stringify({ state: await back.state(), answers: back.answers,
      upgrade: await read(path.join(b.root, 'upgrade', 'status.json')) }).slice(0, 2000));
    assert.equal(failedUploads, 1);
    assert.deepEqual([(await current(b)).generation, (await current(b)).ciSourceManifestSha256], [3, source(olderContent)]);
  });

  await t.test('场景 4：核验失败回滚并保持暂停，当班继续，重启也不重投', async t => {
    const a = await nodeSite(t, 'e', fleet, { now });
    const b = await nodeSite(t, 'f', fleet, { now });
    const active = await fixtureLanes({ node: a, release: target, broker, onDuty: true, peers: [b.pkg.ciSource] });
    const standby = await fixtureLanes({ node: b, release: target, broker, failVerify: true });
    await active.probe(); await standby.probe();
    await drive(standby, 8); await drive(active);
    assert.equal((await current(b)).ciSourceManifestSha256, b.pkg.ciSource);
    assert.equal((await current(b)).linux.ciSourceManifestSha256, b.pkg.ciSource);
    assert.equal((await standby.fakeResident.status()).executorState, 'PAUSED');
    assert.equal((await active.fakeResident.status()).executorState, 'IDLE');
    assert.equal(active.posted.length, 0);
    const status = await read(path.join(b.root, 'upgrade', 'status.json'));
    const notices = versionNotices({}, status).filter(n => n.kind === 'upgrade-rolled-back');
    assert.equal(notices.length, 1);
    const restart = await fixtureLanes({ node: b, release: target, broker });
    await restart.probe(); await drive(restart, 2);
    assert.equal((await fs.readdir(path.join(b.root, 'upgrade', 'inbox-archive', 'processed'))).length, 1);
    assert.equal(restart.posted.length, 0);
  });

  await t.test('场景 5：冻结通道变化只报一次需重装，现有重装入口准备同一 Source', async t => {
    const node = await nodeSite(t, 'g', fleet, { now });
    await fs.appendFile(path.join(repo, 'work', 'independent-ci-resident-v1', 'upgrader', 'src', 'codes.mjs'), '\n// Frozen channel fixture.\n');
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'change fixture frozen channel');
    const frozen = await release(t, fleet, repo, git(repo, 'rev-parse', 'HEAD').toString().trim(), 'g000028');
    const sealed = uploadAcceptance(frozen);
    let time = now;
    const lane = await fixtureLanes({ node, release: frozen, broker, clockNow: () => time });
    await lane.probe(sealed); await drive(lane);
    const first = await lane.state();
    assert.equal(first.phase, 'NEEDS_REINSTALL');
    assert.equal(first.code, 'UPGRADE_CHANNEL_CHANGE_NEEDS_REINSTALL');
    const windows = { residentManifestSha256: node.pkg.residentSha, ciSourceManifestSha256: node.pkg.ciSource };
    assert.deepEqual(parseVersions({ windows, fleetPull: first }).fleetPull.reinstall, {
      repository, bootstrapAsset: `${frozen.tag}.bootstrap.ps1`, archiveSha256: sealed.archive_sha256,
      requestSha256: sealed.request_sha256, acceptanceSha256: sealed.acceptance_sha256,
    });
    assert.equal(parseVersions({ windows, fleetPull: { ...first, phase: 'REFUSED' } }).fleetPull.reinstall, undefined);
    assert.equal(lane.submitted.length, 1);
    time += 61_000; // The installed self-pull would already retry a PREPARE_FAILED answer.
    await lane.probe(sealed); await drive(lane, 2);
    assert.deepEqual(await lane.state(), first);
    assert.equal(lane.submitted.length, 1);
    assert.equal(versionNotices({ fleetPull: first }).filter(n => n.kind === 'fleet-pull-refused').length, 1);
    assert.equal(lane.posted.length, 0);
    await lane.probe({ status: 'pending_seal' });
    const versionState = () => readVersionState({ root: node.root, policy: { repo: repository, ...windows }, clock: () => time });
    const beforeTick = (await versionState()).view.fleetPull;
    assert.equal(beforeTick.reinstall, undefined);
    assert.equal(beforeTick.code, first.code);
    assert.deepEqual(lane.answers[0].targetFingerprint, sealed);
    await drive(lane, 2);
    assert.equal((await lane.state()).reinstall, undefined);
    assert.equal((await lane.state()).code, first.code);
    await reinstallFixture(node, frozen);
  });

  await t.test('场景 6：无目标、下载无包、组装子进程失败均不阻断批次和续期', async t => {
    const node = await nodeSite(t, 'h', fleet, { now });
    let time = now;
    const childScript = path.join(await tempDir(t, 'd2failed'), 'failed.mjs');
    await fs.writeFile(childScript, 'for await (const chunk of process.stdin) {}\nprocess.exit(17);\n');
    const lane = await fixtureLanes({ node, release: olderContent, broker, clockNow: () => time,
      runBroker: args => exec(broker, [...args, childScript], { windowsHide: true }) });
    const saved = new Map(olderContent.assets);
    let batches = 0, renewals = 0;
    const renew = renewalWatch({ root: node.root, profile: node.profile, source: node.pkg.ciSource, clock: () => now, uptime: () => 0,
      mode: () => 'STANDBY', drained: async () => true, observe: async () => { renewals++; return null; } });
    try {
      await lane.probe(null);
      await serviceLoop({ exec: { tick: async () => ({ state: ++batches % 2 ? 'RUNNING' : 'IDLE' }) }, lock: { touch: async () => {} },
        stopRequested: async () => batches === 8, acknowledgeStop: async () => {}, onLoopException: error => { throw error; },
        betweenBatches: async () => {}, selfPull: lane.resident,
        sleep: async () => {
          await renew(); await lane.tick();
          // 先等两条通道完成，再为下一拍修改探针或 Release。
          if (batches === 1) {
            assert.equal(await read(path.join(node.root, 'state', 'fleet-target.json')), null);
            olderContent.assets.clear();
            await lane.probe();
          }
          if (batches === 4) {
            // 第 2 拍尝试下载，第 4 拍才是常驻可报告下载失败的下一次空闲拍。
            assert.equal((await lane.state()).code, 'FLEET_REQUEST_MISSING');
            for (const [name, bytes] of saved) olderContent.assets.set(name, bytes);
            time += 60_000;
            await lane.probe();
          }
        } });
      assert.equal(batches, 8);
      assert.equal(renewals, 8);
      assert.equal(lane.answers[0].code, 'FLEET_UPGRADE_CHILD_FAILED');
      assert.equal((await lane.state()).code, 'FLEET_UPGRADE_CHILD_FAILED');
      assert.equal(lane.posted.length, 0);
    } finally { for (const [name, bytes] of saved) olderContent.assets.set(name, bytes); }
  });
});

test('封存轮换时旧当班等待、后备不投递，Broker 得到服务端摘牌回执后只升一次', { skip: process.platform !== 'win32' }, async t => {
  const fleet = fleetFacts();
  const { repo, commit } = await fixtureRepo(t);
  const release27 = await release(t, fleet, repo, commit, 'g000027');
  const target = uploadAcceptance(release27);
  const node = await nodeSite(t, 'q', fleet, { now });
  const broker = await brokerFixture(t);
  const lane = await fixtureLanes({ node, release: release27, broker });
  const sealed = maintenance => ({ ...target, holder_package: { classification:'previous', maintenance },
    has_other_healthy:true, install_ready:maintenance === 'delisted', operation_id:randomUUID() });
  await lane.probe(sealed('available'),{active:true,otherSources:[null]});
  await drive(lane,3);
  assert.equal((await lane.state()).phase,'WAITING_FOR_HANDOVER');
  await lane.probe(sealed('reserve'));
  await drive(lane,2);
  assert.equal((await lane.state()).phase,'RESERVE');
  assert.equal(lane.submitted.length,0);
  const receipt = sealed('delisted');
  await fs.writeFile(path.join(node.root,'broker','delist.fixture.json'),json(receipt));
  await lane.probe(receipt);
  await drive(lane,8);
  assert.equal(lane.posted.length,1,JSON.stringify(lane.answers));
  assert.equal((await current(node)).generation,2);
});

test('冻结通道不变，supervisor 必须换代时自动补齐封存重装资产', { skip: process.platform !== 'win32' }, async t => {
  const fleet = fleetFacts();
  const { repo, commit } = await fixtureRepo(t);
  const broker = await brokerFixture(t);
  const candidate = await release(t, fleet, repo, commit, 'g000028');
  const target = sealReinstallAssets(candidate);
  async function start(letter, { taskEnabled = true, entryInstalled = true, loadLanes = lanes } = {}) {
    const node = await nodeSite(t, letter, fleet, { now });
    const file = path.join(node.root, 'install', 'install-receipt.json');
    const receipt = await read(file);
    receipt.companionSupervisorSourceSha256 = '1'.repeat(64);
    if (entryInstalled) receipt.fleetReinstallEntrySha256 = sha(Buffer.from('# fixture'));
    const bytes = json(receipt);
    await fs.writeFile(file, bytes);
    const currentFile = path.join(node.root, 'upgrade', 'current.json');
    await fs.writeFile(currentFile, json({ ...await read(currentFile), installReceiptSha256: sha(bytes) }));
    const deliveryRoot = path.join(node.root, 'fleet-delivery');
    if (entryInstalled) {
      await fs.mkdir(deliveryRoot);
      await fs.writeFile(path.join(deliveryRoot, 'interactive.ps1'), '# fixture');
      if (taskEnabled !== null) await fs.writeFile(path.join(deliveryRoot, 'task.fixture.json'), json({ enabled: taskEnabled }));
    }
    await fs.writeFile(path.join(node.root, 'install', 'companion-account.json'), json({
      contract: 'clued.independent-ci.companion-account/1',
      companionSid: 'S-1-5-21-1-2-3-2001', operatorSid: 'S-1-5-21-1-2-3-3001',
    }));
    const lane = await fixtureLanes({ node, release: candidate, broker, deliveryRoot, loadLanes });
    await lane.probe({ ...target, holder_package: { classification: 'previous', maintenance: 'available' },
      has_other_healthy: true, reinstall_eligible: true, reinstall_busy: false });
    await drive(lane, 8);
    return { node, deliveryRoot, lane, currentFile };
  }
  const { node, deliveryRoot, lane, currentFile } = await start('s');
  assert.equal(lane.answers[0]?.code, 'COMPANION_SUPERVISOR_NEEDS_REINSTALL');
  assert.deepEqual(await fs.readdir(path.join(node.root, 'upgrade', 'inbox')), []);
  const { byTarget } = await lanes();
  const bundle = byTarget(node.root, target);
  assert.ok(await fs.stat(path.join(bundle, 'reinstall', `${candidate.tag}.bootstrap.ps1`)).catch(() => null),
    '同一封存目标判定需重装后应自动补拉 bootstrap');
  assert.equal(lane.answers[1]?.status, 'FLEET_REINSTALL_PUBLISHED', JSON.stringify(lane.answers));
  const pending = await read(path.join(deliveryRoot, 'pending.json'));
  const installedAssets = path.join(deliveryRoot, pending.requestSha256, pending.operationId, 'assets');
  assert.equal(pending.operatorSid, 'S-1-5-21-1-2-3-3001');
  assert.deepEqual(await fs.readFile(path.join(installedAssets, `${candidate.tag}.bootstrap.ps1`)), candidate.assets.get(`${candidate.tag}.bootstrap.ps1`));
  assert.deepEqual((await fs.readdir(installedAssets)).sort(), [...candidate.assets.keys()]
    .filter(name => !/\.(?:acceptance-request\.json|candidate\.SHA256SUMS)$/.test(name)).sort());
  assert.equal((await lane.state()).reinstall.phase, 'WAITING_FOR_OWNER_SESSION');
  await drive(lane, 3);
  assert.equal(lane.answers.length, 2);

  // 63e31283：Owner 没点到 UAC（Win32 1223）时，同一 target 要在 Owner 离开再回来后自动再问一次。
  const uac = await start('w');
  assert.equal(uac.lane.answers[1]?.status, 'FLEET_REINSTALL_PUBLISHED', JSON.stringify(uac.lane.answers));
  const first = await read(path.join(uac.deliveryRoot, 'pending.json'));
  const claims = path.join(uac.deliveryRoot, 'claims');
  const nonce = randomUUID();
  const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
  await fs.mkdir(claims, { recursive: true });
  await fs.writeFile(path.join(claims, `${first.operationId}.spent.json`), json({ operationId: first.operationId, nonce }));
  await fs.writeFile(path.join(claims, `${first.operationId}.launched.json`), json({ operationId: first.operationId, nonce }));
  await fs.writeFile(path.join(claims, `${first.operationId}.json`),
    json({ operationId: first.operationId, phase: 'PENDING_UAC', code: '', pid: dead, at: new Date(now).toISOString() }));
  await drive(uac.lane, 2);
  assert.equal((await uac.lane.state()).reinstall.phase, 'FAILED', JSON.stringify(await uac.lane.state()));
  assert.equal((await uac.lane.state()).reinstall.code, 'FLEET_REINSTALL_ATTEMPT_INTERRUPTED');
  assert.equal(uac.lane.answers.length, 2, '不明中断仍是终态，不重试');
  await fs.writeFile(path.join(claims, `${first.operationId}.declined.json`),
    json({ operationId: first.operationId, nonce, sessionId: 1, at: new Date(now).toISOString() }));
  await drive(uac.lane, 2);
  assert.equal((await uac.lane.state()).reinstall.phase, 'WAITING_FOR_OWNER_RETURN', JSON.stringify(await uac.lane.state()));
  assert.equal((await uac.lane.state()).reinstall.code, 'UAC_DECLINED');
  assert.equal(uac.lane.answers.length, 2, 'Owner 回来之前不提交新操作');
  const spentBefore = await fs.readFile(path.join(claims, `${first.operationId}.spent.json`));
  const launchedBefore = await fs.readFile(path.join(claims, `${first.operationId}.launched.json`));
  await fs.writeFile(path.join(claims, `${first.operationId}.return.json`),
    json({ operationId: first.operationId, sessionId: 1, at: new Date(now).toISOString() }));
  await drive(uac.lane, 4);
  assert.equal(uac.lane.answers[2]?.status, 'FLEET_REINSTALL_PUBLISHED', JSON.stringify(uac.lane.answers));
  const second = await read(path.join(uac.deliveryRoot, 'pending.json'));
  assert.notEqual(second.operationId, first.operationId, '重试是一个新操作、新 nonce');
  assert.ok(await fs.stat(path.join(uac.deliveryRoot, second.requestSha256, second.operationId, 'assets')).catch(() => null),
    '新操作自带重装资产');
  assert.deepEqual(await fs.readFile(path.join(claims, `${first.operationId}.spent.json`)), spentBefore, '旧操作的 spent 一字不动');
  assert.deepEqual(await fs.readFile(path.join(claims, `${first.operationId}.launched.json`)), launchedBefore, '旧操作的 launched 一字不动');

  // A protected lifecycle terminal still needs this generation's two-sided facts.
  const { operationId, grantId, requestSha256, sourceSha256, nodeId, bindingGeneration } = pending;
  const observedAt = new Date(now).toISOString();
  const receiptSha256 = '9'.repeat(64);
  const next = { ...await read(currentFile), ciSourceManifestSha256: sourceSha256, installReceiptSha256: receiptSha256 };
  await fs.writeFile(currentFile, json(next));
  // d81efffe：真实值——装包脚本已把目标版本写进已装包标记。VERIFYING 不得只凭它收口 CURRENT：还缺 Windows 读回、回归回执与 Linux 实况。
  await fs.mkdir(path.join(node.root, 'config'), { recursive: true });
  await fs.writeFile(path.join(node.root, 'config', 'installed-package.json'),
    json({ installedPackage: { version: 'g000028', packageGeneration: 28 }, packageManifestSha256: '0'.repeat(64), installReceiptSha256: '0'.repeat(64) }));
  const resultFile = path.join(path.dirname(installedAssets), 'result.json');
  const result = {
    contract: 'clued.independent-ci.fleet-reinstall-result/1', operationId, grantId, requestSha256, sourceSha256,
    nodeId, bindingGeneration, phase: 'COMPLETE', receiptSha256, returnReceiptId: randomUUID(), at: observedAt,
  };
  await fs.writeFile(resultFile, json(result));
  await drive(lane, 1);
  assert.equal((await lane.state()).reinstall.phase, 'VERIFYING', '缺 Windows 读回');
  const probeFile = path.join(node.root, 'broker', 'renew-ci.json');
  await fs.writeFile(probeFile, json({ ...await read(probeFile), delivery: {
    nodeId, bindingGeneration, installReceiptSha256: receiptSha256, installGeneration: next.generation,
    windowsSourceSha256: sourceSha256, observedAt,
  } }));
  await drive(lane, 1);
  assert.equal((await lane.state()).reinstall.phase, 'VERIFYING');
  const linuxFile = path.join(node.root, 'upgrade', 'mailbox', 'responses', 'version-facts.json');
  const linuxFacts = {
    contract: 'clued.independent-ci.linux-version-facts/1', ciSourceManifestSha256: sourceSha256, generation: next.linux.generation,
    staged: null, pinsOk: true, observedAt,
  };
  for (const live of [{ liveMatchesCurrent: null }, {}]) {
    await t.test('项 6：Linux 实况' + (Object.keys(live).length ? '为 null' : '缺字段'), async () => {
      await fs.writeFile(linuxFile, json({ ...linuxFacts, ...live }));
      await drive(lane, 1);
      assert.equal((await lane.state()).reinstall?.phase, 'VERIFYING');
    });
  }
  await fs.writeFile(linuxFile, json({ ...linuxFacts, liveMatchesCurrent: true }));
  await fs.writeFile(resultFile, json({ ...result, returnReceiptId: null }));
  await drive(lane, 1);
  assert.equal((await lane.state()).reinstall.phase, 'VERIFYING', '缺同操作回归回执');
  await fs.writeFile(resultFile, json(result));
  await drive(lane, 1);
  assert.equal((await lane.state()).phase, 'CURRENT');

  await t.test('脚本与安装回执合格，固定任务禁用时不得发布交付', async () => {
    const disabled = await start('v', { taskEnabled: false });
    assert.equal(disabled.lane.answers[1]?.code, 'FLEET_REINSTALL_TASK_READBACK_MISMATCH',
      JSON.stringify(disabled.lane.answers));
    assert.equal((await disabled.lane.state()).reinstall.phase, 'FAILED');
    assert.deepEqual((await fs.readdir(disabled.deliveryRoot)).sort(), ['interactive.ps1', 'task.fixture.json']);
  });
  await t.test('有入口回执时，删除固定任务不得降级为首次接入', async () => {
    const deleted = await start('u', { taskEnabled: null });
    assert.equal(deleted.lane.answers[1]?.code, 'FLEET_REINSTALL_TASK_READBACK_MISMATCH', JSON.stringify(deleted.lane.answers));
    assert.equal((await deleted.lane.state()).reinstall.phase, 'FAILED');
    assert.deepEqual(await fs.readdir(deleted.deliveryRoot), ['interactive.ps1']);
  });
  await t.test('旧代安装回执未登记入口时给出首次接入状态', async () => {
    const legacy = await start('w', { entryInstalled: false, taskEnabled: null });
    assert.equal(legacy.lane.answers[1]?.code, 'FLEET_REINSTALL_ENTRY_NOT_INSTALLED', JSON.stringify(legacy.lane.answers));
    assert.equal((await legacy.lane.state()).reinstall.phase, 'FAILED');
    await assert.rejects(fs.stat(legacy.deliveryRoot), { code: 'ENOENT' });
  });
  await t.test('g29 的自拉实现收到同一封存目标后止于升级拒绝', async t => {
    const commit = '5d6e535b8faf2fc0320e219d455c45d4ef1fb866';
    const module = 'work/independent-ci-resident-v1/src/fleet-self-pull.mjs';
    try { git(CHECKOUT, 'cat-file', '-e', commit); }
    catch { t.skip('浅检出没有 g29 历史对象'); return; }
    const original = pathToFileURL(path.join(CHECKOUT, module));
    const source = git(CHECKOUT, 'show', commit + ':' + module).toString()
      .replace(/^(import .* from )'(\.{1,2}\/[^']+)';$/gm, (_, prefix, name) => prefix + JSON.stringify(new URL(name, original).href) + ';');
    const loadLanes = () => import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
    const old = await start('x', { entryInstalled: false, taskEnabled: null, loadLanes });
    assert.equal((await old.lane.state()).phase, 'NEEDS_REINSTALL');
    assert.equal(old.lane.answers.length, 1);
    assert.equal(old.lane.answers[0].code, 'COMPANION_SUPERVISOR_NEEDS_REINSTALL');
    await assert.rejects(fs.stat(path.join(byTarget(old.node.root, target), 'reinstall', candidate.tag + '.bootstrap.ps1')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(old.deliveryRoot, 'pending.json')), { code: 'ENOENT' });
  });

  const image = [...candidate.assets.keys()].find(name => name.startsWith('role-image-'));
  const imageBytes = candidate.assets.get(image);
  const stored = `sha256-${sha(imageBytes)}.tar.gz`;
  await t.test('镜像只在共享件里：按摘要取到 reinstall 下原名，交付照常发布', async () => {
    candidate.assets.delete(image);
    candidate.store.set(stored, imageBytes);
    try {
      const shared = await start('y');
      assert.equal(shared.lane.answers[1]?.status, 'FLEET_REINSTALL_PUBLISHED', JSON.stringify(shared.lane.answers));
      const staged = path.join(byTarget(shared.node.root, target), 'reinstall', image);
      assert.equal(await sha256File(staged), sha(imageBytes));
      assert.equal((await fs.lstat(staged)).isFile(), true);
      const sharedPending = await read(path.join(shared.deliveryRoot, 'pending.json'));
      const delivered = path.join(shared.deliveryRoot, sharedPending.requestSha256, sharedPending.operationId, 'assets', image);
      assert.deepEqual(await fs.readFile(delivered), imageBytes);
    } finally { candidate.store.clear(); candidate.assets.set(image, imageBytes); }
  });
  await t.test('共享件字节不对即拒，不退回该版 Release', async () => {
    candidate.store.set(stored, Buffer.from('tampered'));
    try {
      const wrong = await start('z');
      assert.equal((await wrong.lane.state()).reinstall.code, 'FLEET_DELIVERY_RELEASE_ASSET_CHANGED');
      assert.equal(wrong.lane.answers.length, 1);
      assert.deepEqual((await fs.readdir(wrong.deliveryRoot)).sort(), ['interactive.ps1', 'task.fixture.json']);
    } finally { candidate.store.clear(); }
  });

  candidate.assets.set(image, Buffer.from('tampered'));
  const changed = await start('t');
  assert.equal((await changed.lane.state()).reinstall.code, 'FLEET_DELIVERY_RELEASE_ASSET_CHANGED');
  assert.equal(changed.lane.answers.length, 1);
  assert.deepEqual((await fs.readdir(changed.deliveryRoot)).sort(), ['interactive.ps1', 'task.fixture.json']);
});

// d81efffe：修前必红。常驻和伴随都不在时，摘牌节点应当由 Broker 自己发起重装。这一轮只搭架子，
// 现码一轮探询只投影 probe.json，所以断言先红在 pending.json 不存在。
test('d81efffe：常驻、伴随都不在时，摘牌节点由 Broker 自己发布重装', { skip: process.platform !== 'win32' }, async t => {
  const fleet = fleetFacts();
  const { repo, commit } = await fixtureRepo(t);
  const broker = await brokerFixture(t);
  const candidate = await release(t, fleet, repo, commit, 'g000028');
  const target = sealReinstallAssets(candidate);
  const node = await nodeSite(t, 'r', fleet, { now });
  // d81efffe 3.4：Broker 的子进程运行现码（连同它相对引用的 rollout/fleet），而不是包装里的假源码。
  const residentRoot = path.join(node.root, 'resident', node.pkg.residentSha);
  await fs.cp(path.join(RES, 'src'), path.join(residentRoot, 'src'), { recursive: true });
  await fs.cp(path.join(RES, 'rollout', 'fleet'), path.join(residentRoot, 'rollout', 'fleet'), { recursive: true });
  const file = path.join(node.root, 'install', 'install-receipt.json');
  const receipt = await read(file);
  receipt.companionSupervisorSourceSha256 = '1'.repeat(64);
  receipt.fleetReinstallEntrySha256 = sha(Buffer.from('# fixture'));
  const receiptBytes = json(receipt);
  await fs.writeFile(file, receiptBytes);
  const currentFile = path.join(node.root, 'upgrade', 'current.json');
  await fs.writeFile(currentFile, json({ ...await read(currentFile), installReceiptSha256: sha(receiptBytes) }));
  const deliveryRoot = path.join(node.root, 'fleet-delivery');
  await fs.mkdir(deliveryRoot, { recursive: true });
  await fs.writeFile(path.join(deliveryRoot, 'interactive.ps1'), '# fixture');
  await fs.writeFile(path.join(deliveryRoot, 'task.fixture.json'), json({ enabled: true }));
  await fs.writeFile(path.join(node.root, 'install', 'companion-account.json'), json({
    contract: 'clued.independent-ci.companion-account/1',
    companionSid: 'S-1-5-21-1-2-3-2001', operatorSid: 'S-1-5-21-1-2-3-3001',
  }));
  const fleetTarget = { ...target, other_sources: [], holder_package: { classification: 'previous', maintenance: 'delisted' },
    has_other_healthy: true, reinstall_eligible: true, reinstall_busy: false };
  // 常驻、伴随都不在：没有 state\fleet-pull.json、没有 bundles\fleet-pull、没有 broker\requests。
  for (const gone of [['state', 'fleet-pull.json'], ['bundles', 'fleet-pull'], ['broker', 'requests']])
    await fs.rm(path.join(node.root, ...gone), { recursive: true, force: true });
  await fs.mkdir(path.join(node.root, 'broker'), { recursive: true });
  await fs.writeFile(path.join(node.root, 'broker', 'renew-ci.json'),
    json({ at: new Date(now).toISOString(), code: null, onDuty: false, fleetTarget }));
  for (const gone of [['state', 'fleet-pull.json'], ['bundles', 'fleet-pull'], ['broker', 'requests']])
    await assert.rejects(fs.stat(path.join(node.root, ...gone)), { code: 'ENOENT' }, gone.join('/'));
  // d81efffe 3.2：上一个目标留下的下载缓存（每目标约 520 MB）必须在本次观测后被清掉，只留当前目标。
  const staleCache = path.join(node.root, 'broker', 'fleet-pull', 'cache', '0'.repeat(64));
  await fs.mkdir(staleCache, { recursive: true });
  await fs.writeFile(path.join(staleCache, 'stale.bin'), Buffer.from('stale'));
  const { stdout } = await exec(broker, ['--fleet-probe-cycle-fixture', node.root, new Date(now).toISOString(),
    process.execPath, candidate.url], { windowsHide: true });
  assert.equal(stdout.trim(), 'OK');
  const pending = await read(path.join(deliveryRoot, 'pending.json'));   // 现码红在这一句（ENOENT）
  assert.equal(pending.requestSha256, target.request_sha256);
  // d81efffe 3.2：旧目标的缓存目录已删，当前目标的缓存目录存在。
  await assert.rejects(fs.stat(staleCache), { code: 'ENOENT' }, '旧目标的缓存必须清空');
  assert.equal((await fs.stat(path.join(node.root, 'broker', 'fleet-pull', 'cache', target.request_sha256))).isDirectory(), true);
  assert.equal(pending.operatorSid, 'S-1-5-21-1-2-3-3001');
  assert.equal(pending.sourceSha256, candidate.request.ciSourceManifestSha256);
  const installedAssets = path.join(deliveryRoot, pending.requestSha256, pending.operationId, 'assets');
  assert.equal(pending.bootstrapSha256, sha(candidate.assets.get(`${candidate.tag}.bootstrap.ps1`)));
  assert.deepEqual((await fs.readdir(installedAssets)).sort(), [...candidate.assets.keys()]
    .filter(name => !/\.(?:acceptance-request\.json|candidate\.SHA256SUMS)$/.test(name)).sort());
  for (const name of await fs.readdir(installedAssets))
    assert.equal(sha(await fs.readFile(path.join(installedAssets, name))), sha(candidate.assets.get(name)), name);

  const runCycle = async () => (await exec(broker, ['--fleet-probe-cycle-fixture', node.root,
    new Date(now).toISOString(), process.execPath, candidate.url], { windowsHide: true })).stdout.trim();
  const observe = fleetTarget => fs.writeFile(path.join(node.root, 'broker', 'renew-ci.json'),
    json({ at: new Date(now).toISOString(), code: null, onDuty: false, fleetTarget }));
  const selfOutcome = () => read(path.join(node.root, 'broker', 'responses', 'reinstall-self.json'));
  const taken = path.join(node.root, 'broker', 'taken', `reinstall-${target.request_sha256}`);
  const claims = path.join(deliveryRoot, 'claims');

  // 1. 再跑一轮：复用同一个 operationId，不新建。
  assert.equal(await runCycle(), 'OK');
  const again = await read(path.join(deliveryRoot, 'pending.json'));
  assert.equal(again.operationId, pending.operationId, '复用同一个操作');
  assert.equal(again.requestSha256, target.request_sha256);

  // 7ff9b7b6 T3：同一目标的交付过期了、但没人点过（无认领，或预检因过期退回 RETRY_PREFLIGHT）：
  // 观测一轮就续期同一个 operationId，不卡在 FLEET_REINSTALL_PENDING 上让入口每分钟重试到天荒地老。
  for (const claim of [null, 'RETRY_PREFLIGHT']) {
    await fs.rm(claims, { recursive: true, force: true });
    await fs.mkdir(claims, { recursive: true });   // 认领目录本身一直在（安装时建好）
    if (claim) {
      await fs.writeFile(path.join(claims, `${pending.operationId}.json`), json({ operationId: pending.operationId, phase: claim,
        code: 'FLEET_REINSTALL_DELIVERY_EXPIRED', pid: 1, at: new Date(now - 120_000).toISOString(),
        retryAt: new Date(now - 60_000).toISOString() }));
    }
    await fs.writeFile(path.join(deliveryRoot, 'pending.json'), json({ ...again, expiresAt: new Date(now - 60_000).toISOString() }));
    // 生产的观测（SwapBroker 写 renew-ci.json 处）带 nodeId/bindingId/bindingGeneration；同一绑定、同一目标即“交付没关”，应续期而非新发。
    await fs.writeFile(path.join(node.root, 'broker', 'renew-ci.json'), json({ at: new Date(now).toISOString(), code: null,
      onDuty: false, nodeId: again.nodeId, bindingId: again.bindingId, bindingGeneration: again.bindingGeneration, fleetTarget }));
    assert.equal(await runCycle(), 'OK');
    const renewed = await read(path.join(deliveryRoot, 'pending.json'));
    assert.equal(renewed.operationId, pending.operationId, `续期不换操作（认领：${claim}）`);
    assert.ok(Date.parse(renewed.expiresAt) > now, `过期交付须续期（认领：${claim}），现为 ${renewed.expiresAt}；本轮结论 ${JSON.stringify(await selfOutcome())}`);
    assert.equal((await selfOutcome()).status, 'FLEET_REINSTALL_PUBLISHED', `认领：${claim}`);
  }
  await fs.rm(claims, { recursive: true, force: true });

  // 2. 已启动（taken）标记 + pending 过期：不重发，这是防 UAC 循环的那条。
  await fs.mkdir(claims, { recursive: true });
  await fs.mkdir(path.dirname(taken), { recursive: true });
  await fs.writeFile(taken, Buffer.from([1]));
  await fs.writeFile(path.join(claims, `${pending.operationId}.launched.json`),
    json({ operationId: pending.operationId, nonce: randomUUID() }));
  await fs.writeFile(path.join(deliveryRoot, 'pending.json'),
    json({ ...again, expiresAt: new Date(now - 60_000).toISOString() }));
  assert.equal(await runCycle(), 'OK');
  assert.equal((await selfOutcome()).code, 'FLEET_REINSTALL_ALREADY_TAKEN');
  assert.equal((await read(path.join(deliveryRoot, 'pending.json'))).operationId, pending.operationId, '不得换操作');

  // 3. Release 上一个资产改一个字节：报 FLEET_DELIVERY_RELEASE_ASSET_CHANGED，不写 pending。
  const assetName = `${candidate.tag}.release.json`;
  const originalAsset = candidate.assets.get(assetName);
  await fs.rm(taken, { force: true });
  await fs.rm(path.join(deliveryRoot, 'pending.json'), { force: true });
  await fs.rm(path.join(node.root, 'broker', 'fleet-pull', 'cache'), { recursive: true, force: true });
  candidate.assets.set(assetName, Buffer.from(originalAsset.toString('utf8').replace('}', ' }')));
  try {
    await observe(fleetTarget);
    assert.equal(await runCycle(), 'OK');
    assert.equal((await selfOutcome()).code, 'FLEET_DELIVERY_RELEASE_ASSET_CHANGED');
    await assert.rejects(fs.stat(path.join(deliveryRoot, 'pending.json')), { code: 'ENOENT' });
  } finally { candidate.assets.set(assetName, originalAsset); }

  // 4. holder 不是 delisted：不发布。
  await fs.rm(path.join(node.root, 'broker', 'fleet-pull', 'cache'), { recursive: true, force: true });
  await observe({ ...fleetTarget, holder_package: { classification: 'current', maintenance: 'available' } });
  assert.equal(await runCycle(), 'OK');
  assert.equal((await selfOutcome()).code, 'FLEET_REINSTALL_NOT_DELISTED');
  await assert.rejects(fs.stat(path.join(deliveryRoot, 'pending.json')), { code: 'ENOENT' });

  // 5. current 的 source 与目标相同：判 ALREADY_CURRENT，不发布。
  const installedSource = (await read(currentFile)).ciSourceManifestSha256;
  await fs.writeFile(currentFile, json({ ...(await read(currentFile)), ciSourceManifestSha256: candidate.request.ciSourceManifestSha256 }));
  await observe(fleetTarget);
  assert.equal(await runCycle(), 'OK');
  assert.equal((await selfOutcome()).code, 'FLEET_NODE_ALREADY_AT_THIS_PACKAGE');
  await assert.rejects(fs.stat(path.join(deliveryRoot, 'pending.json')), { code: 'ENOENT' });
  await fs.writeFile(currentFile, json({ ...(await read(currentFile)), ciSourceManifestSha256: installedSource }));

  // 6. 现场 TURING 形态（classification=outside、has_other_healthy=false、install_ready=false）照样发布。
  await fs.rm(taken, { force: true });
  const turing = { ...fleetTarget, holder_package: { classification: 'outside', maintenance: 'delisted' },
    has_other_healthy: false, install_ready: false };
  await observe(turing);
  assert.equal(await runCycle(), 'OK');
  const turingPending = await read(path.join(deliveryRoot, 'pending.json'));
  assert.equal(turingPending.requestSha256, target.request_sha256);
  assert.equal(turingPending.operatorSid, 'S-1-5-21-1-2-3-3001');
  assert.equal(turingPending.sourceSha256, candidate.request.ciSourceManifestSha256);
  assert.equal(turingPending.bootstrapSha256, sha(candidate.assets.get(`${candidate.tag}.bootstrap.ps1`)));
  assert.equal((await selfOutcome()).status, 'FLEET_REINSTALL_PUBLISHED');
});

// c8e981aa: a reinstall's node-entry assets are bounded by the verified tar entry's exact size, not by a 256 KiB cap.
// The release is really built; `pad` grows the fixture tree's bootstrap.ps1 to at least that many bytes before the build.
async function entryRelease(t, { pad = 0, sumsPad = 0 } = {}) {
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
  const target = { ...sealReinstallAssets(candidate, { sumsPad }), other_sources: [] };
  const entries = readTar(candidate.assets.get(`${candidate.tag}.tar`));
  const entry = suffix => entries.find(e => e.path === NODE_ENTRY[suffix]).data;
  const listed = new Map(candidate.assets.get(`${candidate.tag}.candidate.SHA256SUMS`).toString('utf8').trimEnd().split('\n')
    .map(line => [line.slice(66), line.slice(0, 64)]));
  return { candidate, target, entry, listed };
}

// The companion lane on a node whose ledger says NEEDS_REINSTALL for the target: the first pass fetches the tar, the second the
// reinstall assets (downloadReinstall).
async function pullReinstall(t, { candidate, target }, prefix) {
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

test('T1、T2：bootstrap.ps1 超过 256 KiB 时，新常驻自拉重装资产，Broker 侧照常核过', async t => {
  const built = await entryRelease(t, { pad: 300 * 1024 });
  const { candidate, target, entry, listed } = built;
  const bootstrap = `${candidate.tag}.bootstrap.ps1`;
  assert.ok(entry('bootstrap.ps1').length > NODE_ENTRY_LIMIT_BEFORE_G37, String(entry('bootstrap.ps1').length));

  await t.test('T1：companion 补拉重装资产，reinstall.json 就绪', async t => {
    const { state, reinstall } = await pullReinstall(t, built, 'entry-limit-t1');
    assert.deepEqual(state, { targetFingerprint: state.targetFingerprint, ready: true });
    assert.equal(await sha256File(path.join(reinstall, bootstrap)), listed.get(bootstrap));
  });

  await t.test('T2：fleet-assemble-main 重装分支核过超 256 KiB 的 bootstrap', async t => {
    const { byTarget, names } = await lanes();
    const root = await fs.realpath(await tempDir(t, 'entry-limit-t2'));
    const files = names(target);
    const bundle = byTarget(root, target);
    const downloads = path.join(bundle, 'reinstall');
    await fs.mkdir(downloads, { recursive: true });
    // Where the companion lane leaves them: tar, seal and SHA256SUMS in the bundle, the rest under reinstall\.
    for (const [name, bytes] of candidate.assets) {
      const inBundle = [files.tar, files.request, files.acceptance, 'SHA256SUMS'].includes(name);
      await fs.writeFile(path.join(inBundle ? bundle : downloads, name), bytes);
    }
    const run = path.join(root, 'broker', 'fleet-pull', '0123456789abcdef');
    await fs.mkdir(run, { recursive: true });
    await fs.writeFile(path.join(run, 'target.json'),
      json({ at: new Date(now).toISOString(), code: null, onDuty: false, fleetTarget: target, reinstall: true }));
    // No time limit of its own: the Broker's deadline is set beyond any clock; the test entry bounds the whole command.
    const child = exec(process.execPath, [path.join(RES, 'src', 'fleet-assemble-main.mjs'), '--root', root, '--run', run],
      { windowsHide: true, env: { ...process.env, FLEET_UPGRADE_DEADLINE_MS: String(Number.MAX_SAFE_INTEGER) } });
    child.child.stdin.end('assemble\n');
    const answer = JSON.parse((await child).stdout.trim());
    assert.deepEqual(answer, { status: 'FLEET_REINSTALL_VERIFIED', bootstrapSha256: sha(entry('bootstrap.ps1')),
      sourceSha256: candidate.request.ciSourceManifestSha256 });
    assert.deepEqual(await fs.readFile(path.join(run, 'assets', bootstrap)), entry('bootstrap.ps1'));
  });
});

test('T3：第 37 代以前的常驻按 256 KiB 取节点入口资产，真实入口资产不超此界', async t => {
  // The old resident's call: fetchFleetReleaseAsset with its SMALL (256 KiB) as maxBytes.
  assert.equal(NODE_ENTRY_LIMIT_BEFORE_G37, 256 * 1024);
  const assets = new Map([['at-limit.ps1', Buffer.alloc(NODE_ENTRY_LIMIT_BEFORE_G37, 0x23)],
    ['over-limit.ps1', Buffer.alloc(NODE_ENTRY_LIMIT_BEFORE_G37 + 1, 0x23)]]);
  const server = http.createServer((req, res) => {
    const bytes = assets.get(path.posix.basename(req.url ?? ''));
    if (!bytes) return res.writeHead(404).end();
    res.writeHead(200, { 'content-length': bytes.length }).end(bytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const dir = await tempDir(t, 'entry-limit-t3');
  const get = name => fetchFleetReleaseAsset({ repository, version: 'g000036', name, file: path.join(dir, name),
    maxBytes: NODE_ENTRY_LIMIT_BEFORE_G37, deadline: now + 60_000, releaseBase: `http://127.0.0.1:${server.address().port}`, now: () => now });
  assert.equal(await get('at-limit.ps1'), true);
  assert.equal(await sha256File(path.join(dir, 'at-limit.ps1')), sha(assets.get('at-limit.ps1')));
  await assert.rejects(get('over-limit.ps1'), error => error.code === 'FETCH_ASSET_TOO_LARGE' && error.fatal === true);
  for (const name of ['over-limit.ps1', 'over-limit.ps1.part']) await assert.rejects(fs.stat(path.join(dir, name)), { code: 'ENOENT' });
  // The first guard (PLAN c8e981aa §2.4): this tree's own entry assets stay within what an older resident downloads.
  for (const entry of Object.values(NODE_ENTRY)) {
    const { size } = await fs.stat(path.join(CHECKOUT, ...entry.slice('tree/'.length).split('/')));
    assert.ok(size <= NODE_ENTRY_LIMIT_BEFORE_G37, `${entry}: ${size} 字节，超过第 37 代以前常驻的下载上限 ${NODE_ENTRY_LIMIT_BEFORE_G37}`);
  }
});

test('T5：Release 上的 bootstrap 比 tar 条目多 1 字节即终止，不写盘', async t => {
  const built = await entryRelease(t);
  const { candidate, entry } = built;
  const bootstrap = `${candidate.tag}.bootstrap.ps1`;
  assert.ok(entry('bootstrap.ps1').length < NODE_ENTRY_LIMIT_BEFORE_G37);
  candidate.assets.set(bootstrap, Buffer.concat([entry('bootstrap.ps1'), Buffer.from('\n')]));
  const { state, reinstall } = await pullReinstall(t, built, 'entry-limit-t5');
  assert.deepEqual([state.code, state.terminal], ['FETCH_ASSET_TOO_LARGE', true], JSON.stringify(state));
  for (const name of [bootstrap, `${bootstrap}.part`]) await assert.rejects(fs.stat(path.join(reinstall, name)), { code: 'ENOENT' });
});

test('T6：重装验证按文件实际字节分配，不按 512 MiB 上限', async t => {
  const built = await entryRelease(t);
  const sizes = new Set([...built.candidate.assets.values()].map(bytes => bytes.length));
  const alloc = t.mock.method(Buffer, 'alloc');
  const { state } = await pullReinstall(t, built, 'entry-limit-t6');
  const calls = alloc.mock.calls.map(call => call.arguments[0]);
  alloc.mock.restore();
  assert.equal(state.ready, true, JSON.stringify(state));
  // 256 KiB + 1 is the local state files' read(); anything larger is one Release asset's own size + 1.
  const oversized = calls.filter(n => !(n <= 262145 || sizes.has(n - 1)));
  assert.deepEqual(oversized, []);
});

test('T7：SHA256SUMS 超过 256 KiB 时升级路径与重装路径都按元数据上限取到', async t => {
  const built = await entryRelease(t, { sumsPad: 300 * 1024 });
  assert.ok(built.candidate.assets.get('SHA256SUMS').length > 262144);
  const { bundle, state } = await pullReinstall(t, built, 'entry-limit-t7');
  assert.ok((await fs.stat(path.join(bundle, 'SHA256SUMS'))).size > 262144);
  assert.deepEqual(state, { targetFingerprint: state.targetFingerprint, ready: true });
});

test('DESK 补发重装资格后为已有 g000033 台账重取 Broker 拒绝凭据', async t => {
  const { residentSelfPull, targetFingerprint, byTarget, names } = await lanes();
  const root = await tempDir(t, 'legacy-reinstall-qualification');
  const time = Date.parse('2026-11-29T09:38:03.163Z');
  const grant = { decision: '44e3032d-8288-402c-b7de-1050ea6f7745',
    receipt: 'e869cc57-eda0-4f3a-96a5-c38377176383', acceptedAt: '2026-11-29T08:49:15Z' };
  const request = { contract: REQUEST_CONTRACT, repository, version: 'g000033',
    commit: 'aedd6ecff64fe4b77e9ccba09dc5ff0b4b7a6954',
    archive_sha256: '424e7d49bee0434637be605268997757a83843dcd99cb487605ec9a8118174bd',
    ciSourceManifestSha256: '820b249e29577223e9f2949c58fd20c73d5151796d5458ddf274a7175c2c8bb8',
    firstInstallKitSha256: '684780a4833fade2e4669641d2a221eed53720119f3f17c4e317d19ca7d00e8b',
    fleetRefs: { ...fleetFacts(), ownerAuthorizationRef: randomUUID(), publisherQualificationRef: randomUUID(),
      ownerPackageAcceptanceRef: randomUUID() } };
  const requestBytes = json(request);
  const target = { repository, version: request.version, grant_id: grant.decision, receipt_id: grant.receipt,
    accepted_at: '2026-11-29T08:49:15.410524+00:00', archive_sha256: request.archive_sha256,
    request_sha256: sha(requestBytes), acceptance_sha256: sha(acceptanceBytes(acceptanceOf(request, grant))), other_sources: [] };
  const fingerprint = targetFingerprint(target);
  const bundle = byTarget(root, target);
  async function put(file, bytes) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  }
  const state = path.join(root, 'state', 'fleet-pull.json');
  const probe = path.join(root, 'broker', 'renew-ci.json');
  const observe = fleetTarget => put(probe, json({ at: new Date(time).toISOString(), onDuty: false, code: null, fleetTarget }));
  const code = 'LINUX_LIVE_NOT_THE_CURRENT_GENERATION';
  await put(state, json({ targetVersion: target.version, grantId: grant.decision, phase: 'NEEDS_REINSTALL', code,
    requestId: null, targetFingerprint: fingerprint, reinstall: { repository, archiveSha256: target.archive_sha256,
      requestSha256: target.request_sha256, acceptanceSha256: target.acceptance_sha256 } }));
  await put(path.join(bundle, names(target).request), requestBytes);
  await put(path.join(bundle, 'ready.json'), json({ grantId: grant.decision }));
  await put(path.join(bundle, 'reinstall.json'), json({ targetFingerprint: fingerprint, ready: true }));
  const submissions = [];
  const resident = residentSelfPull({ root, repository, clock: () => time, deliveryRoot: null,
    submit: async (id, payload) => {
      await put(path.join(root, 'broker', 'requests', `${id}.json`), json(payload));
      submissions.push({ id, payload });
    } });
  const idle = { queueEmpty: true };
  await observe(target);
  await resident.tick(idle);
  assert.deepEqual(submissions, [], '缺服务端资格时继续等待');

  const eligible = { ...target, holder_package: { classification: 'legacy', maintenance: 'delisted' },
    operation_id: '4064c82b-0000-4000-8000-000000000000', has_other_healthy: false, install_ready: false,
    reinstall_eligible: true, reinstall_busy: false };
  await observe({ ...eligible, reinstall_eligible: false });
  await resident.tick(idle);
  assert.deepEqual(submissions, [], '资格明确为否时保持原台账');
  await observe(eligible);
  await resident.tick(idle);
  assert.deepEqual(submissions.map(({ payload }) => payload), [{ kind: 'fleet-pull', grantId: grant.decision }]);
  const refusalId = submissions[0].id;
  await put(path.join(root, 'broker', 'responses', `${refusalId}.json`), json({ requestId: refusalId,
    grantId: grant.decision, status: 'FLEET_NODE_UPGRADE_NEEDS_REINSTALL', delivered: false, code, targetFingerprint: fingerprint }));
  await resident.tick(idle);
  await resident.tick(idle);
  assert.deepEqual(submissions[1]?.payload, { kind: 'fleet-reinstall', grantId: grant.decision, refusalId });
  assert.equal((await read(state)).reinstall.phase, 'PREPARING');
  await resident.tick(idle);
  assert.equal(submissions.length, 2, '同一拒绝凭据只提交一次');
});

test('DESK 待命且仅有排队工作时能确认重装启动空闲', async t => {
  const { residentSelfPull, targetFingerprint } = await lanes();
  const time = Date.parse('2026-11-29T09:39:58.633Z');
  const target = { repository, version: 'g000033', grant_id: '44e3032d-8288-402c-b7de-1050ea6f7745',
    receipt_id: 'e869cc57-eda0-4f3a-96a5-c38377176383', accepted_at: '2026-11-29T08:49:15.410524+00:00',
    request_sha256: 'a6b6d7bc5ce1792c1304e275d3b2a5d15caba5d7a7bd1c160460d564465a7b3b',
    archive_sha256: '424e7d49bee0434637be605268997757a83843dcd99cb487605ec9a8118174bd',
    acceptance_sha256: '3edf7a3e4ddb323027556dfca74a2c57192ff9e3a9c8718ab801aac0416d327d',
    other_sources: [], holder_package: { classification: 'legacy', maintenance: 'delisted' }, reinstall_eligible: true };
  const fingerprint = targetFingerprint(target);
  for (const scenario of [
    { name: '仅排队', queue: { queueEmpty: false }, expected: true },
    { name: '本机忙碌', queue: null, expected: false },
    // 重装不分当班（PR-丙 G1/G4 的 Broker 启动面）：当班节点仅有排队工作也确认重装启动空闲。
    { name: '已当班', queue: { queueEmpty: false }, onDuty: true, expected: true },
    { name: '目标变动', queue: { queueEmpty: false }, differentTarget: true, expected: false },
  ]) await t.test(scenario.name, async t => {
    const root = await tempDir(t, 'legacy-reinstall-idle');
    async function put(file, value) {
      const full = path.join(root, file);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, json(value));
    }
    const requestId = randomUUID(), expiresAt = time + 30_000;
    await put('broker/renew-ci.json', { at: new Date(time).toISOString(), code: null, onDuty: scenario.onDuty ?? false,
      fleetTarget: scenario.differentTarget ? { ...target, grant_id: randomUUID() } : target });
    await put('broker/responses/reinstall-idle.json', { requestId, operationId: randomUUID(), expiresAt });
    await put(`broker/responses/${requestId}.idle`, { requestId, nonce: randomUUID(), expiresAt, targetFingerprint: fingerprint });
    await Promise.all([fs.mkdir(path.join(root, 'broker', 'requests')), fs.mkdir(path.join(root, 'state'))]);
    const resident = residentSelfPull({ root, repository, clock: () => time, deliveryRoot: null });
    await resident.confirmIdle(scenario.queue);
    assert.equal((await read(path.join(root, 'broker', 'requests', `${requestId}.idle`))).idle, scenario.expected);
    assert.equal(await resident.holdingIdle(), scenario.expected);
  });
});

test('重装维护资格和中断投递均按同一封存目标恢复', async t => {
  const { residentSelfPull, targetFingerprint, byTarget } = await lanes();
  for (const scenario of ['handover', 'restart', 'unknown']) await t.test(scenario, async t => {
    const root = await tempDir(t, 'reinstall-resume');
    const put = async (file, value) => {
      const full = path.join(root, file);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, json(value));
    };
    const target = { repository, version: 'g000028', grant_id: randomUUID(), receipt_id: randomUUID(),
      accepted_at: new Date(now - 1000).toISOString(), request_sha256: 'a'.repeat(64),
      archive_sha256: 'b'.repeat(64), acceptance_sha256: 'c'.repeat(64), other_sources: [], has_other_healthy: true };
    const fp = targetFingerprint(target);
    const refusalId = randomUUID(), brokerId = randomUUID();
    const state = path.join(root, 'state', 'fleet-pull.json');
    const submissions = [];
    let time = now;
    const resident = residentSelfPull({ root, repository, clock: () => time, deliveryRoot: null,
      submit: async (id, payload) => { submissions.push({ id, payload }); } });
    const observe = (maintenance, eligible, onDuty = false) => put('broker/renew-ci.json', {
      at: new Date(time).toISOString(), code: null, onDuty,
      fleetTarget: { ...target, holder_package: { maintenance }, reinstall_eligible: eligible },
    });
    await put(path.relative(root, path.join(byTarget(root, target), 'reinstall.json')), { targetFingerprint: fp, ready: true });
    const idle = { queueEmpty: true };
    await put('state/fleet-pull.json', { phase: 'NEEDS_REINSTALL', code: 'COMPANION_SUPERVISOR_NEEDS_REINSTALL',
      targetFingerprint: fp, reinstall: { refusalId, ...(scenario === 'handover' ? { phase: 'DOWNLOADING' } : {
        phase: 'PREPARING', brokerId, requestedAt: now,
      }) } });
    if (scenario === 'handover') {
      for (const [state, eligible, duty] of [['reserve', false, false], ['repair', false, false], ['delisted', false, false]]) {
        await observe(state, eligible, duty);
        await resident.tick(idle);
        assert.equal(submissions.length, 0, state);
      }
      // 重装不等交接：当班且有健康同伴时照样投递。
      await observe('available', true, true);
      await resident.tick(idle);
      assert.equal(submissions[0]?.payload.kind, 'fleet-reinstall', '当班节点不等交接即投递重装');
      return;
    }
    if (scenario === 'unknown') {
      await put(`broker/responses/${brokerId}.taken`, {});
      time += 31 * 60_000;
    }
    await observe('available', true);
    await resident.tick(idle);
    if (scenario === 'restart') assert.equal(submissions[0]?.id, brokerId, '重启补投原 ID');
    else {
      assert.equal(submissions.length, 0, '已有受保护认领，不重复投递');
      assert.equal((await read(state)).reinstall?.code, 'FLEET_REINSTALL_BROKER_UNCONFIRMED');
    }
  });
});

test('Broker 重装夹具复核启动、重建终态并回收失效交付', { skip: process.platform !== 'win32' }, async t => {
  const broker = await brokerFixture(t);
  const { residentSelfPull } = await lanes();
  for (const scenario of ['withdrawn', 'replacement', 'binding', 'busy', 'reserve', 'consent', 'task-disabled', 'launch', 'on-duty',
    'renew-expired', 'renew-binding', 'spent-without-ack', 'recover', 'sweep', 'own-install-hold', 'other-pause', 'many']) {
    await t.test(scenario, async t => {
      const root = await tempDir(t, 'broker-reinstall');
      const operationId = randomUUID(), requestSha256 = 'a'.repeat(64);
      const grantId = randomUUID(), nodeId = randomUUID(), bindingId = randomUUID();
      const sourceSha256 = 'b'.repeat(64);
      const entry = '# fixture';
      // efe16194 T3：own-install-hold 是本节点上次安装（g000027）留下的装后暂停，other-pause 是更早一代（g000026）的；回执是现行回执。
      const hold = { 'own-install-hold': 'g000027', 'other-pause': 'g000026' }[scenario];
      const receipt = { fleetReinstallEntrySha256: sha(Buffer.from(entry)), ...(hold ? { installedPackage: { version: 'g000027' } } : {}) };
      const installReceiptSha256 = sha(json(receipt));
      const targetFingerprint = { repository, version: 'g000028', grant_id: grantId, receipt_id: randomUUID(),
        accepted_at: new Date(now - 1000).toISOString(), request_sha256: requestSha256,
        archive_sha256: 'd'.repeat(64), acceptance_sha256: 'e'.repeat(64) };
      const pending = { contract: 'clued.independent-ci.fleet-reinstall/1', requestSha256, operationId, grantId, nodeId,
        bindingId, bindingGeneration: 1, installGeneration: 1, installReceiptSha256, sourceSha256, targetFingerprint,
        operatorSid: 'S-1-5-21-1-2-3-3001', onDuty: scenario === 'on-duty', hasPeer: true, expiresAt: new Date(now + 60_000).toISOString() };
      // on-duty：当班且有健康同伴的节点重装启动不等交接（重装不分当班）。
      const observe = { nodeId, bindingId, bindingGeneration: 1, onDuty: scenario === 'on-duty', code: null, at: new Date(now).toISOString(),
        fleetTarget: { ...targetFingerprint, holder_package: { maintenance: 'delisted' }, other_sources: [],
          has_other_healthy: true, reinstall_eligible: true, reinstall_busy: false } };
      const put = async (file, value) => {
        const full = path.join(root, file);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, json(value));
        return full;
      };
      const launchNonce = randomUUID();
      const claims = 'fleet-delivery/claims';
      const opDir = `fleet-delivery/${requestSha256}/${operationId}`;
      const permit = path.join(root, opDir, 'launch-permit.json');
      const run = mode => exec(broker, ['--fleet-reinstall-fixture', root, new Date(now).toISOString(), mode], { windowsHide: true });
      await put('fleet-delivery/pending.json', pending);
      await fs.writeFile(path.join(root, 'fleet-delivery', 'interactive.ps1'), entry);
      await put('fleet-delivery/task.fixture.json', { enabled: scenario !== 'task-disabled' });
      await put('install/install-receipt.json', receipt);
      await put('upgrade/current.json', { generation: 1, installReceiptSha256 });
      if (hold) await put('state/PAUSED.json', { source: { reason: `fleet-node-reinstall-${hold}-hold-after-install`,
        requestSha256: 'f'.repeat(64) }, at: new Date(now - 60_000).toISOString() });
      await put(`${opDir}/assets/fixture.json`, {});
      await put(`${claims}/${operationId}.launch.json`, { operationId, nonce: launchNonce, at: observe.at });
      const oldNonce = randomUUID();
      if (scenario.startsWith('renew-') || scenario === 'spent-without-ack') {
        await put(`${opDir}/launch-permit.json`, { contract: 'clued.independent-ci.fleet-reinstall-launch/1', operationId,
          nonce: oldNonce, requestSha256, bindingId, bindingGeneration: 1, installReceiptSha256, hasPeer: true,
          expiresAt: new Date(now - 1000).toISOString() });
      }
      if (scenario === 'spent-without-ack') {
        await put(`${claims}/${operationId}.spent.json`, { operationId, nonce: oldNonce });
        assert.equal((await run('launch')).stdout.trim(), 'NO_REQUEST');
        assert.equal((await read(permit)).nonce, oldNonce);
        return;
      }
      if (scenario === 'recover') {
        const receiptSha256 = 'f'.repeat(64), returnReceiptId = randomUUID();
        const progress = { contract: 'clued.fleet.lifecycle-progress/1', step: 'complete', mode: 'Reinstall', bindingId,
          bindingGeneration: 1, operationId: operationId.replaceAll('-', ''), archiveSha256: targetFingerprint.archive_sha256,
          acceptanceSha256: targetFingerprint.acceptance_sha256, operatorSid: pending.operatorSid,
          completion: { grantId: randomUUID(), nodeId, sourceSha256, receiptSha256, returnReceiptId } };
        const result = path.join(root, opDir, 'result.json');
        await put('upgrade/current.json', { ciSourceManifestSha256: sourceSha256, installReceiptSha256: receiptSha256 });
        await put('journal.fixture.json', progress);
        await run('recover');
        await assert.rejects(fs.stat(result), { code: 'ENOENT' });
        progress.completion.grantId = grantId;
        await put('journal.fixture.json', progress);
        await run('recover');
        assert.equal((await read(result)).returnReceiptId, returnReceiptId);
        assert.equal((await read(result)).receiptSha256, receiptSha256);
        return;
      }
      if (scenario === 'sweep') {
        const idle = randomUUID(), active = randomUUID(), journal = randomUUID();
        for (const id of [idle, active, journal]) await put(`fleet-delivery/${requestSha256}/${id}/assets/fixture.json`, {});
        await put(`fleet-delivery/${requestSha256}/${active}/result.json`, { phase: 'INSTALLING', pid: process.pid,
          at: '2099-01-01T00:00:00.000Z' });
        await put('journal.fixture.json', { operationId: journal.replaceAll('-', '') });
        await run('sweep');
        await assert.rejects(fs.stat(path.join(root, `fleet-delivery/${requestSha256}/${idle}/assets`)), { code: 'ENOENT' });
        for (const id of [active, journal, operationId]) await fs.access(path.join(root, `fleet-delivery/${requestSha256}/${id}/assets`));
        await put('fleet-delivery/pending.json', { ...pending, expiresAt: new Date(now - 1000).toISOString() });
        await put(`${claims}/${operationId}.json`, { operationId, phase: 'FAILED' });
        await run('sweep');
        await assert.rejects(fs.stat(path.join(root, opDir, 'assets')), { code: 'ENOENT' });
        // 63e31283：交付过期、认领还停在 PENDING_UAC，但有 declined 标记（nonce 与 spent 一致）也算已关闭。
        const declined = randomUUID(), spentOnly = randomUUID();
        await put(`fleet-delivery/${requestSha256}/${declined}/assets/fixture.json`, {});
        await put('fleet-delivery/pending.json', { ...pending, operationId: declined, expiresAt: new Date(now - 1000).toISOString() });
        await put(`${claims}/${declined}.json`, { operationId: declined, phase: 'PENDING_UAC', pid: process.pid, at: observe.at });
        await put(`${claims}/${declined}.spent.json`, { operationId: declined, nonce: launchNonce });
        await put(`${claims}/${declined}.declined.json`, { operationId: declined, nonce: launchNonce, sessionId: 1, at: observe.at });
        await run('sweep');
        await assert.rejects(fs.stat(path.join(root, `fleet-delivery/${requestSha256}/${declined}/assets`)), { code: 'ENOENT' });
        // 只有 spent、没有 declined 的仍是未关闭：资产保留。
        await put(`fleet-delivery/${requestSha256}/${spentOnly}/assets/fixture.json`, {});
        await put('fleet-delivery/pending.json', { ...pending, operationId: spentOnly, expiresAt: new Date(now - 1000).toISOString() });
        await put(`${claims}/${spentOnly}.json`, { operationId: spentOnly, phase: 'PENDING_UAC', pid: process.pid, at: observe.at });
        await put(`${claims}/${spentOnly}.spent.json`, { operationId: spentOnly, nonce: launchNonce });
        await run('sweep');
        await fs.access(path.join(root, `fleet-delivery/${requestSha256}/${spentOnly}/assets`));
        return;
      }
      const later = structuredClone(observe);
      const expected = {
        withdrawn: 'FLEET_TARGET_CHANGED', replacement: 'FLEET_TARGET_CHANGED', binding: 'FLEET_REINSTALL_BINDING_CHANGED',
        busy: 'FLEET_WAITING_FOR_IDLE', reserve: 'FLEET_MAINTENANCE_BLOCKED', consent: 'FLEET_REINSTALL_PREVIEW_CHANGED', launch: 'OK',
        'on-duty': 'OK',
        'task-disabled': 'FLEET_REINSTALL_TASK_READBACK_MISMATCH',
        'renew-expired': 'OK', 'renew-binding': 'FLEET_REINSTALL_BINDING_CHANGED',
        'own-install-hold': 'OK',
      };
      if (scenario === 'withdrawn') later.fleetTarget = null;
      if (scenario === 'replacement') later.fleetTarget.grant_id = randomUUID();
      if (scenario === 'binding' || scenario === 'renew-binding') later.bindingGeneration++;
      if (scenario === 'busy') later.fleetTarget.reinstall_busy = true;
      if (scenario === 'reserve') later.fleetTarget.reinstall_eligible = false;
      if (scenario === 'consent') later.fleetTarget.has_other_healthy = false;
      await put('broker/renew-ci.json', observe);
      await put('broker/renew-ci-recheck.fixture.json', later);
      await fs.mkdir(path.join(root, 'broker', 'responses'));
      await fs.mkdir(path.join(root, 'broker', 'requests'));
      await fs.mkdir(path.join(root, 'state'), { recursive: true });
      if (scenario === 'many') {
        // 7ff9b7b6 T3：绑定代次变了、同伴不在了、交付也过期了：一次报全三项（launch-response 与 stderr），不在第一项就停。
        await put('fleet-delivery/pending.json', { ...pending, expiresAt: new Date(now - 60_000).toISOString() });
        await put('broker/renew-ci.json', { ...observe, bindingGeneration: 2,
          fleetTarget: { ...observe.fleetTarget, has_other_healthy: false } });
        const { stdout, stderr } = await run('launch');
        assert.equal(stdout.trim(), 'FLEET_REINSTALL_BINDING_CHANGED');
        const all = ['FLEET_REINSTALL_BINDING_CHANGED', 'FLEET_REINSTALL_PREVIEW_CHANGED', 'FLEET_REINSTALL_DELIVERY_EXPIRED'];
        assert.equal(stderr.trim(), `problems:${all.join(',')}`);
        const response = await read(path.join(root, opDir, 'launch-response.json'));
        assert.equal(response.code, all[0]);
        assert.deepEqual(response.problems, all);
        await assert.rejects(fs.stat(permit), { code: 'ENOENT' });
        return;
      }
      if (scenario === 'other-pause') {
        // 别人的暂停：Broker 第一次复核即拒，不发空闲询问，不发许可。
        assert.equal((await run('launch')).stdout.trim(), 'FLEET_WAITING_FOR_IDLE');
        await assert.rejects(fs.stat(permit), { code: 'ENOENT' });
        return;
      }
      const resident = residentSelfPull({ root, repository, clock: () => now, deliveryRoot: path.join(root, 'fleet-delivery') });
      const running = run('launch');
      let stopped = false;
      running.then(() => { stopped = true; }, () => { stopped = true; });
      await until(async () => {
        await resident.confirmIdle({ queueEmpty: true });
        return stopped || await resident.holdingIdle();
      }, '启动前常驻保留空闲');
      assert.equal(stopped, false, 'Broker 应在收到空闲确认后复核');
      if (['launch', 'on-duty', 'renew-expired', 'own-install-hold'].includes(scenario)) {
        await until(() => read(permit).then(value => value.nonce === launchNonce, () => false), 'Broker 许可已发布');
        assert.equal(await resident.holdingIdle(), true, '发布许可仍保持空闲');
        assert.equal((await read(permit)).nonce, launchNonce);
        await put(`${claims}/${operationId}.launched.json`, { operationId, nonce: launchNonce });
      }
      assert.equal((await running).stdout.trim(), expected[scenario]);
      if (['launch', 'on-duty', 'renew-expired', 'own-install-hold'].includes(scenario)) assert.equal((await run('launch')).stdout.trim(), 'NO_REQUEST');
      else if (scenario === 'renew-binding') assert.equal((await read(permit)).nonce, oldNonce);
      else await assert.rejects(fs.stat(permit), { code: 'ENOENT' });
      if (scenario === 'launch') {
        // 63e31283：指针改指重试发布的新操作后，旧操作自己的 launch.json 再也得不到许可。
        const retried = randomUUID();
        await put(`fleet-delivery/${requestSha256}/${retried}/assets/fixture.json`, {});
        await put('fleet-delivery/pending.json', { ...pending, operationId: retried });
        assert.equal((await run('launch')).stdout.trim(), 'NO_REQUEST', '重试发布后旧操作不再启动');
      }
    });
  }
});

// efe16194：本节点自己的孤儿装后暂停按过时处理。夹具是节点自身的三份文件：回执（installedPackage.version 为现装包 g000036）、
// 指向它的 current.json、PAUSED.json；目标为第 37 代。只有 reason 等于现装包装后暂停、且回执是现行回执时才算自己的。
const HOLDS = [
  { name: '本节点自己的装后暂停', reason: 'fleet-node-reinstall-g000036-hold-after-install', own: true },
  { name: 'Owner 暂停', reason: 'owner-maintenance', own: false },
  { name: '第 35 代留下的装后暂停', reason: 'fleet-node-reinstall-g000035-hold-after-install', own: false },
  { name: '回执不是现行回执', reason: 'fleet-node-reinstall-g000036-hold-after-install', staleReceipt: true, own: false },
];
async function installHoldFixture(root, { reason, staleReceipt = false }) {
  const put = async (file, bytes) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  };
  const receipt = json({ contract: 'clued.independent-ci.resident-install-receipt/6', installedPackage: { version: 'g000036' } });
  await put(path.join(root, 'install', 'install-receipt.json'), receipt);
  await put(path.join(root, 'upgrade', 'current.json'), json({ generation: 1,
    installReceiptSha256: staleReceipt ? sha(Buffer.from('an earlier receipt')) : sha(receipt) }));
  await put(path.join(root, 'state', 'PAUSED.json'), json({ source: { reason, requestSha256: 'f'.repeat(64) },
    at: '2026-12-04T14:34:00.000Z' }));
}
const holdTime = Date.parse('2026-12-05T01:00:00Z');
function sealedTarget(version) {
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

test('T1：本节点自己的装后暂停时自拉提交 fleet-pull；Owner 暂停、旧代装后暂停、非现行回执都不提交', async t => {
  const { residentSelfPull, byTarget, names } = await lanes();
  for (const hold of HOLDS) await t.test(hold.name, async t => {
    const root = await tempDir(t, 'install-hold-pull');
    await installHoldFixture(root, hold);
    const { target, requestBytes } = sealedTarget('g000037');
    const put = async (file, bytes) => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, bytes);
    };
    const bundle = byTarget(root, target);
    await put(path.join(bundle, names(target).request), requestBytes);
    await put(path.join(bundle, 'ready.json'), json({ grantId: target.grant_id }));
    await put(path.join(root, 'broker', 'renew-ci.json'), json({ at: new Date(holdTime).toISOString(), onDuty: false, code: null,
      fleetTarget: target }));
    const submissions = [];
    const resident = residentSelfPull({ root, repository, clock: () => holdTime, deliveryRoot: null,
      submit: async (id, payload) => { submissions.push({ id, payload }); } });
    await resident.tick({ queueEmpty: true });
    assert.deepEqual(submissions.map(({ payload }) => payload),
      hold.own ? [{ kind: 'fleet-pull', grantId: target.grant_id }] : []);
  });
});

test('T2：台账为 NEEDS_REINSTALL 且有拒绝凭据时，本节点自己的装后暂停下提交 fleet-reinstall 并确认启动空闲；别人的暂停不提交、不确认', async t => {
  const { residentSelfPull, targetFingerprint, byTarget } = await lanes();
  for (const hold of HOLDS) await t.test(hold.name, async t => {
    const root = await tempDir(t, 'install-hold-reinstall');
    await installHoldFixture(root, hold);
    const { target } = sealedTarget('g000037');
    const fp = targetFingerprint(target);
    const put = async (file, value) => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, json(value));
    };
    const refusalId = randomUUID();
    await put(path.join(root, 'state', 'fleet-pull.json'), { targetVersion: target.version, grantId: target.grant_id,
      phase: 'NEEDS_REINSTALL', code: 'NODE_INSTALL_HOLD_NOT_RETURNED', requestId: null, targetFingerprint: fp,
      reinstall: { repository, archiveSha256: target.archive_sha256, requestSha256: target.request_sha256,
        acceptanceSha256: target.acceptance_sha256, refusalId, phase: 'DOWNLOADING' } });
    await put(path.join(byTarget(root, target), 'reinstall.json'), { targetFingerprint: fp, ready: true });
    await put(path.join(root, 'broker', 'renew-ci.json'), { at: new Date(holdTime).toISOString(), onDuty: false, code: null,
      fleetTarget: target });
    const submissions = [];
    const resident = residentSelfPull({ root, repository, clock: () => holdTime, deliveryRoot: null,
      submit: async (id, payload) => { submissions.push({ id, payload }); } });
    await resident.tick({ queueEmpty: true });
    assert.deepEqual(submissions.map(({ payload }) => payload),
      hold.own ? [{ kind: 'fleet-reinstall', grantId: target.grant_id, refusalId }] : []);
    // Broker 启动前的空闲询问（AuthorizeReinstallLaunch）：自己的装后暂停下执行器不接活，确认空闲。
    const requestId = randomUUID(), expiresAt = holdTime + 30_000;
    await put(path.join(root, 'broker', 'responses', 'reinstall-idle.json'), { requestId, operationId: randomUUID(), expiresAt });
    await put(path.join(root, 'broker', 'responses', `${requestId}.idle`), { requestId, nonce: randomUUID(), expiresAt,
      targetFingerprint: fp });
    await fs.mkdir(path.join(root, 'broker', 'requests'), { recursive: true });
    await resident.confirmIdle({ queueEmpty: true });
    assert.equal((await read(path.join(root, 'broker', 'requests', `${requestId}.idle`))).idle, hold.own);
  });
});

test('T4：执行器因本节点自己的装后暂停处于 PAUSED 时，常驻循环把空闲交给自拉；别人的暂停仍交 null', async t => {
  for (const hold of HOLDS) await t.test(hold.name, async t => {
    const root = await tempDir(t, 'install-hold-loop');
    await installHoldFixture(root, hold);
    const seen = [];
    let ticks = 0;
    await serviceLoop({ exec: { tick: async () => { ticks += 1; return { state: 'PAUSED' }; } }, lock: { touch: async () => {} },
      sleep: async () => {}, stopRequested: async () => ticks >= 1, acknowledgeStop: async () => {},
      onLoopException: error => { throw error; }, betweenBatches: async () => {},
      selfPull: { holdingIdle: async () => false, tick: idle => { seen.push(idle); }, confirmIdle: async idle => { seen.push(idle); }, stop() {} },
      upgradeIdle: async () => ({ queueEmpty: true }), installHold: () => ownInstallHold(root) });
    assert.deepEqual(seen, hold.own ? [{ queueEmpty: true }, { queueEmpty: true }] : [null, null]);
  });
});

test('T4b：本节点自己的装后暂停下，批间步骤在跑时常驻循环不交空闲（与不暂停时的 BETWEEN_BATCHES_RUNNING 一致）', async t => {
  const root = await tempDir(t, 'install-hold-between');
  await installHoldFixture(root, HOLDS[0]);
  const seen = [];
  let ticks = 0, finish;
  const step = new Promise(resolve => { finish = resolve; });
  await serviceLoop({ exec: { tick: async () => { ticks += 1; return { state: 'PAUSED' }; } }, lock: { touch: async () => {} },
    sleep: async () => {}, stopRequested: async () => ticks >= 2, acknowledgeStop: async () => {},
    onLoopException: error => { throw error; }, betweenBatches: () => step, abandonBetweenBatches: () => finish(),
    selfPull: { holdingIdle: async () => false, tick: idle => { seen.push(idle); }, confirmIdle: async idle => { seen.push(idle); }, stop() {} },
    upgradeIdle: async () => ({ queueEmpty: true }), installHold: () => ownInstallHold(root) });
  // 第一拍批间步骤尚未开始，交空闲；第一拍后批间步骤开跑，第二拍不交。
  assert.deepEqual(seen, [{ queueEmpty: true }, { queueEmpty: true }, null, null]);
});

test('T8：装后暂停 reason 三语言一致：src、C#、PS 与 install.mjs reasonsOf 同表同值', async t => {
  // 80 字符以内、合乎版本名的：src、C#、PS 与 install.mjs 相同。其余（超长、含空格、空串）：src、C#、PS 都给 null，ownInstallHold
  // 即使 PAUSED.json 的 reason 正是 install.mjs 为该版本给的 pause 也判“不是自己的”（照旧拒）。
  const inside = ['g000036', 'g000037', 'G000040', 'g000041-rc.1', 'v1.2.3+build_7', 'x'.repeat(80)];
  const outside = [`g${'0'.repeat(80)}`, 'g000036 x', ''];
  const all = [...inside, ...outside];
  const expected = all.map(version => inside.includes(version) ? reasonsOf(version).pause : null);
  await t.test('src/install-hold.mjs', () => {
    assert.deepEqual(all.map(installHoldReason), expected);
  });
  await t.test('src/install-hold.mjs ownInstallHold', async t => {
    for (const version of all) {
      const root = await tempDir(t, 'install-hold-reason');
      const receipt = json({ installedPackage: { version } });
      await fs.mkdir(path.join(root, 'install'), { recursive: true });
      await fs.mkdir(path.join(root, 'upgrade'), { recursive: true });
      await fs.mkdir(path.join(root, 'state'), { recursive: true });
      await fs.writeFile(path.join(root, 'install', 'install-receipt.json'), receipt);
      await fs.writeFile(path.join(root, 'upgrade', 'current.json'), json({ generation: 1, installReceiptSha256: sha(receipt) }));
      await fs.writeFile(path.join(root, 'state', 'PAUSED.json'), json({ source: { reason: reasonsOf(version).pause,
        requestSha256: 'f'.repeat(64) }, at: '2026-12-04T14:34:00.000Z' }));
      assert.deepEqual(await ownInstallHold(root), { paused: true, own: inside.includes(version) }, JSON.stringify(version));
    }
  });
  await t.test('windows/SwapBroker.cs', { skip: process.platform !== 'win32' }, async t => {
    const broker = await brokerFixture(t);
    const { stdout } = await exec(broker, ['--install-hold-reason', ...all], { windowsHide: true });
    assert.deepEqual(JSON.parse(stdout), expected, stdout);
  });
  await t.test('windows/fleet-reinstall-interactive.ps1', { skip: process.platform !== 'win32' }, async () => {
    const entry = path.join(RES, 'windows', 'fleet-reinstall-interactive.ps1').replaceAll("'", "''");
    const script = `. '${entry}'; $out = New-Object System.Collections.ArrayList; `
      + '$list = $env:CLUED_HOLD_VERSIONS | ConvertFrom-Json; foreach ($v in $list) { [void]$out.Add((Get-FleetInstallHoldReason ([string]$v))) }; '
      + 'ConvertTo-Json -Compress -InputObject $out.ToArray()';
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, env: { ...process.env, CLUED_HOLD_VERSIONS: JSON.stringify(all) } });
    assert.deepEqual(JSON.parse(stdout), expected, stdout);
  });
});

test('def82806：observationOf 原样带出锁检查拒绝明细 deliveryRefusals', async () => {
  const { observationOf } = await lanes();
  const at = new Date(now - 60_000).toISOString();
  const fleetTarget = { repository, version: 'g000039', archive_sha256: 'a'.repeat(64), request_sha256: 'b'.repeat(64),
    acceptance_sha256: 'c'.repeat(64), grant_id: randomUUID(), receipt_id: randomUUID(), accepted_at: at, other_sources: [] };
  const refusals = [
    { pid: 700, startedFileTime: 134460962710000000, image: 'C:\\ProgramData\\CluedIndependentCI\\resident\\runtime\\node.exe',
      ownerSid: 'S-1-5-21-1-2-3-1001', reasons: ['OWNER_NOT_NODE_ACCOUNT'] },
    { pid: 701, startedFileTime: 134460962715000000, image: null, ownerSid: null, reasons: ['OWNER_UNREADABLE'] },
  ];
  const probe = { at, code: null, onDuty: false, fleetTarget, delivery: { processClearance: false },
    deliveryCode: 'LOCKS_EXTERNAL', deliveryRefusals: refusals };
  const seen = observationOf(probe, repository, now);
  assert.deepEqual(seen.deliveryRefusals, refusals);
  assert.equal(seen.deliveryCode, 'LOCKS_EXTERNAL');
  assert.equal(observationOf({ ...probe, deliveryRefusals: undefined }, repository, now).deliveryRefusals, null);
  assert.equal(observationOf({ ...probe, deliveryRefusals: { pid: 700 } }, repository, now).deliveryRefusals, null);
});

test('a678486c：Broker 回执里的服务端原因码进 fleet-pull 台账，多项一次带全', async t => {
  const { residentSelfPull, byTarget, names } = await lanes();
  const root = await tempDir(t, 'refused-detail');
  const { target, requestBytes } = sealedTarget('g000037');
  const put = async (file, bytes) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  };
  const bundle = byTarget(root, target);
  await put(path.join(bundle, names(target).request), requestBytes);
  await put(path.join(bundle, 'ready.json'), json({ grantId: target.grant_id }));
  await put(path.join(root, 'broker', 'renew-ci.json'), json({ at: new Date(holdTime).toISOString(), onDuty: false, code: null,
    fleetTarget: target }));
  const submissions = [];
  const resident = residentSelfPull({ root, repository, clock: () => holdTime, deliveryRoot: null,
    submit: async (id, payload) => { submissions.push({ id, payload }); } });
  await fs.mkdir(path.join(root, 'state'), { recursive: true });
  await resident.tick({ queueEmpty: true });
  assert.equal(submissions.length, 1);
  const id = submissions[0].id;
  const codes = ['FLEET_MAINTENANCE_LAST_NODE', 'FLEET_IN_PLACE_CAPABILITY_UNVERIFIED'];
  await put(path.join(root, 'broker', 'responses', `${id}.json`), json({ requestId: id, grantId: target.grant_id, ok: false,
    code: codes[0], codes, status: null, targetFingerprint: null, delivered: false }));
  await resident.tick({ queueEmpty: true });
  const ledger = await read(path.join(root, 'state', 'fleet-pull.json'));
  assert.equal(ledger.phase, 'PREPARE_FAILED');
  assert.equal(ledger.code, codes[0]);
  assert.deepEqual(ledger.codes, codes);
});
test('c2c9b2eb：服务端拒绝摘牌后等下一次探询再投，Broker 本地原因仍按 60 秒重投', async t => {
  const { residentSelfPull, byTarget, names } = await lanes();
  const root = await tempDir(t, 'refused-wait');
  const { target, requestBytes } = sealedTarget('g000037');
  const put = async (file, bytes) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  };
  const bundle = byTarget(root, target);
  await put(path.join(bundle, names(target).request), requestBytes);
  await put(path.join(bundle, 'ready.json'), json({ grantId: target.grant_id }));
  let time = holdTime;
  const observe = () => put(path.join(root, 'broker', 'renew-ci.json'), json({ at: new Date(time).toISOString(), onDuty: false,
    code: null, fleetTarget: target }));
  await observe();
  const submissions = [];
  const resident = residentSelfPull({ root, repository, clock: () => time, deliveryRoot: null,
    submit: async id => { submissions.push(id); } });
  const answer = (code, codes) => put(path.join(root, 'broker', 'responses', `${submissions.at(-1)}.json`), json({
    requestId: submissions.at(-1), grantId: target.grant_id, ok: false, code, ...(codes ? { codes } : {}),
    status: null, targetFingerprint: null, delivered: false }));
  const pass = async () => { time += 61_000; await resident.tick({ queueEmpty: true }); };
  await fs.mkdir(path.join(root, 'state'), { recursive: true });
  await resident.tick({ queueEmpty: true });
  assert.equal(submissions.length, 1);
  await answer('FLEET_MAINTENANCE_LAST_NODE', ['FLEET_MAINTENANCE_LAST_NODE']);
  await pass(); // 读到回执
  for (let i = 0; i < 5; i += 1) await pass();
  assert.equal(submissions.length, 1, '同一次探询下不重投');
  assert.equal((await read(path.join(root, 'state', 'fleet-pull.json'))).code, 'FLEET_MAINTENANCE_LAST_NODE');
  await observe(); // Broker 的下一次探询
  await pass();
  assert.equal(submissions.length, 2, '新探询到了就重投');
  await answer('RENEW_BUSY');
  await pass(); // 读到回执
  await pass();
  assert.equal(submissions.length, 3, 'Broker 本地原因仍按 60 秒重投');
});
