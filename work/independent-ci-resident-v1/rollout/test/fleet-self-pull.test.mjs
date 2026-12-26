import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { until } from '../../../../scripts/ci/test-clock-guard.mjs';
import { ACCEPTANCE_CONTRACT_LEGACY, acceptanceBytes } from '../../src/fleet-acceptance.mjs';
import { serviceLoop } from '../../src/service-main.mjs';
import { acceptanceOf, REQUEST_CONTRACT } from '../fleet/publish.mjs';
import { CHECKOUT, RES, brokerFixture, fixtureRepo, fleetFacts, git, nodeSite, sha, tempDir } from '../fleet/test/fleet-fixtures.mjs';
import { fetchFleetReleaseAsset, sha256File, transportAssetNames } from '../fleet/fetch.mjs';
import { stageTransport } from '../fleet/transport-assets.mjs';
import { readTar } from '../fleet/tar.mjs';
import { renewalWatch } from '../../src/connection-renewal.mjs';
import { parseVersions, readVersionState, versionNotices } from '../../src/status.mjs';
import { repository, now, json, read, exec, release, lanes, fixtureLanes, source, accepted, current, uploadAcceptance, residentSid, companionSid, applyFixtureAcl, checkFixtureAcl, drive, refreshLinuxFacts, reinstallFixture } from './fleet-self-pull-fixtures.mjs';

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
  await fs.writeFile(path.join(root, 'config', 'installed-version.json'),
    json({ installedVersion: { version }, packageManifestSha256: 'd'.repeat(64), installReceiptSha256: 'e'.repeat(64) }));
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
  await fs.writeFile(path.join(root, 'config', 'installed-version.json'),
    json({ installedVersion: { version: ledgerVersion }, packageManifestSha256: 'd'.repeat(64), installReceiptSha256: 'e'.repeat(64) }));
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
    contract: 'whimwren.independent-ci.fleet-reinstall/1', operationId: randomUUID(), requestSha256: target.request_sha256,
    sourceSha256, nodeId: 'node-1', bindingGeneration: 28, installReceiptSha256: '7'.repeat(64),
    targetFingerprint: targetFingerprint(target), expiresAt: new Date(now + 600_000).toISOString() }));
  // 带外重装已把目标版本装上（标记写着它）；current.json 源摘要等于指针且回执已变 → 构成 VERIFYING，但没有 result.json（无 Broker 结果）。
  await fs.writeFile(path.join(root, 'config', 'installed-version.json'),
    json({ installedVersion: { version } }));
  await fs.writeFile(path.join(root, 'upgrade', 'current.json'),
    json({ upgradeOrdinal: 28, ciSourceManifestSha256: sourceSha256, installReceiptSha256: '9'.repeat(64), linux: { upgradeOrdinal: 28 } }));
  await fs.writeFile(path.join(root, 'upgrade', 'mailbox', 'responses', 'version-facts.json'),
    json({ contract: 'whimwren.independent-ci.linux-version-facts/2', ciSourceManifestSha256: sourceSha256, upgradeOrdinal: 28,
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
    contract: 'whimwren.independent-ci.fleet-reinstall/1', operationId: randomUUID(), requestSha256: target.request_sha256,
    sourceSha256, nodeId: 'node-1', bindingGeneration: 28, installReceiptSha256: '7'.repeat(64),
    targetFingerprint: targetFingerprint(target), expiresAt: new Date(now + 600_000).toISOString() }));
  await fs.writeFile(path.join(root, 'config', 'installed-version.json'),
    json({ installedVersion: { version } }));
  await fs.writeFile(path.join(root, 'upgrade', 'current.json'),
    json({ upgradeOrdinal: 28, ciSourceManifestSha256: sourceSha256, installReceiptSha256: '9'.repeat(64), linux: { upgradeOrdinal: 28 } }));
  const linuxFile = path.join(root, 'upgrade', 'mailbox', 'responses', 'version-facts.json');
  const pull = residentSelfPull({ root, repository, clock: () => now, deliveryRoot: path.join(root, 'delivery') });
  await pull.tick({ queueEmpty: true });
  assert.equal((await read(path.join(root, 'state', 'fleet-pull.json'))).reinstall.phase, 'VERIFYING', 'Linux 实况缺失不得收口');
  await fs.writeFile(linuxFile, json({ contract: 'whimwren.independent-ci.linux-version-facts/2', ciSourceManifestSha256: sourceSha256,
    upgradeOrdinal: 28, staged: '2'.repeat(64), pinsOk: true, liveMatchesCurrent: true, observedAt: new Date(now).toISOString() }));
  await pull.tick({ queueEmpty: true });
  assert.equal((await read(path.join(root, 'state', 'fleet-pull.json'))).reinstall.phase, 'VERIFYING', 'staged 非空不得收口');
});

// task b886f783 PR-B（方案 §8 PR-B 行）：目标版本改成 v 前缀后，saneTarget 收得下，已装版本（config\installed-version.json，
// 过渡期两名都读）达标即收口 CURRENT。修前按旧版本字段解析版本，v 串读不出，停在 NEEDS_REINSTALL，必红。
test('fleet-self-pull：saneTarget 接受目标版本 v20261213093000', async t => {
  const { residentSelfPull, targetFingerprint } = await lanes();
  const root = await tempDir(t, 'fleet-v-prefix-current');
  for (const parts of [['state'], ['broker', 'requests'], ['broker', 'responses'], ['config']])
    await fs.mkdir(path.join(root, ...parts), { recursive: true });
  const version = 'v20261213093000';
  const target = { repository, version, archive_sha256: 'a'.repeat(64), request_sha256: 'b'.repeat(64),
    acceptance_sha256: 'c'.repeat(64), grant_id: randomUUID(), receipt_id: randomUUID(),
    accepted_at: new Date(now).toISOString(), other_sources: [] };
  await fs.writeFile(path.join(root, 'broker', 'renew-ci.json'),
    json({ at: new Date(now).toISOString(), code: null, onDuty: false, fleetTarget: target }));
  // 已装标记：config\installed-version.json
  await fs.writeFile(path.join(root, 'config', 'installed-version.json'),
    json({ installedVersion: { version, releaseTag: `fleet-node-${version}` } }));
  await fs.writeFile(path.join(root, 'state', 'fleet-pull.json'), json({ targetVersion: version, grantId: target.grant_id,
    phase: 'NEEDS_REINSTALL', code: 'FLEET_NEEDS_REINSTALL', requestId: null,
    targetFingerprint: targetFingerprint(target), reinstall: { repository, archiveSha256: target.archive_sha256,
      requestSha256: target.request_sha256, acceptanceSha256: target.acceptance_sha256 } }));
  const pull = residentSelfPull({ root, repository, clock: () => now, deliveryRoot: null });
  await pull.tick({ queueEmpty: true });
  assert.equal((await read(path.join(root, 'state', 'fleet-pull.json'))).phase, 'CURRENT');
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

test('T1：Broker 解析层拒绝旧式自拉请求形状', { skip: process.platform !== 'win32' }, async t => {
  const broker = await brokerFixture(t);
  const legacy = { kind: 'fleet-pull', grantId: randomUUID(), requestSha256: '1'.repeat(64),
    sourceSha256: '2'.repeat(64), packageManifestSha256: '3'.repeat(64), fromUpgradeOrdinal: 1,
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

test('场景 1：登记目标后，无人发命令，待命节点升到目标 Source，代次加一', { skip: process.platform !== 'win32' }, async t => {
  const fleet = fleetFacts();
  const { repo, commit } = await fixtureRepo(t);
  const node = await nodeSite(t, 'a', fleet, { now });
  const targetRelease = await release(t, fleet, repo, commit, '2026.11.25-d2');
  const current = path.join(node.root, 'upgrade', 'current.json');
  const before = await read(current);
  assert.equal(before.upgradeOrdinal, 1);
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
  assert.deepEqual([after.upgradeOrdinal, after.ciSourceManifestSha256, after.linux.ciSourceManifestSha256],
    [before.upgradeOrdinal + 1, targetRelease.request.ciSourceManifestSha256, targetRelease.request.ciSourceManifestSha256],
    '目标获批后，节点应自动切换两侧 Source 并增加代次');
  assert.equal(automatic.posted.length, 1);
  // 2026.11.25-d2 is an unsealed version (before order 25): published before the rename, its acceptance carries the pre-rename name.
  assert.deepEqual(automatic.uploaded, [json(acceptanceOf(targetRelease.request,
    { decision: targetRelease.target.grant_id, receipt: targetRelease.target.receipt_id, acceptedAt: '2026-11-01T00:00:00Z' },
    ACCEPTANCE_CONTRACT_LEGACY))]);
  // current.json 不带包名（fixtures.mjs:98-101 只有 upgradeOrdinal 与各 sha），所以诊断只写本机升级序号，不写“第 N 代”。
  t.diagnostic(`upgradeOrdinal ${before.upgradeOrdinal} → ${after.upgradeOrdinal}，两侧 Source ${after.ciSourceManifestSha256}，请求 ${automatic.posted.length} 条`);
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
        fromUpgradeOrdinal: 1, packageManifestSha256: createHash('sha256').update('{}').digest('hex') }));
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
      ['FLEET_NODE_UPGRADE_NEEDS_REINSTALL', 'FLEET_UPGRADE_ORDINAL_CHANGED'],
    ]) {
      await t.test(status, async t => {
        const node = await nodeSite(t, 'm', fleet, { now });
        const childScript = path.join(await tempDir(t, 'fleet-final-check'), 'assemble.mjs');
        const currentFile = path.join(node.root, 'upgrade', 'current.json');
        await fs.writeFile(childScript, `import fs from 'node:fs/promises';
          for await (const chunk of process.stdin) {}
          ${expected === 'FLEET_UPGRADE_ORDINAL_CHANGED' ? `const file = ${JSON.stringify(currentFile)};
            const current = JSON.parse(await fs.readFile(file, 'utf8'));
            await fs.writeFile(file, JSON.stringify({ ...current, upgradeOrdinal: current.upgradeOrdinal + 1 }));` : ''}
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
    assert.deepEqual([(await current(b)).upgradeOrdinal, (await current(b)).ciSourceManifestSha256], [3, source(olderContent)]);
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
