import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { check, HEX64, sha256 } from '../../src/canonical.mjs';
import { checkDeliveryAssets, deliveryAssetManifestName, deliveryDigests, NODE_ENTRY, sumsText } from './delivery-assets.mjs';
import { firstInstallCheck, readArchive, readKit } from './install.mjs';

const kinds = {
  node: 'zip', python: 'zip', git: 'zip', 'actions-runner': 'zip', 'linux-node': 'tar.xz',
  'ubuntu-rootfs': 'wsl', wsl: 'msi', gh: 'msi', 'git-for-windows': 'exe', pwsh: 'msi',
};
const fileName = /^[A-Za-z0-9][A-Za-z0-9._+~-]{0,200}$/;
const prereqUrl = /^https:\/\/[A-Za-z0-9.-]+\/[^\s"'\x60]+$/;
// A deb is pinned to snapshot.ubuntu.com, every deb at one timestamp: a snapshot keeps the file, the archive's pool deletes superseded versions.
const debUrl = /^https:\/\/snapshot\.ubuntu\.com\/ubuntu\/(\d{8}T\d{6}Z)\/pool\/[^\s"'\x60]+\.deb$/;
const positive = n => Number.isSafeInteger(n) && n > 0;
const sig = hex => Buffer.from(hex, 'hex');
const signatures = {
  zip: [sig('504b0304')], 'tar.xz': [sig('fd377a585a00')], wsl: [sig('1f8b08'), sig('fd377a585a00')],
  msi: [sig('d0cf11e0a1b11ae1')], exe: [sig('4d5a')], deb: [Buffer.from('!<arch>\n')],
};

async function measure(file) {
  const hash = createHash('sha256');
  let bytes = 0, header = Buffer.alloc(0);
  for await (const chunk of createReadStream(file)) {
    if (!bytes) header = chunk.subarray(0, 8);
    bytes += chunk.length;
    hash.update(chunk);
  }
  return { sha256: hash.digest('hex'), bytes, header };
}

// Inspect archive members without extracting them or executing their payloads.
const inspectArchive = String.raw`
import hashlib, json, stat, sys, tarfile, zipfile
kind, filename, target = sys.argv[1:]
members = []
longest = 0
if kind == 'zip':
    with zipfile.ZipFile(filename) as archive:
        seen = set()
        for item in archive.infolist():
            name = item.filename.replace('\\', '/').rstrip('/')
            parts = name.split('/')
            assert name.isascii() and all(part not in ('', '.', '..') and ':' not in part for part in parts)
            assert name.lower() not in seen and not stat.S_ISLNK(item.external_attr >> 16)
            seen.add(name.lower())
            longest = max(longest, len(name))
            if target and not item.is_dir() and parts[-1].lower() == target:
                with archive.open(item) as source:
                    members.append({'member': name, 'sha256': hashlib.file_digest(source, 'sha256').hexdigest()})
elif kind == 'tar.xz':
    with tarfile.open(filename, 'r:xz') as archive:
        for item in archive:
            parts = item.name.split('/')
            if len(parts) == 3 and parts[1:] == ['bin', 'node']:
                assert item.isfile()
                with archive.extractfile(item) as source:
                    members.append({'member': item.name, 'sha256': hashlib.file_digest(source, 'sha256').hexdigest()})
else:
    # A containerd image ID is the OCI manifest or index digest, not a
    # classic Docker configuration digest (linux/first-host-prep.sh).
    with tarfile.open(filename, 'r:gz') as archive:
        info = archive.getmember('index.json')
        assert info.isfile() and info.size <= 1024 * 1024
        with archive.extractfile(info) as source:
            index = json.load(source)
        descriptors = [entry for entry in index['manifests'] if entry['digest'] == 'sha256:' + target]
        if len(descriptors) == 1:
            item = archive.getmember('blobs/sha256/' + target)
            assert item.isfile() and item.size == descriptors[0]['size'] and item.size <= 16 * 1024 * 1024
            with archive.extractfile(item) as source:
                members.append({'member': item.name, 'sha256': hashlib.file_digest(source, 'sha256').hexdigest()})
print(json.dumps({'members': members, 'longest': longest}))
`;

function inspect(kind, location, target, code, detail) {
  const output = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['-I', '-B', '-c', inspectArchive, kind, location, target],
    { encoding: 'utf8', timeout: 120_000, windowsHide: true });
  check(output.status === 0, code, detail);
  return JSON.parse(output.stdout);
}

// The bootstrap's window-lane cache (bootstrap.ps1 Get-PrereqCacheRoot): <root>\<sha256>\<file name>, kept across runs. Publish fetches
// into the same directory, so a machine fetches a pinned file once, whichever of the two needs it first. The elevated lanes' cache is
// admin-only (the hard-link source of elevated installs) and stays theirs: publish never elevates.
export const PREREQ_CACHE_ROOT = 'C:\\ProgramData\\WhimwrenBootstrap\\prereq';
// The guarded prereq step's cache root override (task e4117208 T4): WHIMWREN_FLEET_PREREQ_CACHE_ROOT, honoured only when its real
// location is under the real temp dir (a rehearsal's override). Unset or empty: null, and PREREQ_CACHE_ROOT stands. A value that
// cannot be had, or whose real location falls outside (a link under the temp dir pointing out included), is null too: a
// production mis-setting falls back to the default instead of refusing the publish over it.
export function prereqCacheRootFromEnv(env = process.env) {
  const value = env.WHIMWREN_FLEET_PREREQ_CACHE_ROOT;
  if (typeof value !== 'string' || !value) return null;
  const tmp = realpathSync(os.tmpdir());
  const wanted = path.resolve(value);
  // the nearest existing ancestor, real: a link under the temp dir that points out is out
  let probe = wanted;
  for (;;) {
    let real;
    try { real = realpathSync(probe); } catch (error) {
      if (error?.code !== 'ENOENT') return null;
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      probe = parent;
      continue;
    }
    const tail = path.relative(probe, wanted);
    const full = tail ? path.join(real, tail) : real;
    const under = path.relative(tmp, full);
    return under && !under.startsWith('..') && !path.isAbsolute(under) ? full : null;
  }
}
export const cachedPrereqFile = root => item => path.join(root, item.sha256, item.fileName);
// bootstrap.ps1 Get-Prereq: five attempts, 1, 2, 4 and 8 seconds apart
const FETCH_ATTEMPTS = 5;

// One file by its sha256 (and its length, when pinned) at <root>\<sha256>\<name>: the file already there when it is those bytes (other
// bytes there are removed), else a copy of `local` when that is those bytes, else what `download` writes. A copy or a download goes to a
// temporary name beside the target and takes the target's name only once measured to be the pin (bootstrap.ps1 Get-Prereq).
// { file } or { problem: 'unreadable' | 'size' | 'sha256' }; an error of `download` is thrown as it is.
export async function takeByDigest({ root, sha256: digest, bytes = null, name, local = null, download = null }) {
  const target = path.join(root, digest, name), partial = target + '.part';
  const fits = async file => {
    const found = file && await measure(file).catch(() => null);
    return !!found && (bytes === null || found.bytes === bytes) && found.sha256 === digest;
  };
  if (await fits(target)) return { file: target };
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.rm(target, { force: true });
  try {
    await fs.rm(partial, { force: true });
    if (await fits(local)) await fs.copyFile(local, partial);
    else if (download) await download(partial);
    else return { problem: 'unreadable' };
    const got = await measure(partial).catch(() => null);
    if (!got) return { problem: 'unreadable' };
    if (bytes !== null && got.bytes !== bytes) return { problem: 'size' };
    if (got.sha256 !== digest) return { problem: 'sha256' };
    await fs.rename(partial, target);
    return { file: target };
  } finally {
    await fs.rm(partial, { force: true });
  }
}

async function downloadPinned(url, file) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body) {
    throw Object.assign(new Error('HTTP ' + response.status), { code: 'PREPARE_PREREQ_DOWNLOAD_REFUSED',
      retry: response.status >= 500 || response.status === 408 || response.status === 429 });
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(file));
}

// Every file the manifest pins, taken into the cache by its sha256 ahead of any slower step (PLAN-4d3278dc §2.1): from the cache, from
// `from` (a directory laid out as bootstrap's -From, debs under debs\), from `store` (the shared Release fleet-prereqs, by the digest:
// (item, partial) => true when it wrote the stored file to partial, false when the store has none) or from its pinned URL, in that order.
// A pinned URL is only the last of the four: one that is down refuses nothing a tier before it holds (12-09: snapshot.ubuntu.com down
// refused every candidate when each URL was probed first). Every file that cannot be had is reported at once, with why the store had
// none. The function checkCandidatePrerequisites then locates them with.
export async function fetchCandidatePrerequisites(manifest, { root = PREREQ_CACHE_ROOT, from = null, download = downloadPinned,
  store = null, sleep = sleepFor } = {}) {
  const failures = [];
  for (const { item, kind, key } of prereqFiles(manifest)) {
    const fetchPinned = async partial => {
      for (let attempt = 1; ; attempt++) {
        try { return await download(item.url, partial); } catch (error) {
          if (attempt >= FETCH_ATTEMPTS || error?.retry === false) throw error;
          await sleep(1000 * 2 ** (attempt - 1));
        }
      }
    };
    let fromStore = null;
    const fetchStored = async partial => {
      if (store) {
        try { if (await store(item, partial)) return; fromStore = 'not in the store'; } catch (error) { fromStore = error?.code ?? error?.message ?? String(error); }
        await fs.rm(partial, { force: true });
      }
      await fetchPinned(partial);
    };
    const got = await takeByDigest({ root, sha256: item.sha256, bytes: item.bytes, name: item.fileName,
      local: from && path.join(from, ...(kind === 'deb' ? ['debs'] : []), item.fileName), download: fetchStored })
      .catch(error => ({ problem: 'unreadable', reason: error?.code ?? error?.message ?? String(error) }));
    if (got.problem) {
      failures.push({ code: { unreadable: 'PREPARE_PREREQ_UNREADABLE', size: 'PREPARE_PREREQ_SIZE_CHANGED', sha256: 'PREPARE_PREREQ_SHA256_CHANGED' }[got.problem],
        field: key, asset: item.fileName, ...(got.reason ? { reason: got.reason } : {}), ...(fromStore ? { store: fromStore } : {}) });
    }
  }
  check(failures.length === 0, failures[0]?.code, { failures });
  return cachedPrereqFile(root);
}

// The manifest's files, each checked to be pinned: { item, kind, key } in manifest order, the items before the debs.
function prereqFiles(manifest) {
  const items = manifest?.items, debs = manifest?.debs;
  check(['whimwren.independent-ci.fleet-node-prereq-manifest/1', 'clued.independent-ci.fleet-node-prereq-manifest/1'].includes(manifest?.contract) && Array.isArray(items) &&
    items.length === Object.keys(kinds).length && Array.isArray(debs) && debs.length > 0, 'PREPARE_PREREQ_MANIFEST_REFUSED');
  const names = new Set(), files = new Set(), packages = new Set();
  const filesToCheck = [];
  for (const item of items) {
    const { name, kind, maxEntryPathLength, version, url } = item ?? {};
    check(Object.hasOwn(kinds, name) && !names.has(name) && kinds[name] === kind &&
      prereqUrl.test(url ?? '') && (kind !== 'zip' || positive(maxEntryPathLength)) &&
      (name !== 'wsl' || /^\d+\.\d+\.\d+\.\d+$/.test(version ?? '')), 'PREPARE_PREREQ_ITEM_REFUSED', { name, kind });
    names.add(name);
    filesToCheck.push({ item, kind, key: name });
  }
  const snapshots = new Set();
  for (const item of debs) {
    const { package: name, version, url } = item ?? {};
    const snapshot = debUrl.exec(url ?? '')?.[1];
    check(/^[a-z0-9][a-z0-9.+-]{0,100}$/.test(name ?? '') && !packages.has(name) && /^[A-Za-z0-9.+:~-]{1,100}$/.test(version ?? '') &&
      typeof item.fileName === 'string' && item.fileName.endsWith('.deb') && snapshot, 'PREPARE_PREREQ_DEB_REFUSED', { name });
    packages.add(name);
    snapshots.add(snapshot);
    filesToCheck.push({ item, kind: 'deb', key: name });
  }
  check(snapshots.size === 1, 'PREPARE_PREREQ_DEB_REFUSED', { snapshots: [...snapshots].sort() });
  for (const { item, key } of filesToCheck) {
    const asset = item.fileName;
    check(typeof asset === 'string' && fileName.test(asset) && !files.has(asset.toLowerCase()) && HEX64.test(item.sha256 ?? '') && positive(item.bytes),
      'PREPARE_PREREQ_PIN_REFUSED', { field: key, asset });
    files.add(asset.toLowerCase());
  }
  return filesToCheck;
}

// `directory`: a directory laid out as bootstrap's -From (debs under debs\), or the function placing each file (cachedPrereqFile, as
// fetchCandidatePrerequisites returns it).
export async function checkCandidatePrerequisites(manifest, directory, pins, { all = true } = {}) {
  const locate = typeof directory === 'function' ? directory : (item, kind) => path.join(directory, ...(kind === 'deb' ? ['debs'] : []), item.fileName);
  for (const { item, kind, key } of prereqFiles(manifest)) {
    const asset = item.fileName;
    if (!all && key !== 'node' && key !== 'linux-node') continue;
    const location = locate(item, kind);
    const found = await measure(location).catch(() => null);
    check(found, 'PREPARE_PREREQ_UNREADABLE', { field: key, asset });
    check(found.bytes === item.bytes, 'PREPARE_PREREQ_SIZE_CHANGED', { field: key, asset });
    check(found.sha256 === item.sha256, 'PREPARE_PREREQ_SHA256_CHANGED', { field: key, asset });
    check(signatures[kind].some(prefix => found.header.subarray(0, prefix.length).equals(prefix)),
      'PREPARE_PREREQ_FORMAT_REFUSED', { field: key, asset });
    if (kind !== 'zip' && kind !== 'tar.xz') continue;
    const field = key === 'node' ? 'controllerNodeSha256' : key === 'linux-node' ? 'toolchainNodeSha256' : null;
    const { members, longest } = inspect(kind, location, key === 'node' ? 'node.exe' : '',
      'PREPARE_PREREQ_ARCHIVE_REFUSED', { field: key, asset });
    if (kind === 'zip') {
      const cacheRoot = key === 'node' ? 'C:\\ProgramData\\WhimwrenBootstrap\\tools' : 'C:\\ProgramData\\WhimwrenBootstrapTools';
      const prefix = cacheRoot + '\\' + key + '-' + item.sha256 + '.p-00000000\\';
      check(longest > 0 && longest <= item.maxEntryPathLength && prefix.length + Math.max(item.maxEntryPathLength, '.bootstrap-complete'.length) <= 259,
        'PREPARE_PREREQ_ZIP_PATH_REFUSED', { field: key, asset, longest, declared: item.maxEntryPathLength });
    }
    if (!field) continue;
    check(members.length === 1, 'PREPARE_PREREQ_EXECUTABLE_NOT_ONCE', { field, asset, members: members.map(m => m.member) });
    check(members[0].sha256 === pins[field], 'PREPARE_PREREQ_EXECUTABLE_PIN_CHANGED', { field, asset, member: members[0].member });
  }
}

export async function checkCandidateBytes({ assets, request, acceptance, directory, now }) {
  const tag = 'fleet-node-' + request.version;
  const kitName = tag + '.first-install-kit.json';
  const assetFiles = new Map(assets.map(({ name, file }) => [name, file]));
  const read = async name => {
    const file = assetFiles.get(name);
    const bytes = file ? await fs.readFile(file).catch(() => null) : null;
    check(bytes, 'PREPARE_CANDIDATE_ASSET_UNREADABLE', { asset: name });
    return bytes;
  };
  const archive = await read(tag + '.tar');
  const { entries } = readArchive(archive, request.archive_sha256, acceptance);
  const kit = await read(kitName);
  const parsedKit = readKit(kit);
  const deliveryManifest = await read(deliveryAssetManifestName(request.version));
  await checkDeliveryAssets({ request, manifest: deliveryManifest, kit,
    assetSha256: async name => (await measure(assetFiles.get(name)).catch(() => null))?.sha256 });
  const digests = deliveryDigests(request, deliveryManifest, kit);
  for (const [name, member] of Object.entries(NODE_ENTRY)) {
    const asset = tag + '.' + name;
    check(entries.find(entry => entry.path === member)?.data.equals(await read(asset)),
      'PREPARE_ARCHIVE_MEMBER_CHANGED', { asset, member });
  }
  const pins = await firstInstallCheck({
    artifactPath: assetFiles.get(tag + '.tar'), artifactSha256: request.archive_sha256, acceptance,
    from: path.dirname(assetFiles.get(kitName)), now,
  });
  check(parsedKit.configCi !== request.ciSourceManifestSha256 &&
    parsedKit.facts.ciSourceManifestSha256 === parsedKit.configCi, 'PREPARE_TEMPLATE_SOURCE_REFUSED');
  const sums = tag + '.first-install.SHA256SUMS';
  for (const [name, listed] of [
    ['SHA256SUMS', [tag + '.tar', tag + '.release.json', ...Object.keys(NODE_ENTRY).map(n => tag + '.' + n)]],
    [sums, [kitName, ...pins.images.local.map(image => image.asset)]],
  ]) {
    const expected = new Map(listed.map(asset => [asset, digests.get(asset)]));
    check((await read(name)).equals(Buffer.from(sumsText(expected))), 'PREPARE_ASSET_SUMS_REFUSED', { sums: name });
  }
  for (const { asset, id } of new Map(pins.images.local.map(image => [image.asset, image])).values()) {
    const { members } = inspect('role-image', assetFiles.get(asset), id, 'PREPARE_ROLE_IMAGE_REFUSED', { asset });
    check(members.length === 1 && members[0].sha256 === id,
      'PREPARE_ROLE_IMAGE_ID_CHANGED', { asset, member: members[0]?.member });
  }
  const prereq = await read(tag + '.prereq-manifest.json');
  await checkCandidatePrerequisites(JSON.parse(prereq), directory, pins);
  return { commit: request.commit, version: request.version, archiveSha256: request.archive_sha256,
    sourceSha256: request.ciSourceManifestSha256, kitSha256: pins.kitSha256, controllerNodeSha256: pins.controllerNodeSha256, toolchainNodeSha256: pins.toolchainNodeSha256,
    registrarSha256: pins.registrarSha256, prereqManifestSha256: sha256(prereq), firstInstallSumsSha256: sha256(await read(sums)) };
}
