// PLAN-9a53e7c8 §四: the publish path's GitHub calls when the connection drops (r1 upload, r2 download, r3 compare). Every case but the
// last guard is red before the fix and holds the fixed behaviour: reads are asked again, writes are read back before they are sent a second
// time, a download goes on from the bytes it has, and the waits are the 1 s x 2^n / 64 s / 600 s budget of google-resumable-media's
// RetryStrategy (PLAN §3.1). The waits come from the fake sleep publish-fixtures attaches to the in-process gh command (`retry`): no case
// sleeps, and `waits` is every millisecond the fixed executor would have slept.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { prepareCommit, seal } from '../fleet/publish.mjs';
import { transportAssetNames } from '../fleet/fetch.mjs';
import { IMAGE, prepWorld, sha, fakeTime, uploadsOf } from '../fleet/test/publish-fixtures.mjs';

const b64Of = text => Buffer.from(text).toString('base64');
const waitedMs = waits => waits.reduce((total, ms) => total + ms, 0);
// the budget of PLAN §3.1: initial 1 s, x2, no wait longer than 64 s, full jitter drawn as its longest (random() = 1)
const withinBackoff = (waits, initial = 1000) => waits.every((ms, i) => ms > 0 && ms <= Math.min(64_000, initial * 2 ** i));
const patterns = calls => calls.filter(c => c.args[0] === 'release' && c.args[1] === 'download')
  .map(c => c.args[c.args.indexOf('--pattern') + 1]);

// A numbered generation (g000025) prepared through prepareCommit: the reconcile is the one stand-in the fixture supplies (deps.admitRelease:
// every production ring PASS), so what is exercised is the GitHub path of steps 0-6, not the migration workflow.
async function numberedWorld(t) {
  const w = await prepWorld(t, { version: 'g000025', released: false, spawnGh: false });
  // the exact-main check of prepareCommit (publish.mjs:1810) wants main's own commit as far as the fake compare is concerned
  await fs.writeFile(w.state, JSON.stringify({ calls: [], assets: [], compare: 'identical', releases: [] }));
  const admitRelease = async subject => ({ ...subject, status: 'PASS' });
  const prep = (over = {}) => prepareCommit({ commit: w.source.commit, dir: w.build, out: w.out, images: [w.image], index: w.index,
    ghCommand: w.gh, deps: { ...w.deps, admitRelease }, ...over });
  return { ...w, prep };
}
// a gh command that records what it forwards but keeps the fixture's fake wait recorder (the fake command owns `retry`)
const recorded = (gh, see) => Object.assign(args => { see(args); return gh(args); }, { retry: gh.retry });

test('prepare reads main again when the compare answer drops (r3), and refuses SEAL_MAIN_UNREADABLE only after 600 s of backoff', async t => {
  const w = await numberedWorld(t);
  await w.setState(state => { state.compareDrops = 2; });
  assert.equal((await w.prep()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  const compares = (await w.calls()).filter(c => /\/compare\/main\.\.\.[0-9a-f]{40}$/.test(c.args[1] ?? '')).length;
  assert.ok(compares >= 3, `the compare was asked again after it dropped: ${compares} reads`);
  // a compare that never answers is SEAL_MAIN_UNREADABLE, but only after the 600 s budget is spent, no single wait over 64 s
  const dead = await numberedWorld(t);
  await dead.setState(state => { state.compareDrops = 10_000; });
  const error = await dead.prep().then(() => null, e => e);
  assert.equal(error?.code, 'SEAL_MAIN_UNREADABLE', `refused as ${error?.code ?? error}`);
  const waits = dead.retry.waits;
  assert.ok(waitedMs(waits) >= 600_000, `waited ${waitedMs(waits)} ms before refusing, not the 600 s budget`);
  assert.ok(waits.every(ms => ms <= 64_000), `no wait longer than 64 s: ${JSON.stringify(waits)}`);
  assert.ok(withinBackoff(waits), `each wait within min(64 s, 1 s x 2^n): ${JSON.stringify(waits)}`);
});

test('prepare after a stop holds the Release\'s assets by GitHub\'s digest: neither the tar.gz nor the tar is downloaded (r2)', async t => {
  const w = await numberedWorld(t);
  process.env.FAKE_GH_FAIL_UPLOAD_FROM = '2';   // the Release is created, the kit goes up, the role image does not (r1's stop)
  t.after(() => { delete process.env.FAKE_GH_FAIL_UPLOAD_FROM; });
  await assert.rejects(w.prep(), { code: 'PUBLISH_GH_RELEASE_UPLOAD_FAILED' });
  delete process.env.FAKE_GH_FAIL_UPLOAD_FROM;
  const tag = w.source.release_tag;
  const tarGz = transportAssetNames(w.source.version, 'gzip').payload;
  // GitHub reports a digest of every stored asset now, so nothing has to come down to be compared
  await w.setState(state => { state.digests = true; });
  process.env.FAKE_GH_FAIL_DOWNLOAD = tarGz;
  t.after(() => { delete process.env.FAKE_GH_FAIL_DOWNLOAD; });
  const downloads = [];
  const result = await w.prep({ ghCommand: recorded(w.gh, args => { if (args[1] === 'download') downloads.push(args); }) });
  assert.equal(result.status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN', `resumed as ${JSON.stringify(result)}`);
  const names = downloads.map(args => args[args.indexOf('--pattern') + 1]);
  assert.ok(!names.includes(tarGz), `the tar.gz was not downloaded: ${JSON.stringify(names)}`);
  assert.ok(!names.includes(`${tag}.tar`), `the tar was not downloaded: ${JSON.stringify(names)}`);
  assert.equal((await uploadsOf(w)).filter(c => path.basename(c.args[3]) === `role-image-${IMAGE}.tar.gz`).length, 1, 'the image went up once');
});

test('a release download that drops five times goes on from the bytes it has and is read in full', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  // the previous Release holds the role image this one reuses: its bytes are ASCII, so a byte-range read carries them back exactly
  const prev = '2026.11.11-1', prevTag = `fleet-node-${prev}`, asset = `role-image-${IMAGE}.tar.gz`;
  const body = Buffer.from('gzip of a docker save');
  const lines = (await fs.readFile(w.index, 'utf8')).split('\r\n');
  await fs.writeFile(w.index, [lines[0], lines[1],
    `| ${prev} | u | ${'1'.repeat(64)} | ${'2'.repeat(40)} | 2026-11-11T00:00:00Z | b5d041d2 |  |`, ...lines.slice(2)].join('\r\n'));
  const sums = `${sha(body)}  ${asset}\n`;
  await w.setState(state => { state.other = { [prevTag]: [
    { id: '900', name: asset, size: body.length, sha256: sha(body), b64: body.toString('base64') },
    { id: '901', name: `${prevTag}.first-install.SHA256SUMS`, size: sums.length, sha256: sha(Buffer.from(sums)), b64: b64Of(sums) }] }; });
  process.env.FAKE_GH_DOWNLOAD_DROPS = `${asset}:5`;
  t.after(() => { delete process.env.FAKE_GH_DOWNLOAD_DROPS; });
  assert.equal((await w.prep({ images: [] })).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  // every read of the dropped asset (the one seeded above as id 900) after the first carried a Range header: the byte it already
  // had, never the whole asset again; the other assets' own reads are not this asset's
  const ranges = (await w.calls()).filter(c => c.args[0] === 'api' && /\/releases\/assets\/900$/.test(c.args[1] ?? ''))
    .map(c => Number(/^Range: bytes=(\d+)-$/.exec(c.args.find(a => /^Range: bytes=\d+-$/.test(a)) ?? '')?.[1] ?? -1));
  assert.ok(ranges.length >= 6, `byte-range reads of the dropped asset: ${JSON.stringify(ranges)}`);
  assert.ok(ranges.slice(1).every((start, i) => start > ranges[i]), `each read started after the bytes it already had: ${JSON.stringify(ranges)}`);
  assert.deepEqual(patterns(await w.calls()).filter(name => name === asset), [], 'the asset was not downloaded whole again');
});

test('an upload whose connection drops five times is reconciled before each new send and goes up once (r1)', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  const name = `${w.source.release_tag}.first-install-kit.json`;
  process.env.FAKE_GH_UPLOAD_DROPS = '5';
  t.after(() => { delete process.env.FAKE_GH_UPLOAD_DROPS; });
  const seen = [];
  const result = await w.prep({ ghCommand: recorded(w.gh, args => { if (args[0] === 'release' && args[1] !== 'delete-asset') seen.push(args[1] ?? args[0]); }) });
  assert.equal(result.status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN', `resumed as ${JSON.stringify(result)}`);
  const calls = await w.calls();
  const sends = calls.filter(c => c.args[1] === 'upload' && path.basename(c.args[3]) === name);
  assert.equal(sends.length, 6, `five dropped sends and the one that went up: ${sends.length}`);
  assert.ok(sends.every(c => !c.args.includes('--clobber')), 'never --clobber');
  const first = seen.indexOf('upload'), last = seen.lastIndexOf('upload');
  assert.ok(seen.slice(first, last).filter(kind => kind === 'view').length >= 5, `a release view between two sends: ${JSON.stringify(seen)}`);
  const held = (await w.assets()).filter(a => a.name === name);
  assert.equal(held.length, 1, 'the asset is on the Release once');
  assert.deepEqual(held.map(a => a.sha256), [sha(await fs.readFile(path.join(w.out, name)))]);
  const waits = w.retry.waits.filter(ms => ms < 60_000);
  assert.ok(waits.length >= 5, `waits recorded: ${JSON.stringify(w.retry.waits)}`);
  assert.ok(waits.every((ms, i) => ms <= Math.min(64_000, 1000 * 2 ** i)), `each wait within min(64 s, 1 s x 2^n): ${JSON.stringify(waits)}`);
});

test('a release create whose reply is lost is read back and resumed, never created twice', async t => {
  const w = await prepWorld(t, { released: false, spawnGh: false });
  process.env.FAKE_GH_CREATE_LOST_REPLY = '1';
  t.after(() => { delete process.env.FAKE_GH_CREATE_LOST_REPLY; });
  assert.equal((await w.prep()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  const creates = (await w.calls()).filter(c => c.args[0] === 'release' && c.args[1] === 'create');
  assert.equal(creates.length, 1, `release create once: ${creates.length}`);
  assert.ok(!(await w.calls()).some(c => c.args.includes('--clobber')), 'never --clobber');
  const names = (await w.assets()).map(a => a.name);
  for (const name of ['SHA256SUMS', `${w.source.release_tag}.tar`, `role-image-${IMAGE}.tar.gz`]) {
    assert.equal(names.filter(n => n === name).length, 1, `${name} is on the Release once: ${JSON.stringify(names)}`);
  }
});

test('a commit lookup that drops is asked again, not PREPARE_COMMIT_LOOKUP_FAILED', async t => {
  const w = await prepWorld(t, { released: false, spawnGh: false });
  await fs.writeFile(w.state, JSON.stringify({ calls: [], assets: [], releases: [] }));
  await w.setState(state => { state.commitDrops = 1; });
  assert.equal((await w.prep()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  const lookups = (await w.calls()).filter(c => c.args[0] === 'api' && /\/commits\/[0-9a-f]{40}$/.test(c.args[1] ?? '')).length;
  assert.ok(lookups >= 2, `the commit lookup was asked again: ${lookups} reads`);
});

test('a generation tag read that drops is asked again, never read as a conflict', async t => {
  const w = await prepWorld(t, { version: 'g000025', released: false, spawnGh: false });
  await fs.writeFile(w.state, JSON.stringify({ calls: [], assets: [], compare: 'identical', releases: [] }));
  assert.equal((await w.prep()).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  const tag = w.source.release_tag;
  const claim = { contract: 'clued.independent-ci.fleet-package-generation/1', version: w.source.version, release_tag: tag,
    commit: w.source.commit, archive_sha256: w.source.archive_sha256 };
  // the tag is on GitHub, and the first ref read of it drops (r3's shape: a read that fails is not an answer)
  await w.setState(state => { state.tagClaims = { [tag]: claim }; state.refReadDrops = 1; });
  const { generationTags, ...deps } = w.deps;   // seal's own githubGenerationTags: the product's read of the tag, not the fixture's
  const time = fakeTime('2026-11-19T12:00:00Z');   // no real waiting: the seal's own budget moves a fake clock
  const outcome = await seal({ request: w.requestFile, index: w.index, ghCommand: w.gh, deps: { ...deps, clock: time.clock, sleep: time.sleep }, now: time.now })
    .then(result => result, error => error);
  assert.notEqual(outcome?.code, 'PUBLISH_GENERATION_CONFLICT', `read as a conflict: ${JSON.stringify(outcome?.detail ?? outcome?.message)}`);
  assert.notEqual(outcome?.code, 'PUBLISH_GENERATION_INVENTORY_REFUSED', `read as a refused inventory: ${JSON.stringify(outcome?.detail)}`);
  const reads = (await w.calls()).filter(c => c.args[0] === 'api' && /\/git\/ref\/tags\/[^/]+$/.test(c.args[1] ?? '')).length;
  assert.equal(reads, 2, `the dropped ref read was asked again: ${reads} reads`);
});

test('a throttled read that carries Retry-After waits the seconds it is told, not the 60 s floor', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  let throttled = false;
  const ghCommand = Object.assign(args => {
    if (!throttled && args[0] === 'release' && args[1] === 'view') {
      throttled = true;
      return { status: 1, stderr: 'HTTP 429: Too Many Requests\nretry-after: 7' };
    }
    return w.gh(args);
  }, { retry: w.retry });
  assert.equal((await w.prep({ ghCommand })).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN', 'the throttled read is asked again');
  assert.equal(w.retry.waits[0], 7_000, `the first wait is the Retry-After it was given: ${JSON.stringify(w.retry.waits)}`);
  assert.ok(throttled);
});

test('a throttled read without Retry-After still waits at least 60 s first', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  let throttled = false;
  const ghCommand = Object.assign(args => {
    if (!throttled && args[0] === 'release' && args[1] === 'view') {
      throttled = true;
      return { status: 1, stderr: 'HTTP 429: Too Many Requests' };
    }
    return w.gh(args);
  }, { retry: w.retry });
  assert.equal((await w.prep({ ghCommand })).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN', 'the throttled read is asked again');
  assert.ok(w.retry.waits[0] >= 60_000, `the first wait is at least 60 s: ${JSON.stringify(w.retry.waits)}`);
  assert.ok(throttled);
});

test('an upload that reached GitHub before its reply dropped is taken as uploaded, not sent again', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  const name = `${w.source.release_tag}.first-install-kit.json`;
  const ghCommand = Object.assign(args => {
    if (args[0] === 'release' && args[1] === 'upload' && path.basename(args[3]) === name) {
      assert.ok(!args.includes('--clobber'));
      assert.equal(w.gh(args).status, 0, 'the bytes did reach GitHub');
      return { status: 1, stderr: 'unexpected EOF' };
    }
    return w.gh(args);
  }, { retry: w.retry });
  assert.equal((await w.prep({ ghCommand })).status, 'FLEET_ACCEPTANCE_REQUEST_WRITTEN');
  const sends = (await w.calls()).filter(c => c.args[1] === 'upload' && path.basename(c.args[3]) === name);
  assert.equal(sends.length, 1, `sent once, never again: ${sends.length}`);
  assert.deepEqual((await w.assets()).filter(a => a.name === name).map(a => a.sha256), [sha(await fs.readFile(path.join(w.out, name)))]);
});
