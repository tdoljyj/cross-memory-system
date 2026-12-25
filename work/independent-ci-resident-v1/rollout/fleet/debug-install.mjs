// Build from a commit through the fleet assembler. Publish the ready directory
// with one rename so the administrator session never sees a partial transfer.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { check, HEX40, sha256 } from '../../src/canonical.mjs';
import { LEGACY_VERSION_BODY, VERSION, VERSION_BODY } from '../../src/selfcheck.mjs';
import { localImagesOf, sumsText } from './delivery-assets.mjs';
import { DEBUG_INPUT_CONTRACT, readArchive, sourceHashOf, validateAcceptance } from './install.mjs';
import { readBuild, stageNodeEntry } from './publish.mjs';
import { readTar } from './tar.mjs';
import { BUNDLE_NAME, buildUniversal, MANIFEST_NAME, tagOf } from './universal.mjs';

async function acceptedMaterial(base) {
  const names = (await fs.readdir(base)).filter(n => new RegExp(`^fleet-node-(?:${VERSION_BODY}|${LEGACY_VERSION_BODY})\\.acceptance\\.json$`).test(n));
  check(names.length === 1, 'FLEET_DEBUG_BASE_ACCEPTANCE_REQUIRED');
  const acceptanceBytes = await fs.readFile(path.join(base, names[0]));
  const acceptance = validateAcceptance(JSON.parse(acceptanceBytes));
  const tag = tagOf(acceptance.version);
  check(names[0] === tag + '.acceptance.json', 'FLEET_DEBUG_BASE_ACCEPTANCE_CHANGED');
  const kitName = tag + '.first-install-kit.json';
  const kit = await fs.readFile(path.join(base, kitName));
  check(sha256(kit) === acceptance.firstInstallKitSha256, 'FIRST_INSTALL_KIT_NOT_THE_ACCEPTED');
  const sums = await fs.readFile(path.join(base, tag + '.first-install.SHA256SUMS'), 'utf8');
  const listed = new Map(sums.trimEnd().split(/\r?\n/).map(line => [line.slice(66), line.slice(0, 64)]));
  const images = localImagesOf(JSON.parse(kit)).map(id => 'role-image-' + id + '.tar.gz');
  check(listed.size === images.length + 1 && listed.get(kitName) === acceptance.firstInstallKitSha256 &&
    Buffer.from(sumsText(listed)).equals(Buffer.from(sums.replaceAll('\r\n', '\n'))), 'FLEET_DEBUG_BASE_SUMS_REFUSED');
  return { acceptance, acceptanceBytes, kit, listed, images };
}

export async function deliver({ repo, commit, base, to, out = path.join(os.tmpdir(), 'fleet-debug-out'), stateCompat = null,
  zeroNodeConsent = false }) {
  check(HEX40.test(commit ?? ''), 'COMMIT_MUST_BE_40_LOWERCASE_HEX');
  const material = await acceptedMaterial(base);
  const version = 'debug-' + commit.slice(0, 12), tag = tagOf(version);
  const round = 'round-' + randomUUID().replaceAll('-', '');
  const inbox = path.join(to, 'inbox');
  const cache = path.join(inbox, 'assets');
  await fs.access(path.join(to, 'results'));
  await fs.mkdir(cache, { recursive: true });
  await fs.mkdir(out, { recursive: true });
  const pending = await fs.mkdtemp(path.join(inbox, '.pending-'));
  let localRound;
  let delivered = false;
  try {
    localRound = await fs.mkdtemp(path.resolve(out, round + '-'));
    const assets = path.join(pending, 'assets');
    const built = path.join(localRound, 'package');
    const builtInfo = await buildUniversal({ repo, commit, version, out: built, stateCompat });
    const build = await readBuild(built);
    const archiveSha256 = builtInfo.source.archive_sha256;
    const draft = { ...material.acceptance, contract: DEBUG_INPUT_CONTRACT, version, commit, archive_sha256: archiveSha256 };
    delete draft.ciSourceManifestSha256;
    const { ciSourceManifestSha256 } = await sourceHashOf({ artifactPath: builtInfo.tar, artifactSha256: archiveSha256, acceptance: draft, debug: true });
    const input = { ...draft, ciSourceManifestSha256 };
    if (zeroNodeConsent === true) input.zeroNodeConsent = true;
    await fs.mkdir(assets);
    await stageNodeEntry(build, assets);
    for (const { name, file } of build.assets.slice(0, 2)) await fs.copyFile(file, path.join(assets, name));
    const kitName = tag + '.first-install-kit.json';
    const firstSums = [[kitName, input.firstInstallKitSha256]];
    await cacheAsset(cache, pending, input.firstInstallKitSha256, async file => fs.writeFile(file, material.kit));
    for (const name of material.images) {
      const digest = material.listed.get(name);
      check(/^[a-f0-9]{64}$/.test(digest ?? ''), 'FLEET_DEBUG_BASE_SUMS_REFUSED', name);
      await cacheAsset(cache, pending, digest, async file => {
        const bytes = await fs.readFile(path.join(base, name));
        check(sha256(bytes) === digest, 'FLEET_DEBUG_ROLE_IMAGE_CHANGED', name);
        await fs.writeFile(file, bytes);
      });
      firstSums.push([name, digest]);
    }
    await fs.writeFile(path.join(assets, tag + '.first-install.SHA256SUMS'), sumsText(firstSums));
    await fs.writeFile(path.join(assets, tag + '.debug.json'), JSON.stringify(input) + '\n');
    await fs.writeFile(path.join(assets, 'debug-base.json'), material.acceptanceBytes);
    // Also pin the transport metadata, which the formal SHA256SUMS excludes.
    const files = [];
    for (const name of await fs.readdir(assets)) {
      files.push([name, name === tag + '.tar' ? archiveSha256 : sha256(await fs.readFile(path.join(assets, name)))]);
    }
    await fs.writeFile(path.join(assets, 'DEBUGSUMS'), sumsText(files));
    const directory = path.join(inbox, round);
    await fs.rename(assets, directory);
    delivered = true;
    return { status: 'FLEET_DEBUG_DELIVERED', round, directory, debugTar: builtInfo.tar, commit, version, archiveSha256, ciSourceManifestSha256 };
  } finally {
    await fs.rm(pending, { recursive: true, force: true });
    if (!delivered && localRound) await fs.rm(localRound, { recursive: true, force: true });
  }
}

async function cacheAsset(cache, pending, digest, copy) {
  const target = path.join(cache, digest);
  if (await fs.stat(target).then(stat => stat.isFile(), error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  })) return;
  const staged = path.join(pending, digest);
  await copy(staged);
  await fs.rename(staged, target);
}

export async function readResult({ to, round }) {
  check(/^round-[0-9a-f]{32}$/.test(round ?? ''), 'FLEET_DEBUG_ROUND_REFUSED');
  const result = await fs.readFile(path.join(to, 'results', round + '.json'), 'utf8').then(JSON.parse, error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (result === null) return { status: 'FLEET_DEBUG_RESULT_PENDING', round };
  check(result?.contract === 'whimwren.independent-ci.fleet-debug-result/1' && result.round === round &&
    ['FLEET_DEBUG_ROUND_FAILED', 'FLEET_DEBUG_INSTALLED'].includes(result.status), 'FLEET_DEBUG_RESULT_REFUSED');
  return result;
}

async function checkedPayload(file) {
  const bytes = await fs.readFile(file), archive_sha256 = sha256(bytes);
  const manifest = readTar(bytes).find(entry => entry.path === MANIFEST_NAME);
  check(manifest, 'FLEET_ARCHIVE_REFUSED', MANIFEST_NAME);
  const { version, commit } = JSON.parse(manifest.data);
  return { ...readArchive(bytes, archive_sha256, { version, commit, archive_sha256 }), archiveSha256: archive_sha256 };
}

export async function comparePayload(debugTar, formalTar, result = null) {
  const [debug, formal] = await Promise.all([checkedPayload(debugTar), checkedPayload(formalTar)]);
  check(debug.universal.version === 'debug-' + debug.universal.commit.slice(0, 12) && VERSION.test(formal.universal.version),
    'FLEET_DEBUG_COMPARE_SUBJECT_REFUSED');
  if (result) {
    check(result.status === 'FLEET_DEBUG_INSTALLED' && result.commit === debug.universal.commit &&
      result.archiveSha256 === debug.archiveSha256, 'FLEET_DEBUG_COMPARE_RESULT_MISMATCH');
    check(!result.evidenceDirectory, 'FLEET_DEBUG_COMPARE_RESUMED_INSTALL');
  }
  const digest = entries => new Map(entries.map(e => [e.path, sha256(e.data)]));
  const before = digest(debug.entries), after = digest(formal.entries);
  const names = new Set([...before.keys(), ...after.keys()]);
  const changed = [...names].filter(name => before.get(name) !== after.get(name)).sort();
  const metadataNames = [BUNDLE_NAME, MANIFEST_NAME];
  const payload = changed.filter(name => !metadataNames.includes(name));
  check(payload.length === 0 && JSON.stringify(debug.universal.stateCompat) === JSON.stringify(formal.universal.stateCompat),
    'FLEET_DEBUG_PAYLOAD_CHANGED', { paths: payload, debugStateCompat: debug.universal.stateCompat, formalStateCompat: formal.universal.stateCompat });
  return { status: 'FLEET_DEBUG_PAYLOAD_MATCH', debugCommit: debug.universal.commit, formalCommit: formal.universal.commit,
    files: before.size - metadataNames.length, metadata: changed.map(name => ({ path: name, debugSha256: before.get(name), formalSha256: after.get(name) })) };
}

if (import.meta.main) {
  const run = async () => {
    const [mode, ...args] = process.argv.slice(2);
    const names = mode === 'deliver' ? ['repo', 'commit', 'base', 'to', 'out', 'state-compat'] :
      mode === 'result' ? ['to', 'round'] : ['debug-tar', 'formal-tar', 'to', 'round'];
    const options = Object.fromEntries(names.map(name => [name, { type: 'string' }]));
    if (mode === 'deliver') options['zero-node-consent'] = { type: 'boolean' };
    const { values } = parseArgs({ args, options });
    if (mode === 'deliver') {
      check(values.commit && values.base && values.to, 'USAGE');
      const stateCompat = values['state-compat'] ? JSON.parse(await fs.readFile(values['state-compat'], 'utf8')) : null;
      return deliver({ ...values, repo: values.repo ?? process.cwd(), stateCompat, zeroNodeConsent: values['zero-node-consent'] });
    }
    if (mode === 'result' && values.to && values.round) return readResult(values);
    check(mode === 'compare' && values['debug-tar'] && values['formal-tar'], 'USAGE');
    const result = values.to || values.round ? await readResult(values) : null;
    return comparePayload(values['debug-tar'], values['formal-tar'], result);
  };
  run().then(result => console.log(JSON.stringify(result)), error => {
    console.log(JSON.stringify({ status: 'FLEET_DEBUG_REFUSED', code: error.code ?? 'FLEET_DEBUG_FAILED', detail: error.detail ?? error.message }));
    process.exitCode = 1;
  });
}
