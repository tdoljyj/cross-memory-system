// A script that decides whether it is the entry point by comparing
// process.argv[1] with import.meta.url does nothing behind a junction or a
// symlink: Node resolves the link in the module URL but not in argv[1]
// (defect 2102f7e1: apps/whimwren-cloud/scripts/run-tests.mjs ran no test and
// exited 0 when local-verify's cache was reached through a junction).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cloudAppPath, cloudPathMirror } from './cloud-app.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LEGACY = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'ci', 'main-entry-legacy.json'), 'utf8')).files;
const SCRIPT = /\.(?:mjs|cjs|js)$/;
// B8-A1 的 14 个位置已收尾，只认 archive/ 一个位置；下列双认（locationsOf）只给 A2/A3 过渡用。
export const ARCHIVED_LOCATIONS = [];
// B8-A2 过渡：legacy/local-memory-engine-vnext2/** 逐段挪进 archive/。
// B8-A3 过渡：work/** 里除三个仍被 CI 引用的工作目录以外的全部子目录、development/authority-index/**、
// development/projections/**（multitrack 不挪）、development/contracts/**/evidence/** 逐段挪进 archive/。
// 同 #1840：逐文件判断，新旧两个位置互为同义位置。
const STAYING_WORK = ['work/independent-ci-resident-v1/', 'work/actions-hosted-migration/', 'work/ci-required-tests-v1/'];
const insideArchivedLocation = (bare) => ARCHIVED_LOCATIONS.some((place) => (place.endsWith('/') ? bare.startsWith(place) : bare === place))
  || bare.startsWith('legacy/local-memory-engine-vnext2/')
  || (bare.startsWith('work/') && !STAYING_WORK.some((place) => bare.startsWith(place)))
  || bare.startsWith('development/authority-index/')
  || (bare.startsWith('development/projections/') && !bare.startsWith('development/projections/multitrack/'))
  || (bare.startsWith('development/contracts/') && bare.includes('/evidence/'));
// Whimwren 改名 B5-T1 过渡：apps/clued-cloud/** 与 apps/whimwren-cloud/** 互为同义位置（scripts/ci/cloud-app.mjs）。
export function locationMirror(file) {
  const cloud = cloudPathMirror(file);
  if (cloud !== null) return cloud;
  const archived = file.startsWith('archive/');
  const bare = archived ? file.slice('archive/'.length) : file;
  return insideArchivedLocation(bare) ? (archived ? bare : 'archive/' + file) : null;
}
const locationsOf = (file) => [file, locationMirror(file)].filter(Boolean);

// A line that compares argv[1] with something (the module's own URL, or a constant made from it) without
// resolving links on either side. A file that also names import.meta.url is one that decides by itself whether it is the entry point.
export const usesLinkBlindIdiom = (line) => /process\.argv\[1\][^;]{0,80}[!=]==?|[!=]==?[^;]{0,80}process\.argv\[1\]/.test(line) && !/realpath|import\.meta\.main/.test(line);
const decidesEntryPoint = (text) => /import\.meta\.url/.test(text) && text.split('\n').some(usesLinkBlindIdiom);

function trackedScripts() {
  const listed = spawnSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  return listed.status === 0 ? listed.stdout.split('\0').filter((file) => SCRIPT.test(file)) : null;
}

test('this Node has import.meta.main (22.18 and later; the application says engines >=22.22), which the guards of the changed scripts use', () => {
  assert.equal(typeof import.meta.main, 'boolean');
  const [major, minor] = process.versions.node.split('.').map(Number);
  assert.ok(major > 22 || (major === 22 && minor >= 18), `Node ${process.versions.node}`);
});

test('the idiom is recognised', () => {
  assert.ok(usesLinkBlindIdiom('if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {'));
  assert.ok(usesLinkBlindIdiom('if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){'));
  assert.ok(usesLinkBlindIdiom('if(process.argv[1]&&path.resolve(process.argv[1])===SELF){'), 'against a constant too');
  assert.ok(!usesLinkBlindIdiom('if (import.meta.main) {'));
  assert.ok(!usesLinkBlindIdiom('return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);'));
  assert.ok(!usesLinkBlindIdiom('const argv1 = process.argv[1];'));
  assert.ok(!usesLinkBlindIdiom("const p=path.join(process.argv[1],n),s=await fs.lstat(p),f=await fs.open(p,'r+');try{if(s.dev!==t.dev)throw 1;}"), 'an argv[1] that is only read');
});

test('no script decides by itself that it is the entry point with a comparison a link defeats, except the listed pinned ones', (t) => {
  const files = trackedScripts();
  if (files === null) return t.skip('not a git work tree');
  // (this file quotes the idiom in its own fixtures)
  const self = path.relative(ROOT, fileURLToPath(import.meta.url)).split(path.sep).join('/');
  const found = files.filter((file) => {
    if (file === self) return false;
    try {
      return decidesEntryPoint(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    } catch {
      return false; // tracked but not in this work tree
    }
  }).sort();
  // B8-A1 收尾：A1 的 14 个位置只认 archive/（locationsOf 只给出它自己，逐字对比）；
  // A2/A3 的过渡位置新旧互为同义位置，清单条目与检出路径按 locationsOf 互认。
  const listed = new Set(LEGACY.flatMap(locationsOf));
  const foundSet = new Set(found);
  assert.deepEqual(found.filter((file) => !listed.has(file)), [],
    'use `if (import.meta.main)` (Node 22.18 and later) so the script also runs behind a link; a new file may not use the comparison');
  assert.deepEqual(LEGACY.filter((file) => !locationsOf(file).some((place) => foundSet.has(place))), [],
    'these listed files no longer use the comparison (or are gone): remove them from scripts/ci/main-entry-legacy.json');
});

// B8-A1 收尾：14 处冻结位置已全部挪进 archive/，清单只登记 archive/ 位置；旧位置再出现脚本时按未登记报错。
test('B8-A1 收尾：入口清单只登记 archive/ 位置，旧位置再出现脚本时检查报未登记', () => {
  const archived = 'archive/docs/execution-plans/phase2-structure-governance/step07-projection-20260907/project-governance.mjs';
  const old = archived.slice('archive/'.length);
  assert.ok(LEGACY.includes(archived), '清单登记 archive/ 位置');
  assert.ok(!LEGACY.includes(old), '清单不得再登记旧位置');
  const found = ['docs/execution-plans/phase2-structure-governance/step07-projection-20260907/project-governance.mjs'];
  assert.deepEqual(found.filter((file) => !new Set(LEGACY).has(file)), [old], '旧位置再出现脚本时检查按未登记报错');
});

// A link to a directory: a junction on Windows (no privilege needed), else a symlink.
function linkTo(target, link) {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

test('run-tests.mjs behind a link runs the tests and reports their result, as it does at its real path', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'main-entry-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const link = path.join(dir, 'scripts-link');
  linkTo(path.join(cloudAppPath(ROOT), 'scripts'), link);
  const marker = path.join(dir, 'ran.txt');
  const sample = (name, body) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `import { test } from 'node:test';\nimport fs from 'node:fs';\ntest('sample', () => { fs.appendFileSync(${JSON.stringify(marker)}, 'ran\\n'); ${body} });\n`);
    return file;
  };
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = (script, file) => spawnSync(process.execPath, [script, '--test', file], { cwd: dir, env, encoding: 'utf8', windowsHide: true });
  const passing = sample('passing.test.mjs', '');
  const failing = sample('failing.test.mjs', "throw new Error('fails on purpose');");
  for (const [label, script] of [['real path', path.join(cloudAppPath(ROOT), 'scripts', 'run-tests.mjs')], ['through a link', path.join(link, 'run-tests.mjs')]]) {
    fs.rmSync(marker, { force: true });
    const ok = run(script, passing);
    assert.equal(ok.status, 0, `${label}: ${ok.stdout}${ok.stderr}`);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'ran\n', `${label}: the test ran`);
    fs.rmSync(marker, { force: true });
    const bad = run(script, failing);
    assert.equal(bad.status, 1, `${label}: a failing test fails the run (${bad.stdout}${bad.stderr})`);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'ran\n', `${label}: the failing test ran`);
  }
});

test('a script that uses import.meta.main runs behind a link, one that compares paths does not (why the comparison went)', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'main-entry-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'real'));
  fs.writeFileSync(path.join(dir, 'real', 'new.mjs'), "if (import.meta.main) console.log('ran');\n");
  fs.writeFileSync(path.join(dir, 'real', 'old.mjs'),
    "import path from 'node:path';\nimport { fileURLToPath } from 'node:url';\nif (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log('ran');\n");
  linkTo(path.join(dir, 'real'), path.join(dir, 'link'));
  const out = (script) => spawnSync(process.execPath, [script], { encoding: 'utf8', windowsHide: true }).stdout.trim();
  assert.equal(out(path.join(dir, 'real', 'new.mjs')), 'ran');
  assert.equal(out(path.join(dir, 'link', 'new.mjs')), 'ran');
  assert.equal(out(path.join(dir, 'real', 'old.mjs')), 'ran');
  assert.equal(out(path.join(dir, 'link', 'old.mjs')), '', 'the comparison is defeated by the link: the script does nothing, silently');
});

// A file: URL glued together from a string is right on one platform only (defect board row 14, #1092): the Windows
// form (three slashes, backslashes turned) never equals a POSIX module URL, and the POSIX form (the prefix plus
// argv[1]) never equals a Windows one. A program that asks "am I the entry point" that way does nothing on the other
// platform and exits 0. pathToFileURL makes the URL; the entry point is asked with import.meta.main or with real paths.
// The rule is the literal itself: a quoted file:// prefix that ends at the quote or runs into a template expression.
export const buildsFileUrlByHand = (line) => /(['"`])file:\/\/+(?:\1|\$\{)/.test(line);
// Exact bytes only: a listed file is passed over while its content is the pinned one, so any edit to it must also
// remove the idiom, and no other content of that path is ever excused. An entry whose file has changed excuses nothing.
export const FILE_URL_BY_HAND_PINNED = {
  // Accepted handover evidence; its bytes are pinned by config/whimwren-handover-external-acceptance.json.
  'archive/scripts/phase2-qualification/RuntimeMaterialPreparation/prepare.mjs': '44a756f6d8b44ad1465d8d6209f7d155469efa057035ac5850ab556ccc461539',
};
const SOURCE = /\.(?:mjs|cjs|js|jsx|ts|mts|cts|tsx)$/;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('a file: URL built by hand is recognised, in each form the repository had, and pathToFileURL is not', () => {
  // The three lines as they stood before the fix (resident service and companion, the handover preparation, the getter derivation).
  const windowsForm = "if (import.meta.url === `file:///${process.argv[1]?.replace(/\\\\/g, '/')}`) {";
  const windowsUrl = "if(process.argv[1]&&new URL('file:///'+process.argv[1].replaceAll('\\\\','/')).href===import.meta.url){";
  const posixForm = "if (import.meta.url === 'file://' + process.argv[1]) {";
  for (const line of [windowsForm, windowsUrl, posixForm]) assert.ok(buildsFileUrlByHand(line), line);
  assert.ok(buildsFileUrlByHand('const self = "file://" + entry;'), 'on a line of its own too');
  assert.ok(!buildsFileUrlByHand('if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {'));
  assert.ok(!buildsFileUrlByHand("const isEntryPoint = () => { try { return realpathSync(process.argv[1] ?? '') === fileURLToPath(import.meta.url); } catch { return false; } };"));
  assert.ok(!buildsFileUrlByHand("assert.equal(url, 'file:///tmp/a.mjs');"), 'a whole URL written out is not built from a path');
  assert.ok(!buildsFileUrlByHand("if (url.protocol === 'file:') {"));
});

test('no source file builds a file: URL by hand; a pinned file is passed over only while its bytes are the pinned ones', (t) => {
  const listed = spawnSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  if (listed.status !== 0) return t.skip('not a git work tree');
  const self = path.relative(ROOT, fileURLToPath(import.meta.url)).split(path.sep).join('/');
  const found = [];
  for (const file of listed.stdout.split('\0').filter((name) => SOURCE.test(name) && name !== self)) {
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(ROOT, file));
    } catch {
      continue; // tracked but not in this work tree
    }
    if (!bytes.toString('utf8').split('\n').some(buildsFileUrlByHand)) continue;
    if (FILE_URL_BY_HAND_PINNED[file] === sha256(bytes)) continue;
    found.push(file);
  }
  assert.deepEqual(found, [], 'make the URL with pathToFileURL; ask for the entry point with `if (import.meta.main)`, or, where an older '
    + 'installed Node runs the file, with realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)');
  for (const [file, digest] of Object.entries(FILE_URL_BY_HAND_PINNED)) assert.match(digest, /^[0-9a-f]{64}$/, file);
});

test('each hand-built form runs on one platform and silently does nothing on the other; the real-path form runs on both', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'main-entry-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, guard, imports = '') => {
    fs.writeFileSync(path.join(dir, name), `${imports}if (${guard}) console.log('ran');\n`);
    return path.join(dir, name);
  };
  const windowsForm = write('windows-form.mjs', "import.meta.url === `file:///${process.argv[1]?.replace(/\\\\/g, '/')}`");
  const posixForm = write('posix-form.mjs', "import.meta.url === 'file://' + process.argv[1]");
  const realPaths = write('real-paths.mjs', "realpathSync(process.argv[1] ?? '') === fileURLToPath(import.meta.url)",
    "import { realpathSync } from 'node:fs';\nimport { fileURLToPath } from 'node:url';\n");
  const run = (script) => spawnSync(process.execPath, [script], { encoding: 'utf8', windowsHide: true });
  const windows = process.platform === 'win32';
  assert.equal(run(windowsForm).stdout.trim(), windows ? 'ran' : '', 'the Windows form');
  assert.equal(run(posixForm).stdout.trim(), windows ? '' : 'ran', 'the POSIX form');
  assert.equal(run(windows ? posixForm : windowsForm).status, 0, 'and it exits 0: nothing says that nothing ran');
  assert.equal(run(realPaths).stdout.trim(), 'ran');
});

test('the resident service and the companion start as programs on this platform (without arguments they refuse; they do not exit 0 in silence)', () => {
  for (const name of ['service-main.mjs', 'companion-main.mjs']) {
    const result = spawnSync(process.execPath, [path.join(ROOT, 'work', 'independent-ci-resident-v1', 'src', name)], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 4, `${name}: ${result.stdout}${result.stderr}`);
  }
});
