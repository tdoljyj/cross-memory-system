// Shared offline Release, archive and acceptance-door fixtures for publish and resident-node tests.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync, { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepare, readBuild, seal, stageNodeEntry } from '../publish.mjs';
import { writeTar } from '../tar.mjs';
import { TREE_FILES, UNIVERSAL_CONTRACT } from '../universal.mjs';
import { FAKE_GH, runFakeGh } from './fleet-fixtures.mjs';
import { removeTestDirectory } from '../../../../../scripts/ci/test-temp-cleanup.mjs';

const IMAGE = 'c'.repeat(64);
const uploadsOf = async w => (await w.calls()).filter(c => c.args[1] === 'upload');
const sha = b => createHash('sha256').update(b).digest('hex');
const VERSION = '2026.11.12-1', TAG = `fleet-node-${VERSION}`, COMMIT = 'a1'.repeat(20);
const FLEET = 'tree/work/independent-ci-resident-v1/rollout/fleet/';
const BOOTSTRAP = Buffer.from('# bootstrap.ps1 of the accepted commit\r\nparam([string]$From)\r\n');
// A prerequisite manifest of the bootstrap's shape (ten items, one deb), each file a few bytes: publish takes them by sha256 from a
// content-addressed cache (<root>/<sha256>/<fileName>) a case points deps.prereqCacheRoot at; no real archive check ever reads them.
const prereqPin = (fields, fileName) => {
  const body = Buffer.from(`fixture prerequisite ${fileName}\n`);
  return { ...fields, fileName, sha256: sha(body), bytes: body.length, body };
};
const PREREQ_PINS = [...[['node', 'zip'], ['python', 'zip'], ['git', 'zip'], ['ubuntu-rootfs', 'wsl'], ['actions-runner', 'zip'],
  ['linux-node', 'tar.xz'], ['wsl', 'msi'], ['gh', 'msi'], ['git-for-windows', 'exe'], ['pwsh', 'msi']].map(([name, kind]) => prereqPin({ name, kind,
  url: `https://prereq.example/${name}.bin`, ...(kind === 'zip' ? { maxEntryPathLength: 20 } : {}), ...(name === 'wsl' ? { version: '2.6.1.0' } : {}) },
  `${name}.bin`)), prereqPin({ package: 'fixture-deb', version: '1.0', url: 'https://snapshot.ubuntu.com/ubuntu/20260101T000000Z/pool/main/f/fixture-deb/fixture-deb_1.0_amd64.deb' }, 'fixture-deb_1.0_amd64.deb')];
const pinOnly = ({ body, ...item }) => item;
const PREREQ_MANIFEST = { contract: 'whimwren.independent-ci.fleet-node-prereq-manifest/1',
  items: PREREQ_PINS.filter(p => p.name).map(pinOnly), debs: PREREQ_PINS.filter(p => p.package).map(pinOnly) };
const PREREQ = Buffer.from(JSON.stringify(PREREQ_MANIFEST) + '\n');
// The cache as a run that fetched them leaves it: every pin but those named in `except` (file names).
async function fillPrereqCache(root, except = []) {
  for (const { fileName, sha256, body } of PREREQ_PINS) {
    if (except.includes(fileName)) continue;
    await fs.mkdir(path.join(root, sha256), { recursive: true });
    await fs.writeFile(path.join(root, sha256, fileName), body);
  }
}

function makeBuild(version = VERSION, bootstrap = BOOTSTRAP) {
  const tag = `fleet-node-${version}`;
  // the archive carries the commit's bootstrap.ps1 and prereq-manifest.json: publish takes those bytes, never a working-tree copy
  const entries = [{ path: `${FLEET}bootstrap.ps1`, data: bootstrap }, { path: `${FLEET}prereq-manifest.json`, data: PREREQ }];
  const numbered = version !== VERSION;
  if (numbered) {
    for (const path of TREE_FILES.map(name => `tree/${name}`)) {
      if (!entries.some(entry => entry.path === path)) entries.push({ path, data: Buffer.from('pinned fixture\n') });
    }
  }
  const manifest = numbered ? { contract: UNIVERSAL_CONTRACT, version, commit: COMMIT, releaseTag: tag,
    files: entries.map(({ path, data }) => ({ path, bytes: data.length, sha256: sha(data) })) } : {};
  const tar = writeTar([...entries, { path: 'universal-manifest.json', data: Buffer.from(JSON.stringify(manifest)) }]);
  const source = { version, release_tag: tag, archive_sha256: sha(tar), commit: COMMIT, resident_manifest_sha256: '2'.repeat(64),
    source_manifest_sha256: '3'.repeat(64), upgrader_manifest_sha256: '4'.repeat(64), bundle_sha256: '5'.repeat(64), universal_files_sha256: '6'.repeat(64),
    ...(numbered ? { built_at: '2026-11-25T00:00:00.000Z' } : {}) };
  const release = Buffer.from(JSON.stringify({ contract: 'whimwren.independent-ci.fleet-node-release/1', source, archive: { name: `${tag}.tar`, bytes: tar.length, sha256: sha(tar) } }, null, 1) + '\n');
  return { tar, source, files: {
    [`${tag}.tar`]: tar,
    [`${tag}.release.json`]: release,
    SHA256SUMS: `${sha(release)}  ${tag}.release.json\n${source.archive_sha256}  ${tag}.tar\n`,
  } };
}

const BUILD = makeBuild();
async function world(t, version = VERSION, bootstrap = BOOTSTRAP) {
  const build = version === VERSION && bootstrap === BOOTSTRAP ? BUILD : makeBuild(version, bootstrap);
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'fleetpub'));
  t.after(() => removeTestDirectory(d));
  const out = path.join(d, 'out');
  await fs.mkdir(out);
  // Each case gets private copies so corrupt-build cases can rewrite them.
  await Promise.all(Object.entries(build.files).map(([name, bytes]) => fs.writeFile(path.join(out, name), bytes)));
  const index = path.join(d, 'index.md');
  await fs.writeFile(index, '| 版本 | Release | tar sha256 | commit | 接受时间 |\r\n|---|---|---|---|---|\r\n');
  const fake = path.join(d, 'fake-gh.mjs');
  await fs.writeFile(fake, FAKE_GH);
  const state = path.join(d, 'gh-state.json');
  const calls = async () => { try { return JSON.parse(await fs.readFile(state, 'utf8')).calls; } catch { return []; } };
  const assets = async () => { try { return JSON.parse(await fs.readFile(state, 'utf8')).assets; } catch { return []; } };
  return { d, out, build: out, tar: Buffer.from(build.tar), source: { ...build.source }, index, calls, assets, fake, state };
}

const REPO = 'tdoljyj/cross-memory-system';
const RELEASE_ASSETS = [`${TAG}.tar`, `${TAG}.release.json`, 'SHA256SUMS', `${TAG}.bootstrap.ps1`, `${TAG}.prereq-manifest.json`];
const rowOf = w => `| ${VERSION} | https://github.com/${REPO}/releases/tag/${TAG} | ${w.source.archive_sha256} | ${COMMIT} |  |  |  |`;
// The retry executor's injected wait (PLAN-9a53e7c8 §3.1): a fake sleep that never sleeps, records every wait (ms) so a case can hold the
// backoff to its bounds and to the 600 s budget, and moves a fake clock by it. random() = 1 is full jitter's longest wait, so a case that
// reads `waits` sees min(64 s, 1 s x 2^n) exactly, not a random draw.
function fakeRetry(start = 0) {
  const retry = { now: start, waits: [] };
  retry.sleep = async ms => { retry.waits.push(ms); retry.now += ms; };
  retry.random = () => 1;
  return retry;
}
const fakeCommand = (state, env = process.env, retry = fakeRetry()) => Object.assign(
  args => runFakeGh(args, { ...env, FAKE_GH_STATE: state }, { fs: fsSync, path, createHash }), { retry });
// The shared Release fleet-prereqs beside a case's fake Release (PLAN-4d3278dc §2.1): the fake gh holds one Release's assets, so this
// in-process store answers every gh call naming that tag (view, create, upload, delete-asset) and every read or DELETE of an asset id it
// gave (ids below the fake's 900_000_000_000 range); anything else goes to `inner`. `events`: every Release create and upload in order, the
// store's and the forwarded ones ({ tag, op, name }), so a case can hold the store to being complete before the version's Release is made.
const PREREQ_STORE = 'fleet-prereqs';
function withPrereqStore(inner) {
  // `tampered`: asset names whose every upload GitHub is to keep as other bytes (a store someone else writes to)
  const store = { exists: false, assets: [], events: [], creates: [], nextId: 700_000_000_000, tampered: new Set() };
  const answer = (stdout = '', status = 0, stderr = '') => ({ status, stdout, stderr });
  const put = (name, body) => {
    store.assets = store.assets.filter(a => a.name !== name);
    store.assets.push({ id: store.nextId++, name, size: body.length, digest: `sha256:${sha(body)}`, state: 'uploaded', body: Buffer.from(body) });
  };
  // every pin of the fixture manifest under sha256-<hex>, as an earlier publish leaves the store
  store.fill = (pins = PREREQ_PINS) => { store.exists = true; for (const p of pins) put(`sha256-${p.sha256}`, p.body); };
  const repoOf = args => args[args.indexOf('--repo') + 1];
  const byId = id => store.assets.find(a => String(a.id) === String(id));
  const command = (args, timeout) => {
    if (args[0] === 'release' && args[2] === PREREQ_STORE) {
      const repo = repoOf(args);
      if (args[1] === 'create') {
        if (store.exists) return answer('', 1, 'HTTP 422: Validation Failed (Release.tag_name already_exists)');
        store.exists = true;
        store.creates.push(args);
        store.events.push({ tag: PREREQ_STORE, op: 'create' });
        return answer(`https://github.com/${repo}/releases/tag/${PREREQ_STORE}`);
      }
      if (!store.exists) return answer('', 1, 'release not found');
      if (args[1] === 'view') {
        return answer(JSON.stringify({ url: `https://github.com/${repo}/releases/tag/${PREREQ_STORE}`, tagName: PREREQ_STORE,
          assets: store.assets.map(({ body, ...a }) => ({ ...a, apiUrl: `https://api.github.com/repos/${repo}/releases/assets/${a.id}` })) }));
      }
      if (args[1] === 'upload') {
        const name = path.basename(args[3]);
        if (store.assets.some(a => a.name === name)) return answer('', 1, 'HTTP 422: Validation Failed (ReleaseAsset.name already_exists)');
        put(name, store.tampered.has(name) ? Buffer.from(`not ${name}`) : fsSync.readFileSync(args[3]));
        store.events.push({ tag: PREREQ_STORE, op: 'upload', name });
        return answer();
      }
      if (args[1] === 'delete-asset') { store.assets = store.assets.filter(a => a.name !== args[3]); return answer(); }
      return answer('', 1, `the fixture store has no ${args[1]}`);
    }
    const route = args[0] === 'api' ? String(args.find(x => /\/releases\/assets\/[0-9]+$/.test(String(x))) ?? '') : '';
    const held = route && byId(route.split('/').pop());
    if (held) {
      if (args.includes('DELETE')) { store.assets = store.assets.filter(a => a !== held); return answer(); }
      const from = Number(/^Range: bytes=(\d+)-$/.exec(String(args.find(x => /^Range: bytes=\d+-$/.test(String(x))) ?? ''))?.[1] ?? 0);
      if (held.body.length > 0 && from >= held.body.length) return answer('', 1, 'gh: Range Not Satisfiable (HTTP 416)');
      return answer(held.body.subarray(from));
    }
    if (args[0] === 'release' && ['create', 'upload'].includes(args[1])) {
      store.events.push({ tag: args[2], op: args[1], ...(args[1] === 'upload' ? { name: path.basename(args[3]) } : {}) });
    }
    return inner(args, timeout);
  };
  return Object.assign(command, { retry: inner.retry, prereqStore: store });
}
async function buildReleaseAssets(w) {
  const build = await readBuild(w.build);
  const stage = await fs.mkdtemp(path.join(w.d, 'seed-'));
  const { sums, entry } = await stageNodeEntry(build, stage);
  const files = [build.assets[0], build.assets[1], sums, ...entry].map(a => a.file);
  const state = path.join(stage, 'gh-state.json');
  const r = fakeCommand(state, {})(['release', 'create', TAG, ...files, '--repo', REPO, '--target', COMMIT]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(await fs.readFile(state, 'utf8')).assets;
}

// Stage the five immutable assets once. Copy just the requested assets into each case's independent fake Release.
const releaseAssets = new Map();   // per version: a world of another version has other asset names
async function seedRelease(w, { only = null, row = false } = {}) {
  const assets = await (releaseAssets.get(w.source.version) ?? releaseAssets.set(w.source.version, buildReleaseAssets(w)).get(w.source.version));
  const selected = only === null ? assets : assets.filter(a => only.includes(a.name));
  await fs.writeFile(w.state, JSON.stringify({ calls: [], assets: selected }));
  if (row) await fs.appendFile(w.index, `${rowOf(w)}\r\n`);
}
const RECORD_FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'whimwren-decision-mutate-3bc571a6.json');
const FIX = JSON.parse(await fs.readFile(RECORD_FIXTURE, 'utf8'));
const FIX_DECISION = FIX.target_refs[0].id, FIX_RECEIPT = FIX.receipt_id, FIX_ACCEPTED_AT = '2026-11-19T12:22:39Z';
// the line DESK used to copy into a hand-written Decision (the generation-18 shape below names the request with it)
const requestLine = hash => `acceptance-request ${TAG} sha256:${hash}`;
// released: false leaves the Release and the index row to prepare (an empty gh state, an index with its header only)
const prepWorld = async (t, { templateSource = 'a'.repeat(64), packageSource = 'b'.repeat(64), released = true, spawnGh = true, version = VERSION, bootstrap = BOOTSTRAP } = {}) => {
  const w = await world(t, version, bootstrap);
  const tag = w.source.release_tag;
  if (released) await seedRelease(w, { row: true });
  const image = path.join(w.d, `role-image-${IMAGE}.tar.gz`);
  await fs.writeFile(image, Buffer.from('gzip of a docker save'));
  const carried = { sourceAcceptanceRef: '5c06efc1-6597-49bb-9883-57a7e7d6c344', hostQualificationRef: 'e46ab3f7-539f-4bc3-8f60-5ceec1eef8b9',
    ownerAuthorizationRef: '5c06efc1-6597-49bb-9883-57a7e7d6c344', publisherQualificationRef: '5c06efc1-6597-49bb-9883-57a7e7d6c344', ownerPackageAcceptanceRef: '5c06efc1-6597-49bb-9883-57a7e7d6c344' };
  const formalRoles = { gitleaks: {}, trivy: {}, 'contract-placement': {} };
  // a token variable in this process: gh never sees it
  const saved = { FAKE_GH_STATE: process.env.FAKE_GH_STATE, GH_TOKEN: process.env.GH_TOKEN };
  process.env.FAKE_GH_STATE = path.join(w.d, 'gh-state.json');
  process.env.GH_TOKEN = 'fake-token-value-for-the-test';
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const out = path.join(w.d, 'accept');
  const s = { kitReads: 0, kitBroken: false, sourceDrafts: [], sourceOf: packageSource };
  const kitOf = async () => {
    if (s.kitBroken) throw Object.assign(new Error('the node was asked for a kit'), { code: 'TEST_NODE_ASKED_FOR_A_KIT' });
    const observedAt = new Date(Date.UTC(2026, 10, 19, 12, 0, s.kitReads++)).toISOString();
    return { contract: 'whimwren.independent-ci.fleet-node-first-install-kit/1', template: { versionFacts: Buffer.from(JSON.stringify({ observedAt })).toString('base64') },
      config: { ciSourceManifestSha256: templateSource }, images: { pull: [], local: [{ id: IMAGE, asset: `role-image-${IMAGE}.tar.gz` }] } };
  };
  // the fake acceptance door (PLAN-accept-binding-20261125 section 3, the contract with part A): the anonymous read of one resource
  // (public.whimwren_fleet_accept_status_v1) as the door would answer it now, every answer echoing the request's sha256; `status` is flipped
  // by a test (none, pending, accepted, rejected, expired). A `gh workflow run` (the release workflow's fleet-accept mode) the door has not
  // seen yet opens a request: none or expired become `openTo` (pending) on the next read; rejected stays rejected (part A: final, never
  // opened again; PLAN-accept-align-open-20261125 1.2). accepted replays the same row on every read.
  const requestId = '0b0b0b0b-1111-4111-8111-000000000001';
  const door = { status: 'accepted', grant: FIX_DECISION, receipt: FIX_RECEIPT, acceptedAt: '2026-11-19T12:22:39.628169+00:00', reads: [],
    confirmUrl: `https://whimwren.com/confirm/${requestId}`, expiresAt: '2099-01-01T00:00:00Z', answer: null, openTo: 'pending', opensSeen: 0, fail: 0,
    nodes: [{ name: 'TURING', source_sha256: 'b'.repeat(64), paused: false }] };
  const opensNow = () => { try { return JSON.parse(readFileSync(path.join(w.d, 'gh-state.json'), 'utf8')).calls.filter(c => c.args[0] === 'workflow').length; } catch { return 0; } };
  const answerOf = resource => {
    const base = { action: 'fleet.accept', resources: [resource], request_sha256: resource.split('/').pop() };
    if (door.answer) return door.answer(resource, base);
    const opens = opensNow();
    if (opens > door.opensSeen) { door.opensSeen = opens; if (['none', 'expired'].includes(door.status)) door.status = door.openTo; }
    if (door.status === 'pending') return { ...base, status: 'pending', request_id: requestId, confirm_path: `/confirm/${requestId}`, expires_at: door.expiresAt };
    if (door.status === 'accepted') return { ...base, status: 'accepted', grant_id: door.grant, receipt_id: door.receipt, accepted_at: door.acceptedAt,
      nodes: door.nodes, ...(door.sealedDigest ? { sealed_acceptance_sha256: door.sealedDigest } : {}) };
    return { ...base, status: door.status };
  };
  const readStatus = async resource => {
    door.reads.push(resource);
    if (door.fail > 0) { door.fail--; throw Object.assign(new Error('ACCEPT_DOOR_UNAVAILABLE'), { code: 'ACCEPT_DOOR_UNAVAILABLE', detail: { http: 503, message: null } }); }
    return answerOf(resource);
  };
  const prereqCacheRoot = path.join(w.d, 'prereq-cache');
  await fillPrereqCache(prereqCacheRoot);
  // no case reaches the network: a prerequisite the cache lacks is a download that fails
  const downloadPrereq = async url => { throw Object.assign(new Error(`the fixture has no network: ${url}`), { code: 'TEST_NO_NETWORK' }); };
  const deps = { prereqCacheRoot, downloadPrereq, kitOf, readKit: () => ({}), fleetMaterial: async () => ({ formalRoles, installed: { ...carried, ciSourceManifestSha256: templateSource } }),
    sourceHash: async args => { s.sourceDrafts.push(args); return { ciSourceManifestSha256: s.sourceOf }; }, readStatus,
    // 发布端的前缀读取（任务 b886f783 PR-D）：夹具不走网络，一律 server g。
    versionPrefix: async () => ({ prefix: 'g', source: 'server', code: null }) };
  // The tag inventory is always the fixture's own (PLAN-51776de0 §2.5: prepare reads the previous template from the Release through
  // versionTags): no case ever reaches the real `git ls-remote` of the product's githubVersionTags, whatever the version under test is.
  {
    // A numbered tag no case created reads as a claim made before PARSER_COMMIT (isAncestor false), so the next name is the next number.
    const claimOf = tag => ({ contract: 'whimwren.independent-ci.fleet-node-version-claim/1', version: tag.slice('fleet-node-'.length),
      release_tag: tag, commit: '9'.repeat(40), archive_sha256: '9'.repeat(64) });
    const tags = new Map(['fleet-node-2026.11.26-5444c2ac', 'fleet-node-g000023', 'fleet-node-g000024'].map(name => [name, null]));
    deps.isAncestor = () => false;
    deps.versionTags = { list: async () => [...tags.keys()],
      read: async name => tags.get(name) ?? (/^fleet-node-g[0-9]{6}$/.test(name) ? claimOf(name) : null),
      create: async claim => !tags.has(claim.release_tag) && !!tags.set(claim.release_tag, claim) };
  }
  const opens = async () => (await w.calls()).filter(c => c.args[0] === 'workflow');
  // The default exercises subprocess timeouts and environment filtering with fake gh; both shapes carry the fake wait recorder, so a
  // retried call never sleeps for real (PLAN-9a53e7c8 §3.1).
  const fakeRetryOf = fakeRetry();
  const gh = spawnGh ? Object.assign([process.execPath, w.fake], { retry: fakeRetryOf }) : withPrereqStore(fakeCommand(w.state, process.env, fakeRetryOf));
  // the shared prerequisite store of the in-process command (null for the spawned fixture: an unguarded version never reaches it)
  const prereqStore = gh.prereqStore ?? null;
  // the in-process command's fake wait recorder (null for the spawned fixture, which cannot carry a property)
  const retry = fakeRetryOf;
  const prep = (over = {}) => prepare({ version, dir: w.out, out, images: [image], index: w.index, ghCommand: gh, deps, ...over });
  const requestFile = path.join(out, `${tag}.acceptance-request.json`);
  const kitAssets = async () => (await w.assets()).filter(a => a.name === `${TAG}.first-install-kit.json`);
  const setState = async edit => { const f = path.join(w.d, 'gh-state.json'); const st = JSON.parse(await fs.readFile(f, 'utf8')); edit(st); await fs.writeFile(f, JSON.stringify(st)); };
  // seal through the door: no Decision record, no Decision, receipt or time anywhere
  const sealDoor = async (over = {}) => seal({ request: requestFile, index: w.index, ghCommand: gh, deps, ...over });
  const sealIt = sealDoor;
  return { ...w, gh, retry, prereqStore, image, out, s, deps, prep, requestFile, sealIt, sealDoor, door, opens, kitAssets, carried, formalRoles, setState };
};
const GRANT = 'a5a5a5a5-1111-4111-8111-0000000000a1', GRANT_RECEIPT = 'b6b6b6b6-2222-4222-8222-0000000000b2';
const REQUEST_ASSET = `${TAG}.acceptance-request.json`;
const resourceOf = async w => `fleet-node:${REPO}/${VERSION}/${w.source.archive_sha256}/${sha(await fs.readFile(w.requestFile))}`;
const sealedNothing = async (w, indexBefore, uploadsBefore) => {
  assert.ok((await fs.readFile(w.index)).equals(indexBefore), 'the index is as it was');
  assert.equal((await uploadsOf(w)).length, uploadsBefore, 'nothing uploaded');
  assert.ok(!(await w.assets()).some(a => a.name.endsWith('.acceptance.json')), 'no acceptance on the Release');
  await assert.rejects(fs.access(path.join(w.out, `${w.source.release_tag}.acceptance.json`)), 'no acceptance next to the request');
};
// a clock and a sleep for seal (deps.clock, deps.sleep): sleeping moves the clock; `onSleep` runs after each sleep
const fakeTime = (start, onSleep = () => {}) => {
  const t = { now: Date.parse(start), slept: [] };
  t.clock = () => t.now;
  t.sleep = async ms => { t.slept.push(ms); t.now += ms; onSleep(t); };
  return t;
};
const timed = (w, time, over = {}) => w.sealDoor({ deps: { ...w.deps, clock: time.clock, sleep: time.sleep }, now: time.now, ...over });

export { sha, VERSION, TAG, COMMIT, FLEET, BOOTSTRAP, PREREQ, PREREQ_PINS, IMAGE, fillPrereqCache, world, REPO, RELEASE_ASSETS, rowOf,
  seedRelease, FIX, FIX_DECISION, FIX_RECEIPT, FIX_ACCEPTED_AT, requestLine, prepWorld, GRANT, GRANT_RECEIPT, REQUEST_ASSET,
  resourceOf, sealedNothing, fakeTime, fakeRetry, timed, uploadsOf };
