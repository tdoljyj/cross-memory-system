// The Broker's signed probe is the authority. The companion only supplies Release bytes.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { check, HEX64, sha256, UUID } from './canonical.mjs';
import { writeObservation } from './connection-renewal.mjs';
import { acceptanceBytes, acceptanceCandidatesOf, REQUEST_CONTRACT, REQUEST_FLEET_REFS } from './fleet-acceptance.mjs';
import { freshDeliveryTime } from './fleet-delivery-evidence.mjs';
import { refuseUnderTest } from './production-root-guard.mjs';
import { readBounded } from './store.mjs';
import { ownInstallHold } from './install-hold.mjs';
import { readUpgradeOps } from './upgrade-ops.mjs';
import { versionOrderOf } from './selfcheck.mjs';
import { fetchFleetReleaseAsset, restoreTransport, sha256File, TRANSPORT } from '../rollout/fleet/fetch.mjs';
import { deliveryAssetManifestName, deliveryDigests, IMAGE_STORE_TAG, NODE_ENTRY, storeAssetName } from '../rollout/fleet/delivery-assets.mjs';
import { readTar } from '../rollout/fleet/tar.mjs';

const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const REPO = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
const OBSERVATION_AGE = 15 * 60_000;
const RETRY = 60_000;
const LIMIT = 30 * 60_000;
const REPULL = 'FLEET_UPGRADE_ROLLBACK_REPULL'; // 台账 REQUESTED 的 code：这次请求是回滚失败后的重拉
const SMALL = 256 * 1024; // local state files only; the release's metadata files, acceptance-request.json included, use METADATA_LIMIT
const LEGACY_CACHE_SCAN = 64;
const LEGACY_BASE_CANDIDATES = 4;
const MOVING = new Set(['WAITING_GRANT', 'WAITING_DRAIN', 'DEFERRED', 'RUNNING', 'ROLLING_BACK']);
const TARGET_FIELDS = ['repository', 'version', 'grant_id', 'receipt_id', 'accepted_at',
  'request_sha256', 'archive_sha256', 'acceptance_sha256'];
export const targetFingerprint = target => Object.fromEntries(TARGET_FIELDS.map(field => [field, target[field] ?? null]));
export const matchesFleetTarget = (fingerprint, target) => !!target && TARGET_FIELDS.every(field =>
  fingerprint?.[field] === (target[field] ?? null));
// 版本 ≥ 25 才要封存封条；读不出版本串时按不需要封存（与旧行为一致）。
const needsSeal = target => (versionOrderOf(target.version) ?? 0n) >= 25n;
const read = async (filename, limit = SMALL) => {
  try { return JSON.parse(await readBounded(filename, limit, 'FLEET_READ_REFUSED')); }
  catch { return null; }
};

// d81efffe：已装版本。带外重装（bootstrap -From）不产生 Broker 投递证据链，台账到不了 CURRENT；已装版本以本机版本串为准：
// install\install-receipt.json（bootstrap 的安装回执）与 config\installed-version.json（首装/升级的已装标记）各带一个已装记录。
// 回执的键是 installedPackage（回执合同不改），标记的键是 installedVersion。
// upgrade\current.json 只有本机升级序号与摘要、没有版本串，不参与。
const INSTALLED_RECORD_FILES = [[['install', 'install-receipt.json'], 'installedPackage'], [['config', 'installed-version.json'], 'installedVersion']];
async function installedPackageVersion(root) {
  for (const [parts, key] of INSTALLED_RECORD_FILES) {
    const doc = await read(path.join(root, ...parts), 1024 * 1024);
    const version = doc?.[key]?.version;
    if (versionOrderOf(version) !== null) return version;
  }
  return null;
}
// 已装达到目标版本：两者都是版本串且已装版本不低于目标。读不出版本串即按未达到（保守，不收口）。
async function installedReached(root, version) {
  const target = versionOrderOf(version);
  if (target === null) return false;
  const installed = versionOrderOf(await installedPackageVersion(root));
  return installed !== null && installed >= target;
}

function saneTarget(target, repository) {
  return REPO.test(repository) && target?.repository === repository && VERSION.test(target.version ?? '')
    && HEX64.test(target.archive_sha256 ?? '') && HEX64.test(target.request_sha256 ?? '')
    && (!needsSeal(target) || HEX64.test(target.acceptance_sha256 ?? ''))
    && UUID.test(target.grant_id ?? '') && UUID.test(target.receipt_id ?? '')
    && typeof target.accepted_at === 'string' && Number.isFinite(Date.parse(target.accepted_at));
}

export function observationOf(value, repository, now) {
  const at = Date.parse(value?.at);
  const target = value?.fleetTarget;
  if (!Number.isFinite(at) || at > now || now - at > OBSERVATION_AGE || value.code !== null
    || typeof value.onDuty !== 'boolean' || !saneTarget(target, repository)
    || Date.parse(target.accepted_at) > now || !Array.isArray(target.other_sources) || target.other_sources.length > 2
    || target.other_sources.some(source => source !== null && !HEX64.test(source))) return null;
  // Keep the broker object intact: the heartbeat hashes the whole observation.
  const delivery = value.delivery;
  return { at: value.at, code: null, onDuty: value.onDuty, fleetTarget: target,
    delivery: delivery && typeof delivery === 'object' && !Array.isArray(delivery) ? delivery : null,
    deliveryCode: typeof value.deliveryCode === 'string' ? value.deliveryCode : null,
    // def82806: which process failed the lock check, and why. Host-local only; never part of the delivery evidence.
    deliveryRefusals: Array.isArray(value.deliveryRefusals) ? value.deliveryRefusals : null };
}

export function acceptanceFromTarget(target, bytes) {
  check(sha256(bytes) === target.request_sha256, 'FLEET_REQUEST_SHA_MISMATCH');
  const r = JSON.parse(bytes);
  check(r?.contract === REQUEST_CONTRACT && r.repository === target.repository && r.version === target.version
    && r.archive_sha256 === target.archive_sha256 && /^[0-9a-f]{40}$/.test(r.commit ?? '')
    && HEX64.test(r.ciSourceManifestSha256 ?? '') && HEX64.test(r.firstInstallKitSha256 ?? '')
    && REQUEST_FLEET_REFS.every(key => key === 'formalRoles' ? r.fleetRefs?.[key] && typeof r.fleetRefs[key] === 'object' && !Array.isArray(r.fleetRefs[key])
      : UUID.test(r.fleetRefs?.[key] ?? '')),
  'FLEET_REQUEST_REFUSED');
  // Match seal's seconds precision, including PostgREST's offsets and fractional seconds.
  const at = Date.parse(target.accepted_at);
  const acceptedAt = new Date(Math.floor(at / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  // B7 rename: the sealed hash says which name a sealed version's acceptance carries; an unsealed version (before order 25) was
  // published before the rename, so its acceptance carries the clued name its own package reads.
  const [current, legacy] = acceptanceCandidatesOf(r, { decision: target.grant_id, receipt: target.receipt_id, acceptedAt });
  const acceptance = !needsSeal(target) ? legacy : [current, legacy].find(a => sha256(acceptanceBytes(a)) === target.acceptance_sha256);
  check(acceptance, 'FLEET_ACCEPTANCE_SEAL_MISMATCH');
  return acceptance;
}

export const byTarget = (root, target) => path.join(root, 'bundles', 'fleet-pull', target.request_sha256);
export const names = target => {
  const tag = `fleet-node-${target.version}`;
  return { tag, tar: `${tag}.tar`, request: `${tag}.acceptance-request.json`, acceptance: `${tag}.acceptance.json` };
};

// 发布元数据（候选清单、kit、release.json、各 SHA256SUMS、acceptance.json）整读进内存或交给 bootstrap 的 JSON 读取器：
// 16 MiB 是 bootstrap 的 JSON 读取上限，更大也装不上。这是内存界，完整性靠摘要。
export const METADATA_LIMIT = 16 * 1024 * 1024;
const RELEASE_ASSET_LIMIT = 2 ** 31 - 1; // Release 单资产必须小于 2 GiB
// 节点入口资产（NODE_ENTRY）以已验 tar 里同名条目的确切字节数为界：资产须与条目逐字节相同，多一个字节就是错的。
const assetLimit = (name, files, entrySizes) => name === files.tar ? TRANSPORT.archiveMax
  : name.startsWith('role-image-') ? RELEASE_ASSET_LIMIT
    : entrySizes.get(name) ?? METADATA_LIMIT;
const terminalDownload = new Set(['FLEET_REINSTALL_MANIFEST_REQUIRED', 'FLEET_DELIVERY_ASSET_MANIFEST_REFUSED',
  'FLEET_DELIVERY_RELEASE_ASSET_CHANGED', 'FLEET_REINSTALL_ASSET_MISSING', 'FLEET_REINSTALL_ENTRY_CHANGED',
  'FIRST_INSTALL_KIT_IMAGES_REFUSED', 'FETCH_ASSET_TOO_LARGE', 'EACCES', 'EPERM']);

export async function verifyReinstallAssets({ target, requestBytes, dir, supply }) {
  acceptanceFromTarget(target, requestBytes);
  const request = JSON.parse(requestBytes);
  check(HEX64.test(target.acceptance_sha256 ?? '') && HEX64.test(request.deliveryAssetsSha256 ?? ''),
    'FLEET_REINSTALL_MANIFEST_REQUIRED');
  const files = names(target);
  const manifest = await supply(deliveryAssetManifestName(target.version), request.deliveryAssetsSha256, METADATA_LIMIT);
  const kit = await supply(`${files.tag}.first-install-kit.json`, request.firstInstallKitSha256, METADATA_LIMIT);
  const digests = deliveryDigests(request, manifest, kit);
  await supply(files.acceptance, target.acceptance_sha256, METADATA_LIMIT);
  // The tar first: its verified entries give the node-entry assets their exact size before any of them is fetched.
  await supply(files.tar, digests.get(files.tar), TRANSPORT.archiveMax);
  const tar = await readBounded(path.join(dir, files.tar), TRANSPORT.archiveMax, 'FLEET_ARCHIVE_REFUSED');
  check(sha256(tar) === target.archive_sha256, 'FLEET_ARCHIVE_SHA_MISMATCH');
  const entries = readTar(tar);
  const entrySizes = new Map();
  for (const [suffix, entry] of Object.entries(NODE_ENTRY)) {
    const name = `${files.tag}.${suffix}`;
    const data = entries.find(value => value.path === entry)?.data;
    check(data && sha256(data) === digests.get(name), 'FLEET_REINSTALL_ENTRY_CHANGED');
    entrySizes.set(name, data.length);
  }
  for (const [name, hash] of digests) {
    if (name === files.tar || name.endsWith('.first-install-kit.json')) continue;
    await supply(name, hash, assetLimit(name, files, entrySizes));
  }
  return { request, digests };
}

// d81efffe: the anonymous Release supply, shared by the companion and the Broker's own download child.
// Cache first, by digest; a role image may also come once from the shared store. Wrong bytes are refused.
export function releaseReinstallSupply({ target, dir, fetch, fetchStored }) {
  const destination = path.join(dir, 'reinstall');
  const files = names(target);
  return async (name, hash, limit) => {
    await fs.mkdir(destination, { recursive: true });
    const cached = path.join(dir, name);
    const file = [files.tar, files.acceptance, 'SHA256SUMS'].includes(name) ? cached : path.join(destination, name);
    if (await sha256File(file).catch(() => null) !== hash) {
      // A role image is kept once by its digest in the shared store; only when the store has none (404) is the version's Release read.
      // Wrong bytes from either are refused: the name is the digest, so no other source is tried.
      const fetched = name !== files.tar && name !== files.acceptance && (name.startsWith('role-image-')
        && await fetchStored(storeAssetName(hash), limit, file) || await fetch(name, limit, file));
      check(fetched, 'FLEET_REINSTALL_ASSET_MISSING');
      check(await sha256File(file) === hash, 'FLEET_DELIVERY_RELEASE_ASSET_CHANGED');
    }
    return name.endsWith('.candidate.SHA256SUMS') || name.endsWith('.first-install-kit.json')
      ? readBounded(file, limit, 'FLEET_DELIVERY_ASSET_MANIFEST_REFUSED') : undefined;
  };
}

async function downloadReinstall(root, target, dir, fetch, fetchStored, clock) {
  const state = path.join(dir, 'reinstall.json');
  const saved = await read(state);
  if (matchesFleetTarget(saved?.targetFingerprint, target) && (saved.ready || saved.terminal || clock() < saved.retryAt)) return;
  const projection = { targetFingerprint: targetFingerprint(target) };
  const destination = path.join(dir, 'reinstall');
  const files = names(target);
  try {
    await fs.mkdir(destination, { recursive: true });
    const requestBytes = await readBounded(path.join(dir, files.request), METADATA_LIMIT, 'FLEET_REQUEST_REFUSED');
    await verifyReinstallAssets({ target, requestBytes, dir, supply: releaseReinstallSupply({ target, dir, fetch, fetchStored }) });
    const latest = (await read(path.join(root, 'state', 'fleet-target.json')))?.fleetTarget;
    if (matchesFleetTarget(targetFingerprint(target), latest)) await writeObservation(state, { ...projection, ready: true });
  } catch (error) {
    const code = codeOf(error, 'FLEET_REINSTALL_DOWNLOAD_FAILED');
    await writeObservation(state, { ...projection, code, terminal: terminalDownload.has(code), retryAt: clock() + RETRY });
  }
}

// The delta base is whatever version the descriptor names (fetch.mjs checks it is older and verifies its bytes).
async function previousTars({ root, repository, version: previous, pointer }) {
  const tar = names({ version: previous }).tar;
  const cached = await read(pointer, TRANSPORT.metaMax);
  const exists = file => fs.stat(file).then(stat => stat.isFile(), () => false);
  if (cached?.repository === repository && cached.version === previous && HEX64.test(cached.request_sha256 ?? '')) {
    const file = path.join(byTarget(root, cached), tar);
    if (await exists(file)) return [file];
  }
  // Before the pointer existed, companion used the same request-SHA folders.
  // Probe a bounded number of them. The caller verifies each candidate's hash.
  const candidates = [];
  const parent = path.dirname(pointer);
  try {
    const entries = await fs.opendir(parent);
    let scanned = 0;
    for await (const entry of entries) {
      if (++scanned > LEGACY_CACHE_SCAN || candidates.length === LEGACY_BASE_CANDIDATES) break;
      if (!entry.isDirectory() || !HEX64.test(entry.name)) continue;
      const file = path.join(parent, entry.name, tar);
      if (await exists(file)) candidates.push(file);
    }
  } catch { /* Cache discovery is optional. */ }
  return candidates;
}

// An independent companion lane. The download is credentialless. Only the optional upload uses
// the companion's existing GitHub session, and neither its timing nor its result gates the resident.
export function companionSelfPull({ root, repository, clock = Date.now, download = fetchFleetReleaseAsset, upload = async () => {} }) {
  let done = null;
  let next = 0;
  const basePointer = path.join(root, 'bundles', 'fleet-pull', 'transport-base.json');
  return async () => {
    if (clock() < next) return;
    const observation = observationOf(await read(path.join(root, 'state', 'fleet-target.json')), repository, clock());
    if (!observation) return;
    const target = observation.fleetTarget;
    const dir = byTarget(root, target);
    refuseUnderTest(dir);
    const files = names(target);
    const deadline = clock() + LIMIT;
    const fetch = (name, maxBytes = METADATA_LIMIT, file = path.join(dir, name), stop = deadline) =>
      download({ repository, version: target.version, name, file, maxBytes, deadline: stop });
    const fetchStored = (name, maxBytes, file) =>
      download({ repository, version: target.version, tag: IMAGE_STORE_TAG, name, file, maxBytes, deadline });
    try {
      if (matchesFleetTarget(done, target)) {
        const ledger = await read(path.join(root, 'state', 'fleet-pull.json'));
        if (ledger?.phase === 'NEEDS_REINSTALL' && ledger.reinstall && matchesFleetTarget(ledger.targetFingerprint, target))
          await downloadReinstall(root, target, dir, fetch, fetchStored, clock);
        return;
      }
      await fs.mkdir(dir, { recursive: true });
      const requestFile = path.join(dir, files.request);
      if (await sha256File(requestFile).catch(() => null) !== target.request_sha256) {
        check(await fetch(files.request, METADATA_LIMIT), 'FLEET_REQUEST_MISSING');
      }
      const acceptance = acceptanceFromTarget(target, await readBounded(requestFile, METADATA_LIMIT, 'FLEET_REQUEST_REFUSED'));
      if (needsSeal(target)) {
        const file = path.join(dir, files.acceptance);
        if (await sha256File(file).catch(() => null) !== target.acceptance_sha256) {
          check(await fetch(files.acceptance, METADATA_LIMIT), 'FLEET_ACCEPTANCE_ASSET_MISSING');
        }
        check(await sha256File(file) === target.acceptance_sha256, 'FLEET_ACCEPTANCE_SEAL_MISMATCH');
      }
      const tar = path.join(dir, files.tar);
      const ready = path.join(dir, 'ready.json');
      if (await sha256File(tar).catch(() => null) !== target.archive_sha256) {
        await fs.rm(ready, { force: true });
        check(await fetch('SHA256SUMS', METADATA_LIMIT), 'FLEET_SUMS_MISSING');
        const sums = (await readBounded(path.join(dir, 'SHA256SUMS'), METADATA_LIMIT, 'FLEET_SUMS_REFUSED')).toString('utf8');
        check(sums.split(/\r?\n/).some(line => line === `${target.archive_sha256}  ${files.tar}`), 'FLEET_SUMS_MISMATCH');
        const restored = await restoreTransport({ repository, version: target.version, archiveSha256: target.archive_sha256,
          dir, baseFilesOf: baseVersion => previousTars({ root, repository, version: baseVersion, pointer: basePointer }), deadline, now: clock, fetchAsset: (name, file, maxBytes, stop) => fetch(name, maxBytes, file, stop) });
        if (!restored) {
          check(await fetch(files.tar, TRANSPORT.archiveMax), 'FLEET_ARCHIVE_MISSING');
          const valid = await sha256File(tar) === target.archive_sha256;
          if (!valid) await fs.rm(tar, { force: true });
          check(valid, 'FLEET_ARCHIVE_SHA_MISMATCH');
        }
      }
      await writeObservation(ready, { grantId: target.grant_id });
      // The pointer is only a lookup hint; the next delta re-hashes the base.
      if (versionOrderOf(target.version) !== null) {
        await writeObservation(basePointer, { repository, version: target.version, request_sha256: target.request_sha256 }).catch(() => {});
      }
      done = targetFingerprint(target);
      // Existing acceptance bytes are never the authority and are never overwritten on the Release.
      if (!needsSeal(target) && !(await fetch(files.acceptance, METADATA_LIMIT))) {
        const file = path.join(dir, files.acceptance);
        await fs.writeFile(file, acceptanceBytes(acceptance));
        await upload({ tag: files.tag, file });
      }
    } catch (error) {
      next = clock() + RETRY;
      try { await writeObservation(path.join(dir, 'download.json'), { code: codeOf(error, 'FLEET_DOWNLOAD_FAILED') }); } catch { /* retry remains bounded */ }
    }
  };
}

const codeOf = (error, fallback) => typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,79}$/.test(error.code) ? error.code : fallback;
const codesOf = answer => Array.isArray(answer?.codes) && answer.codes.length > 0 && answer.codes.length <= 8
  && answer.codes.every(code => typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,79}$/.test(code)) ? answer.codes : undefined;

export async function dropFleetRequest(root, id, payload) {
  const dir = path.join(root, 'broker', 'requests');
  refuseUnderTest(dir);
  await fs.writeFile(path.join(dir, `${id}.json`), JSON.stringify(payload), { flag: 'wx' });
}

const DELIVERY_ROOT = 'C:\\ProgramData\\WhimwrenFleetDelivery';
const REINSTALL_CONTRACT = 'whimwren.independent-ci.fleet-reinstall/1';
const RESULT_CONTRACT = 'whimwren.independent-ci.fleet-reinstall-result/1';
const RETRY_BROKER = new Set(['RENEW_BUSY', 'FLEET_BROKER_BUSY', 'BROKER_REQUEST_INTERRUPTED_NOT_REPEATED',
  'BROKER_REQUEST_PREDATES_START', 'FLEET_WAITING_FOR_IDLE', 'FLEET_WAITING_FOR_HANDOVER', 'FLEET_MAINTENANCE_BLOCKED',
  'FLEET_REINSTALL_DISK_FULL']);
const exists = file => fs.lstat(file).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});

function attemptInterrupted(at, pid, clock) {
  if (Date.parse(at) < clock() - os.uptime() * 1000) return true;
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (error) { return error.code === 'ESRCH'; }
  return false;
}

async function reinstallProjection(root, deliveryRoot, target, clock) {
  if (!deliveryRoot) return null;
  const pointer = await read(path.join(deliveryRoot, 'pending.json'));
  if (pointer?.contract !== REINSTALL_CONTRACT || !UUID.test(pointer.operationId ?? '') ||
      pointer.requestSha256 !== target.request_sha256 || !matchesFleetTarget(pointer.targetFingerprint, target)) return null;
  const operation = pointer.operationId;
  const result = await read(path.join(deliveryRoot, target.request_sha256, operation, 'result.json'));
  const reply = result?.contract === RESULT_CONTRACT && result.operationId === operation &&
    result.requestSha256 === target.request_sha256 && result.grantId === target.grant_id &&
    result.sourceSha256 === pointer.sourceSha256 && result.nodeId === pointer.nodeId &&
    result.bindingGeneration === pointer.bindingGeneration ? result : null;
  if (reply?.phase === 'FAILED') return { phase: 'FAILED', code: codeOf(reply, 'FLEET_REINSTALL_FAILED'), at: reply.at };
  const current = await read(path.join(root, 'upgrade', 'current.json'));
  const installed = current?.ciSourceManifestSha256 === pointer.sourceSha256 &&
    current.installReceiptSha256 !== pointer.installReceiptSha256;
  if (reply?.phase === 'COMPLETE' && UUID.test(reply.returnReceiptId ?? '') && installed &&
      current.installReceiptSha256 === reply.receiptSha256) {
    const broker = (await read(path.join(root, 'broker', 'renew-ci.json')))?.delivery;
    const linux = await read(path.join(root, 'upgrade', 'mailbox', 'responses', 'version-facts.json'));
    if (broker?.nodeId === reply.nodeId && broker.bindingGeneration === reply.bindingGeneration &&
        broker.installReceiptSha256 === current.installReceiptSha256 && broker.upgradeOrdinal === current.upgradeOrdinal &&
        broker.windowsSourceSha256 === pointer.sourceSha256 && freshDeliveryTime(broker.observedAt, clock()) &&
        linux?.contract === 'whimwren.independent-ci.linux-version-facts/2' &&
        linux.ciSourceManifestSha256 === pointer.sourceSha256 && linux.upgradeOrdinal === current.linux?.upgradeOrdinal &&
        linux.staged === null && linux.pinsOk === true && linux.liveMatchesCurrent === true && freshDeliveryTime(linux.observedAt, clock()))
      return { phase: 'COMPLETE', at: reply.at };
  }
  // d81efffe 返修：带外重装（bootstrap -From）给不出 Broker 结果、回归回执与投递读回，但给得出本机 Linux 实况。
  // 已有 Broker 结果（reply 非 null）时一律走上面的证据链（缺哪样就停在 VERIFYING），这里不收口；
  // 带外收口要求已装版本达标，且 reinstallProjection COMPLETE 路径的 Linux 实况条件逐项合格——
  // 防的是 install-resident.ps1 装包时已把目标版本写进 config\installed-version.json、Linux 还没读回就提前 CURRENT。
  if (reply === null && installed && await installedReached(root, target.version)) {
    const linux = await read(path.join(root, 'upgrade', 'mailbox', 'responses', 'version-facts.json'));
    if (linux?.contract === 'whimwren.independent-ci.linux-version-facts/2' &&
        linux.ciSourceManifestSha256 === pointer.sourceSha256 && linux.upgradeOrdinal === current.linux?.upgradeOrdinal &&
        linux.staged === null && linux.pinsOk === true && linux.liveMatchesCurrent === true &&
        freshDeliveryTime(linux.observedAt, clock()))
      return { phase: 'COMPLETE', at: linux.observedAt };
  }
  if (installed) return { phase: 'VERIFYING' };
  if (reply?.phase === 'INSTALLING' && !attemptInterrupted(reply.at, reply.pid, clock))
    return { phase: 'INSTALLING', at: reply.at };
  // A launch declined at UAC (Win32 1223: no elevated process ran) used up this operation. It is not a failed attempt:
  // the owner is asked once more, and only after leaving and coming back (the away/return marks of the same operator).
  const declined = await read(path.join(deliveryRoot, 'claims', `${operation}.declined.json`), 4096);
  if (declined?.operationId === operation) {
    const spent = await read(path.join(deliveryRoot, 'claims', `${operation}.spent.json`), 4096);
    const launched = await read(path.join(deliveryRoot, 'claims', `${operation}.launched.json`), 4096);
    if (spent?.operationId === operation && launched?.operationId === operation &&
        declined.nonce === spent.nonce && declined.nonce === launched.nonce) {
      const returned = await read(path.join(deliveryRoot, 'claims', `${operation}.return.json`), 4096);
      if (returned?.operationId === operation) return null;
      return { phase: 'WAITING_FOR_OWNER_RETURN', code: 'UAC_DECLINED' };
    }
  }
  const claim = await read(path.join(deliveryRoot, 'claims', `${operation}.json`), 4096);
  const freshHandoff = Date.parse(pointer.expiresAt) > clock();
  if (claim?.operationId === operation && ['PENDING_UAC', 'INSTALLING', 'FAILED', 'PREFLIGHT', 'RETRY_PREFLIGHT'].includes(claim.phase)) {
    // An ongoing preflight can outlast the delivery lease. Refresh that same
    // protected handoff before asking the Broker to launch.
    if (!freshHandoff && ['PREFLIGHT', 'RETRY_PREFLIGHT'].includes(claim.phase)) return null;
    if (['PENDING_UAC', 'INSTALLING'].includes(claim.phase) && attemptInterrupted(claim.at, claim.pid, clock))
      return { phase: 'FAILED', code: 'FLEET_REINSTALL_ATTEMPT_INTERRUPTED', at: claim.at };
    return { phase: claim.phase, code: codeOf(claim, null), at: claim.at };
  }
  return freshHandoff ? { phase: 'WAITING_FOR_OWNER_SESSION' } : null;
}

export function residentSelfPull({ root, repository, clock = Date.now,
  deliveryRoot = process.platform === 'win32' && !process.env.WHIMWREN_UNDER_TEST && !process.env.CLUED_UNDER_TEST && !process.env.NODE_TEST_CONTEXT
    ? DELIVERY_ROOT : null,
  submit = (id, payload) => dropFleetRequest(root, id, payload) }) {
  const at = (...parts) => path.join(root, ...parts);
  const ledger = at('state', 'fleet-pull.json');
  const reservation = at('state', 'fleet-idle.json');
  const observe = async () => observationOf(await read(at('broker', 'renew-ci.json')), repository, clock());
  const response = id => at('broker', 'responses', `${id}.json`);
  const challenge = id => at('broker', 'responses', `${id}.idle`);
  const confirmation = id => at('broker', 'requests', `${id}.idle`);
  const requestFile = id => at('broker', 'requests', `${id}.json`);
  const taken = id => at('broker', 'responses', `${id}.taken`);
  const launchChallenge = at('broker', 'responses', 'reinstall-idle.json');
  // 本节点自己的装后暂停已过时，不挡自拉（src/install-hold.mjs）；别的暂停照旧挡。
  const paused = async () => { const hold = await ownInstallHold(root); return hold.paused && !hold.own; };
  // 本次请求回滚失败的升级操作是不是当前故障（日志里它是 ROLLBACK_FAILED、没有更晚的成功升级取代），且还没重拉过。
  const currentRollbackFailure = async last => last.code !== REPULL
    && ((await readUpgradeOps(root).catch(() => null)) ?? []).some(op => op.opId === last.requestId && op.class === 'held' && op.code === 'ROLLBACK_FAILED');
  let next = 0;
  let relayed;
  let active;
  let idle = null;
  let lease;
  let stopped = false;
  let refusedAt = null;
  const show = async (target, phase, code = null, requestId = null, reinstall = undefined, codes = undefined) => {
    const view = { targetVersion: target.version, grantId: target.grant_id, phase, code, requestId,
      targetFingerprint: targetFingerprint(target),
      ...(codes ? { codes } : {}),
      ...(phase === 'NEEDS_REINSTALL' && needsSeal(target) ? {
        reinstall: { repository: target.repository, archiveSha256: target.archive_sha256,
          requestSha256: target.request_sha256, acceptanceSha256: target.acceptance_sha256, ...reinstall },
      } : {}) };
    if (JSON.stringify(view) !== JSON.stringify(await read(ledger))) await writeObservation(ledger, view);
  };
  async function step() {
    refuseUnderTest(root);
    const view = await observe();
    if (JSON.stringify(view) !== relayed) {
      await writeObservation(at('state', 'fleet-target.json'), view);
      relayed = JSON.stringify(view);
    }
    const last = await read(ledger);
    if (last?.reinstall && !matchesFleetTarget(last.targetFingerprint, view?.fleetTarget)) {
      // d81efffe：台账是旧目标写的。已装版本已达旧台账的 targetVersion（带外重装到位）就收口 CURRENT；
      // 未达到且 Broker 观测着别的对象时删台账（fleetPullView 对缺失返回 null、不发通知）；
      // 观测暂缺（view 为 null）时照旧保留台账、只去掉 reinstall 字段。
      if (await installedReached(root, last.targetVersion)) {
        await show({ version: last.targetVersion, grant_id: last.grantId }, 'CURRENT');
        return;
      }
      if (view) { await fs.rm(ledger, { force: true }); return; }
      delete last.reinstall;
      await writeObservation(ledger, last);
      return;
    }
    if (!view) return;
    const { fleetTarget: target, onDuty } = view;
    const maintenance = target.holder_package?.maintenance;
    const projected = await reinstallProjection(root, deliveryRoot, target, clock);
    // d81efffe：到 CURRENT 的路只有两条——reinstallProjection 的 COMPLETE（含其带外路径：无 Broker 结果、
    // 已装达标且本机 Linux 实况全合格），或根本没有进行中的交付（projected 为 null）且已装版本已达目标。
    // 返修：VERIFYING 不再只凭原始标记收口——install-resident.ps1 装包时就把目标版本写进 config\installed-version.json，
    // Linux 读回之前那不是“已核验的已装包事实”；带外收口移进 reinstallProjection，连同 Linux 实况条件一起核。
    if (projected?.phase === 'COMPLETE'
        || (projected === null && await installedReached(root, target.version))) {
      await show(target, 'CURRENT');
      return;
    }
    if (projected && !last?.reinstall?.refusalId) {
      await show(target, 'NEEDS_REINSTALL', last?.code ?? 'FLEET_NEEDS_REINSTALL', null, projected);
      return;
    }
    if (last?.phase === 'NEEDS_REINSTALL' && matchesFleetTarget(last.targetFingerprint, target) && last.reinstall?.refusalId) {
      const info = last.reinstall;
      const update = (phase, extra = {}) => show(target, 'NEEDS_REINSTALL', last.code, null, { refusalId: info.refusalId, phase, ...extra });
      if (projected && projected.phase !== 'WAITING_FOR_OWNER_SESSION') {
        await update(projected.phase, projected);
        return;
      }
      // 重装不等交接：当班与否都照样提交，节点手上的活随租约到期由别的节点接走。
      const ineligible = maintenance === 'reserve' || maintenance === 'repair' || target.reinstall_eligible !== true;
      if (ineligible && !info.brokerId) {
        const phase = maintenance === 'repair' ? 'REPAIR' :
          maintenance === 'reserve' ? 'WAITING_FOR_HANDOVER' : 'WAITING_FOR_MAINTENANCE';
        await update(phase);
        return;
      }
      if (projected) {
        await update(projected.phase, projected);
        return;
      }
      const canSubmit = async () => !ineligible && idle && !stopped &&
        !MOVING.has((await read(at('upgrade', 'status.json')))?.op?.state) && !(await paused());
      const deliver = async id => {
        try { await submit(id, { kind: 'fleet-reinstall', grantId: target.grant_id, refusalId: info.refusalId }); }
        catch { next = clock() + RETRY; /* Reconcile the same ID before attempting another write. */ }
      };
      if (UUID.test(info.brokerId ?? '')) {
        const id = info.brokerId;
        const answer = await read(response(id));
        if (answer?.requestId !== id) {
          if (info.phase === 'FAILED') return;
          const requestedAt = Number.isSafeInteger(info.requestedAt) ? info.requestedAt : clock();
          if (clock() - requestedAt >= LIMIT) {
            await update('FAILED', { brokerId: id, requestedAt, code: 'FLEET_REINSTALL_BROKER_UNCONFIRMED' });
            return;
          }
          if (requestedAt !== info.requestedAt) await update('PREPARING', { brokerId: id, requestedAt });
          // Absence of the Broker's write-through claim and of the inbox/answer
          // leaves exactly one safe action: create that same request ID.
          if (await canSubmit() && !(await exists(taken(id))) && !(await exists(requestFile(id))) &&
              !(await exists(response(id)))) await deliver(id);
          return;
        }
        if (answer.status === 'FLEET_REINSTALL_PUBLISHED') {
          if (answer.grantId === target.grant_id && matchesFleetTarget(answer.targetFingerprint, target))
            await update('WAITING_FOR_OWNER_SESSION');
          else await update('FAILED', { code: 'FLEET_REINSTALL_SUBJECT_CHANGED' });
          return;
        }
        const code = codeOf(answer, 'FLEET_REINSTALL_BROKER_UNCONFIRMED');
        if (!RETRY_BROKER.has(code)) {
          await update('FAILED', { code });
          return;
        }
        next = clock() + RETRY;
        await update('DOWNLOADING', { code });
        return;
      }
      if (info.phase === 'FAILED') return;
      const ready = await read(path.join(byTarget(root, target), 'reinstall.json'));
      if (!matchesFleetTarget(ready?.targetFingerprint, target) || !ready.ready) {
        await update(ready?.terminal ? 'FAILED' : 'DOWNLOADING', { code: codeOf(ready, null) });
        return;
      }
      if (!(await canSubmit())) return;
      const id = randomUUID();
      await update('PREPARING', { brokerId: id, requestedAt: clock() });
      await deliver(id);
      return;
    }
    if (maintenance === 'reserve' || maintenance === 'repair') {
      await show(target, maintenance === 'reserve' ? 'RESERVE' : 'REPAIR');
      return;
    }
    const upgrade = await read(at('upgrade', 'status.json'));
    const op = upgrade?.op;
    if (last?.grantId === target.grant_id && last.requestId) {
      const answer = await read(response(last.requestId));
      if (last.phase === 'REQUESTED' && answer?.requestId === last.requestId && answer.delivered === false) {
        if (['FLEET_NODE_ALREADY_AT_THIS_PACKAGE', 'FLEET_NODE_UPGRADE_NEEDS_REINSTALL'].includes(answer.status)) {
          const latest = (await observe())?.fleetTarget;
          if (answer.grantId === last.grantId && matchesFleetTarget(last.targetFingerprint, latest)
            && matchesFleetTarget(answer.targetFingerprint, latest)) {
            if (answer.status === 'FLEET_NODE_ALREADY_AT_THIS_PACKAGE') await show(latest, 'CURRENT');
            else await show(latest, 'NEEDS_REINSTALL', codeOf(answer, 'FLEET_NEEDS_REINSTALL'), null,
              latest.holder_package && needsSeal(latest) ? { refusalId: last.requestId, phase: 'DOWNLOADING' } : undefined);
          } else {
            await show(target, 'PREPARE_FAILED', 'FLEET_TARGET_CHANGED');
            next = clock() + RETRY;
          }
        } else {
          const code = codeOf(answer, 'FLEET_PREPARE_FAILED');
          const codes = codesOf(answer);
          await show(target, code === 'FLEET_WAITING_FOR_PEERS' ? 'WAITING_FOR_PEERS' : 'PREPARE_FAILED', code, null, undefined, codes);
          // 服务端拒绝摘牌取决于服务端状态，状态只随下一次探询到本机：等新探询再投，不按 60 秒重新组装。
          if (codes) refusedAt = view.at; else next = clock() + RETRY;
        }
        return;
      }
      if (last.phase === 'REQUESTED') {
        const completed = upgrade?.recent?.find(r => r.opId === last.requestId);
        const finished = op?.opId === last.requestId ? op : completed;
        const outcome = finished?.outcome ?? finished?.state;
        if (['SUCCEEDED', 'SUCCEEDED_STILL_PAUSED'].includes(outcome)) await show(target, 'CURRENT', null, last.requestId);
        if (['REFUSED', 'GRANT_REJECTED', 'GRANT_EXPIRED', 'CANCELLED', 'STALE'].includes(outcome))
          await show(target, 'REFUSED', codeOf(finished, 'FLEET_UPGRADE_REFUSED'), last.requestId);
        if (outcome === 'ROLLBACK_FAILED' && await currentRollbackFailure(last)) {
          // 281ec901：回滚失败的节点要走通用重装。重新发起一次 fleet-pull（新请求 id）：目标包的 upgrade.mjs 见到当前的
          // ROLLBACK_FAILED 会答 FLEET_NODE_UPGRADE_NEEDS_REINSTALL，之后沿用原来的重装链。条件与首次拉取相同（空闲、没有别人的暂停；
          // 这次回滚失败自己的暂停不算，见 install-hold.mjs），不满足就停在原台账、下一拍再看。每个 grant 只重拉一次：
          // 重拉的请求自己又回滚失败，仍落到下面的 ROLLED_BACK（台账 code 即标记）。
          if (!idle || stopped || (onDuty && !idle.queueEmpty) || await paused()) return;
          const id = randomUUID();
          await show(target, 'REQUESTED', REPULL, id);
          try { await submit(id, { kind: 'fleet-pull', grantId: target.grant_id }); }
          catch (error) { await show(target, 'REFUSED', codeOf(error, 'FLEET_BROKER_DELIVERY_UNKNOWN'), id); }
          return;
        }
        if (['ROLLED_BACK_PAUSED', 'ROLLBACK_FAILED'].includes(outcome)) await show(target, 'ROLLED_BACK', codeOf(finished, 'FLEET_UPGRADE_ROLLBACK'), last.requestId);
      }
      // The existing rollback notices own both rollback outcomes.
      return;
    }
    // 旧探询缺少维护信息时，台账可能只有 NEEDS_REINSTALL。资格补齐后重新向 Broker 取受保护的拒绝凭据。
    const canRefreshRefusal = needsSeal(target) && target.holder_package && target.reinstall_eligible === true;
    if (last?.grantId === target.grant_id && (['CURRENT', 'REFUSED'].includes(last.phase)
      || (last.phase === 'NEEDS_REINSTALL' && matchesFleetTarget(last.targetFingerprint, target)
        && (!canRefreshRefusal || last.reinstall?.refusalId)))) return;
    if (view.at === refusedAt) return;
    if (!idle || (onDuty && !idle.queueEmpty) || stopped || (op && MOVING.has(op.state))
      || await paused()) return;
    const bundle = byTarget(root, target);
    if ((await read(path.join(bundle, 'ready.json')))?.grantId !== target.grant_id) {
      const failure = await read(path.join(bundle, 'download.json'));
      await show(target, 'DOWNLOADING', failure?.code ?? null);
      return;
    }
    const requestBytes = await readBounded(path.join(bundle, names(target).request), METADATA_LIMIT, 'FLEET_REQUEST_REFUSED');
    const acceptance = acceptanceFromTarget(target, requestBytes);
    const source = acceptance.ciSourceManifestSha256;
    if (Object.hasOwn(target, 'holder_package')) {
      const info = target.holder_package;
      if (!info || !['available', 'delisted'].includes(info.maintenance)) return;
      if (onDuty && target.has_other_healthy && info.maintenance === 'available' && info.classification !== 'current') {
        await show(target, 'WAITING_FOR_HANDOVER');
        return;
      }
    } else if (onDuty && !target.other_sources.every(peer => peer === source)) {
      await show(target, 'WAITING_FOR_PEERS');
      return;
    }
    if (!idle || (onDuty && !idle.queueEmpty) || stopped) return;
    const id = randomUUID();
    // Persist before sending. An interrupted or unknown delivery may already have produced an inbox file.
    await show(target, 'REQUESTED', null, id);
    try {
      await submit(id, { kind: 'fleet-pull', grantId: target.grant_id });
    } catch (error) { await show(target, 'REFUSED', codeOf(error, 'FLEET_BROKER_DELIVERY_UNKNOWN'), id); }
  }
  return {
    async holdingIdle() {
      if (lease === undefined) {
        // 服务重启后仍须遵守上一个进程已经确认的空闲保留。
        const saved = await read(reservation);
        lease = UUID.test(saved?.requestId ?? '') && saved.idle === true && Number.isSafeInteger(saved.expiresAt) ? saved : null;
      }
      if (!lease) return false;
      const { requestId, expiresAt } = lease;
      if ((await read(response(requestId)))?.requestId !== requestId) {
        if (clock() < expiresAt) return true;
        // 到期时 Broker 可能仍持有独占句柄，正在写入升级 inbox。
        try { await (await fs.open(challenge(requestId), 'r')).close(); }
        catch (error) { if (error.code !== 'ENOENT') return true; }
      }
      lease = null;
      return false;
    },
    async confirmIdle(canStart) {
      if (lease || stopped) return;
      refuseUnderTest(root);
      const last = await read(ledger);
      const notice = await read(launchChallenge, 4096);
      const launch = Number.isSafeInteger(notice?.expiresAt) && notice.expiresAt > clock() &&
        UUID.test(notice.operationId ?? '') ? notice : null;
      const id = launch?.requestId ?? (last?.phase === 'REQUESTED' ? last.requestId : last?.reinstall?.brokerId);
      if (!UUID.test(id ?? '')) return;
      const ping = await read(challenge(id));
      if (ping?.requestId !== id || !UUID.test(ping.nonce ?? '') || !Number.isSafeInteger(ping.expiresAt)
        || ping.expiresAt <= clock() || await fs.access(confirmation(id)).then(() => true, () => false)) return;
      const latest = await observe();
      const op = (await read(at('upgrade', 'status.json')))?.op;
      const target = latest?.fleetTarget;
      // 重装启动时队列仍可能有车队待办，当班与否都一样（活随租约到期由别的节点接走）。Broker 在持有空闲保留时重验目标和服务端活动。
      const standbyReinstall = launch !== null && target?.reinstall_eligible === true &&
        matchesFleetTarget(ping.targetFingerprint, target);
      const queueIdle = canStart?.queueEmpty === true || (canStart?.queueEmpty === false && standbyReinstall);
      const confirmed = queueIdle && !MOVING.has(op?.state) && !(await paused()) && !stopped &&
        (launch !== null || latest?.onDuty === true &&
          matchesFleetTarget(last?.targetFingerprint, target) && matchesFleetTarget(ping.targetFingerprint, target));
      const ack = { requestId: id, nonce: ping.nonce, expiresAt: ping.expiresAt, idle: confirmed };
      // 先保留空闲再发送。确认写入结果未知时仍保留空闲。
      if (confirmed) {
        try { await writeObservation(reservation, ack); }
        catch { return; }
        lease = ack;
      }
      try { await fs.writeFile(confirmation(id), JSON.stringify(ack), { flag: 'wx' }); }
      catch { /* Broker 在确认缺失或不可读时重试。 */ }
    },
    tick(canStart) {
      idle = canStart;
      if (stopped || active || clock() < next) return active;
      active = step().catch(async error => {
        next = clock() + RETRY;
        const view = await observe();
        const last = await read(ledger);
        if (view && !(last?.grantId === view.fleetTarget.grant_id && (last.requestId || last.reinstall?.brokerId)))
          await show(view.fleetTarget, 'PREPARE_FAILED', codeOf(error, 'FLEET_PREPARE_FAILED')).catch(() => {});
      }).finally(() => { active = null; });
      return active;
    },
    stop() { stopped = true; },
  };
}
