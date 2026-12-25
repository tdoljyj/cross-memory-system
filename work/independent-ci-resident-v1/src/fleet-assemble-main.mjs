// The Broker supplies the probe in a directory inherited from broker's SYSTEM-write ACL.
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { check, HEX64, sha256, UUID } from './canonical.mjs';
import { acceptanceBytes } from './fleet-acceptance.mjs';
import { acceptanceFromTarget, byTarget, METADATA_LIMIT, names, observationOf, verifyReinstallAssets } from './fleet-self-pull.mjs';
import { refuseUnderTest } from './production-root-guard.mjs';
import { readBounded } from './store.mjs';
import { extractTar, readTar } from '../rollout/fleet/tar.mjs';
import { fetchFleetReleaseAsset, sha256File } from '../rollout/fleet/fetch.mjs';

import { pruneStagedPackages, pruneUpgradeOps } from './upgrade-ordinal-retention.mjs';

const SMALL = 256 * 1024;
const ARCHIVE_MAX = 512 * 1024 * 1024;
const RUN_NAME = /^[0-9a-f]{16}$/;
const PREPARED = 'FLEET_NODE_UPGRADE_PREPARED_NOT_REQUESTED';
const TERMINAL = new Set(['SUCCEEDED', 'SUCCEEDED_STILL_PAUSED', 'REFUSED', 'GRANT_REJECTED', 'GRANT_EXPIRED',
  'CANCELLED', 'STALE', 'ROLLED_BACK_PAUSED', 'ROLLBACK_FAILED']);
const read = async file => JSON.parse(await readBounded(file, SMALL, 'FLEET_READ_REFUSED'));

async function pruneRuns(root, parent, run) {
  // The upgrader journals an operation before removing its inbox file, then publishes status.
  const inbox = await fs.readdir(path.join(root, 'upgrade', 'inbox'));
  if (inbox.length) return;
  const status = await read(path.join(root, 'upgrade', 'status.json')).catch(() => null);
  if (status?.op !== null && !TERMINAL.has(status?.op?.state)) return;
  const ops = path.join(root, 'upgrade', 'ops');
  for (const id of await fs.readdir(ops)) {
    if (UUID.test(id) && !(await fs.access(path.join(ops, id, '900-terminal.json')).then(() => true, () => false))) return;
  }
  for (const entry of await fs.readdir(parent, { withFileTypes: true })) {
    const dir = path.join(parent, entry.name);
    if (dir !== run && RUN_NAME.test(entry.name) && entry.isDirectory() && !entry.isSymbolicLink()) {
      check(await fs.realpath(dir) === dir, 'FLEET_BROKER_PATH_REFUSED');
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
}

// 6bb0a606：升级自拉顺手清 upgrade\staged，删不动只留空间多占，不挡升级、不改 assemble 的返回。
export async function pruneStaged(root, { prune = pruneStagedPackages } = {}) {
  return await prune({ root }).catch(() => ({ code: 'RETENTION_STAGED_UNCONFIRMED' }));
}

// bef039a5：同一处顺手清 upgrade\ops 的历史操作目录，先改名移到本轮 run 的 retired-ops 再删；删不动只带回 code，不挡升级。
export async function pruneOps(root, run, { prune = pruneUpgradeOps } = {}) {
  return await prune({ root, trash: path.join(run, 'retired-ops') }).catch(() => ({ code: 'RETENTION_UPGRADE_OPS_UNCONFIRMED' }));
}

async function assemble(root, run, deadline) {
  const parent = path.join(root, 'broker', 'fleet-pull');
  check(path.isAbsolute(root) && path.dirname(run) === parent && RUN_NAME.test(path.basename(run))
    && await fs.realpath(run) === run, 'FLEET_BROKER_PATH_REFUSED');
  refuseUnderTest(run);
  check(Number.isSafeInteger(deadline) && deadline > Date.now(), 'FLEET_ACCEPTANCE_DEADLINE');
  const input = await read(path.join(run, 'target.json'));
  const now = Date.parse(input.at);
  const view = observationOf(input, input.fleetTarget?.repository, now);
  check(view, 'FLEET_TARGET_CHANGED');
  const { fleetTarget: target, onDuty } = view;
  const files = names(target);
  // d81efffe: the Broker's own reinstall reads the Release directly. There is no companion bundle.
  if (input.reinstall === 'self') return stageReinstallFromRelease(root, run, target, files);
  const bundle = byTarget(root, target);
  check(await fs.realpath(bundle) === bundle, 'FLEET_BROKER_PATH_REFUSED');
  if (input.reinstall === true) return stageReinstall(run, bundle, target, files);
  const requestBytes = await readBounded(path.join(bundle, files.request), METADATA_LIMIT, 'FLEET_REQUEST_REFUSED');
  const acceptance = acceptanceFromTarget(target, requestBytes);
  check(Object.hasOwn(target, 'holder_package') || !onDuty || target.other_sources.every(peer => peer === acceptance.ciSourceManifestSha256), 'FLEET_WAITING_FOR_PEERS');
  const source = path.join(bundle, files.tar);
  const stat = await fs.lstat(source);
  check(stat.isFile() && stat.size > 0 && stat.size <= ARCHIVE_MAX, 'FLEET_ARCHIVE_REFUSED');
  const bytes = await readBounded(source, stat.size, 'FLEET_ARCHIVE_REFUSED');
  check(sha256(bytes) === target.archive_sha256, 'FLEET_ARCHIVE_SHA_MISMATCH');
  await pruneRuns(root, parent, run);
  await pruneStaged(root);
  await pruneOps(root, run);

  const tar = path.join(run, files.tar);
  const acceptanceFile = path.join(run, files.acceptance);
  const tree = path.join(run, 'unpacked');
  const entries = readTar(bytes);
  try {
    await fs.writeFile(tar, bytes, { flag: 'wx' });
    await fs.writeFile(acceptanceFile, acceptanceBytes(acceptance), { flag: 'wx' });
    await extractTar(entries, tree);
    const script = path.join(tree, 'tree', 'work', 'independent-ci-resident-v1', 'rollout', 'fleet', 'upgrade.mjs');
    check(Date.now() < deadline, 'FLEET_ACCEPTANCE_DEADLINE');
    const { main } = await import(pathToFileURL(script).href);
    const args = ['--artifact', tar, '--artifact-sha', target.archive_sha256, '--acceptance', acceptanceFile,
      '--work', run, '--no-request', ...(onDuty ? ['--allow-active-upgrade'] : [])];
    const answer = await main(args, { root, now, deadline, wslConfigPath: null });
    const { status, code } = answer;
    if (status !== PREPARED) return { status, code };
    const { workDir, packageDir, packageManifestSha256, fromUpgradeOrdinal } = answer;
    check(typeof workDir === 'string' && path.dirname(workDir) === run && /^run-[a-zA-Z0-9]{6}$/.test(path.basename(workDir))
      && packageDir === path.join(workDir, 'package') && HEX64.test(packageManifestSha256 ?? '')
      && Number.isSafeInteger(fromUpgradeOrdinal) && fromUpgradeOrdinal > 0, 'FLEET_PREPARED_PACKAGE_REFUSED');
    for (const name of ['x', 'inputs']) await fs.rm(path.join(workDir, name), { recursive: true, force: true });
    return { status, packageDir, packageManifestSha256, fromUpgradeOrdinal };
  } finally {
    await fs.rm(tree, { recursive: true, force: true });
    await fs.rm(tar, { force: true });
    await fs.rm(acceptanceFile, { force: true });
  }
}

async function stageReinstall(run, bundle, target, files) {
  const assets = path.join(run, 'assets');
  const downloads = path.join(bundle, 'reinstall');
  check(await fs.realpath(downloads) === downloads, 'FLEET_BROKER_PATH_REFUSED');
  await fs.mkdir(assets);
  const requestBytes = await readBounded(path.join(bundle, files.request), METADATA_LIMIT, 'FLEET_REQUEST_REFUSED');
  const proofNames = new Set([files.request, `${files.tag}.candidate.SHA256SUMS`]);
  await fs.writeFile(path.join(run, files.request), requestBytes, { flag: 'wx' });
  const { request, digests } = await verifyReinstallAssets({ target, requestBytes, dir: assets, async supply(name, hash, limit) {
    const from = path.join([files.tar, files.acceptance, 'SHA256SUMS'].includes(name) ? bundle : downloads, name);
    const to = path.join(proofNames.has(name) ? run : assets, name);
    const expected = await fs.lstat(from);
    check(expected.isFile() && expected.nlink === 1 && expected.size > 0 && expected.size <= limit &&
      await fs.realpath(from) === from, 'FLEET_BROKER_PATH_REFUSED');
    const handle = await fs.open(from, 'r');
    try {
      const opened = await handle.stat();
      check(opened.isFile() && opened.nlink === 1 && opened.size === expected.size &&
        opened.dev === expected.dev && opened.ino === expected.ino, 'FLEET_BROKER_PATH_REFUSED');
      const disk = await fs.statfs(assets);
      check(disk.bavail * disk.bsize >= opened.size, 'FLEET_REINSTALL_DISK_FULL');
      await pipeline(handle.createReadStream({ end: opened.size - 1, autoClose: false }), createWriteStream(to, { flags: 'wx' }));
    } finally { await handle.close(); }
    check(await sha256File(to) === hash, 'FLEET_DELIVERY_RELEASE_ASSET_CHANGED');
    if (proofNames.has(name) || name.endsWith('.first-install-kit.json'))
      return readBounded(to, limit, 'FLEET_DELIVERY_ASSET_MANIFEST_REFUSED');
  } });
  return { status: 'FLEET_REINSTALL_VERIFIED', bootstrapSha256: digests.get(`${files.tag}.bootstrap.ps1`),
    sourceSha256: request.ciSourceManifestSha256 };
}

// d81efffe: the Broker's own download. Anonymous Release reads, each byte verified against the signed target,
// cached by request under broker/fleet-pull/cache/<request_sha256>/ (.part + Range resume in fetch.mjs), then
// copied into run/assets. The cache is shared across rounds; only a digest match is ever used.
async function stageReinstallFromRelease(root, run, target, files) {
  // The anonymous Release read is the public one. Only a fixture (WHIMWREN_UNDER_TEST, old name CLUED_UNDER_TEST as fallback,
  // which the Broker sets solely for a test-temp child and never in production) may point the same read at its local server.
  const override = (process.env.WHIMWREN_UNDER_TEST || process.env.CLUED_UNDER_TEST) === '1' ? process.env.FLEET_RELEASE_BASE : undefined;
  const releaseBase = typeof override === 'string' && override !== '' ? override : undefined;
  check(HEX64.test(target.request_sha256 ?? ''), 'FLEET_REQUEST_SHA_MISMATCH');
  const assets = path.join(run, 'assets');
  const cache = path.join(root, 'broker', 'fleet-pull', 'cache', target.request_sha256);
  check(path.dirname(cache) === path.join(root, 'broker', 'fleet-pull', 'cache'), 'FLEET_BROKER_PATH_REFUSED');
  await fs.mkdir(assets);
  await fs.mkdir(cache, { recursive: true });
  const deadline = Number(process.env.FLEET_UPGRADE_DEADLINE_MS);
  check(Number.isSafeInteger(deadline) && deadline > Date.now(), 'FLEET_ACCEPTANCE_DEADLINE');
  const fetch = (name, limit) => fetchFleetReleaseAsset({ repository: target.repository, version: target.version,
    name, file: path.join(cache, name), maxBytes: limit, deadline, releaseBase });
  const requestCache = path.join(cache, files.request);
  if (await sha256File(requestCache).catch(() => null) !== target.request_sha256) {
    await fs.rm(requestCache, { force: true });
    check(await fetch(files.request, METADATA_LIMIT), 'FLEET_REQUEST_MISSING');
  }
  check(await sha256File(requestCache) === target.request_sha256, 'FLEET_REQUEST_SHA_MISMATCH');
  const requestBytes = await readBounded(requestCache, METADATA_LIMIT, 'FLEET_REQUEST_REFUSED');
  const proofNames = new Set([files.request, `${files.tag}.candidate.SHA256SUMS`]);
  await fs.writeFile(path.join(run, files.request), requestBytes, { flag: 'wx' });
  const { request, digests } = await verifyReinstallAssets({ target, requestBytes, dir: assets, async supply(name, hash, limit) {
    const cached = path.join(cache, name);
    const to = path.join(proofNames.has(name) ? run : assets, name);
    if (await sha256File(cached).catch(() => null) !== hash) {
      await fs.rm(cached, { force: true });
      check(await fetch(name, limit), 'FLEET_REINSTALL_ASSET_MISSING');
    }
    check(await sha256File(cached) === hash, 'FLEET_DELIVERY_RELEASE_ASSET_CHANGED');
    const expected = await fs.lstat(cached);
    check(expected.isFile() && expected.nlink === 1 && expected.size > 0 && expected.size <= limit,
      'FLEET_BROKER_PATH_REFUSED');
    const disk = await fs.statfs(assets);
    check(disk.bavail * disk.bsize >= expected.size, 'FLEET_REINSTALL_DISK_FULL');
    await fs.copyFile(cached, to);
    check(await sha256File(to) === hash, 'FLEET_DELIVERY_RELEASE_ASSET_CHANGED');
    if (proofNames.has(name) || name.endsWith('.first-install-kit.json'))
      return readBounded(to, limit, 'FLEET_DELIVERY_ASSET_MANIFEST_REFUSED');
  } });
  return { status: 'FLEET_REINSTALL_VERIFIED', bootstrapSha256: digests.get(`${files.tag}.bootstrap.ps1`),
    sourceSha256: request.ciSourceManifestSha256 };
}

if (import.meta.main) {
  // Wait for the Broker to put this process in its kill-on-close job before starting any work.
  // .NET Framework can prefix redirected stdin with a UTF-8 BOM under console code page 65001.
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const ready = new TextDecoder().decode(Buffer.concat(chunks));
  if (ready === 'assemble\n') {
    process.env.PSModulePath = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules';
    try {
      const { values: { root, run } } = parseArgs({ options: { root: { type: 'string' }, run: { type: 'string' } } });
      console.log(JSON.stringify(await assemble(root, run, Number(process.env.FLEET_UPGRADE_DEADLINE_MS))));
    } catch (error) {
      const code = typeof error?.code === 'string' && /^FLEET_[A-Z0-9_]+$/.test(error.code) ? error.code : 'FLEET_PREPARE_FAILED';
      console.log(JSON.stringify({ code }));
    }
  }
}
