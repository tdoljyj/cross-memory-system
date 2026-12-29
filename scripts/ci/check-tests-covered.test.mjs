import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as covered from './check-tests-covered.mjs';
import { coverage, isTestFile, OPAQUE_SCOPES, planTargetedFiles, suiteFiles, TABLE_PATH, trackedFiles, whereTestsRun } from './check-tests-covered.mjs';
import { CI_SCRIPT_TEST_DIRS, IMPORT_PATTERNS, SUITES, SUITE_COMMANDS, ciScriptTests, commandArgv, planFiles, requiredCommands, unitTestFiles } from './ci-required-selection.mjs';
import { pathToFileURL as cloudFileURL } from 'node:url';
import { cloudAppPath, cloudPathIn, REPO_ROOT as CLOUD_REPO_ROOT } from './cloud-app.mjs';
// Whimwren 改名 B5-T1 过渡：从实际存在的云端应用目录（apps/whimwren-cloud 或 apps/clued-cloud）加载。
const { SPECIFIER_PATTERNS } = await import(cloudFileURL(cloudAppPath(CLOUD_REPO_ROOT, 'scripts', 'select-tests.mjs')).href);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TASK = '700f2b68-b355-4edb-95c1-be97f04ea8de';
const RUNNER = 'node:' + 'test';

// A throwaway checkout: files (path -> text), its own suite commands and table; tracked defaults to every file.
// The base the table is measured against defaults to the same table and the same files.
function fixture(t, files, { commands = { unit: [{ cwd: '.', argv: ['node', '--test', '{tests:t}'] }] }, table = { tests: [] }, tracked,
  baseline = { base: 'base', table, files: tracked ?? Object.keys(files) }, platformsOf } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'tests-covered-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return coverage({ root, tracked: tracked ?? Object.keys(files), table, baseline, commands, listUnit: () => [], platformsOf });
}
const entry = (file, extra = {}) => ({ path: file, kind: 'unsorted', task: TASK, reason: '从没在必需检查里跑过，红绿未知，等下一批分拣', ...extra });

const PRINT_TEST_NAME = "spawnSync(process.execPath, ['-e', 'console.log(process.argv[1])', './child.test.mjs']);";
const GENERATE_TEMP_TEST = [
  "const child = path.join(mkdtempSync(path.join(os.tmpdir(), 'case-')), 'child.test.mjs');",
  "writeFileSync(child, '');",
  "spawnSync(process.execPath, ['--test', child]);",
].join('\n');

for (const [name, source] of [['node -e 打印同名文件', PRINT_TEST_NAME], ['执行 TEMP 下的同名生成文件', GENERATE_TEMP_TEST]]) {
  test('覆盖检查不误报：' + name, (t) => {
    assert.deepEqual(fixture(t, { 't/child.test.mjs': '', 't/parent.test.mjs': source }).problems, []);
  });
}

test('仅改文档不受基线已有的路径误报影响', (t) => {
  const { put, commit, run } = cliCheckout(t);
  put('scripts/ci/child.test.mjs');
  put('scripts/ci/parent.test.mjs', PRINT_TEST_NAME);
  put('docs/README.md', 'base');
  commit();
  put('docs/README.md', 'candidate');
  const result = run();
  assert.equal(result.status, 0, result.stderr);
});

test('test files are named *.test.{mjs,js,cjs,ts}, test_*.py or *_test.py', () => {
  for (const file of ['a.test.mjs', 'x/a.test.js', 'x/a.test.cjs', 'x/a.test.ts', 'tests/test_a.py', 'x/a_test.py']) assert.ok(isTestFile(file), file);
  for (const file of ['a.mjs', 'x/a.case.mjs', 'x/test-a.mjs', 'x/test_a.cjs', 'x/a.test.py', 'x/latest_a.py.txt']) assert.ok(!isTestFile(file), file);
});

// FABLE-defect-remediation-plan-20261124 §3.6 steps 1-4 (搁161, 搁48): the full set is every file named as a test, the
// PowerShell ones too, and both lists only shrink against the base.
test('PowerShell tests are test files too: test-*.ps1 and *.Tests.ps1', () => {
  for (const file of ['test-x.ps1', 'a/test-x.ps1', 'a/b/x.Tests.ps1']) assert.ok(isTestFile(file), file);
  for (const file of ['a/x-test.ps1', 'a/latest-x.ps1', 'a/test-x.psm1', 'a/x.Tests.ps1.txt']) assert.ok(!isTestFile(file), file);
});

test('a test file no suite runs fails wherever it is and whatever it is written in, until listed', (t) => {
  const files = { 't/a.test.mjs': '', 'test-x.ps1': '', 'tools/x.Tests.ps1': '', 'tests/sub/y-db.test.mjs': '' };
  assert.deepEqual(fixture(t, files).problems.map((problem) => problem.split(':')[0]), ['test-x.ps1', 'tools/x.Tests.ps1', 'tests/sub/y-db.test.mjs']);
  const table = { tests: [entry('test-x.ps1'), entry('tools/x.Tests.ps1'), entry('tests/sub/y-db.test.mjs')] };
  assert.deepEqual(fixture(t, files, { table }).problems, []);
});

test('a new test-x.ps1 in the repository fails the check: no suite command takes a PowerShell file', () => {
  const { problems } = coverage({ root: ROOT, tracked: [...trackedFiles(ROOT), 'scripts/ci/test-x.ps1'] });
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /^scripts\/ci\/test-x\.ps1: no required suite runs it and scripts\/ci\/ci-uncovered-tests\.json does not list it/);
});

const SHRINKS = 'whimwren.ci-uncovered-tests/2';
test('the uncovered table only shrinks against the base: an entry the base does not list fails, one removed passes', (t) => {
  const files = { 't/a.test.mjs': '', 'u/b.test.mjs': '', 'u/c.test.mjs': '' };
  const baseline = { base: 'b1', table: { schema: SHRINKS, tests: [entry('u/b.test.mjs')] }, files: [...Object.keys(files), 'old/d.test.mjs'] };
  assert.deepEqual(fixture(t, files, { table: { schema: SHRINKS, tests: [entry('u/b.test.mjs'), entry('u/c.test.mjs')] }, baseline }).problems,
    ['u/c.test.mjs: the base (b1) does not list it; scripts/ci/ci-uncovered-tests.json only shrinks: make a required suite run it']);
  // A pattern is an entry like any other.
  assert.deepEqual(fixture(t, { ...files, 'old/d.test.mjs': '' }, { table: { schema: SHRINKS, tests: [entry('u/b.test.mjs'), entry('u/c.test.mjs'),
    entry('old/**', { kind: 'archive' })] }, baseline: { ...baseline, table: { schema: SHRINKS, tests: [entry('u/b.test.mjs'), entry('u/c.test.mjs')] } } }).problems,
  ['old/**: the base (b1) does not list it; scripts/ci/ci-uncovered-tests.json only shrinks: make a required suite run it']);
  // Removed (the file is gone, or now runs): passes. Sorting an entry (kind, reason) is no growth.
  const both = { ...baseline, table: { schema: SHRINKS, tests: [entry('u/b.test.mjs'), entry('u/c.test.mjs')] } };
  assert.deepEqual(fixture(t, files, { tracked: ['t/a.test.mjs', 'u/c.test.mjs'], table: { schema: SHRINKS, tests: [entry('u/c.test.mjs')] },
    baseline: both }).problems, []);
  assert.deepEqual(fixture(t, { ...files, 't/b.test.mjs': '' }, { tracked: ['t/a.test.mjs', 't/b.test.mjs', 'u/c.test.mjs'],
    table: { schema: SHRINKS, tests: [entry('u/c.test.mjs', { kind: 'environment' })] }, baseline: both }).problems, []);
  // Once the base has the rule, the candidate keeps it.
  assert.deepEqual(fixture(t, files, { table: { schema: 'whimwren.ci-uncovered-tests/1', tests: [entry('u/b.test.mjs'), entry('u/c.test.mjs')] },
    baseline: both }).problems, ['scripts/ci/ci-uncovered-tests.json: schema must stay whimwren.ci-uncovered-tests/2, as at the base (b1): the list only shrinks']);
  // The change that brings the rule lists today's gaps: its base has no rule yet.
  assert.deepEqual(fixture(t, files, { table: { schema: SHRINKS, tests: [entry('u/b.test.mjs'), entry('u/c.test.mjs')] },
    baseline: { base: 'b0', table: { schema: 'whimwren.ci-uncovered-tests/1', tests: [] } } }).problems, []);
});

test('B4 rename: whimwren.ci-uncovered-tests/2 is the same shrinking rule as the old name, in the base and in the candidate', (t) => {
  const NEW = 'whimwren.ci-uncovered-tests/2';
  const files = { 't/a.test.mjs': '', 'u/b.test.mjs': '', 'u/c.test.mjs': '', 'u/d.test.mjs': '' };
  const both = [entry('u/b.test.mjs'), entry('u/c.test.mjs')];
  for (const [from, to] of [[SHRINKS, NEW], [NEW, SHRINKS], [NEW, NEW]]) {
    const baseline = { base: 'b1', table: { schema: from, tests: both }, files: Object.keys(files) };
    assert.deepEqual(fixture(t, files, { tracked: ['t/a.test.mjs', 'u/b.test.mjs', 'u/c.test.mjs'], table: { schema: to, tests: both }, baseline }).problems, [],
      `${from} -> ${to}`);
    assert.deepEqual(fixture(t, files, { table: { schema: to, tests: [...both, entry('u/d.test.mjs')] }, baseline }).problems,
      ['u/d.test.mjs: the base (b1) does not list it; scripts/ci/ci-uncovered-tests.json only shrinks: make a required suite run it'], `${from} -> ${to}`);
  }
  assert.deepEqual(fixture(t, files, { tracked: ['t/a.test.mjs', 'u/b.test.mjs', 'u/c.test.mjs'], table: { schema: 'whimwren.ci-uncovered-tests/1', tests: both },
    baseline: { base: 'b1', table: { schema: NEW, tests: both }, files: Object.keys(files) } }).problems,
  ['scripts/ci/ci-uncovered-tests.json: schema must stay whimwren.ci-uncovered-tests/2, as at the base (b1): the list only shrinks']);
});

// B8 renames (whimwren -> whimwren): an entry, or a file under a sealed archive, that git sees as renamed from one of the base
// (baseline.renames: new path -> old path, readBaseline's git diff -M) is that one; anything beyond the rename still fails.
test('the uncovered table only shrinks across a rename: a pure rename passes, a rename plus a new entry fails', (t) => {
  const files = { 't/a.test.mjs': '', 'u/whimwren-b.test.mjs': '', 'u/c.test.mjs': '' };
  const baseline = { base: 'b1', table: { schema: SHRINKS, tests: [entry('u/whimwren-b.test.mjs')] },
    files: ['t/a.test.mjs', 'u/whimwren-b.test.mjs', 'u/c.test.mjs'], renames: new Map([['u/whimwren-b.test.mjs', 'u/whimwren-b.test.mjs']]) };
  const renamed = { 't/a.test.mjs': '', 'u/whimwren-b.test.mjs': '' };
  assert.deepEqual(fixture(t, renamed, { table: { schema: SHRINKS, tests: [entry('u/whimwren-b.test.mjs')] }, baseline }).problems, []);
  assert.deepEqual(fixture(t, files, { table: { schema: SHRINKS, tests: [entry('u/c.test.mjs'), entry('u/whimwren-b.test.mjs')] }, baseline }).problems,
    ['u/c.test.mjs: the base (b1) does not list it; scripts/ci/ci-uncovered-tests.json only shrinks: make a required suite run it']);
  // Without the rename the same entry is growth, as before.
  assert.deepEqual(fixture(t, renamed, { table: { schema: SHRINKS, tests: [entry('u/whimwren-b.test.mjs')] }, baseline: { ...baseline, renames: new Map() } }).problems,
    ['u/whimwren-b.test.mjs: the base (b1) does not list it; scripts/ci/ci-uncovered-tests.json only shrinks: make a required suite run it']);
  // A sealed archive: a renamed file is the base's file; a new one beside it still fails.
  const sealedFiles = { 't/a.test.mjs': '', 'old/whimwren-b.test.mjs': '', 'old/new.test.mjs': '' };
  const table = { schema: SHRINKS, tests: [entry('old/**', { kind: 'archive' })] };
  assert.deepEqual(fixture(t, sealedFiles, { table, baseline: { base: 'b1', table, files: ['t/a.test.mjs', 'old/whimwren-b.test.mjs'],
    renames: new Map([['old/whimwren-b.test.mjs', 'old/whimwren-b.test.mjs']]) } }).problems,
  ['old/new.test.mjs: the base (b1) does not have it; the archive old/** is sealed and takes no new test: make a required suite run it']);
});

test('readBaseline reads the renames from git: a moved or edited-but-paired file is renamed, a copy is not', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'tests-covered-renames-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const out = spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    return out.stdout.trim();
  };
  const body = (name) => `import test from '${RUNNER}';\n${Array.from({ length: 20 }, (_, i) => `test('${name} ${i}', () => {});`).join('\n')}\n`;
  mkdirSync(path.join(root, 'u'), { recursive: true });
  for (const name of ['whimwren-a', 'whimwren-b', 'whimwren-c']) writeFileSync(path.join(root, `u/${name}.test.mjs`), body(name));
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('mv', 'u/whimwren-a.test.mjs', 'u/whimwren-a.test.mjs');
  git('mv', 'u/whimwren-b.test.mjs', 'u/whimwren-b.test.mjs');
  writeFileSync(path.join(root, 'u/whimwren-b.test.mjs'), body('whimwren-b').replace("test('whimwren-b 0'", "test('whimwren-b 0'"));
  writeFileSync(path.join(root, 'u/whimwren-c.test.mjs'), body('whimwren-c'));
  git('add', '-A');
  assert.deepEqual([...covered.readBaseline(root, base).renames].sort(),
    [['u/whimwren-a.test.mjs', 'u/whimwren-a.test.mjs'], ['u/whimwren-b.test.mjs', 'u/whimwren-b.test.mjs']]);
});

test('an archive pattern is sealed: a test file the base does not have fails even where the pattern matches it', (t) => {
  const files = { 't/a.test.mjs': '', 'old/b.test.mjs': '', 'old/sub/c.test.mjs': '' };
  const table = { schema: SHRINKS, tests: [entry('old/**', { kind: 'archive' })] };
  const baseline = { base: 'b1', table, files: ['t/a.test.mjs', 'old/b.test.mjs'] };
  const sealed = 'old/sub/c.test.mjs: the base (b1) does not have it; the archive old/** is sealed and takes no new test: make a required suite run it';
  assert.deepEqual(fixture(t, files, { table, baseline }).problems, [sealed]);
  // No bootstrap: sealed whatever schema the base's table has.
  assert.deepEqual(fixture(t, files, { table, baseline: { ...baseline, table: { tests: table.tests } } }).problems, [sealed]);
  // A file the base had stays exempt.
  assert.deepEqual(fixture(t, files, { table, baseline: { ...baseline, files: Object.keys(files) } }).problems, []);
});

// B8-A1 收尾：14 处冻结位置已全部挪进 archive/，封存条目只认 archive/ 位置；旧位置再出现测试文件时检查报错。
test('B8-A1 收尾：封存条目只认 archive/ 位置，旧位置再出现文件时检查报错', (t) => {
  const old = 'docs/execution-plans/sub/b.test.mjs';
  const moved = 'archive/' + old;
  // 旧位置条目在旧位置已无文件：报“matches no test file”。过渡期会把它当同义位置放行，收尾后不行。
  assert.deepEqual(fixture(t, { 't/a.test.mjs': '', [moved]: '' },
    { table: { schema: SHRINKS, tests: [entry(moved, { kind: 'archive' }), entry('docs/execution-plans/**', { kind: 'archive' })] },
      baseline: { base: 'b1', table: { schema: SHRINKS, tests: [entry(moved, { kind: 'archive' }), entry('docs/execution-plans/**', { kind: 'archive' })] },
        files: ['t/a.test.mjs', moved] } }).problems,
  ['docs/execution-plans/**: matches no test file; remove the entry']);
  // 旧位置再出现一个测试文件：archive/ 条目盖不到它，检查报它没有套件跑、也没被列出。
  assert.deepEqual(fixture(t, { 't/a.test.mjs': '', [moved]: '', [old]: '' },
    { table: { schema: SHRINKS, tests: [entry(moved, { kind: 'archive' })] },
      baseline: { base: 'b1', table: { schema: SHRINKS, tests: [entry(moved, { kind: 'archive' })] }, files: ['t/a.test.mjs', moved] } }).problems,
  [`${old}: no required suite runs it and scripts/ci/ci-uncovered-tests.json does not list it`]);
});

// B8-A2/A3 过渡：legacy/local-memory-engine-vnext2/**、work/**（除三个仍被 CI 引用的工作目录）、
// development/authority-index/**、development/projections/**（multitrack 不挪）、development/contracts/**/evidence/**
// 逐段挪进 archive/。同一文件可能在旧位置也可能已在新位置，其余位置的路径（三个 work 目录、multitrack、非 evidence 合同）只有自己。
test('B8-A2/A3 过渡：新旧位置各一条，只有这些位置有同义位置', (t) => {
  const moved = ['work/successor-reviewer/x.test.mjs', 'legacy/local-memory-engine-vnext2/tests/y_test.py',
    'development/authority-index/phase2/z.test.mjs', 'development/projections/phase2/p.test.mjs',
    'development/contracts/context-authorization/evidence/q.test.mjs'];
  for (const file of moved) assert.deepEqual(covered.locationsOf(file), [file, 'archive/' + file], file);
  const staying = ['work/independent-ci-resident-v1/test/a.test.mjs', 'work/actions-hosted-migration/independent-ci-v1/t/b.test.mjs',
    'work/ci-required-tests-v1/t/c.test.mjs', 'development/projections/multitrack/tests/d.test.mjs',
    'development/contracts/information-flow/vendored/t/e.test.mjs'];
  for (const file of staying) assert.deepEqual(covered.locationsOf(file), [file], file);
  // 旧位置与 archive/ 位置互为同义：archive/ 下的条目也指回旧位置。
  for (const file of moved) assert.deepEqual(covered.locationsOf('archive/' + file), ['archive/' + file, file], file);
  // 清单里新旧两条，文件只在其中一个位置（未挪 / 已挪）都认。
  const old = 'work/successor-reviewer/verify-issued-documents.test.mjs';
  const pair = [entry(old, { kind: 'archive' }), entry('archive/' + old, { kind: 'archive' })];
  const baseline = { base: 'b1', table: { schema: SHRINKS, tests: [entry(old, { kind: 'archive' })] }, files: ['t/a.test.mjs', old] };
  assert.deepEqual(fixture(t, { 't/a.test.mjs': '', ['archive/' + old]: '' },
    { table: { schema: SHRINKS, tests: pair }, baseline }).problems, []);
  assert.deepEqual(fixture(t, { 't/a.test.mjs': '', [old]: '' },
    { table: { schema: SHRINKS, tests: pair }, baseline }).problems, []);
});

test('the repository as committed: every test file runs in a required suite or is listed with its kind, reason and Task', () => {
  const result = coverage({ root: ROOT });
  assert.deepEqual(result.problems, []);
  assert.ok(result.counts.tests > 900 && result.counts.runs > 600, JSON.stringify(result.counts));
});

// 2f404059: a test registered only on win32 in a file only a Linux suite ran never ran in CI. A test registered for one
// platform runs in a suite of that platform, or is listed in platformGaps (file, line, platform, Task), which only shrinks.
// The platform comes in through ${W}, so these sources do not gate this file's own registrations.
const W = 'win32';
const GATED = {
  't/a.test.mjs': `import test from 'node:test';
// 只在 Windows 注册
if (process.platform === '${W}') {
  test('x', () => {});
}
`,
  't/b.test.mjs': `import test from 'node:test';
test('y', {skip:process.platform!=="${W}" && 'Windows only'}, () => {});
`,
  't/c.test.mjs': `import test from 'node:test';
test('z', { skip: process.platform === '${W}' }, () => {});
`,
  't/d.test.mjs': `import test from 'node:test';
test('w', () => { if (process.platform === '${W}') console.log('a branch inside a test'); });
`,
};
const LINUX_ONLY = { lin: [{ cwd: '.', argv: ['node', '--test', '{tests:t}'] }] };
const linuxSuite = (id) => (id === 'lin' ? ['linux'] : ['linux', 'win32']);
const gap = (file, line, extra = {}) => ({ path: file, line, platform: 'win32', task: TASK, reason: '只在 Windows 注册，所在套件只在 Linux 跑，待迁到 win32 套件', ...extra });
test('a test registered for one platform runs in a suite of that platform, or is listed in platformGaps (2f404059)', (t) => {
  const options = { commands: LINUX_ONLY, platformsOf: linuxSuite };
  assert.deepEqual(fixture(t, GATED, options).problems, [
    't/a.test.mjs:3: registers tests on win32 only, but the suites that run it (lin) run on linux only: run it in a win32 suite or list it in platformGaps of scripts/ci/ci-uncovered-tests.json',
    't/b.test.mjs:2: registers tests on win32 only, but the suites that run it (lin) run on linux only: run it in a win32 suite or list it in platformGaps of scripts/ci/ci-uncovered-tests.json',
  ]);
  // A win32 suite that also runs them clears both; the Linux-only registration in c needs a Linux suite, which lin is.
  assert.deepEqual(fixture(t, GATED, { commands: { ...LINUX_ONLY, win: [{ cwd: '.', argv: ['node', '--test', 't/a.test.mjs', 't/b.test.mjs'] }] },
    platformsOf: (id) => (id === 'win' ? ['win32'] : linuxSuite(id)) }).problems, []);
  const table = { tests: [], platformGaps: [gap('t/a.test.mjs', 3), gap('t/b.test.mjs', 2)] };
  assert.deepEqual(fixture(t, GATED, { ...options, table }).problems, []);
  // An entry no registration matches (the line moved, or the gap is gone) fails; a wrong platform is no match.
  assert.deepEqual(fixture(t, GATED, { ...options, table: { tests: [], platformGaps: [gap('t/a.test.mjs', 4), gap('t/b.test.mjs', 2, { platform: 'linux' })] } }).problems, [
    't/a.test.mjs:3: registers tests on win32 only, but the suites that run it (lin) run on linux only: run it in a win32 suite or list it in platformGaps of scripts/ci/ci-uncovered-tests.json',
    't/b.test.mjs:2: registers tests on win32 only, but the suites that run it (lin) run on linux only: run it in a win32 suite or list it in platformGaps of scripts/ci/ci-uncovered-tests.json',
    'platformGaps t/a.test.mjs:4 (win32): no such platform gap; remove or correct the entry',
    'platformGaps t/b.test.mjs:2 (linux): no such platform gap; remove or correct the entry',
  ]);
  assert.deepEqual(fixture(t, GATED, { ...options, table: { tests: [], platformGaps: [{ path: 't/a.test.mjs', line: 3, platform: 'win32' }, gap('t/b.test.mjs', 2)] } }).problems,
    ['platformGaps t/a.test.mjs:3 (win32): an entry has a reason of at least 20 characters and a Whimwren Task id']);
  // Only shrinks against a base that has the list: more gaps for a file and platform than the base lists fail; a moved line does not.
  const base = (gaps) => ({ base: 'b1', table: { tests: [], platformGaps: gaps }, files: Object.keys(GATED) });
  assert.deepEqual(fixture(t, GATED, { ...options, table, baseline: base([gap('t/a.test.mjs', 7)]) }).problems,
    ['platformGaps t/b.test.mjs (win32): the base (b1) lists 0, this tree 1; platformGaps only shrinks: run the test in a win32 suite']);
  assert.deepEqual(fixture(t, GATED, { ...options, table, baseline: base([gap('t/a.test.mjs', 7), gap('t/b.test.mjs', 9)]) }).problems, []);
});

// An if without braces registers just the same, and so does an awaited subtest at the head of the block.
const GATED_FORMS = {
  't/e.test.mjs': `import test from 'node:test';
if (process.platform === '${W}') test('x', () => {});
`,
  't/f.test.mjs': `import test from 'node:test';
test('outer', async (t) => {
  if (process.platform === '${W}') {
    await t.test('inner', () => {});
  }
});
`,
};
test('a gate without braces, or around an awaited subtest, is a registration gate too (2f404059)', (t) => {
  assert.deepEqual(fixture(t, GATED_FORMS, { commands: LINUX_ONLY, platformsOf: linuxSuite }).problems, [
    't/e.test.mjs:2: registers tests on win32 only, but the suites that run it (lin) run on linux only: run it in a win32 suite or list it in platformGaps of scripts/ci/ci-uncovered-tests.json',
    't/f.test.mjs:3: registers tests on win32 only, but the suites that run it (lin) run on linux only: run it in a win32 suite or list it in platformGaps of scripts/ci/ci-uncovered-tests.json',
  ]);
});

test('the repository as committed: the platform gaps are exactly the ones platformGaps lists', () => {
  const result = coverage({ root: ROOT, baseline: null });
  const table = JSON.parse(readFileSync(path.join(ROOT, TABLE_PATH), 'utf8'));
  const key = ({ path: file, line, platform }) => `${file}:${line} ${platform}`;
  assert.deepEqual(result.platformGaps.map(key), table.platformGaps.map(key));
  assert.deepEqual(result.platformGaps.map(key), []);
});

test('the Windows resident suite covers clean reinstall through the bootstrap PowerShell test', () => {
  const dir = 'work/independent-ci-resident-v1';
  const runner = `${dir}/test/fleet-node-powershell.test.mjs`;
  const bootstrap = `${dir}/rollout/fleet/test/test-bootstrap.ps1`;
  const reinstall = `${dir}/rollout/fleet/test/test-clean-reinstall.ps1`;
  const tracked = [runner, bootstrap, reinstall];
  const read = (file) => readFileSync(path.join(ROOT, file), 'utf8');
  const commands = { 'resident-node': [{ cwd: dir, argv: ['node', '--test', 'test/fleet-node-powershell.test.mjs'] }] };
  const options = { root: ROOT, tracked, read, commands, table: { tests: [] }, baseline: null };
  assert.deepEqual(coverage(options).problems, []);
  const withoutReinstall = (file) => file === bootstrap ? read(file).replace(/^.*'test-clean-reinstall\.ps1'.*$/m, '') : read(file);
  const { problems } = coverage({ ...options, read: withoutReinstall });
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.ok(problems[0].startsWith(`${reinstall}: no required suite runs it`), problems[0]);
});

// PLAN-g4-red-merged-20261125 §2.2 (Task 4432ee9b): the PostgreSQL 17 backup coverage test runs in production-schema (the
// real database command of migration-verify names it), so its entry (Task 5ba48256: production-schema had no Docker image)
// is gone; listed again, the table says it runs and the entry must go.
test('the PostgreSQL 17 backup coverage test runs in production-schema and is not listed as uncovered', () => {
  const file = 'apps/whimwren-cloud/tests/production-backup-scope-db.test.mjs';
  const table = JSON.parse(readFileSync(path.join(ROOT, TABLE_PATH), 'utf8'));
  assert.deepEqual(table.tests.filter((listed) => listed.path === file), []);
  table.tests.push(entry(file, { kind: 'environment' }));
  const { problems } = coverage({ root: ROOT, table, baseline: null });
  assert.deepEqual(problems, [`${file}: runs in a required suite (production-schema); remove the entry`]);
});

test('a new test file no suite runs and the table does not list fails the check, naming the file', () => {
  const tracked = [...trackedFiles(ROOT), 'scripts/ci/brand-new-orphan.test.mjs', 'tests/test_brand_new_orphan.py'];
  const { problems } = coverage({ root: ROOT, tracked });
  assert.equal(problems.length, 2, problems.join('\n'));
  assert.match(problems[0], /^scripts\/ci\/brand-new-orphan\.test\.mjs: no required suite runs it and scripts\/ci\/ci-uncovered-tests\.json does not list it \(other tests of scripts\/ci run in /);
  assert.match(problems[1], /^tests\/test_brand_new_orphan\.py: no required suite runs it/);
});

test('a listed file that no longer exists, or that now runs, fails: remove the entry', () => {
  const table = JSON.parse(readFileSync(path.join(ROOT, TABLE_PATH), 'utf8'));
  table.tests.push(entry('scripts/ci/long-gone.test.mjs'), entry('scripts/ci/ci-required-selection.test.mjs'));
  const { problems } = coverage({ root: ROOT, table, baseline: null }); // the base is not this test: once main has the shrinking rule it would also report growth
  assert.deepEqual(problems, ['scripts/ci/long-gone.test.mjs: no such tracked file; remove the entry',
    'scripts/ci/ci-required-selection.test.mjs: runs in a required suite (selection, whimwren-cloud); remove the entry']);
});

test('a file in a directory a suite collects runs; the same file elsewhere is uncovered until listed', (t) => {
  const files = { 't/a.test.mjs': '', 'u/b.test.mjs': '', 'u/c.test.mjs': '' };
  assert.deepEqual(fixture(t, files, { table: { tests: [entry('u/c.test.mjs')] } }).problems,
    ['u/b.test.mjs: no required suite runs it and scripts/ci/ci-uncovered-tests.json does not list it']);
  assert.deepEqual(fixture(t, files, { table: { tests: [entry('u/b.test.mjs'), entry('u/c.test.mjs')] } }).problems, []);
  const result = fixture(t, files, { table: { tests: [entry('u/b.test.mjs'), entry('u/c.test.mjs')] } });
  assert.deepEqual(result.collects, ['t/*.test.mjs -> unit']);
  assert.deepEqual(result.counts, { tests: 3, runs: 1, exempt: 2, misnamed: 0 });
});

test('coverage by import counts top-level static imports of test files only', (t) => {
  const files = { 't/root.test.mjs': ["import '../x/a.test.mjs';", "import { x } from\n  '../x/b.test.mjs';", "// import '../x/c.test.mjs';",
    "/*\nimport '../x/d.test.mjs';\n*/", "const s = \"import '../x/e.test.mjs'\";", "if (x) await import('../x/e.test.mjs');",
    "import '../x/helper.mjs';", 'const t = `', "import '../x/g.test.mjs';", '`;', "import type { T } from '../x/h.test.ts';",
    "import type * as N from '../x/i.test.ts';", "import type D from '../x/j.test.ts';", "import type from '../x/k.test.mjs';", ''].join('\n'),
  'x/helper.mjs': "import './f.test.mjs';\n" };
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'k']) files[`x/${name}.test.mjs`] = '';
  for (const name of ['h', 'i', 'j']) files[`x/${name}.test.ts`] = '';
  const uncovered = fixture(t, files).problems.map((problem) => problem.split(':')[0]);
  // A template string's lines are text, and `import type` is erased before the module runs (`import type from` imports
  // a default export named type).
  assert.deepEqual(uncovered, ['x/c.test.mjs', 'x/d.test.mjs', 'x/e.test.mjs', 'x/f.test.mjs', 'x/g.test.mjs', 'x/h.test.ts', 'x/i.test.ts',
    'x/j.test.ts']);
});

test('Python tests count by the selection\'s own reading: discover, file operands and module names', (t) => {
  const commands = { py: [{ cwd: 'r', argv: ['python3', '-I', '-B', '-m', 'unittest', 'discover', '-s', 'test', '-p', 'test_*.py'] },
    { cwd: '.', argv: ['python3', '-m', 'unittest', 'tests.test_mod', 'scripts/test_path.py'] },
    { cwd: '.', argv: ['python3', '-I', 'tests/test_script.py'] }] };
  const files = { 'r/test/test_a.py': '', 'r/test/helper_test.py': '', 'tests/test_mod.py': '', 'scripts/test_path.py': '', 'tests/test_script.py': '',
    'tests/test_other.py': '', 'r/test/sub/test_nested.py': '' };
  // discover here takes the start directory's own files: a file in a subdirectory without __init__.py is never imported,
  // and counting it would pass a test that does not run.
  assert.deepEqual(fixture(t, files, { commands }).problems.map((problem) => problem.split(':')[0]),
    ['r/test/helper_test.py', 'tests/test_other.py', 'r/test/sub/test_nested.py']);
});

test('entries need a known kind, a reason of 20 characters and a Whimwren Task; only archive may be a pattern', (t) => {
  const files = { 't/a.test.mjs': '', 'u/b.test.mjs': '', 'u/c.test.mjs': '', 'u/d.test.mjs': '', 'v/e.test.mjs': '' };
  const table = { tests: [entry('u/b.test.mjs', { kind: 'later' }), entry('u/c.test.mjs', { reason: 'x' }), entry('u/d.test.mjs', { task: '5ba48256' }),
    entry('v/*.test.mjs'), entry('v/e.test.mjs', { kind: 'other-workflow' })] };
  assert.deepEqual(fixture(t, files, { table }).problems, [
    'u/b.test.mjs: kind must be one of environment, stale-or-suspect, other-workflow, unsorted, archive',
    'u/c.test.mjs: reason of at least 20 characters',
    'u/d.test.mjs: task must be a Whimwren Task id',
    'v/*.test.mjs: only an archive entry may be a pattern; list unsorted files one by one',
    'v/e.test.mjs: an other-workflow entry names its workflow file (.github/workflows/<name>.yml)',
  ]);
  assert.deepEqual(fixture(t, { ...files, 'x/y.test.mjs': '' }, { table: { tests: [entry('u/b.test.mjs'), entry('u/b.test.mjs'),
    entry('u/c.test.mjs'), entry('u/d.test.mjs'), entry('v/**', { kind: 'archive' }), entry('x/**', { kind: 'archive' })] } }).problems,
  ['u/b.test.mjs: listed twice']);
});

test('an archive pattern that matches no test file, or matches one that runs, fails', (t) => {
  const files = { 't/a.test.mjs': '', 'old/b.test.mjs': '' };
  assert.deepEqual(fixture(t, files, { table: { tests: [entry('old/**', { kind: 'archive' }), entry('gone/**', { kind: 'archive' })] } }).problems,
    ['gone/**: matches no test file; remove the entry']);
  assert.deepEqual(fixture(t, files, { table: { tests: [entry('**/*.test.mjs', { kind: 'archive' })] } }).problems,
    ['**/*.test.mjs: matches t/a.test.mjs, which runs in a required suite (unit); narrow the entry',
      'old/b.test.mjs: no required suite runs it and scripts/ci/ci-uncovered-tests.json does not list it']);
});

test('an other-workflow entry needs a workflow file with a pull_request trigger that names the test', (t) => {
  const workflow = (on, run) => `name: x\non:\n${on}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n`;
  const files = { 't/a.test.mjs': '', 'tests/test_b.py': '', 'tests/test_c.py': '', 'tests/test_d.py': '', 'tests/test_e.py': '',
    '.github/workflows/ok.yml': workflow('  pull_request:\n    paths: [x]', 'python -m unittest tests.test_b tests.test_e'),
    '.github/workflows/push.yml': workflow('  push:', 'python tests/test_c.py'),
    '.github/workflows/other.yml': workflow('  pull_request:', 'python tests/test_x.py') };
  const ow = (file, name) => entry(file, { kind: 'other-workflow', workflow: name });
  assert.deepEqual(fixture(t, files, { table: { tests: [ow('tests/test_b.py', 'ok.yml'), ow('tests/test_c.py', 'push.yml'),
    ow('tests/test_d.py', 'other.yml'), ow('tests/test_e.py', 'missing.yml')] } }).problems, [
    'tests/test_c.py: workflow push.yml has no pull_request trigger',
    'tests/test_d.py: workflow other.yml does not name this test',
    'tests/test_e.py: workflow .github/workflows/missing.yml does not exist',
  ]);
});

test('a file that imports a test runner under another name fails unless a test imports it, a suite runs it, or it is listed', (t) => {
  const files = { 't/a.test.mjs': "import './x.case.mjs';\n", 't/x.case.mjs': `import test from '${RUNNER}';\n`,
    'u/orphan.mjs': `import test from '${RUNNER}';\n`, 'u/plain.mjs': "import fs from 'node:fs';\n",
    'u/test_old.cjs': `const test = require('${RUNNER}');\n`, 'u/case.test.py': 'import unittest\nclass T(unittest.TestCase):\n    pass\n',
    'tool/run.py': 'import unittest\nclass T(unittest.TestCase):\n    pass\n' };
  const commands = { unit: [{ cwd: '.', argv: ['node', '--test', '{tests:t}'] }, { cwd: '.', argv: ['python3', 'tool/run.py'] }] };
  const misnamed = (problem) => problem.endsWith('rename it (*.test.mjs, test_*.py) or list it');
  const found = fixture(t, files, { commands }).problems;
  assert.deepEqual(found.filter(misnamed).map((problem) => problem.split(':')[0]), ['u/orphan.mjs', 'u/test_old.cjs', 'u/case.test.py']);
  assert.equal(found.length, 3);
  assert.deepEqual(fixture(t, files, { commands, table: { tests: [entry('u/orphan.mjs'), entry('u/test_old.cjs'), entry('u/case.test.py')] } }).problems, []);
  assert.ok(fixture(t, files, { commands, table: { tests: [entry('u/plain.mjs')] } }).problems
    .includes('u/plain.mjs: neither a test file nor a file that imports a test runner; remove the entry'));
});

test('the CI-script tests run each in whimwren-cloud, which every change runs: the check\'s own test among them', () => {
  assert.deepEqual(SUITES['whimwren-cloud-tests']['whimwren-cloud'], ['**']);
  const { steps } = planFiles('whimwren-cloud', { root: ROOT, files: ['scripts/ci/check-tests-covered.test.mjs'], env: {} });
  assert.equal(steps.length, 1);
  assert.equal(steps[0].command.known, 'whimwren-cloud');
  assert.deepEqual(steps[0].argv.filter((arg) => arg.endsWith('.test.mjs')), ['../../scripts/ci/check-tests-covered.test.mjs']);
  // No test-coverage suite any more: the check runs through this test.
  assert.ok(!Object.hasOwn(SUITE_COMMANDS, 'test-coverage'));
});

test('{ci-script-tests}: the tests directly in the script directories, less what a unit test imports and the admission self-tests', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ci-script-tests-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const admission = SUITE_COMMANDS['admission-self-tests'].flatMap((command) => command.argv.filter((arg) => arg.endsWith('.test.mjs'))
    .map((arg) => path.posix.join(command.cwd, arg)));
  assert.ok(admission.length > 0);
  const files = { 'app/tests/u.test.mjs': "import '../../scripts/ci/imported.test.mjs';\nconst m = await import('../../scripts/ci/dynamic.test.mjs');\n",
    'scripts/ci/imported.test.mjs': "import './through.test.mjs';\n", 'scripts/ci/through.test.mjs': '', 'scripts/ci/dynamic.test.mjs': '',
    'scripts/ci/a.test.mjs': '', 'scripts/ci/self-hosted/b.test.mjs': '', 'scripts/runner/c.test.mjs': '', 'scripts/d.test.mjs': '',
    'scripts/ci/nested/e.test.mjs': '', 'scripts/ci/f.mjs': '', 'other/g.test.mjs': '' };
  for (const file of admission) files[file] = '';
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  assert.deepEqual(CI_SCRIPT_TEST_DIRS, ['scripts', 'scripts/ci', 'scripts/ci/runner-jit', 'scripts/ci/self-hosted', 'scripts/runner']);
  assert.deepEqual(ciScriptTests(root, path.join(root, 'app'), ['tests/u.test.mjs']),
    ['../scripts/ci/a.test.mjs', '../scripts/ci/self-hosted/b.test.mjs', '../scripts/d.test.mjs', '../scripts/runner/c.test.mjs']);
  // Imports are read as the application's own test classification reads them.
  assert.deepEqual(IMPORT_PATTERNS.map(String), SPECIFIER_PATTERNS.map(String));
});

// A throwaway git checkout with a test file in every directory a suite command collects, so every command expands.
function cliCheckout(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'tests-covered-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file, text = '') => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  for (const commands of Object.values(SUITE_COMMANDS)) {
    for (const command of commands) {
      for (const arg of command.argv) {
        const dir = /^\{tests:(.+)\}$/.exec(arg)?.[1];
        if (dir) put(path.posix.join(command.cwd, dir, 'a.test.mjs'));
        if (arg === '{unit-tests}') {
          for (const script of ['select-tests.mjs', 'run-tests.mjs']) {
            put(path.posix.join(command.cwd, 'scripts', script), readFileSync(cloudAppPath(ROOT, 'scripts', script), 'utf8'));
          }
          put(path.posix.join(command.cwd, 'tests/u.test.mjs'));
        }
        if (arg === '{ci-script-tests}') put('scripts/ci/s.test.mjs');
      }
    }
  }
  put('scripts/ci/ci-test-failures-reporter.mjs', readFileSync(path.join(ROOT, 'scripts/ci/ci-test-failures-reporter.mjs'), 'utf8'));
  const git = (...args) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8' });
  assert.equal(git('init', '-q').status, 0);
  const add = () => assert.equal(git('add', '-A').status, 0);
  // The base is the checkout's first commit: what it holds after add() and commit().
  let base = null;
  const commit = () => {
    add();
    assert.equal(git('commit', '-q', '-m', 'base').status, 0);
    base = git('rev-parse', 'HEAD').stdout.trim();
  };
  return { root, git, put, add, commit, run: (at = base) => spawnSync(process.execPath,
    [path.join(ROOT, 'scripts/ci/check-tests-covered.mjs'), '--root', root, ...(at ? ['--base', at] : [])], { encoding: 'utf8' }) };
}

test('the command line exits 0 when every test file is covered, 1 naming the file when one is not', (t) => {
  const { put, add, commit, run } = cliCheckout(t);
  commit();
  const green = run();
  assert.equal(green.status, 0, green.stderr);
  assert.match(green.stdout, /^tests covered: \d+ test files, \d+ run in a required suite, 0 listed/);
  put('orphan/lost.test.mjs');
  add();
  const red = run();
  assert.equal(red.status, 1, red.stdout);
  assert.match(red.stderr, /^TESTS_NOT_COVERED: 1 problem\(s\)\norphan\/lost\.test\.mjs: no required suite runs it/);
});

test('the command line reads the table at --base from git: an entry added since fails; a base it cannot read fails', (t) => {
  const { put, add, commit, run } = cliCheckout(t);
  const table = (...files) => `${JSON.stringify({ schema: SHRINKS, tests: files.map((file) => entry(file)) }, null, 2)}\n`;
  put('orphan/old.test.mjs');
  put(TABLE_PATH, table('orphan/old.test.mjs'));
  commit();
  assert.equal(run().status, 0, run().stderr);
  put('orphan/new.test.mjs');
  put(TABLE_PATH, table('orphan/old.test.mjs', 'orphan/new.test.mjs'));
  add();
  const red = run();
  assert.equal(red.status, 1, red.stdout);
  assert.match(red.stderr, /^orphan\/new\.test\.mjs: the base \([0-9a-f]{40}\) does not list it; scripts\/ci\/ci-uncovered-tests\.json only shrinks/m);
  const unreadable = run('0123456789abcdef0123456789abcdef01234567');
  assert.equal(unreadable.status, 1, unreadable.stdout);
  assert.match(unreadable.stderr, /^scripts\/ci\/ci-uncovered-tests\.json: cannot read the base 0123456789abcdef0123456789abcdef01234567/m);
});

test('the command line seals archive patterns against the base: a new test file under one fails, the archived ones pass', (t) => {
  const { put, add, commit, run } = cliCheckout(t);
  put('old/kept.test.mjs');
  put(TABLE_PATH, `${JSON.stringify({ schema: SHRINKS, tests: [entry('old/**', { kind: 'archive' })] }, null, 2)}\n`);
  commit();
  const green = run();
  assert.equal(green.status, 0, green.stderr);
  put('old/deeper/brand-new.test.mjs');
  add();
  const red = run();
  assert.equal(red.status, 1, red.stdout);
  assert.match(red.stderr, /^TESTS_NOT_COVERED: 1 problem\(s\)\nold\/deeper\/brand-new\.test\.mjs: the base \([0-9a-f]{40}\) does not have it; the archive old\/\*\* is sealed/);
});

// 40a31cc0 B: a line of the real-clock debt list or the allowlist bears only on the file it names (test-clock-guard.mjs lets a
// listed file through only for a listed test). A change to either list selects the tests of the files its added or removed
// lines name, by their reverse import closure, not every suite.
test('a changed line of the clock debt list or allowlist selects the reverse closure of the file it names, not every suite', (t) => {
  const { root, git, put, commit } = cliCheckout(t);
  const helper = 'scripts/ci/fixtures/clock-debt/helper.mjs';
  const listed = 'scripts/ci/check-cron-budget.test.mjs';
  const other = 'scripts/ci/retrigger-counter.test.mjs';
  const debt = [listed, helper, other].join('\n') + '\n';
  const allow = JSON.stringify([{ file: other, kind: 'sleep', count: 1, reason: 'fixture', ruling: 'fixture' }], null, 2) + '\n';
  put(helper, 'export const at = 0;\n');
  put(listed, "import './fixtures/clock-debt/helper.mjs';\n");
  // A dynamic import that could load any file: a changed file selects its reader; a list line changes no file's
  // text, so the file it names does not.
  put(other, 'const name = process.argv[2];' + String.fromCharCode(10) + 'if (name) await import(name);' + String.fromCharCode(10));
  // The candidate's own selector adds no suite (candidateSuites reads it from a checkout that has scripts/ci).
  put('scripts/ci/ci-required-selection.mjs', 'export const SUITE_COMMANDS = {};' + String.fromCharCode(10));
  put('config/test-clock-debt.txt', debt);
  put('scripts/ci/test-clock-allow.json', allow);
  commit();
  assert.equal(git('update-ref', 'refs/remotes/origin/main', 'HEAD').status, 0);
  const plan = () => {
    const result = planTargetedFiles(root, 'whimwren-cloud', new Set(), { platform: 'linux' });
    const groups = [...result.groups, ...result.deferred];
    return { reasons: groups.flatMap((group) => group.reasons), files: [...new Set(groups.flatMap((group) => group.files))].sort(),
      chains: result.matches.map(({ chain }) => chain.join(' -> ')) };
  };

  put('config/test-clock-debt.txt', [listed, other].join('\n') + '\n');
  const debtLine = plan();
  assert.deepEqual(debtLine.reasons, []);
  assert.deepEqual(debtLine.files, [listed]);
  assert.ok(debtLine.chains.every((chain) => chain === helper + ' -> ' + listed), debtLine.chains.join('\n'));

  put('config/test-clock-debt.txt', debt);
  put('scripts/ci/test-clock-allow.json', '[]\n');
  const allowLine = plan();
  assert.deepEqual(allowLine.reasons, []);
  assert.deepEqual(allowLine.files, [other]);
});

// d23c91c7 (PLAN-d23c91c7-affected-plan-narrow-20261211 §3): a dynamic load selects the tests that reach its reader, file by
// file, instead of widening every suite that owns the reader; PowerShell Join-Path literals, const directories and nested
// documents get the edges that keep a narrow change narrow. The fallbacks the plan keeps stay.
const GOV = 'scripts/ci/self-hosted/node-governance/';
const RES = 'work/independent-ci-resident-v1/';
const DYNAMIC = '（动态加载）';
function plannedCheckout(t, files) {
  const checkout = cliCheckout(t);
  // The candidate's own selector adds no suite (candidateSuites reads it from a checkout that has scripts/ci).
  checkout.put('scripts/ci/ci-required-selection.mjs', 'export const SUITE_COMMANDS = {};\n');
  // The seed every case changes, read statically by a test of another suite: rule B has its edge.
  checkout.put('lib/item.mjs', 'export const item = 1;\n');
  checkout.put('scripts/ci/retrigger-counter.test.mjs', "import '../../lib/item.mjs';\n");
  for (const [file, text] of Object.entries(files)) checkout.put(file, text);
  checkout.commit();
  assert.equal(checkout.git('update-ref', 'refs/remotes/origin/main', 'HEAD').status, 0);
  const plan = (options = {}) => {
    const result = planTargetedFiles(checkout.root, 'whimwren-cloud', new Set(), { platform: 'linux', ...options });
    const groups = [...result.groups, ...result.deferred];
    return { ...result, all: groups, reasons: groups.flatMap((group) => group.reasons.map((reason) => group.suite + ': ' + reason)),
      group: (suite) => groups.find((group) => group.suite === suite), chain: (suite, file) => result.matches.find((match) =>
        match.suite === suite && match.file === file)?.chain };
  };
  return { ...checkout, plan };
}

test('T1 a data: URL import reads no checkout file: no dynamic-load reason and no edge', (t) => {
  const { put, plan } = plannedCheckout(t, {
    [GOV + 'x.test.mjs']: "await import('data:text/javascript,' + encodeURIComponent('export default 1'));\n",
  });
  put('lib/item.mjs', 'export const item = 2;\n');
  const result = plan();
  assert.deepEqual(result.reasons.filter((reason) => reason.includes('动态加载')), []);
  assert.deepEqual(result.matches.filter(({ chain }) => chain.some((link) => link.includes('动态加载'))), []);
  assert.ok(!result.group('node-governance')?.files.includes(GOV + 'x.test.mjs'));
});

test('T1b a vm sandbox require(name) { ... } method is no load; a require(name) call still is', (t) => {
  const { put, plan } = plannedCheckout(t, {
    [GOV + 'x.test.mjs']: "import vm from 'node:vm';\nvm.runInNewContext('1', { exports: {}, require(name) { throw Error(name); } });\n",
    [GOV + 'y.test.mjs']: 'const name = process.argv[2];\nexport const load = () => require(name);\n',
  });
  put('lib/item.mjs', 'export const item = 2;\n');
  const result = plan();
  assert.deepEqual(result.group('node-governance'), { suite: 'node-governance', files: [GOV + 'y.test.mjs'], reasons: [] });
});

test('T2 an opaque import selects only the test that reaches its reader, its chain marks the dynamic hop', (t) => {
  const { put, plan } = plannedCheckout(t, {
    'lib/loader.mjs': 'export const load = (name) => import(name);\n',
    [GOV + 'x.test.mjs']: "import '../../../../lib/loader.mjs';\n",
    [GOV + 'y.test.mjs']: 'export const y = 1;\n',
  });
  put('lib/item.mjs', 'export const item = 2;\n');
  const result = plan();
  assert.deepEqual(result.group('node-governance'), { suite: 'node-governance', files: [GOV + 'x.test.mjs'], reasons: [] });
  assert.deepEqual(result.chain('node-governance', GOV + 'x.test.mjs'), ['lib/item.mjs', 'lib/loader.mjs' + DYNAMIC, GOV + 'x.test.mjs']);
});

test('T3 a synthetic edge is no static edge: a seed only it reaches keeps its path-rule fallback', (t) => {
  const seed = 'scripts/ci/fixtures/retrigger-counter/dyn.mjs';
  const { put, plan } = plannedCheckout(t, {
    'lib/loader.mjs': 'export const load = (name) => import(name);\n',
    [GOV + 'x.test.mjs']: "import '../../../../lib/loader.mjs';\n",
    [seed]: 'export const dyn = 1;\n',
  });
  put(seed, 'export const dyn = 2;\n');
  const result = plan();
  assert.match(result.group('retrigger-counter')?.reasons.join('\n') ?? '', /dyn\.mjs 缺少可静态定位的引用边/);
});

test('T4 OPAQUE_SCOPES bounds a registered reader; a registration whose reader lost its opaque load fails the plan', (t) => {
  const reader = GOV + 'x.test.mjs';
  const { put, plan } = plannedCheckout(t, {
    [reader]: "const dir = mkdtempSync(path.join(os.tmpdir(), 'h-'));\nawait import(pathToFileURL(path.join(dir, 'h.mjs')).href);\n",
    [GOV + 'y.test.mjs']: 'export const y = 1;\n',
  });
  put('lib/item.mjs', 'export const item = 2;\n');
  const result = plan({ opaqueScopes: new Map([[reader, []]]) });
  assert.deepEqual(result.reasons, []);
  assert.ok(!result.all.some((group) => group.files.includes(reader)), JSON.stringify(result.all));
  assert.throws(() => plan({ opaqueScopes: new Map([[GOV + 'y.test.mjs', []]]) }), /OPAQUE_SCOPES 过时登记：scripts\/ci\/self-hosted\/node-governance\/y\.test\.mjs/);
});

test('T4b a registered prefix bounds the unbounded load to that prefix: a change under it selects the reader, one elsewhere does not', (t) => {
  const reader = GOV + 'x.test.mjs';
  const { put, plan } = plannedCheckout(t, {
    [reader]: "const dir = mkdtempSync(path.join(os.tmpdir(), 'h-'));\nawait import(pathToFileURL(path.join(dir, 'h.mjs')).href);\n",
    'kernel/x.mjs': 'export const x = 1;\n',
  });
  const opaqueScopes = new Map([[reader, ['kernel/']]]);
  put('kernel/x.mjs', 'export const x = 2;\n');
  const inside = plan({ opaqueScopes });
  assert.deepEqual(inside.group('node-governance'), { suite: 'node-governance', files: [reader], reasons: [] });
  assert.ok(inside.chain('node-governance', reader).includes('kernel/x.mjs'), String(inside.chain('node-governance', reader)));
  assert.ok(inside.chain('node-governance', reader).some((link) => link.endsWith(DYNAMIC)), String(inside.chain('node-governance', reader)));
  put('kernel/x.mjs', 'export const x = 1;\n');
  put('lib/item.mjs', 'export const item = 2;\n');
  const outside = plan({ opaqueScopes });
  assert.ok(!outside.all.some((group) => group.files.includes(reader)), JSON.stringify(outside.all));
});

// What a registered bundle reader loads at run time is the bundle of whimwren-cloud sources (d23c91c7 A3). OPAQUE_SCOPES says
// those sources import only apps/clued-cloud/ and kernel/; this is the check that says it stays true.
// Whimwren 改名 B5-T1 过渡：应用目录挪到 apps/whimwren-cloud 前后两个位置都登记。
const BUNDLE_PREFIXES = ['apps/clued-cloud/', 'apps/whimwren-cloud/', 'kernel/'];
const SOURCE_FILE = /\.(?:mjs|js|cjs|mts|cts|jsx|ts|tsx)$/;
export function importsOutside(files, read, prefixes = BUNDLE_PREFIXES) {
  const known = new Set(files);
  const found = [];
  for (const file of files.filter((one) => SOURCE_FILE.test(one) && prefixes.some((prefix) => one.startsWith(prefix)))) {
    const text = read(file).replace(/\/\*[\s\S]*?\*\/|(^|[^:'"`])\/\/[^\r\n]*/g, '$1');
    for (const match of text.matchAll(/\b(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const spec = match[1] ?? match[2];
      const base = spec.startsWith('@/') ? (prefixes.find((prefix) => file.startsWith(prefix) && prefix.startsWith('apps/')) ?? 'apps/whimwren-cloud/') + spec.slice(2) : spec.startsWith('.') ? path.posix.join(path.posix.dirname(file), spec) : null;
      if (base === null) continue;
      const target = [base, ...['.ts', '.tsx', '.mjs', '.js', '.mts'].map((ext) => base + ext), ...['index.ts', 'index.mjs', 'index.js'].map((name) => base + '/' + name)]
        .find((candidate) => known.has(candidate) && SOURCE_FILE.test(candidate));
      if (target && !prefixes.some((prefix) => target.startsWith(prefix))) found.push(file + ' -> ' + target);
    }
  }
  return found;
}

test('T9 the sources a registered bundle reader builds import no JavaScript outside the registered prefixes', () => {
  const planted = importsOutside(['kernel/a.mjs', 'lib/b.mjs', 'apps/whimwren-cloud/worker/c.ts'],
    (file) => ({ 'kernel/a.mjs': "import { b } from '../lib/b.mjs';\n", 'lib/b.mjs': '', 'apps/whimwren-cloud/worker/c.ts': "import { a } from '../../../kernel/a';\nimport x from 'pkg';\n" })[file]);
  assert.deepEqual(planted, ['kernel/a.mjs -> lib/b.mjs']);
  const prefixes = new Set([...OPAQUE_SCOPES.values()].flat());
  assert.deepEqual([...prefixes].sort(), [...BUNDLE_PREFIXES].sort());
  const files = trackedFiles(ROOT);
  const sources = files.filter((file) => ['apps/clued-cloud/worker/', 'apps/clued-cloud/app/', 'apps/whimwren-cloud/worker/', 'apps/whimwren-cloud/app/', 'kernel/'].some((prefix) => file.startsWith(prefix)));
  assert.ok(sources.length > 100, String(sources.length));
  assert.deepEqual(importsOutside(sources, (file) => readFileSync(path.join(ROOT, file), 'utf8'), [...prefixes]).slice(0, 20), []);
});

test('T10 a const directory is a top-level const only: a nested const of the same name in another function is no edge', (t) => {
  const { put, plan } = plannedCheckout(t, {
    [RES + 'test/a.test.mjs']: "function find() {\n  const ps = fileURLToPath(new URL('../lib/', import.meta.url));\n  return ps;\n}\n" +
      "export function run(options) {\n  const { ps } = options;\n  return `. ${path.join(ps, 'a.ps1')}`;\n}\n",
    [RES + 'lib/a.ps1']: '',
  });
  put(RES + 'lib/a.ps1', '# revised\n');
  const result = plan();
  assert.equal(result.chain('resident-node', RES + 'test/a.test.mjs'), undefined);
  assert.ok(result.reasons.some((reason) => reason.includes('lib/a.ps1 缺少')), result.reasons.join('\n'));
});

test('T11 a nested document a content-bound suite checks keeps that suite on its rule-B fallback beside a narrow group', (t) => {
  const doc = 'skills/whimwren/references/engineering.md';
  const { put, plan } = plannedCheckout(t, { [doc]: '# Engineering\n' });
  put(doc, '# Engineering, revised\n');
  put('lib/item.mjs', 'export const item = 2;\n');
  const result = plan();
  for (const suite of ['components', 'pinned-registries']) {
    assert.ok((result.group(suite)?.reasons ?? []).some((reason) => reason.includes('engineering.md 缺少可静态定位的引用边')),
      suite + ': ' + JSON.stringify(result.all));
  }
});

test('T5 PowerShell Join-Path literals from $PSScriptRoot are edges; a bare variable dot-source still falls back', (t) => {
  const { put, plan } = plannedCheckout(t, {
    [RES + 'test/a.test.mjs']: "const script = fileURLToPath(new URL('../ps/test-x.ps1', import.meta.url));\n",
    [RES + 'ps/test-x.ps1']: "$here = $PSScriptRoot\n. (Join-Path (Split-Path -Parent $here) 'lib.ps1')\n" +
      "$m = Join-Path $PSScriptRoot 'b.ps1'\n. $m\n. $other\n",
    [RES + 'lib.ps1']: '', [RES + 'ps/b.ps1']: '', [RES + 'ps/c.ps1']: '',
  });
  for (const file of ['lib.ps1', 'ps/b.ps1', 'ps/c.ps1']) put(RES + file, '# revised\n');
  const result = plan();
  const about = (file) => result.reasons.filter((reason) => reason.includes(RES + file + ' '));
  for (const file of ['lib.ps1', 'ps/b.ps1']) {
    assert.deepEqual(about(file), ['powershell-count: ' + RES + file + ' 命中 PowerShell 全仓扫描']);
  }
  assert.ok(about('ps/c.ps1').some((reason) => reason.includes('缺少可静态定位的引用边')), about('ps/c.ps1').join('\n'));
  assert.deepEqual(result.chain('resident-node', RES + 'test/a.test.mjs')?.slice(1), [RES + 'ps/test-x.ps1', RES + 'test/a.test.mjs']);
});

test('T6 a path joined on a const directory inside a template string is a resource edge; a mkdtemp directory is not', (t) => {
  const { put, plan } = plannedCheckout(t, {
    [RES + 'test/a.test.mjs']: "const ps = fileURLToPath(new URL('../lib/', import.meta.url));\n" +
      'export function run(q) {\n' +
      "  const program = String.raw`\n    . ${q(path.join(ps, 'a.ps1'))}\n  `;\n  return program;\n}\n",
    [RES + 'test/b.test.mjs']: "const dir = mkdtempSync(path.join(os.tmpdir(), 'x-'));\nconst script = `. ${path.join(dir, 'c.ps1')}`;\n",
    [RES + 'lib/a.ps1']: '', [RES + 'test/c.ps1']: '',
  });
  put(RES + 'lib/a.ps1', '# revised\n');
  put(RES + 'test/c.ps1', '# revised\n');
  const result = plan();
  assert.deepEqual(result.chain('resident-node', RES + 'test/a.test.mjs'), [RES + 'lib/a.ps1', RES + 'test/a.test.mjs']);
  assert.ok(!result.reasons.some((reason) => reason.includes('lib/a.ps1 缺少')), result.reasons.join('\n'));
  assert.ok(result.reasons.some((reason) => reason.includes('test/c.ps1 缺少可静态定位的引用边')), result.reasons.join('\n'));
});

test('T7a a nested document only a comment names is no input: no group, no reason', (t) => {
  const doc = RES + 'docs/architecture.md';
  const { put, plan } = plannedCheckout(t, {
    [RES + 'test/a.test.mjs']: '// The layout follows ../docs/architecture.md.\nexport const a = 1;\n',
    [doc]: '# Architecture\n',
  });
  put(doc, '# Architecture, revised\n');
  const result = plan();
  assert.deepEqual(result.reasons, []);
  assert.deepEqual(result.all.filter((group) => group.files.length), []);
});

test('T7b a nested document a test lists by name and reads through a joined path keeps its fallback', (t) => {
  const doc = RES + 'a/GUIDE.md';
  const { put, plan } = plannedCheckout(t, {
    [RES + 'test/a.test.mjs']: "for (const doc of ['a/GUIDE.md']) readFileSync(path.join(ROOT, doc), 'utf8');\n",
    [doc]: '# Guide\n',
  });
  put(doc, '# Guide, revised\n');
  const result = plan();
  assert.match(result.group('resident-node')?.reasons.join('\n') ?? '', /GUIDE\.md 缺少可静态定位的引用边/);
});

// d23c91c7 (T8 on Linux): the unit-test listing runs under the suite environment, which carries PATH only when the caller had it
// (a caller with env {} has none). On Linux a bare 'node' is then looked up in the default path and not found (ENOENT, status null:
// 'select-tests --list failed'); Windows looks it up in the parent's PATH and hides it. The listing starts the running node itself.
test('T8b the unit-test listing starts the running node by its path, not by a name looked up in PATH', () => {
  let seen = null;
  const files = unitTestFiles(ROOT, (command, args, options) => { seen = { command, env: options.env }; return { status: 0, stdout: 'a.test.mjs\n' }; }, {});
  assert.deepEqual(files, ['a.test.mjs']);
  assert.equal(seen.command, process.execPath);
  assert.equal(Object.keys(seen.env).some((name) => name.toUpperCase() === 'PATH'), false);
});

// #1660 as it landed: ten files of the resident fleet. Planned in a shared clone of this checkout's HEAD (no ref of this
// checkout moves): only PowerShell's whole-tree scan runs whole, each targeted group runs a proper subset of its suite.
test('T8 the ten files of #1660 plan as targeted groups on win32 and linux, only powershell-count runs whole', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'affected-1660-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clone = path.join(dir, 'clone');
  const run = (cwd, ...args) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.longpaths=true', ...args],
      { cwd, encoding: 'utf8', maxBuffer: 1 << 26 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const head = run(ROOT, 'rev-parse', 'HEAD');
  run(dir, 'clone', '-q', '--shared', '--no-checkout', ROOT, clone);
  run(clone, 'checkout', '-q', '--detach', head);
  run(clone, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const changed = ['reinstall/launcher/generate.py', 'reinstall/launcher/template.ps1', 'reinstall/test/test_launcher_fleet_linux.py',
    'rollout/fleet/bootstrap.ps1', 'rollout/fleet/install.mjs', 'rollout/fleet/package-lifecycle.ps1', 'rollout/fleet/test/install.test.mjs',
    'rollout/fleet/test/test-debug-install.ps1', 'rollout/fleet/upgrade.mjs', 'test/preserved-install-diagnostics.test.mjs'].map((file) => RES + file);
  for (const file of changed) {
    const at = path.join(clone, file);
    writeFileSync(at, readFileSync(at, 'utf8') + (file.endsWith('.mjs') ? '\n// d23c91c7\n' : '\n# d23c91c7\n'));
  }
  run(clone, 'commit', '-qam', '#1660 probe');
  const tracked = trackedFiles(clone);
  const whole = new Map();
  const wholeFiles = (suite) => {
    if (!whole.has(suite)) {
      const { runs } = suiteFiles(clone, { tracked, commands: { [suite]: [...requiredCommands(suite, clone, { env: {}, base: head, log: () => {} })] },
        argvFor: (command, cwd) => commandArgv(command, { cwd, root: clone, base: head, report: path.join(dir, suite + '-report.json'), hosted: false }) });
      whole.set(suite, runs.size);
    }
    return whole.get(suite);
  };
  for (const platform of ['win32', 'linux']) {
    const result = planTargetedFiles(clone, '', new Set(), { platform, env: {} });
    const groups = result.groups.filter((group) => group.files.length || group.reasons.length);
    console.log(`T8 ${platform}: graphMs=${result.graphMs} ` + groups.map((group) =>
      `${group.suite}=${group.reasons.length ? 'whole(' + group.reasons.length + ')' : group.files.length + '/' + wholeFiles(group.suite)}`).join(' '));
    for (const group of groups.filter((one) => one.files.length <= 3 && !one.reasons.length)) console.log(`  ${group.suite}: ${group.files.join(', ')}`);
    const reasons = groups.flatMap((group) => group.reasons.map((reason) => group.suite + ': ' + reason));
    assert.deepEqual(reasons.filter((reason) => !/^powershell-count: \S+\.ps1 命中 PowerShell 全仓扫描$/.test(reason)), [], platform);
    if (platform === 'win32') assert.deepEqual(groups.filter(({ suite }) => ['resident-python', 'offline-drill'].includes(suite)), []);
    for (const group of groups.filter((one) => !one.reasons.length)) {
      // a suite of one file has no proper subset; fleet-publish-chain (00d4a449) has two solo files that both
      // reach install.mjs via import edges, so its targeted group is the whole run too
      const exempt = (suite, files, whole) => whole === 1 || (suite === 'fleet-publish-chain' && files === whole);
      assert.ok(group.files.length < wholeFiles(group.suite) || exempt(group.suite, group.files.length, wholeFiles(group.suite)), `${platform} ${group.suite}: ${group.files.length}/${wholeFiles(group.suite)}`);
    }
  }
});

// 0c6f1017: one table of subprocess execution edges. A test that a running test starts as a child process runs in the suite of
// its executor: the coverage check, the refusal hint, the entry's --run-files and CI's affected plan all read the same table.
const RES_DIR = 'work/independent-ci-resident-v1';
const FLEET_TEST_DIR = RES_DIR + '/rollout/fleet/test/';
const WRAPPERS = [1, 2, 3].map((part) => `${RES_DIR}/test/fleet-node-children-${part}.test.mjs`);
const RELAY_PS1 = ['test-companion-relay-parent-acl', 'test-verify-relay-parents-ensure'].map((name) => `${RES_DIR}/windows/${name}.ps1`);
const CLOUD_ZIP = cloudPathIn(ROOT, 'apps/whimwren-cloud/tests/storage-zip-packaging.test.mjs');

test('0c6f1017: a test a running test starts as a child process runs where its executor runs', () => {
  const fleet = ['entry-docs', 'first-install', 'install', 'ports', 'publish', 'tar'].map((name) => `${FLEET_TEST_DIR}${name}.test.mjs`);
  const where = whereTestsRun(ROOT, [...fleet, 'tests/test_storage_zip.py', ...RELAY_PS1]);
  for (const file of fleet) {
    assert.deepEqual(where.get(file)?.suites, ['resident-node'], file);
    assert.deepEqual([...where.get(file).through].sort(), WRAPPERS, file);
  }
  assert.deepEqual(where.get('tests/test_storage_zip.py')?.suites, ['whimwren-cloud']);
  assert.deepEqual(where.get('tests/test_storage_zip.py')?.through, [CLOUD_ZIP]);
  for (const file of RELAY_PS1) {
    assert.deepEqual(where.get(file)?.suites, ['resident-node'], file);
    assert.deepEqual(where.get(file)?.through, [RES_DIR + '/test/relay-parent-acl.test.mjs'], file);
  }
});

test('0c6f1017: an execution edge counts only while the caller\'s source still makes the call', () => {
  const publish = FLEET_TEST_DIR + 'publish.test.mjs';
  const asRead = (file) => readFileSync(path.join(ROOT, file), 'utf8');
  // the wrapper no longer calls runFleetChildren; the shared runner no longer spawns the child
  const noCall = (file) => (file === WRAPPERS[1] ? asRead(file).replace('runFleetChildren(', 'runNothing(') : asRead(file));
  assert.deepEqual(whereTestsRun(ROOT, [publish], { read: noCall }).get(publish)?.through.sort(), [WRAPPERS[0], WRAPPERS[2]].sort());
  const noSpawn = (file) => (file.endsWith('fleet-node-children.test.mjs') ? asRead(file).replace('spawnSync(process.execPath', 'spawnSync(process.argv0') : asRead(file));
  assert.equal(whereTestsRun(ROOT, [publish], { read: noSpawn }).get(publish), null);
  const noZip = (file) => (file === CLOUD_ZIP ? asRead(file).replace('tests/test_storage_zip.py', 'tests/other.py') : asRead(file));
  assert.equal(whereTestsRun(ROOT, ['tests/test_storage_zip.py'], { read: noZip }).get('tests/test_storage_zip.py'), null);
  const noAcl = (file) => (file.endsWith('relay-parent-acl.test.mjs') ? asRead(file).replace("'-File'", "'-Command'") : asRead(file));
  assert.equal(whereTestsRun(ROOT, RELAY_PS1, { read: noAcl }).get(RELAY_PS1[0]), null);
});

test('0c6f1017: the registered runtime readers of a child test are the files whereTestsRun says run it', () => {
  const children = ['entry-docs', 'first-install', 'install', 'ports', 'publish', 'tar'].map((name) => `${FLEET_TEST_DIR}${name}.test.mjs`);
  const files = [...children, 'tests/test_storage_zip.py', ...RELAY_PS1];
  const where = whereTestsRun(ROOT, files);
  for (const file of files) {
    assert.deepEqual([...covered.registeredRuntimeReaders(file)].sort(), [...where.get(file).through].sort(), file);
  }
});
