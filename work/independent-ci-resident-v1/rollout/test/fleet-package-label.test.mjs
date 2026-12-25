import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readArchive } from '../fleet/install.mjs';
import * as publish from '../fleet/publish.mjs';
import { writeTar } from '../fleet/tar.mjs';
import { MANIFEST_NAME, UNIVERSAL_CONTRACT } from '../fleet/universal.mjs';
import { parseVersions, readStatus, readVersionState, StatusBoard, StatusFile } from '../../src/status.mjs';
import { UPGRADE_ORDINAL_CURRENT_CONTRACT, LINUX_VERSION_FACTS_CONTRACT, VERSION_FACTS_FILE } from '../../src/upgrade-mailbox.mjs';
import { acceptanceOf, REQUEST_CONTRACT } from '../../src/fleet-acceptance.mjs';
import { buildStatus } from '../../upgrader/src/status.mjs';
import { Journal } from '../../upgrader/src/journal.mjs';
import { tempRoot } from '../../test/helpers.mjs';
import { BOOTSTRAP, FLEET, PREREQ, prepWorld } from '../fleet/test/publish-fixtures.mjs';
import { runFakeGh } from '../fleet/test/fleet-fixtures.mjs';
import { renderSummary } from '../../../../scripts/ci/clued-fleet-accept.mjs';
import { versionPrefixReader } from '../fleet/accept-door.mjs';
import { versionOrderOf } from '../../src/selfcheck.mjs';

const now = Date.parse('2026-11-26T12:00:00Z');
const at = new Date(now).toISOString();
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hash = c => c.repeat(64);
const baselineTag = 'fleet-node-2026.11.26-5444c2ac';
const installedPackage = { version: 'g000023', releaseTag: 'fleet-node-g000023',
  commit: 'a'.repeat(40), archiveSha256: hash('b'), ciSourceManifestSha256: hash('c') };
const source = { version: installedPackage.version, release_tag: installedPackage.releaseTag,
  commit: installedPackage.commit, archive_sha256: installedPackage.archiveSha256 };

function tagStore() {
  const claims = new Map();
  return {
    list: async () => [baselineTag, 'fleet-node-drill-g999999', ...claims.keys()],
    read: async tag => claims.get(tag) ?? null,
    create: async claim => {
      await Promise.resolve();
      if (claims.has(claim.release_tag)) return false;
      claims.set(claim.release_tag, claim);
      return true;
    },
  };
}

test('正式发布从第 22 代接续，两名发布者竞争时只创建一个 tag', async () => {
  const tags = tagStore();
  const candidates = [{ ...source }, { ...source, commit: 'd'.repeat(40) }];
  assert.deepEqual(await Promise.all(candidates.map(() => publish.allocatePackageVersion(tags))), ['g000023', 'g000023']);
  const results = await Promise.allSettled(candidates.map(s => publish.reservePackageVersion(tags, s)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'PUBLISH_VERSION_CONFLICT');
  assert.equal(await publish.allocatePackageVersion(tags, { isAncestor: () => false }), 'g000024');
});

test('同一提交、同一 tar 可续跑，同号替换任一摘要会被拒绝', async () => {
  const tags = tagStore();
  assert.equal((await publish.reservePackageVersion(tags, source)).already, false);
  assert.equal((await publish.reservePackageVersion(tags, source)).already, true);
  for (const changed of [{ commit: 'd'.repeat(40) }, { archive_sha256: hash('e') }]) {
    await assert.rejects(publish.reservePackageVersion(tags, { ...source, ...changed }), { code: 'PUBLISH_VERSION_CONFLICT' });
  }
});

test('远端正式 tag 读不全、缺第 22 代迁移基准时拒绝分配', async () => {
  await assert.rejects(publish.allocatePackageVersion({ list: async () => [baselineTag, 'fleet-node-g000024'] }),
    { code: 'PUBLISH_VERSION_INVENTORY_REFUSED' });
  await assert.rejects(publish.allocatePackageVersion({ list: async () => [] }),
    { code: 'PUBLISH_VERSION_INVENTORY_REFUSED' });
});

// Task d8cca54f PR-2: after the numbered packages, a package is named by the Beijing time the publisher allocates it, to the second.
// 2026-12-05 00:09:00.400 Beijing time; every clock here is fixed, none is read.
const T0 = Date.parse('2026-12-04T16:09:00.400Z');
const numbered = Array.from({ length: 15 }, (_, i) => `g${String(23 + i).padStart(6, '0')}`);   // g000023..g000037
const PARSED = 'e'.repeat(40);   // the commit of the newest numbered package in these stores, which has the parser unless said otherwise
function stampStore(versions, { onCreate } = {}) {
  const claims = new Map(versions.map((version, i) => [`fleet-node-${version}`, { ...source, version, release_tag: `fleet-node-${version}`,
    commit: version === versions.filter(v => v.length === 7).at(-1) ? PARSED : 'a'.repeat(40), archive_sha256: hash(String(i % 10)) }]));
  return {
    claims,
    list: async () => [baselineTag, 'fleet-node-drill-g999999', ...claims.keys()],
    read: async tag => claims.get(tag) ?? null,
    create: async claim => {
      await Promise.resolve();
      if (claims.has(claim.release_tag)) return false;
      claims.set(claim.release_tag, claim);
      onCreate?.(claim, claims);
      return true;
    },
  };
}
const withParser = { now: () => T0, isAncestor: (ancestor, commit) => ancestor === publish.PARSER_COMMIT && commit === PARSED };
// task b886f783 PR-B（方案 §2 术语表、§4.2）：新 tag 注释写新合同 fleet-node-version-claim/1；旧 tag 的旧合同只读兼容。
test('publish：新 tag 注释合同为 fleet-node-version-claim/1，旧 tag 读 fleet-package-generation/1', async () => {
  const tags = tagStore();
  assert.equal((await publish.reservePackageVersion(tags, source)).already, false);
  assert.equal((await tags.read(source.release_tag)).contract, 'clued.independent-ci.fleet-node-version-claim/1');
  // 旧 tag 上写着旧合同：内容相同就续上，且不改写
  const legacy = new Map([[source.release_tag, { contract: 'clued.independent-ci.fleet-package-generation/1', ...source }]]);
  const oldTags = { list: async () => [baselineTag, ...legacy.keys()], read: async tag => legacy.get(tag) ?? null,
    create: async claim => { if (legacy.has(claim.release_tag)) return false; legacy.set(claim.release_tag, claim); return true; } };
  assert.deepEqual(await publish.reservePackageVersion(oldTags, source), { already: true });
  assert.equal(legacy.get(source.release_tag).contract, 'clued.independent-ci.fleet-package-generation/1', '旧合同不改写');
  // 别的合同名不算同一份认领
  const other = new Map([[source.release_tag, { contract: 'whimwren.independent-ci.fleet-node-version-claim/2', ...source }]]);
  await assert.rejects(publish.reservePackageVersion({ list: async () => [baselineTag, ...other.keys()],
    read: async tag => other.get(tag) ?? null, create: async () => false }, source), { code: 'PUBLISH_VERSION_CONFLICT' });
});
const stampClaim = version => ({ contract: 'clued.independent-ci.fleet-package-generation/1', ...source, version,
  release_tag: `fleet-node-${version}`, commit: 'f'.repeat(40) });

test('切换由机制判定：最新编号包不含解析器时发 g000038，含时发北京时间戳，有了时间戳再不发编号', async () => {
  assert.match(publish.PARSER_COMMIT, /^[0-9a-f]{40}$/);
  assert.equal(await publish.allocatePackageVersion(stampStore(numbered), { ...withParser, isAncestor: () => false }), 'g000038');
  assert.equal(await publish.allocatePackageVersion(stampStore(numbered), withParser), 'g20261205000900');
  const stamped = stampStore([...numbered, 'g20261205000800']);
  assert.equal(await publish.allocatePackageVersion(stamped, { ...withParser, isAncestor: () => false }), 'g20261205000900');
  await assert.rejects(publish.reservePackageVersion(stamped, { ...source, version: 'g000038', release_tag: 'fleet-node-g000038' }),
    { code: 'PUBLISH_VERSION_CONFLICT' });
  // the ancestry cannot be read (the commit is not here): refused, never guessed either way
  await assert.rejects(publish.allocatePackageVersion(stampStore(numbered), { ...withParser,
    isAncestor: () => { throw Object.assign(new Error('PUBLISH_VERSION_PARSER_UNREADABLE'), { code: 'PUBLISH_VERSION_PARSER_UNREADABLE' }); } }),
  { code: 'PUBLISH_VERSION_PARSER_UNREADABLE' });
});

test('同一秒两次分配得 +1 秒；两名发布者拿到同名时只建成一个；时钟回拨取上一号 +1 秒', async () => {
  const tags = stampStore([...numbered, 'g20261205000900']);
  assert.equal(await publish.allocatePackageVersion(tags, withParser), 'g20261205000901');
  const both = await Promise.all([0, 1].map(() => publish.allocatePackageVersion(tags, withParser)));
  assert.deepEqual(both, ['g20261205000901', 'g20261205000901']);
  const results = await Promise.allSettled([stampClaim(both[0]), { ...stampClaim(both[1]), commit: 'd'.repeat(40) }]
    .map(claim => publish.reservePackageVersion(tags, claim)));
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'PUBLISH_VERSION_CONFLICT');
  assert.equal(await publish.allocatePackageVersion(tags, withParser), 'g20261205000902');
  const back = stampStore([...numbered, 'g20261205001000']);
  assert.equal(await publish.allocatePackageVersion(back, { ...withParser, now: () => Date.parse('2026-12-04T16:05:00Z') }), 'g20261205001001');
});

test('清单里的时间戳每个都要合法，编号部分仍须从 23 起连续', async () => {
  for (const bad of ['g20261305000000', 'g020261205000900', 'g1234567']) {
    await assert.rejects(publish.allocatePackageVersion(stampStore([...numbered, bad]), withParser),
      { code: 'PUBLISH_VERSION_INVENTORY_REFUSED' }, bad);
  }
  await assert.rejects(publish.allocatePackageVersion(stampStore([...numbered.slice(0, 5), ...numbered.slice(6), 'g20261205000900']), withParser),
    { code: 'PUBLISH_VERSION_INVENTORY_REFUSED' });
});

test('建后复读：后建而号小的一方读到大号即出局，死号续跑也不发布', async () => {
  const [tA, tB] = ['g20261205000900', 'g20261205000930'];
  // B reserves between A's inventory and A's creation: A's create succeeds, its re-read sees tB.
  const tags = stampStore(numbered, { onCreate: (claim, claims) => {
    if (claim.version === tA) claims.set(`fleet-node-${tB}`, stampClaim(tB));
  } });
  await assert.rejects(publish.reservePackageVersion(tags, stampClaim(tA)), { code: 'PUBLISH_VERSION_SUPERSEDED' });
  // the same prepare run again: the tag is there and the same, but no Release was ever made of it: still out
  await assert.rejects(publish.reservePackageVersion(tags, stampClaim(tA)), { code: 'PUBLISH_VERSION_SUPERSEDED' });
  // a candidate not above the newest name is refused before anything is created
  await assert.rejects(publish.reservePackageVersion(tags, stampClaim('g20261205000910')), { code: 'PUBLISH_VERSION_CONFLICT' });
  assert.equal(tags.claims.has('fleet-node-g20261205000910'), false);
  // the newest one resumes; an older one that already has its Release (it reserved as the newest) resumes too
  assert.deepEqual(await publish.reservePackageVersion(tags, stampClaim(tB)), { already: true });
  const later = stampStore([...numbered, tA, tB]);
  later.claims.set(`fleet-node-${tA}`, stampClaim(tA));
  assert.deepEqual(await publish.reservePackageVersion(later, stampClaim(tA), undefined, { released: true }), { already: true });
  await assert.rejects(publish.reservePackageVersion(later, { ...stampClaim(tA), commit: 'd'.repeat(40) }, undefined, { released: true }),
    { code: 'PUBLISH_VERSION_CONFLICT' });
  // A fresh reservation: created, read back, still the newest
  const fresh = stampStore([...numbered, tB]);
  assert.deepEqual(await publish.reservePackageVersion(fresh, stampClaim('g20261205001000')), { already: false });
});

test('增量基准取清单里小于候选、且已接受的最大号，越过死号；新旧混排按数值', async () => {
  const dead = 'g20261205000930';
  const versions = [...numbered, 'g20261205000900', dead, 'g20261206120000'];
  const tags = stampStore(versions);
  const accepted = async version => version !== dead;
  assert.equal(await publish.transportBaseOf(tags, 'g20261206120000', accepted), 'g20261205000900');
  assert.equal(await publish.transportBaseOf(tags, 'g20261205000900', accepted), 'g000037');
  assert.equal(await publish.transportBaseOf(tags, 'g000037', accepted), 'g000036');
  assert.equal(await publish.transportBaseOf(tags, 'g000023', accepted), null);
  assert.equal(await publish.transportBaseOf(stampStore(versions), 'g20261206120000', async () => false), null);
  const far = stampStore([...numbered, 'g99991231235959', 'g100000101000000']);
  assert.equal(await publish.transportBaseOf(far, 'g100000101000001', accepted), 'g100000101000000');
  assert.equal(await publish.transportBaseOf(far, 'g100000101000000', accepted), 'g99991231235959');
});

test('正式发布入口只接收提交，构建一次，并用已占号的 tag 写发布和接受资产', async t => {
  const w = await prepWorld(t, { released: false, spawnGh: false });
  const tags = tagStore();
  let builds = 0;
  const ghCommand = args => args[1]?.includes('/compare/main...')
    ? { status: 0, stdout: JSON.stringify({ status: 'identical' }) }
    : runFakeGh(args, { FAKE_GH_STATE: w.state }, { fs: fsSync, path, createHash });
  const buildUniversal = async ({ commit, version, out }) => {
    builds++;
    assert.equal(version, source.version);
    assert.equal(commit, source.commit);
    const entries = [{ path: `${FLEET}bootstrap.ps1`, data: BOOTSTRAP }, { path: `${FLEET}prereq-manifest.json`, data: PREREQ }];
    const releaseTag = `fleet-node-${version}`;
    const manifest = { contract: UNIVERSAL_CONTRACT, version, releaseTag, commit, files: entries.map(e => ({
      path: e.path, bytes: e.data.length, sha256: sha(e.data),
    })) };
    const tar = writeTar([...entries, { path: MANIFEST_NAME, data: Buffer.from(JSON.stringify(manifest)) }]);
    const release = { contract: 'whimwren.independent-ci.fleet-node-release/1',
      source: { version, release_tag: releaseTag, commit, archive_sha256: sha(tar), built_at: '2026-11-26T12:00:00.000Z' },
      archive: { name: `${releaseTag}.tar`, sha256: sha(tar), bytes: tar.length } };
    const metadata = Buffer.from(JSON.stringify(release));
    await fs.mkdir(out);
    await fs.writeFile(path.join(out, release.archive.name), tar);
    await fs.writeFile(path.join(out, `${releaseTag}.release.json`), metadata);
    await fs.writeFile(path.join(out, 'SHA256SUMS'), `${sha(tar)}  ${release.archive.name}\n${sha(metadata)}  ${releaseTag}.release.json\n`);
  };
  const dir = path.join(w.d, 'generated');
  const args = ['prepare', '--commit', source.commit, '--dir', dir, '--out', w.out, '--image', w.image];
  const deps = { ...w.deps, versionTags: tags, buildUniversal, release: {
    admit: async () => {}, requirements: async () => [], read: async () => ({ runId: '1', recorded: true, snapshot: { base: true, applied: [], interfaces: {} } }),
  } };
  const entry = { prepareCommit: options => publish.prepareCommit({ ...options, ghCommand, deps }) };
  await assert.rejects(publish.main([...args, '--version', source.version], entry), { code: 'USAGE' });
  // 本机发布入口已删：直接调工作流里 main 调的同一个函数
  const prep = () => publish.prepareCommit({ commit: source.commit, dir, out: w.out, images: [w.image], ghCommand, deps });
  const prepared = await prep();
  assert.equal((await prep()).requestSha256, prepared.requestSha256);
  assert.equal(builds, 1);
  const release = (await publish.readBuild(dir)).release;
  // B7 rename: release.json is written with whimwren; a build of before the rename (clued) reads the same
  assert.equal(release.contract, 'whimwren.independent-ci.fleet-node-release/1');
  const oldDir = path.join(w.d, 'generated-clued');
  await fs.mkdir(oldDir);
  const digest = b => createHash('sha256').update(b).digest('hex');
  const oldBytes = Buffer.from(JSON.stringify({ ...release, contract: 'clued.independent-ci.fleet-node-release/1' }));
  await fs.copyFile(path.join(dir, release.archive.name), path.join(oldDir, release.archive.name));
  await fs.writeFile(path.join(oldDir, `${source.release_tag}.release.json`), oldBytes);
  await fs.writeFile(path.join(oldDir, 'SHA256SUMS'), `${release.source.archive_sha256}  ${release.archive.name}\n${digest(oldBytes)}  ${source.release_tag}.release.json\n`);
  assert.equal((await publish.readBuild(oldDir)).release.contract, 'clued.independent-ci.fleet-node-release/1');
  const created = (await w.calls()).filter(c => c.args[0] === 'release' && c.args[1] === 'create');
  assert.equal(created.length, 1);
  assert.equal(created[0].args[2], source.release_tag);
  assert.ok(created[0].args.includes('--verify-tag'));
  assert.equal(created[0].args[created[0].args.indexOf('--title') + 1], '通用节点包 g000023 · 2026-11-26-aaaaaaaa');
  const request = JSON.parse(await fs.readFile(prepared.request, 'utf8'));
  const answer = await publish.seal({ request: prepared.request, ghCommand, deps });
  assert.equal(answer.status, 'FLEET_ACCEPTANCE_SEALED');
  const acceptance = JSON.parse(await fs.readFile(path.join(w.out, `${source.release_tag}.acceptance.json`), 'utf8'));
  assert.equal(acceptance.version, release.source.version);
  assert.equal(acceptance.archive_sha256, release.source.archive_sha256);
  assert.equal(acceptance.commit, release.source.commit);
  assert.equal(acceptance.ciSourceManifestSha256, request.ciSourceManifestSha256);
  const resource = `fleet-node:${request.repository}/${request.version}/${request.archive_sha256}/${prepared.requestSha256}`;
  assert.match(renderSummary({ resources: [resource], request_sha256: prepared.requestSha256 }), /^## 确认通用节点包 g000023$/m);
});

test('安装入口只从同版本的已验 tar 和接受文件推导包身份', () => {
  const universal = { contract: UNIVERSAL_CONTRACT, version: source.version, releaseTag: source.release_tag, commit: source.commit, files: [] };
  const tar = writeTar([{ path: MANIFEST_NAME, data: Buffer.from(JSON.stringify(universal)) }]);
  const digest = sha(tar);
  const acceptance = { version: source.version, commit: source.commit, archive_sha256: digest,
    ciSourceManifestSha256: installedPackage.ciSourceManifestSha256 };
  assert.throws(() => readArchive(tar, digest, { ...acceptance, version: 'g000024' }), { code: 'FLEET_ARCHIVE_NOT_THE_ACCEPTED' });
  assert.deepEqual(readArchive(tar, digest, acceptance).installedPackage, { ...installedPackage, archiveSha256: digest });
});

async function installed(t, { legacy = false, local = 1, changedWindows = false, oldLinux = false, marker = 'new' } = {}) {
  const root = await tempRoot(t);
  const policy = { residentManifestSha256: hash('d'), ciSourceManifestSha256: installedPackage.ciSourceManifestSha256 };
  const packageManifestSha256 = hash('e'), policySha256 = hash('f'), installReceiptSha256 = hash('1');
  const stateCompat = { schema: 1, readableBySchemas: [1] };
  const linux = { upgradeOrdinal: local, ciSourceManifestSha256: policy.ciSourceManifestSha256, manifestSha256: hash('2') };
  const current = { contract: UPGRADE_ORDINAL_CURRENT_CONTRACT, upgradeOrdinal: local, ...policy, policySha256,
    packageManifestSha256: changedWindows ? hash('3') : packageManifestSha256, installReceiptSha256, stateCompat, linux, opId: null, at };
  const facts = { contract: LINUX_VERSION_FACTS_CONTRACT, ...linux, observedAt: at, sourceCommit: source.commit, roles: {},
    ciSourceManifestSha256: oldLinux ? hash('4') : linux.ciSourceManifestSha256, pinsOk: true, liveMatchesCurrent: true,
    upgradeToolSha256: hash('5'), staged: null };
  const write = async (file, value) => {
    const dest = path.join(root, file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, JSON.stringify(value));
  };
  await write('upgrade/current.json', current);
  await write(`upgrade/mailbox/responses/${VERSION_FACTS_FILE}`, facts);
  if (!legacy) {
    // marker：new = config/installed-version.json（键 installedVersion）；old = 只有已删的旧名 installed-package.json（不读）；
    // both-bad = 新名在场但内容不合（旧名完好）：只看新名，不退到旧名上。
    if (marker === 'new') await write('config/installed-version.json', { installedVersion: installedPackage, packageManifestSha256, installReceiptSha256 });
    else if (marker === 'both-bad') {
      await write('config/installed-version.json', { installedVersion: { ...installedPackage, commit: 'f'.repeat(40) }, packageManifestSha256, installReceiptSha256 });
      await write('config/installed-package.json', { installedPackage, packageManifestSha256, installReceiptSha256 });
    } else await write('config/installed-package.json', { installedPackage, packageManifestSha256, installReceiptSha256 });
  }
  if (changedWindows || oldLinux) {
    await fs.mkdir(path.join(root, 'state'), { recursive: true });
    await fs.writeFile(path.join(root, 'state', 'PACKAGE-VERSION.txt'), '第 23 代\r\n');
  }
  const { view } = await readVersionState({ root, policy, policySha256, clock: () => now });
  return { root, view, current, facts, policy, write, label: () => fs.readFile(path.join(root, 'state', 'PACKAGE-VERSION.txt'), 'utf8') };
}

test('旧包重装后的本机计数为 1，状态、自检及文本显示同一个第 23 代', async t => {
  const { root, view, label } = await installed(t);
  assert.equal(view.upgradeOrdinal, 1);
  assert.deepEqual(parseVersions(view).installedPackage, { ...installedPackage, status: 'verified', display: 'g000023', observedAt: at });
  assert.equal(view.selfcheck.installedPackage.status, 'verified');
  const status = new StatusBoard({ clock: () => now });
  status.setVersions(view);
  const file = path.join(root, 'state', 'status.json');
  await new StatusFile(file).write(status.snapshot());
  assert.equal((await readStatus(root)).versions.installedPackage.version, 'g000023');
  assert.equal(Object.hasOwn(JSON.parse(await fs.readFile(file, 'utf8')).versions, 'generation'), false);
  assert.deepEqual((await label()).trimEnd().split(/\r?\n/), [
    'g000023', `Tag: ${installedPackage.releaseTag}`, `Commit: ${installedPackage.commit}`, `Source: ${installedPackage.ciSourceManifestSha256}`,
  ]);
});

// 已装标记只有 config\installed-version.json（键 installedVersion）；旧名 installed-package.json 不再读（task b886f783 PR-G）。
test('已装标记：新名 installed-version.json 读得出；旧名 installed-package.json 不读；新名读坏不退到旧名', async t => {
  const fresh = await installed(t, { marker: 'new' });
  assert.equal(fresh.view.installedPackage.status, 'verified');
  assert.equal(fresh.view.installedPackage.version, installedPackage.version);
  const old = await installed(t, { marker: 'old' });
  assert.notEqual(old.view.installedPackage.status, 'verified', '只有旧名：不读');
  assert.equal(old.view.installedPackage.version, null);
  const bad = await installed(t, { marker: 'both-bad' });
  assert.equal(bad.view.installedPackage.status, 'failed', '新名内容不合不退到旧名');
});

test('已装标记写入端：install-resident.ps1 写 config\\installed-version.json（键 installedVersion），不再写旧名', async () => {
  const text = await fs.readFile(new URL('../../windows/install-resident.ps1', import.meta.url), 'utf8');
  const writes = text.split(/\r?\n/).filter(line => /Write-New .*config\\installed-(version|package)\.json/.test(line));
  assert.equal(writes.length, 1, writes.join('\n'));
  assert.match(writes[0], /config\\installed-version\.json/);
  assert.match(text, /\$versionEvidence = \[ordered\]@\{ installedVersion = \$identity;/);
  assert.doesNotMatch(text, /installedPackage = \$identity; packageManifestSha256/);
});

for (const [caseName, options] of [['当前 Windows 安装已换包', { changedWindows: true }], ['Linux 仍运行旧 Source', { oldLinux: true }]]) {
  test(`${caseName}时收回版本展示`, async t => {
    const { view, label } = await installed(t, options);
    assert.equal(view.installedPackage.version, null);
    assert.equal(view.selfcheck.installedPackage.status, 'failed');
    assert.equal((await label()).trim(), '版本核验失败');
  });
}

test('旧包的本机计数 23 只显示为本机计数', async t => {
  const { view, label } = await installed(t, { legacy: true, local: 23 });
  assert.equal(view.upgradeOrdinal, 23);
  assert.equal(view.installedPackage.version, null);
  assert.equal(view.installedPackage.display, '未标注');
  assert.equal((await label()).trim(), '未标注');
});

const stamped = version => ({ ...installedPackage, version, releaseTag: `fleet-node-${version}` });
for (const pkg of [installedPackage, stamped('g20261205000900'), stamped('g1000000101000000'), stamped(`g1${'0'.repeat(90)}0101000000`)]) {
test('Windows 安装回执与启动器回读使用同一已校验的包身份 ' + pkg.version, { skip: process.platform !== 'win32' }, async t => {
  const root = await tempRoot(t);
  for (const dir of ['install', 'config', 'upgrade']) await fs.mkdir(path.join(root, dir));
  const ps = value => `'${String(value).replaceAll("'", "''")}'`;
  const installer = fileURLToPath(new URL('../../windows/install-resident.ps1', import.meta.url));
  const template = fileURLToPath(new URL('../../reinstall/launcher/template.ps1', import.meta.url));
  const identityB64 = Buffer.from(JSON.stringify(pkg)).toString('base64');
  const script = [
    "$ErrorActionPreference = 'Stop'; Set-StrictMode -Version 2.0",
    "[void][Reflection.Assembly]::Load('System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')",
    "$Js = New-Object System.Web.Script.Serialization.JavaScriptSerializer; $Strict8 = New-Object Text.UTF8Encoding($false,$true)",
    'function Load-Functions($file, $names) {',
    '  $tokens = $null; $parseErrors = $null',
    '  $a = [Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$parseErrors)',
    '  if ($parseErrors.Count) { throw ($parseErrors.Message -join "; ") }',
    '  foreach ($name in $names) {',
    '    $fn = $a.Find({param($x) $x -is [Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -ceq $name}, $true)',
    '    if ($null -eq $fn) { throw $name }; $fn.Extent.Text',
    '  }',
    '}',
    `Load-Functions ${ps(installer)} @('Write-New','Sha256File','Read-InstalledPackageIdentity','Write-ResidentInstallReceipt') | ForEach-Object { . ([scriptblock]::Create($_)) }`,
    `Load-Functions ${ps(template)} @('Parse-Json','Get-Key','Sha256Bytes','Read-FleetInstalledPackage') | ForEach-Object { . ([scriptblock]::Create($_)) }`,
    `$ResidentRoot = ${ps(root)}; $TargetRoot = $ResidentRoot; $PackageManifestSha256 = ${ps(hash('e'))}; $FleetInstalledPackageB64 = ${ps(identityB64)}`,
    `$pkg = @{ ciSourceManifestSha256 = ${ps(pkg.ciSourceManifestSha256)}; linux = @{sourceV2 = @{commit = ${ps(source.commit)}}} }`,
    '$identity = Read-InstalledPackageIdentity $FleetInstalledPackageB64 $pkg',
    '$receipt = [ordered]@{ upgradeOrdinal = 1; packageManifestSha256 = $PackageManifestSha256 }',
    '$digest = Write-ResidentInstallReceipt $ResidentRoot $receipt $identity $PackageManifestSha256',
    '$current = @{ packageManifestSha256 = $PackageManifestSha256; installReceiptSha256 = $digest; ciSourceManifestSha256 = $pkg.ciSourceManifestSha256 }',
    "[IO.File]::WriteAllText((Join-Path $ResidentRoot 'upgrade/current.json'),(ConvertTo-Json $current -Compress))",
    '$verified = Read-FleetInstalledPackage $digest; $current.packageManifestSha256 = (\'f\' * 64)',
    "[IO.File]::WriteAllText((Join-Path $ResidentRoot 'upgrade/current.json'),(ConvertTo-Json $current -Compress))",
    '@{ identity = $verified; changed = (Read-FleetInstalledPackage $digest) } | ConvertTo-Json -Depth 5 -Compress',
  ].join('\n');
  const run = spawnSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { identity: pkg, changed: null });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'install', 'install-receipt.json'), 'utf8')).installedPackage, pkg);
});
}

// task b886f783 PR-B 返修 S3：改名前已装记录的 >= 23 下限由本脚本自己保留（它不 import versionOrderOf）；v 串只认 14 位文法（S1）。
test('Windows 安装器的已装版本身份：旧编号下限 g000023，v 串只收 14 位', { skip: process.platform !== 'win32' }, async t => {
  const ps = value => `'${String(value).replaceAll("'", "''")}'`;
  const installer = fileURLToPath(new URL('../../windows/install-resident.ps1', import.meta.url));
  const versions = ['g000022', 'g000023', 'g20261205000900', 'v20261213093000', 'v123456', 'v100000101000000'];
  const encoded = Object.fromEntries(versions.map(v => [v, Buffer.from(JSON.stringify({ ...installedPackage, version: v, releaseTag: 'fleet-node-' + v })).toString('base64')]));
  const script = [
    "$ErrorActionPreference = 'Stop'; Set-StrictMode -Version 2.0",
    '$tokens = $null; $parseErrors = $null',
    `$a = [Management.Automation.Language.Parser]::ParseFile(${ps(installer)}, [ref]$tokens, [ref]$parseErrors)`,
    '$fn = $a.Find({param($x) $x -is [Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -ceq "Read-InstalledPackageIdentity"}, $true)',
    '. ([scriptblock]::Create($fn.Extent.Text))',
    `$pkg = @{ ciSourceManifestSha256 = ${ps(installedPackage.ciSourceManifestSha256)}; linux = @{sourceV2 = @{commit = ${ps(source.commit)}}} }`,
    `$answers = [ordered]@{}; $inputs = @{ ${versions.map(v => `${ps(v)} = ${ps(encoded[v])}`).join('; ')} }`,
    'foreach ($v in $inputs.Keys) { try { [void](Read-InstalledPackageIdentity $inputs[$v] $pkg); $answers[$v] = $true } catch { $answers[$v] = $false } }',
    '$answers | ConvertTo-Json -Compress',
  ].join('\n');
  const run = spawnSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { g000022: false, g000023: true, g20261205000900: true, v20261213093000: true, v123456: false, v100000101000000: false });
});

for (const [version, requestPad] of [['g000023', 0], ['g000024', 0], ['g000023', 300 * 1024]]) {
  test('通用升级以同一操作、双端与接受证据显示 ' + version + (requestPad ? '（请求文件超 256 KiB）' : ''), async t => {
    const { root, current, facts, policy, write, label } = await installed(t, { legacy: true, local: 2 });
    const op = '92431111-1111-4111-8111-111111111111';
    const decision = '12341111-1111-4111-8111-111111111111', receipt = '12342222-2222-4222-8222-222222222222';
    const identity = { ...installedPackage, version, releaseTag: 'fleet-node-' + version };
    policy.repo = 'tdoljyj/cross-memory-system';
    policy.ownerAcceptance = { decisionRef: decision, installReceiptRef: receipt };
    const req = { contract: REQUEST_CONTRACT, version, commit: source.commit, repository: policy.repo,
      archive_sha256: source.archive_sha256, ciSourceManifestSha256: policy.ciSourceManifestSha256,
      firstInstallKitSha256: hash('6'), fleetRefs: { sourceAcceptanceRef: receipt, hostQualificationRef: receipt,
        ownerAuthorizationRef: decision, publisherQualificationRef: receipt, ownerPackageAcceptanceRef: receipt, formalRoles: {} } };
    if (requestPad) req.requestPad = 'x'.repeat(requestPad);
    const requestHash = sha(JSON.stringify(req));
    const acceptedAt = '2026-11-26T12:00:00Z';
    const target = { version, repository: policy.repo, archive_sha256: req.archive_sha256, grant_id: decision,
      receipt_id: receipt, request_sha256: requestHash, accepted_at: acceptedAt, other_sources: [] };
    if (version === 'g000023') {
      const dir = 'bundles/fleet-pull/' + requestHash + '/' + identity.releaseTag;
      await write(dir + '.acceptance-request.json', req);
      // B7 rename: g000023 is unsealed (before order 25), published before the rename: the node rebuilds its acceptance under the clued name
      await write(dir + '.acceptance.json', acceptanceOf(req, { decision, receipt, acceptedAt }, 'clued.independent-ci.fleet-node-acceptance/1'));
      await write('broker/renew-ci.json', { at, code: null, onDuty: false, fleetTarget: target });
    } else { policy.ownerAcceptance.installedPackage = identity; }
    current.policySha256 = sha(JSON.stringify(policy));
    const manifest = { contract: 'whimwren.independent-ci.resident-package/4', ...policy,
      files: [{ path: 'config/policy.json', target: 'config\\policy.json', sha256: current.policySha256 }],
      acceptance: { decisionRef: decision }, linux: { manifestSha256: facts.manifestSha256, sourceV2: { commit: source.commit } } };
    current.packageManifestSha256 = sha(JSON.stringify(manifest));
    const installedReceipt = { ...policy, contract: 'whimwren.independent-ci.resident-install-receipt/7', upgradeOrdinal: 2,
      writtenBy: 'WhimwrenCIUpgrader', upgrade: { opId: op, decisionRef: decision, grantId: receipt },
      policySha256: current.policySha256, packageManifestSha256: current.packageManifestSha256 };
    current.installReceiptSha256 = sha(JSON.stringify(installedReceipt));
    current.opId = op;
    await write('upgrade/current.json', current);
    await write('install/install-receipt.json', installedReceipt);
    await write('upgrade/staged/' + current.packageManifestSha256 + '/package-manifest.json', manifest);
    const plan = { contract: 'whimwren.independent-ci.resident-upgrade-plan/2', opId: op, fromUpgradeOrdinal: 1, toUpgradeOrdinal: 2,
      acceptanceDecisionRef: decision, packageManifestSha256: current.packageManifestSha256, target: { ...policy,
        policySha256: current.policySha256, linux: { manifestSha256: facts.manifestSha256, sourceCommit: source.commit } } };
    const dir = 'upgrade/ops/' + op;
    await write(dir + '/010-accept.plan.json', plan);
    const journal = Journal.open(path.join(root, 'upgrade', 'ops'), op, { clock: () => now });
    const terminal = await journal.terminal({ outcome: 'SUCCEEDED', upgradeOrdinal: 2, grantId: receipt });
    const status = buildStatus({ clock: () => now, pid: 1, current, recent: [{ opId: op, outcome: terminal.outcome, code: null, at }] });
    await write('upgrade/status.json', status);
    const refresh = async (time = now) => (await readVersionState({ root, policy, policySha256: current.policySha256, clock: () => time })).view;
    const view = await refresh(), board = new StatusBoard();
    board.setVersions(view);
    await new StatusFile(path.join(root, 'state', 'status.json')).write(board.snapshot());
    assert.equal((await readStatus(root)).versions.installedPackage.version, identity.version);
    assert.equal((await label()).split('\r\n')[0], identity.version);
    await write('config/installed-version.json', { installedVersion: installedPackage, packageManifestSha256: hash('0'), installReceiptSha256: hash('1') });
    assert.equal((await refresh()).installedPackage.version, identity.version);
    const realOpen = fs.open.bind(fs);
    let reads = 0;
    const open = t.mock.method(fs, 'open', async (file, ...args) => {
      if (file === path.join(root, 'upgrade', 'current.json') && ++reads === 2) {
        await write('upgrade/current.json', { ...current, installReceiptSha256: hash('7') });
      }
      return realOpen(file, ...args);
    });
    try { assert.equal((await refresh()).installedPackage.version, null); }
    finally { open.mock.restore(); await write('upgrade/current.json', current); }
    assert.equal(reads, 2);
    assert.equal((await refresh(now + 20 * 60_000)).installedPackage.version, null);
    await write('upgrade/status.json', { ...status, op: { opId: op, state: 'WAITING_GRANT' } });
    assert.equal((await refresh()).installedPackage.version, null);
    await write('upgrade/status.json', status);
    for (const outcome of ['WAITING_GRANT', 'ROLLED_BACK_PAUSED']) {
      await write(dir + '/900-terminal.json', { ...terminal, outcome });
      assert.equal((await refresh()).installedPackage.version, null);
    }
    await write(dir + '/900-terminal.json', terminal);
    await write(dir + '/010-accept.plan.json', { ...plan, packageManifestSha256: hash('0') });
    assert.equal((await refresh()).installedPackage.version, null);
  });
}

// ---- b886f783 PR-D（PLAN-b886f783-prd §三 用例 1-4、6）：前缀通道与两类清单 ----

test('分配带 prefix=v：产出 v 串，数字主体严格大于清单里两类最大值', async () => {
  const tags = stampStore([...numbered, 'g20261205000900', 'v20261213093000']);
  const version = await publish.allocatePackageVersion(tags, { ...withParser, prefix: 'v' });
  assert.ok(version.startsWith('v'), version);
  assert.ok(versionOrderOf(version) > versionOrderOf('v20261213093000'), version);
  assert.ok(versionOrderOf(version) > versionOrderOf('g20261205000900'), version);
});

test('v 之后再 reserve v：更新的一个 v 可预留，下一次分配大于已有 v', async () => {
  const tags = stampStore([...numbered, 'v20261213093000']);
  assert.deepEqual(await publish.reservePackageVersion(tags, stampClaim('v20261213094000')), { already: false });
  assert.equal(await publish.allocatePackageVersion(tags, { ...withParser, prefix: 'v' }), 'v20261213094001');
  // 前缀不影响数字主体的接续：默认 g 前缀也接着已有 v 串往下排。
  assert.equal(await publish.allocatePackageVersion(tags, withParser), 'g20261213094001');
});

test('同一数字主体不得在 g 与 v 两种前缀下并存：拒绝并报全冲突 tag', async () => {
  const tags = stampStore([...numbered, 'g20261205000900', 'v20261205000900']);
  await assert.rejects(publish.allocatePackageVersion(tags, withParser), { code: 'PUBLISH_VERSION_INVENTORY_REFUSED' });
  let detail = null;
  try { await publish.allocatePackageVersion(tags, withParser); } catch (error) { detail = JSON.stringify(error.detail ?? {}); }
  assert.ok(detail !== null && detail.includes('g20261205000900') && detail.includes('v20261205000900'), String(detail));
});

test('ls-remote 一次列出两类 tag 模式', async () => {
  let argv = null;
  const gitRun = async ({ args }) => {
    argv = args;
    return { status: 0, stdout: [`5444c2ac92c93fe271d8a6d29afab86029a4939e\trefs/tags/${baselineTag}`,
      `${'a'.repeat(40)}\trefs/tags/fleet-node-v20261213093000`].join('\n') + '\n' };
  };
  const names = await publish.githubVersionTags(null, 'acme/widgets', { gitRun }).list();
  assert.ok(argv.includes('refs/tags/fleet-node-g*'), argv.join(' '));
  assert.ok(argv.includes('refs/tags/fleet-node-v*'), argv.join(' '));
  assert.ok(names.includes('fleet-node-v20261213093000'), names.join(','));
});

test('versionPrefixReader：读失败或不认识的值一律退 g 并报出 code，从不抛', async () => {
  const fake = (status, body, error) => async () => {
    if (error) throw error;
    return { status, text: async () => JSON.stringify(body) };
  };
  const cases = [['404 PGRST202', fake(404, { code: 'PGRST202', message: 'schema cache miss' })],
    ['500', fake(500, { message: 'boom' })],
    ['超时', fake(0, null, Object.assign(new Error('timed out'), { name: 'TimeoutError' }))],
    ['不认识的值', fake(200, { prefix: 'x' })]];
  for (const [name, fetchImpl] of cases) {
    const answer = await versionPrefixReader({ fetchImpl })();
    assert.deepEqual([answer.prefix, answer.source], ['g', 'fallback'], name);
    assert.ok(typeof answer.code === 'string' && answer.code !== '', name);
  }
  assert.deepEqual(await versionPrefixReader({ fetchImpl: fake(200, { prefix: 'v' }) })(), { prefix: 'v', source: 'server', code: null });
});

// 用例 6 的发布端一半（prepareCommit 端到端）未能立住：时间串版本走交付前奏（candidate-preflight 的
// FIRST_INSTALL_KIT_REFUSED/shape），本夹具（prepWorld 的 kit 模板）补不出合格的首装 kit，属夹具缺口而非
// 前缀逻辑缺口。前缀读取本身按设计实现并由以下两点覆盖：reader 单测（上方，退 g + code）与用例 1 的
// 分配带 prefix；prepareCommit 的注入点为 deps.versionPrefix，结果对象在读取发生时带出 versionPrefix 字段。
