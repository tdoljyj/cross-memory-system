// The one node entry (bootstrap.ps1) and what it relies on, from the independent review of 29c53c38c (REPORT-api-review-first-install.md):
//   M6  the package's paths are ASCII only: bootstrap.ps1 extracts the archive with Windows' own tar.exe (no Python yet on a new node),
//       which cannot write other names. At this commit no packaged path has another character (git ls-files of the repository, 2026-11-16);
//       the builder makes that a rule instead of a coincidence. The README names one entry for a node: bootstrap.ps1.
//   L4  the README's paths are text (no control character), and continue.py says how a stopped first install continues.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { TREE_FILES, selectTree } from '../universal.mjs';
import { CLOSURE, RESIDENT } from '../facts.mjs';

const FLEET = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RES = path.resolve(FLEET, '..', '..');
const readme = fs.readFileSync(path.join(FLEET, 'README.md'), 'utf8');

test('M6: a path outside printable ASCII is refused by the package builder (bootstrap.ps1 extracts with tar.exe)', async () => {
  const listing = new Map(TREE_FILES.map(p => [p, { mode: '100644', oid: null }]));
  const closure = Buffer.from(JSON.stringify({ contract: 'whimwren.independent-ci.source-closure/2', paths: [] }));
  const read = async paths => new Map(paths.map(p => [p, p === CLOSURE ? closure : Buffer.alloc(0)]));
  assert.equal((await selectTree(listing, read)).length, new Set(TREE_FILES).size);
  for (const bad of [`${RESIDENT}/src/\u8bf4\u660e.md`, `${RESIDENT}/windows/caf\u00e9.ps1`]) {
    const l = new Map(listing); l.set(bad, { mode: '100644', oid: null });
    await assert.rejects(selectTree(l, read), e => e.code === 'UNIVERSAL_TREE_PATH_NOT_ASCII' && e.detail === bad, bad);
  }
});

// B5 (the app's move): a tree file under the cloud app (the renewal contract) is taken from the directory the commit has, the new one
// first; a commit with neither is refused with the old path, as before.
test('B5: selectTree takes the cloud app file from apps/whimwren-cloud or apps/clued-cloud, whichever the commit has', async () => {
  const closure = Buffer.from(JSON.stringify({ contract: 'whimwren.independent-ci.source-closure/2', paths: [] }));
  const read = async paths => new Map(paths.map(p => [p, p === CLOSURE ? closure : Buffer.alloc(0)]));
  const app = TREE_FILES.filter(p => p.startsWith('apps/clued-cloud/'));
  assert.deepEqual(app, ['apps/clued-cloud/worker/ci-connection-renew.contract.json']);
  const moved = p => p.replace(/^apps\/clued-cloud\//, 'apps/whimwren-cloud/');
  const listingOf = files => new Map(files.map(p => [p, { mode: '100644', oid: null }]));
  const old = await selectTree(listingOf(TREE_FILES), read);
  assert.ok(old.includes(app[0]));
  const renamed = await selectTree(listingOf(TREE_FILES.map(moved)), read);
  assert.deepEqual(renamed, old.map(moved).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
  const both = await selectTree(listingOf([...TREE_FILES, moved(app[0])]), read);
  assert.ok(both.includes(moved(app[0])) && !both.includes(app[0]), 'with both, the new directory');
  await assert.rejects(selectTree(listingOf(TREE_FILES.filter(p => !app.includes(p))), read),
    e => e.code === 'UNIVERSAL_TREE_FILE_MISSING' && e.detail === app[0]);
});

test('M6: the README names one entry for a node, bootstrap.ps1; prepare is what it runs, never an Owner command', () => {
  assert.match(readme, /fleet-node-<v>\.bootstrap\.ps1 -From <目录>/);
  assert.ok(!/^node [^\n]*install\.mjs prepare/m.test(readme), 'no command line runs install.mjs prepare by hand');
  assert.match(readme, /\| `FLEET_NODE_UPGRADE_NEEDS_REINSTALL` \|[^\n]*bootstrap\.ps1/);
  assert.ok(!/不用 Windows 的 `tar\.exe`/.test(readme), 'the entry extracts with tar.exe; the rule that makes that safe is named instead');
  assert.match(readme, /ASCII/);
});

test('L4: the README holds no control character (a "\\f" once turned a path into a form feed)', () => {
  const bad = [...readme].map((c, i) => [c.charCodeAt(0), i]).filter(([c]) => (c < 0x20 && c !== 0x0a && c !== 0x0d && c !== 0x09) || c === 0x7f);
  assert.deepEqual(bad, []);
  assert.ok(readme.includes('C:\\ProgramData\\WhimwrenIndependentCI\\first-install\\facts.json'));
});

test('L4: continue.py says how a stopped first install continues (the same bootstrap command), not that it is an open gap', () => {
  const text = fs.readFileSync(path.join(RES, 'reinstall', 'launcher', 'continue.py'), 'utf8');
  assert.ok(!/open gap/.test(text));
  const at = text.indexOf("'PRIOR_LAUNCHER_IS_A_FIRST_INSTALL_NOT_CONTINUED'");
  const comment = text.slice(text.lastIndexOf('\n    need(lit(', at), at);
  assert.match(comment, /the same bootstrap command/);
});

test('the acceptance has two commands in the README, prepare before the Owner and seal after; no draft entry, no hand-attached kit or acceptance', () => {
  // Fable 3bc571a6 ruling section 3 (Task 758989fa): the two halves, each one command; the steps under them have no command of their own
  assert.match(readme, /^node [^\n]*publish\.mjs prepare --commit <main 的 40 位 SHA> --dir /m);
  assert.match(readme, /^node [^\n]*publish\.mjs seal --request [^\n]*--wait </m);
  assert.ok(!/acceptance-draft/.test(readme), 'the old entry is gone from the README');
  assert.ok(!/attach-acceptance|attach-first-install-kit/.test(readme), 'no manual attach step is named in the README');
  assert.ok(!/install\.mjs first-install-kit/.test(readme), 'the manual take-the-kit step is gone from the README');
  assert.ok(!/^node [^\n]*first-install-kit/m.test(readme), 'no command line of the README runs a kit step by hand');
  assert.ok(!/^node [^\n]*install\.mjs source-hash/m.test(readme), 'the Source is prepare\'s, nobody fills it in by hand');
  // The regular flow is candidate -> one Owner acceptance -> seal.
  assert.match(readme, /publish prepare（分配版本、构建一次[^\n]*-> publish seal（开接受请求，等 Owner 批准/);
  assert.ok(!/^node [^\n]*publish\.mjs release /m.test(readme), 'the release command is gone from the README');
  assert.match(readme, /候选 commit 必须已在远端/);
});

test('the acceptance in the README: seal asks the acceptance door (one fleet.accept Grant), no Decision record and no three hand-copied values; the delivery directory is the Release\'s assets, not prepare\'s --out', () => {
  // FABLE-renew-key-algorithm-ruling-20261119.md section 4 and its supplement; review suggestions 3 and 4
  assert.match(readme, /^node [^\n]*publish\.mjs seal --request [^\n]*--wait </m);
  // PLAN-accept-auto-seal-20261125 2.2: the acceptance is the Owner's fleet.accept Grant; the Decision record has no way in
  assert.ok(!/^node [^\n]*publish\.mjs seal [^\n]*--(decision|decision-record|receipt|accepted-at|grant) /m.test(readme), 'no Decision record, Grant, receipt or time on seal\'s command line');
  assert.match(readme, /`fleet\.accept`/);
  assert.match(readme, /FLEET_ACCEPTANCE_WAITING_OWNER/);
  // PLAN-accept-binding-20261125: seal opens the request through the release workflow's fleet-accept mode and reads the answer anonymously;
  // no token of a publisher Binding, no op id
  assert.match(readme, /mode=fleet-accept/);
  assert.match(readme, /whimwren_fleet_accept_status_v1/);
  assert.ok(!/op_id|WHIMWREN_SUPABASE_URL/.test(readme), 'no op id, no Supabase address in the environment');
  assert.ok(!/可直接交给 `install\.mjs first-install-check --from` 和 `bootstrap\.ps1 -From`/.test(readme), 'prepare\'s --out is not the delivery directory');
  assert.match(readme, /交付目录/);
  // the three references every acceptance carries: where they come from is written once
  assert.match(fs.readFileSync(path.join(FLEET, 'BATCH1-INTERFACES.md'), 'utf8'), /\| `ownerAuthorizationRef`、`publisherQualificationRef`、`ownerPackageAcceptanceRef` \|[^\n]*publish\.mjs prepare/);
});

test('no file of the package names a publish.mjs command that no longer exists', () => {
  for (const f of [path.join(FLEET, 'bootstrap.ps1'), path.join(RES, 'reinstall', 'tools', 'export-role-image.ps1')]) {
    assert.ok(!/publish\.mjs (attach-first-install-kit|attach-acceptance|acceptance-draft)/.test(fs.readFileSync(f, 'utf8')), f);
  }
});

// 3e7e8d98: the README's delivery directory is the whole Release, fetched by one command with no --pattern (bootstrap ignores files
// neither sums file lists); no other way of fetching it is named there
test('the README\'s delivery directory: one command downloads the whole Release', () => {
  const para = readme.split('\n').find(l => l.startsWith('**交付目录**'));
  assert.ok(para, 'the README has its delivery directory paragraph');
  assert.ok(!/fetch\.mjs/.test(para), 'fetch.mjs takes only the tar, the acceptance and SHA256SUMS: not a way to a delivery directory');
  const commands = [...para.matchAll(/`(gh release download [^`]+)`/g)].map(m => m[1]);
  assert.equal(commands.length, 1, 'one command');
  assert.ok(!/--pattern/.test(commands[0]), 'the whole Release, no --pattern');
  assert.match(commands[0], /^gh release download fleet-node-<version> --dir /);
});
// C3: bootstrap.ps1 is fetched on its own and cannot import delivery-assets.mjs; its shared image store (the tag and the asset name
// made from a digest) is held to the module's two exports here.
test('bootstrap.ps1 names the shared role-image store as delivery-assets.mjs does', async () => {
  const assets = await import('../delivery-assets.mjs');
  assert.equal(typeof assets.storeAssetName, 'function', 'delivery-assets.mjs exports storeAssetName');
  const boot = fs.readFileSync(path.join(FLEET, 'bootstrap.ps1'), 'utf8');
  assert.equal(/^\$ImageStoreTag = '([^']+)'$/m.exec(boot)?.[1], assets.IMAGE_STORE_TAG);
  const url = /function Get-ImageStoreUrl\(\[string\]\$repository, \[string\]\$sha256\) \{\s*'https:\/\/github\.com\/' \+ \$repository \+ '\/releases\/download\/' \+ \$ImageStoreTag \+ '\/([^']*)' \+ \$sha256 \+ '([^']*)'\s*\}/.exec(boot);
  const digest = 'c'.repeat(64);
  assert.ok(url, 'bootstrap.ps1 makes the store address in Get-ImageStoreUrl');
  assert.equal(`${url[1]}${digest}${url[2]}`, assets.storeAssetName(digest));
});
