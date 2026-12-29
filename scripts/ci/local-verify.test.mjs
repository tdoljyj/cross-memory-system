// Tests of local-verify.mjs's own logic (run through
// apps/whimwren-cloud/tests/local-dev-tools.test.mjs). The suites it runs are
// the selection's; these check how it starts them, snapshots and merges the
// change, hands commits to the Linux clone and compares a failure with main.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as selection from './ci-required-selection.mjs';
import { acquireLock, bundleFor, cacheHome, changedFiles, chooseSuites, compareCommand, compareSuite, dataRoot, dependencyKey, ensureAppDependencies, fixedDrives, githubRefs,
  killCommand, linkDependencies, linuxScript, loadSelector, mainResultsFile, mergedCandidate, newestMain, npmCommand, parseArgs, present,
  readCached, readResults, realpathLoose, refUpdates, residentBusy, RESIDENT_STATUS, residentStatusPath, runCommands, runsLinux, selectAffected, snapshot, startLinux, systemDriveNotes, testEnvironment, testsRun,
  toWslPath, verifySuites, watchdogLevels, windowsPathOf, withFailureReport, worktree, worktreePath, writeCached, YIELD_TIMEOUT_MS, yieldToResident } from './local-verify.mjs';
import { deleteInTest, removeTestDirectory } from './test-temp-cleanup.mjs';

// A repository in a temporary directory, isolated from the user's git configuration.
function repository(t, name = 'repo') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `local-verify-${name}-`));
  t.after(() => removeTestDirectory(dir));
  // an empty file (git on Windows does not accept os.devNull here)
  const config = `${dir}.gitconfig`;
  fs.writeFileSync(config, '');
  t.after(() => fs.rmSync(config, { force: true }));
  const isolated = { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', ...isolated };
  const git = (...args) => {
    const input = typeof args.at(-1) === 'object' ? args.pop().input : undefined;
    const result = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8', input });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const commit = (files, message = 'c') => {
    for (const [file, text] of Object.entries(files)) {
      if (text === null) fs.rmSync(path.join(dir, file));
      else fs.writeFileSync(path.join(dir, file), text);
    }
    git('add', '--all');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  // the module's own git calls read these too
  for (const [key, value] of Object.entries(isolated)) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
  return { dir, git, commit };
}

test('options: values inline or next, platforms, fetch and fresh main results; missing values and unknown options refused', () => {
  assert.deepEqual(parseArgs([]), { base: null, candidate: null, committed: false, suites: [], affected: false, here: true, linux: false, fetch: true, freshBase: false, yield: true });
  assert.equal(parseArgs(['--no-yield']).yield, false);
  assert.throws(() => parseArgs(['--no-yield=1']), /--no-yield takes no value/);
  const o = parseArgs(['--base=abc', '--suite', 'whimwren-cloud', '--suite=resident-node', '--linux', '--no-fetch', '--committed', '--fresh-base']);
  assert.deepEqual([o.base, o.suites, o.here, o.linux, o.fetch, o.committed, o.freshBase],
    ['abc', ['whimwren-cloud', 'resident-node'], true, true, false, true, true]);
  assert.deepEqual([parseArgs(['--linux-only']).here, parseArgs(['--linux-only']).linux], [false, true]);
  assert.throws(() => parseArgs(['--base']), /--base needs a value/);
  assert.throws(() => parseArgs(['--base=']), /--base needs a value/);
  assert.throws(() => parseArgs(['--suite', '--linux']), /--suite needs a value/);
  assert.throws(() => parseArgs(['--linux=yes']), /--linux takes no value/);
  assert.throws(() => parseArgs(['--fast']), /unknown option: --fast/);
  assert.equal(parseArgs(['--affected']).affected, true);
  const both = parseArgs(['--affected', '--linux-only', '--committed']);
  assert.deepEqual([both.affected, both.here, both.linux], [true, false, true]);
  assert.throws(() => parseArgs(['--affected=1']), /--affected takes no value/);
  assert.throws(() => parseArgs(['--affected', '--suite', 'offline-drill']), /--affected selects the suites itself/);
  assert.throws(() => parseArgs(['--suite=offline-drill', '--affected']), /--affected selects the suites itself/);
  assert.throws(() => parseArgs(['--affected', '--candidate', 'abc']), /--candidate is internal.*--affected cannot be combined/);
  // from Windows --affected adds the Linux side by itself; elsewhere there is none to add
  assert.equal(runsLinux(parseArgs(['--affected']), 'win32'), true);
  assert.equal(runsLinux(parseArgs(['--affected']), 'linux'), false);
  assert.equal(runsLinux(parseArgs([]), 'win32'), false, 'the default run stays on Windows alone');
  assert.equal(runsLinux(parseArgs(['--linux']), 'win32'), true);
  assert.equal(runsLinux(parseArgs(['--affected', '--linux-only']), 'win32'), true);
});

// Defect e0a5630d: a run waits before each suite while the resident CI on this host runs a batch (same WSL VM, same CPU).
test('the resident is busy only while a fresh status page names a batch that is not resting at A; idle, stale, missing or unreadable is not busy', () => {
  const T = Date.parse('2026-11-06T02:20:00Z');
  const page = (o) => () => JSON.stringify({ writtenAt: new Date(T - 15_000).toISOString(), executor: { state: 'RUNNING' }, ...o });
  const busy = (readText, now = () => T) => residentBusy({ readText, now });
  assert.equal(busy(page({ current: null, executor: { state: 'IDLE' } })), null);
  assert.equal(busy(page({})), null);
  assert.equal(busy(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }), null, 'no resident on this machine');
  assert.equal(busy(() => '{"current": {"pr": 1'), null, 'a torn write');
  assert.equal(busy(page({ current: { pr: 1007, headSha: 'd'.repeat(40), stage: 2 } })), 'PR #1007 (stage 2)');
  assert.equal(busy(page({ current: { pr: 1007, stage: null } })), 'PR #1007');
  assert.equal(busy(page({ current: {} })), 'a batch');
  assert.equal(busy(page({ current: 'x' })), null);
  assert.equal(busy(page({ current: { pr: 1007, stage: null, phase: 'relay-wait' }, executor: { state: 'WAITING' } })), null, 'a batch resting at A (a hosted relay) runs nothing here');
  assert.equal(busy(page({ current: { pr: 1007, stage: 2, phase: 'stage' }, executor: { state: 'WAITING' } })), 'PR #1007 (stage 2)',
    'a batch going on from A runs its stages while the page still says WAITING from the tick before');
  assert.equal(busy(page({ current: { pr: 1007, stage: 2, phase: 'retry-wait' } })), 'PR #1007 (stage 2)', 'about to run stage 2 again');
  assert.equal(busy(page({ current: { pr: 1007, stage: 2 } }), () => T + 5 * 60_000), null, 'a page not rewritten for five minutes: the service is not running');
  assert.equal(busy(page({ current: { pr: 1007, stage: 2 } }), () => T + 4 * 60_000), 'PR #1007 (stage 2)');
  assert.equal(busy(page({ current: { pr: 1007, stage: 2 }, writtenAt: undefined })), null, 'no time on the page');
  let asked;
  residentBusy({ readText: (file) => { asked = file; return '{}'; } });
  assert.equal(asked, RESIDENT_STATUS);
  // A node not yet reinstalled since the rename still publishes under the old directory.
  assert.match(residentStatusPath({ exists: (file) => file.includes('WhimwrenIndependentCI') }), /WhimwrenIndependentCI/);
  assert.match(residentStatusPath({ exists: () => true }), /WhimwrenIndependentCI/);
  assert.equal(residentStatusPath({ exists: () => false }), process.platform === 'win32' ? 'C:\\ProgramData\\WhimwrenIndependentCI\\resident\\state\\status.json'
    : '/mnt/c/ProgramData/WhimwrenIndependentCI/resident/state/status.json');
});

test('yielding: waits while the resident runs, says why, keeps the run alive, goes on when it is idle or the wait is used up', () => {
  const clock = () => {
    let t = 0;
    return { now: () => t, wait: (ms) => { t += ms; } };
  };
  // idle: no wait, no line
  let lines = [];
  assert.equal(yieldToResident('windows: x', { busy: () => null, log: (l) => lines.push(l), wait: () => assert.fail('no wait') }), 0);
  assert.deepEqual(lines, []);
  // busy for three looks, then idle
  let c = clock();
  let looks = 0, alive = 0;
  lines = [];
  assert.equal(yieldToResident('linux: ci-suites', { ...c, busy: () => (++looks <= 3 ? 'PR #1007 (stage 2)' : null), log: (l) => lines.push(l), keepAlive: () => { alive += 1; } }), 3 * 30_000);
  assert.equal(alive, 3, 'the run stays alive while it waits');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^local-verify: linux: ci-suites: waiting: the resident CI runs PR #1007 \(stage 2\) on this host .*up to 90 min more, --no-yield skips this$/);
  assert.match(lines[1], /the resident CI is idle after 90 s; going on$/);
  // busy past the bound: goes on, says so; a line every five minutes meanwhile
  c = clock();
  lines = [];
  assert.equal(yieldToResident('windows: whimwren-cloud', { ...c, busy: () => 'PR #1', log: (l) => lines.push(l) }), YIELD_TIMEOUT_MS);
  assert.equal(lines.filter((l) => l.includes('waiting:')).length, YIELD_TIMEOUT_MS / (5 * 60_000));
  assert.match(lines.at(-1), /still runs PR #1; this run's 90 min of waiting for it are used up; going on$/);
  // what is left of the run's wait is kept exactly; none left: no wait at all
  c = clock();
  assert.equal(yieldToResident('x', { ...c, busy: () => 'PR #1', log: () => {}, timeoutMs: 45_000 }), 45_000);
  lines = [];
  assert.equal(yieldToResident('x', { ...clock(), busy: () => 'PR #1', log: (l) => lines.push(l), wait: () => assert.fail('no wait'), timeoutMs: 0 }), 0);
  assert.equal(lines.length, 1);
});

test('each suite first yields to the resident, from one wait for the whole run; --no-yield (null) never asks', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-yield-'));
  t.after(() => removeTestDirectory(home));
  const args = { root: home, home, selector: { readQuarantine: async () => ({ entries: [] }) }, main: 'b'.repeat(40), dir: path.join(home, 'missing'), suites: ['one', 'two', 'three'],
    logs: home, freshBase: false, run: { run: { pid: process.pid }, touch: () => {} }, platform: 'windows', temp: home };
  const asked = [];
  const results = await verifySuites({ ...args, yieldTo: (label, o) => { asked.push([label, o.timeoutMs, typeof o.keepAlive]); return 20 * 60_000; } });
  assert.deepEqual(asked, [['windows: one', YIELD_TIMEOUT_MS, 'function'], ['windows: two', YIELD_TIMEOUT_MS - 20 * 60_000, 'function'],
    ['windows: three', YIELD_TIMEOUT_MS - 40 * 60_000, 'function']]);
  assert.equal(results.length, 3, 'every suite still gets its verdict (here: the worktree is missing)');
  assert.equal((await verifySuites({ ...args, yieldTo: null })).length, 3);
});

// Gap A (FABLE r8 B2): local verification runs what CI runs, a command the change adds to a suite included.
test('local verification reports a failing candidate addition without running that command on main', async (t) => {
  const { dir, commit } = repository(t);
  fs.mkdirSync(path.join(dir, 'scripts/ci'), { recursive: true });
  const main = commit({ 'scripts/ci/retrigger-counter.test.mjs': "import test from 'node:test'; test('baseline', () => {});" });
  commit({ 'scripts/ci/ci-required-selection.mjs': `export const SUITE_COMMANDS = {
    'retrigger-counter': [{ cwd: '.', argv: ['node', '-e', 'process.exit(23)'] }]
  };` });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-addition-'));
  t.after(() => removeTestDirectory(home));
  // In-process, as on Linux and in Actions: this test takes no machine-wide suite slot.
  const saved = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = 'true';
  t.after(() => { if (saved === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = saved; });
  const selector = { ...selection, reporterUrl: pathToFileURL(selection.REPORTER_PATH).href, readQuarantine: async () => ({ entries: [], problem: null }) };
  const [result] = await verifySuites({ root: dir, home, dir, selector, main, suites: ['retrigger-counter'], logs: home,
    run: { run: { pid: process.pid }, touch() {} }, platform: process.platform, temp: home, yieldTo: null });
  assert.equal(result.verdict, 'new', result.detail);
  assert.match(result.detail, /command 2: new .*23/);
  assert.match(fs.readFileSync(result.log, 'utf8'), /retrigger-counter\.test\.mjs[\s\S]*process\.exit\(23\)/);
  assert.equal(fs.existsSync(path.join(home, `${process.platform}-retrigger-counter.main.log`)), false);
});

// Gap A review finding 4: as CI, a test file the change adds to a trusted command's list runs alone after that command.
test('local verification runs a test file added to a trusted command list alone', async (t) => {
  const { dir, commit } = repository(t);
  fs.mkdirSync(path.join(dir, 'scripts/ci'), { recursive: true });
  const main = commit({ 'scripts/ci/retrigger-counter.test.mjs': "import test from 'node:test'; test('baseline', () => {});" });
  commit({ 'scripts/ci/added.test.mjs': "import test from 'node:test'; test('added', () => { process.exitCode = 23; throw new Error('added failed'); });",
    'scripts/ci/ci-required-selection.mjs': `export const SUITE_COMMANDS = {
    'retrigger-counter': [{ cwd: '.', argv: ['node', '--test', 'scripts/ci/added.test.mjs', 'scripts/ci/retrigger-counter.test.mjs'] }]
  };` });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-added-file-'));
  t.after(() => removeTestDirectory(home));
  const saved = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = 'true';
  t.after(() => { if (saved === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = saved; });
  const selector = { ...selection, reporterUrl: pathToFileURL(selection.REPORTER_PATH).href, readQuarantine: async () => ({ entries: [], problem: null }) };
  const [result] = await verifySuites({ root: dir, home, dir, selector, main, suites: ['retrigger-counter'], logs: home,
    run: { run: { pid: process.pid }, touch() {} }, platform: process.platform, temp: home, yieldTo: null });
  assert.equal(result.verdict, 'new', result.detail);
  assert.match(result.detail, /command 2: new/);
  const groups = fs.readFileSync(result.log, 'utf8').split(/\r?\n/).filter((line) => line.startsWith('::group::'))
    .map((line) => line.split(' ').filter((arg) => !arg.startsWith('--test-reporter')).join(' '));
  assert.deepEqual(groups, ['::group::retrigger-counter: (.) node --test scripts/ci/retrigger-counter.test.mjs',
    '::group::retrigger-counter: (.) node --test scripts/ci/added.test.mjs']);
});

test('Windows starts npm through its CLI next to node.exe (npm.cmd needs a shell); elsewhere npm itself', () => {
  const execPath = 'C:\\nodejs\\node.exe';
  const cli = 'C:\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';
  assert.deepEqual(npmCommand({ platform: 'win32', execPath, exists: (file) => file === cli }), [execPath, cli]);
  assert.throws(() => npmCommand({ platform: 'win32', execPath, exists: () => false }), /npm's CLI is not next to/);
  assert.deepEqual(npmCommand({ platform: 'linux', execPath: '/usr/local/bin/node', exists: () => false }), ['npm']);
});

test('Node test commands get a failure report: a known-failure command where runSuite adds it, a plain one only for `node --test`', () => {
  const add = { reporterUrl: 'file:///r.mjs', file: '/tmp/c0.jsonl' };
  const reporter = ['--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=file:///r.mjs', '--test-reporter-destination=/tmp/c0.jsonl'];
  assert.deepEqual(withFailureReport('node', ['--test', 'a.test.mjs'], add), { args: ['--test', ...reporter, 'a.test.mjs'], report: '/tmp/c0.jsonl' });
  assert.deepEqual(withFailureReport('node', ['scripts/run-tests.mjs', '--test', 'x.test.mjs'], { ...add, known: true }),
    { args: ['scripts/run-tests.mjs', '--test', ...reporter, 'x.test.mjs'], report: '/tmp/c0.jsonl' });
  for (const [program, args, known] of [['npm', ['run', 'lint'], false], ['python', ['-m', 'unittest'], false], ['node', ['drill.mjs'], false],
    ['node', ['scripts/run-tests.mjs', '--test', 'x.test.mjs'], false], ['node', ['--test', '--test-reporter=tap', 'a.test.mjs'], false]]) {
    assert.deepEqual(withFailureReport(program, args, { ...add, known }), { args, report: null }, `${program} ${args.join(' ')}`);
  }
});

test('paths, keys and the environment the commands get', () => {
  assert.equal(toWslPath('C:\\w\\repo\\.git'), '/mnt/c/w/repo/.git');
  assert.equal(toWslPath('D:/x/y/'), '/mnt/d/x/y');
  assert.throws(() => toWslPath('/home/dev'), /not a drive path/);
  assert.equal(windowsPathOf('/home/dev/logs/a.log'), '\\\\wsl.localhost\\WhimwrenDev-Linux\\home\\dev\\logs\\a.log');
  assert.equal(windowsPathOf('C:\\logs\\a.log'), 'C:\\logs\\a.log');
  assert.equal(cacheHome({ WHIMWREN_LOCAL_VERIFY_HOME: '/x' }, '/home/dev'), path.resolve('/x'));
  assert.equal(cacheHome({ LOCALAPPDATA: '/appdata' }, '/home/me', { platform: 'linux', exists: () => false }), path.resolve('/home/me', '.cache', 'whimwren-local-verify'), 'never under AppData');
  const packageJson = JSON.stringify({ name: 'a', scripts: { test: 'x' }, dependencies: { b: '1.0.0' } });
  const key = dependencyKey({ lock: 'lock', packageJson, nodeVersion: 'v24.19.0', platform: 'win32' });
  assert.match(key, /^[0-9a-f]{16}$/);
  assert.equal(dependencyKey({ lock: 'lock', packageJson: JSON.stringify({ name: 'a', scripts: { test: 'y' }, dependencies: { b: '1.0.0' } }), nodeVersion: 'v24.1.0', platform: 'win32' }), key,
    'scripts and the Node minor version do not change the install');
  for (const changed of [{ lock: 'lock2' }, { packageJson: JSON.stringify({ name: 'a', dependencies: { b: '2.0.0' } }) }, { npmrc: 'registry=x' },
    { nodeVersion: 'v22.22.0' }, { platform: 'linux' }]) {
    assert.notEqual(dependencyKey({ lock: 'lock', packageJson, nodeVersion: 'v24.19.0', platform: 'win32', ...changed }), key, JSON.stringify(changed));
  }
  const env = testEnvironment({ Path: 'C:\\bin', HOME: '/h', TEMP: '/t', LC_ALL: 'C', HTTPS_PROXY: 'p', GITHUB_TOKEN: 'secret', SUPABASE_URL: 's',
    WHIMWREN_HOME: 'c', NODE_OPTIONS: '--x', CI: 'true' }, { CI_BASE_SHA: 'm' }, 'linux');
  // Codex review of 2ee162c2, high 1: local-verify's commands get the selector's test environment, fake identity included.
  const identity = new Set([...Object.keys(selection.fakeIdentityEnv('d')), 'WHIMWREN_UNDER_TEST', 'WHIMWREN_UNDER_TEST']);
  const own = (vars) => Object.fromEntries(Object.entries(vars).filter(([name]) => !identity.has(name)));
  assert.deepEqual(own(env), { Path: 'C:\\bin', HOME: '/h', TEMP: '/t', LC_ALL: 'C', HTTPS_PROXY: 'p', CI_BASE_SHA: 'm' });
  assert.equal(env.GITHUB_TOKEN, selection.FAKE_GITHUB_TOKEN);
  assert.equal(env.WHIMWREN_UNDER_TEST, '1');
  assert.equal(env.WHIMWREN_UNDER_TEST, '1');
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.deepEqual(own(testEnvironment({ TEMP: '/t' }, {}, 'win32')), { TEMP: '/t', PYTHONUTF8: '1' }, "Windows Python in UTF-8 mode, like the runners' locale");
});

// Codex review of 2ee162c2, high 1: the in-process path (Linux, Actions) listed the application's unit tests with the
// caller's whole environment, and ran the commands with whatever env it was given.
test("runCommands lists unit tests and runs every command with the test environment, never the caller's", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-env-'));
  t.after(() => removeTestDirectory(root));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.writeFileSync(path.join(root, 'scripts', 'select-tests.mjs'), `import { writeFileSync } from 'node:fs';
writeFileSync('listing-env.json', JSON.stringify({ pat: process.env.GITHUB_PAT_TOKEN ?? null, gh: process.env.GH_TOKEN ?? null,
  marker: process.env.WHIMWREN_UNDER_TEST ?? null, nosystem: process.env.GIT_CONFIG_NOSYSTEM ?? null }));
console.log('tests/a.test.mjs');
`);
  const saved = process.env.GITHUB_PAT_TOKEN;
  process.env.GITHUB_PAT_TOKEN = 'owner-pat';
  t.after(() => { if (saved === undefined) delete process.env.GITHUB_PAT_TOKEN; else process.env.GITHUB_PAT_TOKEN = saved; });
  const selector = { ...selection, reporterUrl: 'file:///r.mjs', SUITE_COMMANDS: { s: [{ cwd: '.', argv: ['node', '--test', '{unit-tests}'] }] } };
  const seen = [];
  const results = runCommands(selector, 's', root, 'm'.repeat(40), path.join(root, 'log.txt'), {
    env: { ...process.env, GH_TOKEN: 'owner-token', ANTHROPIC_API_KEY: 'owner-key' },
    spawn: (file, args, options) => { seen.push(options.env); return { status: 0 }; }, kill: () => {} });
  assert.equal(results[0].error, null, fs.readFileSync(path.join(root, 'log.txt'), 'utf8'));
  const fake = selection.FAKE_GITHUB_TOKEN;
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'listing-env.json'), 'utf8')), { pat: null, gh: fake, marker: '1', nosystem: '1' },
    'the unit-test listing');
  assert.equal(seen.length, 1);
  assert.deepEqual(['GITHUB_PAT_TOKEN', 'ANTHROPIC_API_KEY'].filter((name) => name in seen[0]), [], 'the command');
  assert.equal(seen[0].GH_TOKEN, fake);
  assert.equal(seen[0].WHIMWREN_UNDER_TEST, '1');
  assert.equal(seen[0].WHIMWREN_UNDER_TEST, '1');
});

// Codex review of 2ee162c2, low 7: the Linux side ran a copy of local-verify.mjs alone, without the modules it imports
// (ci-deps.mjs, the test environment), so it could not load there.
// Fable ruling 11-20 "补：止血 PR 第四轮" §3: the environment version is the hash of the whole file that defines the
// environment rules (test-env.mjs), so any change in it, wherever, is another version. local-verify's additions are rules
// of that file too.
test('the environment version is the hash of the whole test-env.mjs, and changes with any edit to it', (t) => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(here, 'test-env.mjs'));
  assert.equal(selection.TEST_ENV_VERSION, createHash('sha256').update(source).digest('hex'));
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'test-env-version-'));
  t.after(() => removeTestDirectory(copy));
  fs.writeFileSync(path.join(copy, 'test-env.mjs'), Buffer.concat([source, Buffer.from('\n// an edit\n')]));
  const edited = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const { TEST_ENV_VERSION } = await import(${JSON.stringify(pathToFileURL(path.join(copy, 'test-env.mjs')).href)}); console.log(TEST_ENV_VERSION);`],
  { encoding: 'utf8' });
  assert.equal(edited.status, 0, edited.stderr);
  assert.notEqual(edited.stdout.trim(), selection.TEST_ENV_VERSION);
  assert.equal(testEnvironment({ TEMP: '/t' }, {}, 'win32').PYTHONUTF8, selection.TEST_ENV_RULES.localVerify.win32.PYTHONUTF8,
    "local-verify's additions are rules of that file");
});

test('the Linux side gets local-verify with every module it imports, and that copy loads', async (t) => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const closure = new Set();
  const visit = (name) => {
    if (closure.has(name)) return;
    closure.add(name);
    for (const [, file] of fs.readFileSync(path.join(here, name), 'utf8').matchAll(/^import [^;]*? from '\.\/([^'/]+\.mjs)';$/gm)) visit(file);
  };
  visit('local-verify.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-tool-'));
  t.after(() => removeTestDirectory(dir));
  const { copyTool } = await import('./local-verify.mjs');
  assert.equal(typeof copyTool, 'function');
  copyTool(dir);
  assert.deepEqual(fs.readdirSync(dir).sort(), [...closure].sort());
  const load = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(path.join(dir, 'local-verify.mjs')).href)})`],
    { encoding: 'utf8' });
  assert.equal(load.status, 0, load.stderr);
});

test("the Linux run takes objects only from this side's bundle (no GitHub login there), sets origin/* and tags exactly, and runs this side's copy", () => {
  const candidate = 'a'.repeat(40), main = 'b'.repeat(40);
  const script = linuxScript({ bundle: "/mnt/c/L/it's.bundle", refs: '/mnt/c/L/run.refs', tool: '/mnt/c/L/tool', run: 'run-7', candidate, main,
    suites: ['whimwren-cloud', "x'y"], freshBase: true });
  assert.match(script, /^set -e\n/);
  assert.ok(script.includes('remote add origin https://github.com/tdoljyj/cross-memory-system.git'), 'an origin remote, as in CI');
  assert.ok(!/fetch[^\n]*github\.com/.test(script), 'nothing is fetched from GitHub in the distribution');
  assert.ok(script.includes(`bundle verify -q '/mnt/c/L/it'\\''s.bundle'`));
  assert.ok(script.includes(`fetch -q --no-tags '/mnt/c/L/it'\\''s.bundle' '+refs/*:refs/local-verify/incoming/run-7/*'`), 'all of the bundle is kept, under refs of this run');
  assert.ok(script.includes(`for-each-ref --format='delete %(refname)' refs/local-verify/incoming/run-7/ | git -C "$repo" update-ref --stdin`),
    'and its refs dropped once the real ones are set');
  assert.ok(script.includes(`done < '/mnt/c/L/run.refs' | git -C "$repo" update-ref --stdin`), 'the refs of this run\'s view are applied through a filter that never moves a ref back');
  assert.ok(script.includes('merge-base --is-ancestor "$sha" "$cur"'), 'the clone may be ahead of this run\'s view: a ref moves only forward');
  assert.ok(script.includes('flock -w 900 9') && script.includes('flock -u 9; exec 9>&-'), 'runs take turns while they change the clone, and let go before the tests');
  assert.ok(script.indexOf('trap ') < script.indexOf('flock -w'), 'the clean-up is set before anything is created');
  assert.ok(script.includes('refs/local-verify/run-7/ refs/local-verify/incoming/run-7/'), 'and removes the refs of this run only');
  assert.ok(script.includes(`for commit in ${candidate} ${main}; do`));
  assert.ok(script.includes(`cp '/mnt/c/L/tool'/*.mjs "$tool/"`), 'the same tool on both sides, whatever the change holds');
  assert.ok(script.endsWith(`--candidate ${candidate} --base ${main} --no-fetch --fresh-base --suite 'whimwren-cloud' --suite 'x'\\''y'`));
  assert.ok(linuxScript({ bundle: null, refs: '/r', tool: '/t', run: 'r', candidate, main, suites: ['a'], noYield: true }).endsWith("--no-fetch --no-yield --suite 'a'"),
    'the Linux side skips the wait for the resident too when asked');
  const without = linuxScript({ bundle: null, refs: '/r', tool: '/t', run: 'r', candidate, main, suites: [] });
  assert.ok(!without.includes('bundle') && without.includes("done < '/r' | git"), 'refs are set even when no bundle is needed');
  assert.deepEqual(readResults('noise\nLOCAL_VERIFY_RESULT [{"suite":"a"}]\nLOCAL_VERIFY_RESULT [{"suite":"b"}]\r\ntail'), [{ suite: 'b' }]);
  assert.equal(readResults('no result'), null);
});

// ---- comparing with main ----
const summary = { type: 'summary' };
const fail = (name, fingerprint = 'f'.repeat(16), file = 'tests/a.test.mjs') => ({ type: 'fail', file, path: [name], fingerprint });
const pass = (name) => ({ type: 'pass', file: 'tests/a.test.mjs', path: [name] });
const report = (...events) => ({ events, summary: events.find((event) => event.type === 'summary') ?? null, corrupt: false });
const command = (status, rep = null, extra = {}) => ({ status, report: rep, known: null, error: null, ...extra });
const verdict = (head, base, known = []) => compareCommand(head, base, { selector: selection, known }).verdict;

test('a failing command against the same command on main: new, already failing there, or not comparable', () => {
  assert.equal(verdict(command(0), command(1)), 'pass');
  assert.equal(verdict(command(1), command(0)), 'new', 'main passes it');
  assert.equal(verdict(command(1), command(1)), 'unknown', 'both fail without test-by-test results: never counted as already failing');
  assert.equal(verdict(command(1, report(fail('t'), summary)), command(1)), 'unknown', 'only one side has a report');
  assert.equal(verdict(command(1), undefined), 'unknown', 'main did not get that far');
  assert.equal(verdict(command(null, null, { error: 'spawn ENOENT' }), command(0)), 'unknown');
  assert.equal(verdict(command(1), command(null, null, { error: 'timeout' })), 'unknown');
  const main = command(1, report(fail('old'), pass('t'), summary));
  assert.equal(verdict(command(1, report(fail('old'), pass('t'), summary)), main), 'base');
  assert.equal(verdict(command(1, report(fail('old'), fail('t'), summary)), main), 'new');
  assert.equal(verdict(command(1, report(fail('old', 'e'.repeat(16)), summary)), main), 'new', 'the same test failing for another reason is new');
  assert.equal(verdict(command(1, report(fail('listed'), summary), { known: 'k' }), command(0, report(pass('listed'), summary)), [{ ...fail('listed'), reason: 'known' }]), 'pass',
    'a known failure of the list passes, as in CI');
  assert.equal(verdict(command(0, report(fail('after'), summary)), main), 'pass', 'a command without a known-failure list passes on its exit status, as in CI');
  assert.equal(verdict(command(1, report(fail('old'))), main), 'new', 'a run without its summary did not finish');
  const run = command(1, report(fail('<run>', 'a'.repeat(16), null), summary));
  assert.equal(verdict(run, command(1, report(fail('<run>', 'a'.repeat(16), null), summary))), 'new', 'a run-level failure never matches');
  const detail = compareCommand(command(1, report(fail('t'), summary)), command(0, report(pass('t'), summary)), { selector: selection }).detail;
  assert.equal(detail, 'passes on main: tests/a.test.mjs :: t');
});

test('a missing dependency is "cannot verify", never "fails on main too"', () => {
  // 2026-11-12: an empty dependency store failed both sides alike and the run passed.
  const gone = (name) => ({ ...fail(name, 'd'.repeat(16)), missing_dependency: 'ERR_MODULE_NOT_FOUND' });
  const both = verdict(command(1, report(gone('t'), summary)), command(1, report(gone('t'), summary)));
  assert.equal(both, 'unknown');
  assert.equal(verdict(command(1, report(fail('t'), summary)), command(1, report(gone('t'), summary))), 'unknown', 'main could not load it either');
  assert.match(compareCommand(command(1, report(gone('t'), summary)), command(1, report(gone('t'), summary)), { selector: selection }).detail,
    /a dependency is missing \(ERR_MODULE_NOT_FOUND in tests\/a\.test\.mjs\): cannot verify/);
  assert.equal(verdict(command(0, report(pass('t'), summary)), command(1, report(gone('t'), summary))), 'pass', 'a passing change still passes');
});

test('a suite is its worst command, every command compared', () => {
  const same = command(1, report(fail('old'), summary));
  assert.deepEqual(compareSuite([command(0), same], [command(0), same], { selector: selection }),
    { verdict: 'base', detail: 'command 2: base (1 failing test(s), all failing on main too)' });
  const suite = compareSuite([command(1), command(0), command(1, report(fail('t'), summary))], [command(1), command(0), command(0)], { selector: selection });
  assert.equal(suite.verdict, 'new', 'a new failure after a command that also fails on main');
  assert.match(suite.detail, /^command 1: unknown .*; command 3: new \(passes on main: tests\/a\.test\.mjs :: t\)$/);
  assert.deepEqual(compareSuite([command(0), command(0)], null, { selector: selection }), { verdict: 'pass' });
  const known = compareSuite([command(1, report(fail('k'), summary), { known: 'suite' })], null,
    { selector: selection, knownLists: { suite: [{ ...fail('k'), reason: 'r' }] } });
  assert.deepEqual(known, { verdict: 'pass' }, "the command's own known-failure list applies");
});

test('runCommands starts every command, also after a failure, with the report, a signal as 128 and a start failure as null', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-run-'));
  t.after(() => removeTestDirectory(root));
  // the test files the commands list are in the checkout: a listed file it lacks is refused before any command (task f44b11aa)
  for (const file of ['a.test.mjs', 'b.test.mjs']) fs.writeFileSync(path.join(root, file), '');
  const selector = { ...selection, reporterUrl: 'file:///r.mjs', SUITE_COMMANDS: { s: [
    { cwd: '.', argv: ['npm', 'run', 'lint'] },
    { cwd: '.', argv: ['node', '--test', 'a.test.mjs'] },
    { cwd: '.', known: 's', argv: ['node', 'run.mjs', '--test', 'b.test.mjs'] },
    { cwd: '.', argv: ['python', '-m', 'x'] },
  ] } };
  const calls = [];
  const tick = { type: 'metronome', n: 2, median_ms: 20.5 };
  const spawn = (file, args) => {
    calls.push([file, args]);
    const destination = args.find((arg) => arg.startsWith('--test-reporter-destination=') && arg.endsWith('.jsonl'));
    if (destination) {
      const events = calls.length === 2 ? [fail('t'), summary, tick] : [fail('t')];
      fs.writeFileSync(destination.split('=')[1], events.map((event) => JSON.stringify(event)).join('\n'));
    }
    return [{ status: 1 }, { status: 1 }, { status: null, signal: 'SIGTERM' }, { error: new Error('spawn python ENOENT') }][calls.length - 1];
  };
  const killed = [];
  const results = runCommands(selector, 's', root, 'm'.repeat(40), path.join(root, 'log.txt'), { spawn, kill: (dir) => killed.push(dir) });
  assert.equal(calls.length, 4, 'every command ran');
  assert.deepEqual(killed, [root, root], 'what a stopped or unstartable command left is ended');
  assert.deepEqual(results.map((result) => [result.status, result.report !== null, result.known]), [[1, false, null], [1, true, null], [128, true, 's'], [null, false, null]]);
  assert.equal(results[1].report.events[0].type, 'fail');
  assert.deepEqual(results[1].report.metronome, tick);
  assert.equal(calls[1][0], process.execPath, 'node is the running Node, not whatever PATH finds');
  assert.match(results[3].error, /ENOENT/);
  assert.match(fs.readFileSync(path.join(root, 'log.txt'), 'utf8'), /::group::s: \(\.\) npm run lint/);
  // a known-failure command that exits 0 without its report did not finish, as runSuite judges it
  const silent = runCommands({ ...selector, SUITE_COMMANDS: { k: [{ cwd: '.', known: 'k', argv: ['node', 'run.mjs', '--test', 'b.test.mjs'] }] } },
    'k', root, 'm'.repeat(40), path.join(root, 'log2.txt'), { spawn: () => ({ status: 0 }), kill: () => {} });
  assert.deepEqual(silent[0].report, { events: [], summary: null, metronome: null, corrupt: false });
  assert.notEqual(compareSuite(silent, null, { selector: selection, knownLists: { k: [] } }).verdict, 'pass');
});

test('the processes a stopped command left are found by their command line: either slash and any case on Windows', () => {
  const [file, args, env] = killCommand('C:\\w\\wt', 'win32');
  assert.equal(file, 'powershell.exe');
  assert.deepEqual(env, { LOCAL_VERIFY_DIR: 'C:\\w\\wt' });
  assert.match(args.at(-1), /OrdinalIgnoreCase.*OrdinalIgnoreCase/);
  assert.match(args.at(-1), /Replace\(\[char\]92, \[char\]47\)/);
  assert.match(args.at(-1), /ProcessId -ne \$PID/, 'never itself');
  assert.deepEqual(killCommand('/home/dev/wt.1', 'linux'), ['pkill', ['-e', '-f', '--', '/home/dev/wt\\.1/'], {}]);
});

test('snapshot: HEAD with tracked changes and new files that are not ignored, leaving the index and working tree alone', (t) => {
  const { dir, git, commit } = repository(t);
  const head = commit({ '.gitignore': 'ignored.txt\n', 'kept.txt': 'one\n', 'gone.txt': 'x\n' });
  assert.deepEqual(snapshot(dir, false), { commit: head, included: [] }, 'a clean tree is HEAD itself');
  fs.writeFileSync(path.join(dir, 'kept.txt'), 'two\n');
  fs.rmSync(path.join(dir, 'gone.txt'));
  fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n');
  fs.writeFileSync(path.join(dir, 'ignored.txt'), 'local\n');
  git('add', 'new.txt'); // staged and unstaged changes alike
  const status = git('status', '--porcelain');
  const { commit: snap, included } = snapshot(dir, false);
  assert.deepEqual(included, ['gone.txt', 'kept.txt', 'new.txt']);
  assert.equal(git('rev-parse', `${snap}^`), head);
  assert.deepEqual(git('ls-tree', '--name-only', snap).split('\n'), ['.gitignore', 'kept.txt', 'new.txt']);
  assert.equal(git('show', `${snap}:kept.txt`), 'two');
  assert.equal(git('status', '--porcelain'), status, 'the index and working tree are as they were');
  assert.equal(git('rev-parse', 'HEAD'), head, 'the branch did not move');
  assert.deepEqual(snapshot(dir, true), { commit: head, included: [] }, '--committed verifies HEAD only');
});

test('the change merged into main as CI tests it, and the files the change itself touches', (t) => {
  const { dir, git, commit } = repository(t);
  const base = commit({ 'a.txt': 'a\n', 'old.txt': 'o\n' });
  git('checkout', '-q', '-b', 'change');
  const change = commit({ 'old.txt': null, 'renamed.txt': 'o\n', 'b.txt': 'b\n' });
  assert.equal(mergedCandidate(dir, change, base), change, 'a change that already contains main is tested as it is');
  git('checkout', '-q', 'main');
  const main = commit({ 'c.txt': 'c\n' });
  const merged = mergedCandidate(dir, change, main);
  assert.deepEqual(git('rev-list', '--parents', '-n', '1', merged).split(' ').slice(1), [main, change]);
  assert.deepEqual(git('ls-tree', '--name-only', merged).split('\n'), ['a.txt', 'b.txt', 'c.txt', 'renamed.txt']);
  assert.deepEqual(changedFiles(dir, change, main, 3000), ['b.txt', 'old.txt', 'renamed.txt'], "main's own files are not the change's; a rename counts twice");
  assert.equal(changedFiles(dir, change, main, 3), null, "at GitHub's listing limit everything is selected");
  const conflict = commit({ 'b.txt': 'other\n' });
  assert.throws(() => mergedCandidate(dir, change, conflict), /does not merge cleanly into main/);
});

test("bundles hand the Linux clone the objects it lacks, its origin/* and tags are set exactly, however many refs it has", (t) => {
  const source = repository(t, 'source');
  const clone = repository(t, 'clone');
  const file = (name) => path.join(clone.dir, '..', `${path.basename(clone.dir)}-${name}.bundle`);
  t.after(() => { for (const name of ['1', '2', '3', '4']) fs.rmSync(file(name), { force: true }); });
  const cloneRefs = () => new Map(clone.git('for-each-ref', '--format=%(objectname) %(refname)').split('\n').filter(Boolean)
    .map((line) => line.split(' ').reverse()));
  const has = () => present(source.dir, [...new Set(cloneRefs().values())]);
  // what linuxScript does with a bundle and the refs file
  const take = (bundle) => {
    if (bundle) clone.git('fetch', '-q', '--no-tags', bundle, '+refs/*:refs/local-verify/incoming/*');
    const updates = refUpdates(githubRefs(source.dir), cloneRefs());
    if (updates) clone.git('update-ref', '--stdin', { input: updates });
    for (const sha of [candidate, main]) clone.git('cat-file', '-e', `${sha}^{commit}`);
    clone.git('update-ref', 'refs/local-verify/candidate', candidate);
    clone.git('update-ref', 'refs/local-verify/base', main);
    const incoming = clone.git('for-each-ref', '--format=delete %(refname)', 'refs/local-verify/incoming/');
    if (incoming) clone.git('update-ref', '--stdin', { input: `${incoming}\n` });
  };
  let main = source.commit({ 'a.txt': '1\n' });
  // a commit only another GitHub branch holds, and a tag, as fetched from GitHub
  source.git('checkout', '-q', '-b', 'other');
  const elsewhere = source.commit({ 'z.txt': 'z\n' });
  source.git('update-ref', 'refs/local-verify/github/elsewhere', elsewhere);
  source.git('update-ref', 'refs/local-verify/tags/v1', elsewhere);
  source.git('checkout', '-q', 'main');
  let candidate = source.commit({ 'a.txt': '2\n' });
  take(bundleFor(source.dir, { run: 'r1', candidate, main, has: [], file: file('1') }));
  assert.deepEqual([clone.git('rev-parse', 'refs/remotes/origin/elsewhere'), clone.git('rev-parse', 'refs/tags/v1')], [elsewhere, elsewhere],
    "GitHub's other branches and tags come along, as in CI's full checkout");
  assert.deepEqual(source.git('for-each-ref', 'refs/local-verify/r1/'), '', 'the run refs are gone afterwards');
  // new refs on commits the clone already has, and a branch GitHub no longer has: no bundle, refs exact all the same
  source.git('update-ref', 'refs/local-verify/github/merged', main);
  source.git('update-ref', 'refs/local-verify/tags/v0', main);
  source.git('update-ref', '-d', 'refs/local-verify/github/elsewhere');
  const none = bundleFor(source.dir, { run: 'r2', candidate, main, has: has(), file: file('2') });
  assert.equal(none, null, 'no new objects: nothing to bundle');
  take(none);
  assert.equal(clone.git('rev-parse', 'refs/remotes/origin/merged'), main);
  assert.equal(clone.git('rev-parse', 'refs/tags/v0'), main);
  assert.equal(clone.git('for-each-ref', 'refs/remotes/origin/elsewhere'), '', 'a branch GitHub deleted is deleted');
  assert.equal(refUpdates(githubRefs(source.dir), cloneRefs()), '', 'nothing left to change');
  candidate = source.commit({ 'a.txt': '3\n' }); // only the candidate is new: main is left out of the bundle
  take(bundleFor(source.dir, { run: 'r3', candidate, main, has: has(), file: file('3') }));
  source.git('checkout', '-q', '-b', 'side', main); // only main is new now: the candidate is left out
  main = source.commit({ 'b.txt': 'b\n' });
  take(bundleFor(source.dir, { run: 'r4', candidate, main, has: has(), file: file('4') }));
  assert.equal(clone.git('rev-parse', 'refs/local-verify/base'), main);
  // an annotated tag made on a commit the clone already has: no new commit, but its tag object must come along
  source.git('tag', '-a', '-m', 'release', 'release-1', main);
  source.git('update-ref', 'refs/local-verify/tags/release-1', source.git('rev-parse', 'refs/tags/release-1'));
  take(bundleFor(source.dir, { run: 'r5', candidate, main, has: has(), file: file('1') }));
  assert.equal(clone.git('cat-file', '-t', 'refs/tags/release-1'), 'tag');
  assert.equal(clone.git('rev-parse', 'refs/tags/release-1^{commit}'), main);
  // a clone with more refs than a Windows command line could list: 1200 distinct commits it has, one it lacks
  const stream = Array.from({ length: 1200 }, (_, index) => [
    `commit refs/heads/many`, `mark :${index + 1}`, 'committer t <t@t> 1700000000 +0000', 'data <<END', String(index), 'END',
    ...(index ? [`from :${index}`] : []), `M 644 inline many.txt`, 'data <<END', String(index), 'END', ''].join('\n')).join('\n');
  source.git('fast-import', '--quiet', { input: `${stream}\n` });
  const many = source.git('rev-list', 'refs/heads/many').split('\n');
  assert.equal(many.length, 1200);
  assert.deepEqual(present(source.dir, [...many, 'f'.repeat(40)]), many, 'one git call answers for all of them; missing ones are left out');
  const lacking = source.commit({ 'a.txt': '4\n' });
  const bundle = bundleFor(source.dir, { run: 'r6', candidate: lacking, main, has: [...many, ...has()], file: file('2') });
  assert.ok(bundle, 'a bundle is made with 1200+ commits excluded on stdin');
  assert.match(source.git('bundle', 'list-heads', bundle), /refs\/local-verify\/r6\/candidate/);
});

test('the dependency link: made, kept, replaced when stale or broken, never over a real directory', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-link-'));
  t.after(() => removeTestDirectory(dir));
  const a = path.join(dir, 'a'), b = path.join(dir, 'b'), link = path.join(dir, 'node_modules');
  for (const target of [a, b]) fs.mkdirSync(target);
  fs.writeFileSync(path.join(a, 'mark'), 'a');
  linkDependencies(link, a);
  assert.equal(fs.realpathSync(link), fs.realpathSync(a));
  linkDependencies(link, a);
  linkDependencies(link, b);
  assert.equal(fs.realpathSync(link), fs.realpathSync(b), 'a stale link is replaced');
  assert.equal(fs.readFileSync(path.join(a, 'mark'), 'utf8'), 'a', "the old target's files stay");
  await deleteInTest(b);
  linkDependencies(link, a);
  assert.equal(fs.realpathSync(link), fs.realpathSync(a), 'a broken link is replaced');
  fs.unlinkSync(link);
  fs.mkdirSync(link);
  fs.writeFileSync(path.join(link, 'installed'), 'x');
  linkDependencies(link, a);
  assert.equal(fs.realpathSync(link), fs.realpathSync(a), 'a directory installed in the worktree itself is replaced');
  assert.equal(fs.readFileSync(path.join(a, 'mark'), 'utf8'), 'a');
});

test('the local selector uses the timing table from its base commit', async (t) => {
  const { dir, commit } = repository(t);
  const table = 'scripts/ci/ci-shard-seconds.json';
  fs.mkdirSync(path.join(dir, 'scripts/ci'), { recursive: true });
  const main = commit({
    'scripts/ci/ci-required-selection.mjs': "export const SHARD_SECONDS_PATH = new URL('./ci-shard-seconds.json', import.meta.url);",
    'scripts/ci/ci-test-failures-reporter.mjs': '',
    [table]: '{"tests/heavy.test.mjs":30}',
  });
  commit({ [table]: '{"tests/other.test.mjs":40}' });
  const home = path.join(dir, 'cache');
  const old = path.join(home, 'selectors', main);
  fs.mkdirSync(old, { recursive: true });
  fs.copyFileSync(path.join(dir, 'scripts/ci/ci-required-selection.mjs'), path.join(old, 'ci-required-selection.mjs'));
  fs.writeFileSync(path.join(old, 'complete'), '');

  const selector = await loadSelector(dir, main, home);
  assert.equal(fs.readFileSync(selector.SHARD_SECONDS_PATH, 'utf8'), '{"tests/heavy.test.mjs":30}');
});

test('runCommands starts each command as runSuite would: same cwd, command line and known-failure reporter', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const main = 'b'.repeat(40);
  // runSuite's reporter, so both sides name the same file
  const selector = { ...selection, reporterUrl: pathToFileURL(selection.REPORTER_PATH).href };
  const record = (calls) => (file, args, options) => {
    calls.push({ file, args, cwd: options.cwd });
    const destination = args.find((arg) => arg.startsWith('--test-reporter-destination=') && arg.endsWith('.jsonl'));
    if (destination) fs.writeFileSync(destination.slice('--test-reporter-destination='.length), `${JSON.stringify(summary)}\n`);
    return { status: 0, stdout: Buffer.from('') };
  };
  const npm = npmCommand();
  // what each side starts, without the reporter options and temporary paths that differ by design
  const plain = ({ file, args, cwd }) => {
    let command = [file, ...args];
    if (npm.length === 2 && file === npm[0] && args[0] === npm[1]) command = ['npm', ...args.slice(1)];
    else if (file === process.execPath) command = ['node', ...args];
    return { cwd, command: command.filter((arg) => !arg.startsWith('--test-reporter')).map((arg) => (/-report\.json$/.test(arg) ? '{report}' : arg)),
      reported: args.some((arg) => arg.startsWith(`--test-reporter=${selector.reporterUrl}`)) };
  };
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-same-'));
  try {
    for (const id of Object.keys(selection.SUITE_COMMANDS)) {
      const theirs = [];
      const status = selection.executeSuite(id, { root, spawn: record(theirs), log: () => {}, env: { ...process.env, CI_BASE_SHA: main, RUNNER_TEMP: scratch } });
      assert.equal(status, 0, id);
      const ours = [];
      runCommands(selector, id, root, main, path.join(scratch, `${id}.log`), { spawn: record(ours) });
      assert.deepEqual(ours.map(plain).map(({ cwd, command }) => ({ cwd, command })), theirs.map(plain).map(({ cwd, command }) => ({ cwd, command })), id);
      selection.SUITE_COMMANDS[id].forEach((command, index) => {
        if (command.known) assert.ok(plain(ours[index]).reported && plain(theirs[index]).reported, `${id} ${index}: known-failure reporter on both`);
      });
    }
  } finally {
    await removeTestDirectory(scratch);
  }
});

test('the run lock: taken, waited for while its run is alive, taken over when stale, released only by its own run', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-lock-'));
  t.after(() => removeTestDirectory(home));
  const file = path.join(home, 'run.lock');
  const T = Date.parse("2026-11-01T00:00:00Z"), quiet = { log: () => {}, now: () => T };
  const release = acquireLock(home, { ...quiet, pid: 11 });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, 11);
  release();
  assert.equal(fs.existsSync(file), false);
  // alive: waits until it is gone
  fs.writeFileSync(file, JSON.stringify({ pid: 22, token: 'held', started: T }));
  let waits = 0;
  acquireLock(home, { ...quiet, pid: 12, alive: () => true, wait: () => { waits += 1; fs.rmSync(file); } })();
  assert.equal(waits, 1);
  // gone, older than any run, or unreadable: taken over
  for (const [held, alive] of [[{ pid: 33, token: 'dead', started: T }, () => false],
    [{ pid: 34, token: 'old', started: T - 7 * 60 * 60_000 }, () => true], ['not json', () => true]]) {
    fs.writeFileSync(file, typeof held === 'string' ? held : JSON.stringify(held));
    if (typeof held === 'string') fs.utimesSync(file, new Date(T - 60_000), new Date(T - 60_000));
    const mine = acquireLock(home, { ...quiet, pid: 13, alive, wait: () => assert.fail('a stale lock is not waited for') });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, 13);
    // another run's lock is never removed by this one's release
    fs.writeFileSync(file, JSON.stringify({ pid: 44, token: 'theirs', started: T }));
    mine();
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, 'theirs');
    fs.rmSync(file);
  }
  // an unreadable lock still being written is waited for, not taken
  fs.writeFileSync(file, '');
  let waited = 0;
  acquireLock(home, { ...quiet, pid: 14, wait: () => { waited += 1; fs.rmSync(file); } })();
  assert.equal(waited, 1);
  // a lock written but never placed by a run that stopped is cleared by the next one
  // (and a stale lock taken over but not yet removed)
  for (const leftover of [`${file}.x-1-2.new`, `${file}.x-3-4`]) {
    fs.writeFileSync(leftover, '{}');
    fs.utimesSync(leftover, new Date(T - 60_000), new Date(T - 60_000));
  }
  acquireLock(home, { ...quiet, pid: 16 })();
  assert.deepEqual(fs.readdirSync(home), [], 'both cleared');
  // a long run renews its lock's age
  let clock = T;
  const long = acquireLock(home, { ...quiet, pid: 15, now: () => clock });
  clock += 5 * 60 * 60_000;
  long.refresh();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).started, clock);
  long();
  assert.deepEqual(fs.readdirSync(home), [], 'nothing left behind');
});

test('main: the newest copy; main results kept per main, platform, suite, versions and dependencies, unreadable ones run again', (t) => {
  const { dir, git, commit } = repository(t);
  const a = commit({ 'a.txt': '1\n' });
  const b = commit({ 'a.txt': '2\n' });
  git('update-ref', 'refs/x/a', a);
  git('update-ref', 'refs/x/b', b);
  assert.equal(newestMain(dir, ['refs/x/a', 'refs/x/b']), b);
  assert.equal(newestMain(dir, ['refs/x/b', 'refs/x/a']), b);
  assert.equal(newestMain(dir, ['refs/x/missing', 'refs/x/a']), a);
  assert.throws(() => newestMain(dir, ['refs/x/missing']), /no copy of main here/);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-cache-'));
  t.after(() => removeTestDirectory(home));
  const at = { main: a, id: 'whimwren-cloud', platform: 'linux', node: 'v24.19.0', python: 'Python 3.12.3', dependencies: 'd' };
  const file = mainResultsFile(home, at);
  for (const changed of [{ main: b }, { id: 'components' }, { platform: 'win32' }, { node: 'v24.21.0' }, { python: 'Python 3.13.0' }, { dependencies: null },
    { environment: 'another' }]) {
    assert.notEqual(mainResultsFile(home, { ...at, ...changed }), file, JSON.stringify(changed));
  }
  // Codex second review of 2ee162c2, medium 2: the suites' environment is part of the key, so main's results run under
  // another environment (variable list, fake identity) are not compared with this one's. Its version is test-env.mjs's.
  assert.match(String(selection.TEST_ENV_VERSION), /^[0-9a-f]{64}$/);
  assert.equal(mainResultsFile(home, { ...at, environment: selection.TEST_ENV_VERSION }), file, 'by default the version in force');
  assert.equal(readCached(file), null);
  writeCached(file, [{ status: 0 }]);
  assert.deepEqual(readCached(file), [{ status: 0 }]);
  fs.writeFileSync(file, '[{"status":');
  assert.equal(readCached(file), null, 'a half-written file is run again');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)], 'no temporary file left');
});

test('worktrees: one per commit and repository, cleaned on reuse, made again when broken', (t) => {
  const { dir, commit } = repository(t);
  const other = repository(t, 'other');
  const first = commit({ '.gitignore': 'out/\n', 'a.txt': '1\n' });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-worktrees-'));
  t.after(() => removeTestDirectory(home));
  const wt = worktree(dir, first, home);
  assert.equal(wt, worktreePath(dir, first, home));
  assert.notEqual(worktreePath(other.dir, first, home), wt, 'another clone has worktrees of its own');
  fs.writeFileSync(path.join(wt, 'stray.txt'), 'x');
  fs.mkdirSync(path.join(wt, 'out'));
  fs.writeFileSync(path.join(wt, 'a.txt'), 'changed\n');
  assert.equal(worktree(dir, first, home), wt);
  assert.deepEqual(fs.readdirSync(wt).sort(), ['.git', '.gitignore', 'a.txt'], 'untracked and ignored files are gone');
  assert.equal(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8'), '1\n');
  fs.rmSync(path.join(wt, '.git'));
  assert.equal(worktree(dir, first, home), wt, 'a broken worktree is made again');
  assert.equal(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8'), '1\n');
});

test('a Linux run that cannot start is one row that could not compare; it never stops the Windows run', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-linux-'));
  t.after(() => removeTestDirectory(home));
  const rows = await startLinux({ root: home, home, candidate: 'a'.repeat(40), main: 'b'.repeat(40), suites: ['x'], logs: home,
    distribution: 'NoSuchDistribution-local-verify-test' });
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].platform, rows[0].verdict], ['linux', 'unknown']);
  assert.match(rows[0].detail, /NoSuchDistribution-local-verify-test is not installed/);
});

// ---- where the cache lives, and what a run says about the system drive (defect 2102f7e1) ----
test('the cache is on the data drive, not under the home directory on the system drive, and always a real path', (t) => {
  // no data directory on any drive yet (exists: none), so the new name
  const win = { platform: 'win32', systemDrive: 'C:', exists: () => false };
  assert.equal(dataRoot({}, { ...win, fixed: () => ['C:', 'D:'] }), path.win32.join('D:\\', 'whimwren-dev'));
  assert.equal(dataRoot({}, { ...win, fixed: () => ['C:', 'E:'] }), path.win32.join('E:\\', 'whimwren-dev'), 'the system drive is never the data drive');
  assert.equal(dataRoot({}, { ...win, fixed: () => ['C:'] }), null, 'no other drive: the home directory');
  assert.equal(dataRoot({ SystemDrive: 'D:' }, { platform: 'win32', fixed: () => ['D:', 'E:'], exists: () => false }), path.win32.join('E:\\', 'whimwren-dev'), 'another system drive letter');
  assert.equal(dataRoot({ WHIMWREN_DEV_ROOT: path.resolve('/dev-root') }, { ...win, fixed: () => ['D:'] }), path.resolve('/dev-root'), 'WHIMWREN_DEV_ROOT decides');
  assert.equal(dataRoot({}, { platform: 'linux', fixed: () => ['D:'] }), null, 'on Linux the distribution keeps its own home');
  assert.equal(dataRoot({}, { ...win, fixed: () => ['C:', 'F:', 'D:'] }), path.win32.join('D:\\', 'whimwren-dev'), 'drives in letter order');
  assert.equal(dataRoot({}, { ...win, fixed: () => [] }), null, 'drives that cannot be listed: the home directory');
  assert.equal(cacheHome({ WHIMWREN_DEV_ROOT: path.resolve('/dev-root') }, '/home/me', { exists: () => false }), path.resolve('/dev-root', 'cache', 'whimwren-local-verify'));
  assert.equal(cacheHome({ WHIMWREN_DEV_ROOT: path.resolve('/dev-root'), WHIMWREN_LOCAL_VERIFY_HOME: path.resolve('/own') }, '/home/me'), path.resolve('/own'), 'the cache variable is the more specific one');
  // a link in the way is resolved: Node resolves it in a script's own path, so a path through it would never match
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-link-')));
  t.after(() => removeTestDirectory(dir));
  const real = path.join(dir, 'real');
  fs.mkdirSync(real);
  fs.symlinkSync(real, path.join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(cacheHome({ WHIMWREN_LOCAL_VERIFY_HOME: path.join(dir, 'link', 'cache') }, '/h'), path.join(real, 'cache'), 'through a link, the directory does not exist yet');
  fs.mkdirSync(path.join(real, 'cache'));
  assert.equal(cacheHome({ WHIMWREN_LOCAL_VERIFY_HOME: path.join(dir, 'link', 'cache') }, '/h'), path.join(real, 'cache'), 'through a link, it exists');
  assert.equal(realpathLoose(path.join(dir, 'link', 'a', 'b')), path.join(real, 'a', 'b'));
});

// Whimwren 改名 B7: a machine that has not moved its data yet keeps using it under the names from before the rename.
test('before a machine moves them, the old variables, the old \\whimwren-dev and the old cache folder are still used', (t) => {
  const win = { platform: 'win32', systemDrive: 'C:' };
  const only = (...dirs) => (dir) => dirs.includes(dir);
  // variables: the new name wins, the old one alone still counts
  assert.equal(dataRoot({ WHIMWREN_DEV_ROOT: path.resolve('/old-root') }, { ...win, fixed: () => ['D:'] }), path.resolve('/old-root'), 'WHIMWREN_DEV_ROOT alone');
  assert.equal(dataRoot({ WHIMWREN_DEV_ROOT: path.resolve('/new-root'), WHIMWREN_DEV_ROOT: path.resolve('/old-root') }, { ...win, fixed: () => ['D:'] }), path.resolve('/new-root'), 'the new variable first');
  assert.equal(cacheHome({ WHIMWREN_LOCAL_VERIFY_HOME: path.resolve('/old-own') }, '/home/me'), path.resolve('/old-own'), 'WHIMWREN_LOCAL_VERIFY_HOME alone');
  assert.equal(cacheHome({ WHIMWREN_LOCAL_VERIFY_HOME: path.resolve('/new-own'), WHIMWREN_LOCAL_VERIFY_HOME: path.resolve('/old-own') }, '/home/me'), path.resolve('/new-own'), 'the new variable first');
  assert.equal(cacheHome({ WHIMWREN_DEV_ROOT: path.resolve('/old-root'), WHIMWREN_LOCAL_VERIFY_HOME: path.resolve('/new-own') }, '/home/me'), path.resolve('/new-own'), 'the cache variable is still the more specific one');
  // the data directory: an old \whimwren-dev is used only where no fixed drive has a \whimwren-dev
  assert.equal(dataRoot({}, { ...win, fixed: () => ['C:', 'D:'], exists: only('D:\\whimwren-dev') }), path.win32.join('D:\\', 'whimwren-dev'), 'not moved yet');
  assert.equal(dataRoot({}, { ...win, fixed: () => ['C:', 'D:'], exists: only('D:\\whimwren-dev', 'D:\\whimwren-dev') }), path.win32.join('D:\\', 'whimwren-dev'), 'both: the new one');
  assert.equal(dataRoot({}, { ...win, fixed: () => ['C:', 'D:', 'E:'], exists: only('D:\\whimwren-dev', 'E:\\whimwren-dev') }), path.win32.join('D:\\', 'whimwren-dev'), 'a new one on any drive retires the old one; the drive is chosen as before');
  assert.equal(dataRoot({}, { ...win, fixed: () => ['C:', 'D:', 'E:'], exists: only('E:\\whimwren-dev') }), path.win32.join('D:\\', 'whimwren-dev'), 'an old one the old code would not have used either');
  const guessed = ['C:', 'D:', 'E:'];
  guessed.guessed = true;
  assert.equal(dataRoot({}, { ...win, fixed: () => guessed, exists: only('E:\\whimwren-dev') }), path.win32.join('E:\\', 'whimwren-dev'), 'guessed drives: where the old one is');
  assert.equal(dataRoot({}, { ...win, fixed: () => guessed, exists: only('E:\\whimwren-dev', 'E:\\whimwren-dev') }), path.win32.join('E:\\', 'whimwren-dev'), 'guessed drives: the new one there');
  // the cache folder under the data root (or ~/.cache): whimwren-local-verify only with no whimwren-local-verify beside it
  const root = path.resolve('/dev-root'), cache = path.join(root, 'cache');
  const at = (...names) => ({ exists: only(...names.map((name) => path.join(cache, name))) });
  assert.equal(cacheHome({ WHIMWREN_DEV_ROOT: root }, '/home/me', at('whimwren-local-verify')), path.join(cache, 'whimwren-local-verify'), 'not renamed yet');
  assert.equal(cacheHome({ WHIMWREN_DEV_ROOT: root }, '/home/me', at('whimwren-local-verify', 'whimwren-local-verify')), path.join(cache, 'whimwren-local-verify'), 'both: the new one');
  assert.equal(cacheHome({ WHIMWREN_DEV_ROOT: root }, '/home/me', at()), path.join(cache, 'whimwren-local-verify'), 'neither: the new one');
  assert.equal(cacheHome({}, '/home/me', { platform: 'linux', exists: only(path.join('/home/me', '.cache', 'whimwren-local-verify')) }),
    path.resolve('/home/me', '.cache', 'whimwren-local-verify'), 'under the home directory too');
  // and on a real directory tree, through the default existence check
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-old-names-')));
  t.after(() => removeTestDirectory(dir));
  fs.mkdirSync(path.join(dir, 'cache', 'whimwren-local-verify'), { recursive: true });
  assert.equal(cacheHome({ WHIMWREN_DEV_ROOT: dir }, '/h'), path.join(dir, 'cache', 'whimwren-local-verify'));
  fs.mkdirSync(path.join(dir, 'cache', 'whimwren-local-verify'));
  assert.equal(cacheHome({ WHIMWREN_DEV_ROOT: dir }, '/h'), path.join(dir, 'cache', 'whimwren-local-verify'));
});

test('a run says when the system drive is below the CI watchdog resume level, or holds the cache', () => {
  const win = { platform: 'win32', env: { SystemDrive: 'C:' }, levels: { suspend: 50, resume: 60 } };
  const data = 'D:\\whimwren-dev\\cache';
  const [low] = systemDriveNotes(data, { ...win, free: () => 49.8 });
  assert.match(low, /^C:\\ has 49\.8 GB free, below 60 GB: .*alert below 50 GB and clears it at 60 GB/);
  assert.equal(systemDriveNotes(data, { ...win, free: () => 59.9 }).length, 1, 'between the two levels the watchdog\'s alert still stands');
  assert.deepEqual(systemDriveNotes(data, { ...win, free: () => 60 }), []);
  assert.deepEqual(systemDriveNotes(data, { platform: 'win32', env: { SystemDrive: 'C:' }, levels: { suspend: 50, resume: 0 }, free: () => 1 }), [], 'switched off');
  assert.deepEqual(systemDriveNotes(data, { platform: 'win32', env: { SystemDrive: 'C:' }, levels: null, free: () => 1 }), [], 'not a CI host: nothing is guarded');
  assert.match(systemDriveNotes(data, { platform: 'win32', env: { SystemDrive: 'C:' }, levels: { suspend: 50, resume: 60 }, free: () => 55 })[0], /below 60 GB/);
  assert.deepEqual(systemDriveNotes(data, { ...win, free: () => { throw new Error('no such drive'); } }), [], 'a drive that cannot be asked is not a warning');
  const [cache] = systemDriveNotes('C:\\Users\\me\\.cache\\whimwren-local-verify', { ...win, free: () => 200 });
  assert.match(cache, /the cache C:\\Users\\me\\\.cache\\whimwren-local-verify is on C:\\ .*WHIMWREN_DEV_ROOT \(or WHIMWREN_LOCAL_VERIFY_HOME\)/);
  assert.deepEqual(systemDriveNotes('/home/me/.cache', { platform: 'linux', env: {}, free: () => 1, levels: { suspend: 50, resume: 60 } }), []);
});

test('the system drive levels are the node governance standard\'s for a CI host; a machine that is no CI host has none', () => {
  const profiles = JSON.stringify({ hosts: [{ hostname: 'Desk-A', capacity_profile: 'big' }], capacity_profiles: { big: {} } });
  const standard = JSON.stringify({ disk: { red_gb: 10, recover_gb: 15 } });
  const read = (file) => (file.endsWith('node-profiles.json') ? profiles : file.endsWith('node-governance-standard.json') ? standard : (() => { throw new Error('ENOENT'); })());
  const at = (hostname, env = {}) => watchdogLevels({ hostname, env, readText: read, profilesFile: 'x/node-profiles.json', standardFile: 'y/node-governance-standard.json' });
  assert.deepEqual(at('desk-a'), { suspend: 10, resume: 15 }, 'host names compared in any case');
  assert.equal(at('Somebody-Else'), null, 'not a CI host');
  assert.deepEqual(at('Somebody-Else', { WHIMWREN_CI_RESUME_FREE_GB: '90' }), { suspend: null, resume: 90 }, 'the variable names a level for any machine');
  assert.deepEqual(at('Desk-A', { WHIMWREN_CI_RESUME_FREE_GB: '0' }).resume, 0);
  // Whimwren 改名 B4: the new name first; the old one alone still works (above).
  assert.deepEqual(at('Somebody-Else', { WHIMWREN_CI_RESUME_FREE_GB: '80' }), { suspend: null, resume: 80 }, 'the new name');
  assert.equal(at('Desk-A', { WHIMWREN_CI_RESUME_FREE_GB: '0', WHIMWREN_CI_RESUME_FREE_GB: '90' }).resume, 0, 'a non-empty new name wins');
  assert.equal(watchdogLevels({ hostname: 'x', env: {}, readText: () => { throw new Error('no profiles'); } }), null, 'outside a checkout');
  assert.deepEqual(watchdogLevels({ hostname: 'DESK-W-591', env: {} }), { suspend: 10, resume: 15 }, 'the real profile and standard');
});

test('fixed drives are asked of Windows once and read as drive letters', () => {
  const seen = [];
  const run = (file, args) => { seen.push([file, args.at(-1)]); return { status: 0, stdout: 'C:\r\nd:\r\n\r\n' }; };
  assert.deepEqual(fixedDrives({ run }), ['C:', 'D:']);
  assert.match(seen[0][1], /DriveType=3/, 'fixed drives only (not optical, removable or network ones)');
  assert.deepEqual([...fixedDrives({ run: () => ({ status: 1, stdout: '' }), exists: (drive) => drive === 'C:\\' || drive === 'E:\\' })], ['C:', 'E:'], 'not listable: the drives that exist, not a switch to the home directory');
  let tries = 0;
  assert.deepEqual(fixedDrives({ run: () => { tries += 1; return tries === 1 ? { status: 1, stdout: '' } : { status: 0, stdout: 'D:\r\n' }; } }), ['D:'], 'asked again once');
});

test('a command that runs Node tests and runs none is a failure, never a pass', (t) => {
  const counts = (passed, failed = 0) => ({ type: 'summary', counts: { passed, failed, tests: passed + failed + 2, skipped: 2 } });
  assert.equal(testsRun(report(counts(0))), 2, 'tests that are all skipped here were got to');
  assert.equal(testsRun(report({ type: 'summary', counts: { passed: 0, failed: 0, tests: 0, skipped: 0 } })), 0);
  assert.equal(testsRun(report(counts(3, 1))), 6, "the run's own count");
  assert.equal(testsRun(report(pass('a'), fail('b'), summary)), 2, 'a summary without counts: the events');
  assert.equal(testsRun(report()), 0);
  const none = command(0, report(counts(0)), { tests: 0 });
  const result = compareCommand(none, null, { selector: selection });
  assert.equal(result.verdict, 'new');
  assert.match(result.detail, /ran no tests/);
  assert.equal(compareCommand(command(0, report(counts(5)), { tests: 5 }), null, { selector: selection }).verdict, 'pass');
  assert.equal(compareCommand(command(0, null, { tests: null }), null, { selector: selection }).verdict, 'pass', 'a command without a test report (lint, build) passes on its exit status');
  assert.equal(compareSuite([command(0), none], null, { selector: selection }).verdict, 'new');
  // a known-failure command that exits 0 without any report: told apart from a run that did not finish
  const silentKnown = compareCommand(command(0, report(), { tests: 0, known: 'k' }), null, { selector: selection, known: [] });
  assert.equal(silentKnown.verdict, 'new');
  assert.match(silentKnown.detail, /ran no tests/);
  assert.match(compareCommand(command(1, report(), { tests: 0, known: 'k' }), command(1, report(), { known: 'k' }), { selector: selection, known: [] }).detail ?? '', /^(?!ran no tests)/, 'a crash is not reported as a silent run');
  // as started: exit 0 and no report, whether or not the command has known failures
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-none-'));
  t.after(() => removeTestDirectory(root));
  // the test files the commands list are in the checkout: a listed file it lacks is refused before any command (task f44b11aa)
  for (const file of ['a.test.mjs', 'b.test.mjs']) fs.writeFileSync(path.join(root, file), '');
  const selector = { ...selection, reporterUrl: 'file:///r.mjs', SUITE_COMMANDS: { s: [
    { cwd: '.', argv: ['node', '--test', 'a.test.mjs'] },
    { cwd: '.', known: 's', argv: ['node', 'run.mjs', '--test', 'b.test.mjs'] },
    { cwd: '.', argv: ['npm', 'run', 'lint'] },
  ] } };
  const results = runCommands(selector, 's', root, 'm'.repeat(40), path.join(root, 'log.txt'), { spawn: () => ({ status: 0 }), kill: () => {} });
  assert.deepEqual(results.map((entry) => entry.tests), [0, 0, null]);
  assert.equal(compareSuite(results, null, { selector: selection, knownLists: { s: [] } }).verdict, 'new');
  // and with a report that ran tests
  const ran = runCommands(selector, 's', root, 'm'.repeat(40), path.join(root, 'log2.txt'), {
    spawn: (file, args) => {
      const destination = args.find((arg) => arg.startsWith('--test-reporter-destination=') && arg.endsWith('.jsonl'));
      if (destination) fs.writeFileSync(destination.split('=')[1], `${JSON.stringify(pass('t'))}\n${JSON.stringify(counts(1))}\n`);
      return { status: 0 };
    },
    kill: () => {} });
  assert.deepEqual(ran.map((entry) => entry.tests), [3, 3, null]);
  assert.equal(compareSuite(ran, null, { selector: selection, knownLists: { s: [] } }).verdict, 'pass');
});

// The files `git diff --name-only 9100ee93cdfc16ce86fad7a4f28a644629b0b25f f95ec14a7ea7fdb14dcb574551baa1b97d2671e9`
// lists (#1015). The change touched the resident engine and the offline drill's
// inputs; a hand-picked suite list left out offline-drill and CI failed there (task 70e5f450).
const PR_1015_FILES = [
  'apps/whimwren-cloud/worker/generated/components.ts',
  'config/whimwren-components.json',
  'scripts/ci/whimwren-independent-publication-port.mjs',
  'scripts/ci/local-verify-concurrency.test.mjs',
  'scripts/ci/local-verify.mjs',
  'scripts/ci/local-verify.test.mjs',
  'work/independent-ci-resident-v1/DESIGN.md',
  'work/independent-ci-resident-v1/linux/bin/whimwren-ci-resident-linux',
  'work/independent-ci-resident-v1/src/classify.mjs',
  'work/independent-ci-resident-v1/src/engine-windows.mjs',
  'work/independent-ci-resident-v1/src/executor.mjs',
  'work/independent-ci-resident-v1/src/mailbox.mjs',
  'work/independent-ci-resident-v1/test/execution-retry.test.mjs',
  'work/independent-ci-resident-v1/test/scanner-abandon.test.mjs',
  'work/independent-ci-resident-v1/test/test_linux_tool.py',
];
const forCheck = (picked, check) => picked.selections.find((entry) => entry.check === check);

test('--affected selects exactly what the ci-suites job selects, from the selection it imports', () => {
  // The literal list below is the regression lock: it is what the real run
  // selected for #1015 (plus ci-deps-entry, added since), so a change to the selection that alters it is to be looked at.
  const picked = selectAffected(selection, PR_1015_FILES);
  assert.deepEqual(forCheck(picked, 'ci-suites').suites, selection.selectSuites('ci-suites', PR_1015_FILES).suites, 'the same call the workflow makes');
  assert.deepEqual(forCheck(picked, 'ci-suites').suites,
    ['resident-node', 'resident-python', 'reinstall-python', 'offline-drill', 'source-v2-node', 'source-v2-python', 'fleet-contract', 'fleet-publish-chain', 'components', 'admission-self-tests', 'pinned-registries', 'mechanical-outputs', 'ci-deps-entry', 'selection']);
  assert.equal(forCheck(picked, 'ci-suites').reason, 'selected by changed paths');
  assert.deepEqual(picked.selections.map((entry) => entry.check), ['ci-suites', 'whimwren-cloud-tests', 'migration-verify']);
  assert.deepEqual(forCheck(picked, 'whimwren-cloud-tests').suites, ['whimwren-cloud']);
  const dbInputs = ['scripts/ci/whimwren-independent-publication-port.mjs', 'work/independent-ci-resident-v1/src/executor.mjs'];
  for (const file of dbInputs) {
    assert.ok(PR_1015_FILES.includes(file));
    assert.deepEqual(forCheck(selectAffected(selection, [file]), 'migration-verify').suites, ['production-schema'], file);
  }
  assert.deepEqual(forCheck(picked, 'migration-verify').suites, selection.selectSuites('migration-verify', PR_1015_FILES).suites);
  assert.deepEqual(picked.suites, [...forCheck(picked, 'ci-suites').suites, 'whimwren-cloud', 'production-schema']);
  // the line CI logs for the check, then why each suite is in
  assert.equal(picked.lines[0],
    'ci-suites: selected by changed paths; suites: resident-node, resident-python, reinstall-python, offline-drill, source-v2-node, source-v2-python, fleet-contract, fleet-publish-chain, components, admission-self-tests, pinned-registries, mechanical-outputs, ci-deps-entry, selection');
  // the first file of each top-level directory leads, so the resident's own files show too
  assert.ok(picked.lines.some((line) => /^ {2}offline-drill: scripts\/ci\/\S+, work\/independent-ci-resident-v1\/\S+, scripts\/ci\/\S+, \.\.\. \(10 more\)$/.test(line)), picked.lines.join('\n'));
  assert.ok(picked.lines.includes('  components: config/whimwren-components.json'));
  for (const id of Object.keys(selection.SUITES['ci-suites'])) {
    assert.equal(picked.lines.some((line) => line.startsWith(`  ${id}: `)), forCheck(picked, 'ci-suites').suites.includes(id), `${id} is explained exactly when it is selected`);
  }
});

test('--affected: a change only to the application selects no ci-suites suite, and the selection decides what else', () => {
  const files = ['apps/whimwren-cloud/src/lib/example.ts'];
  const picked = selectAffected(selection, files);
  assert.deepEqual(forCheck(picked, 'ci-suites').suites, selection.selectSuites('ci-suites', files).suites);
  assert.deepEqual(forCheck(picked, 'ci-suites').suites, []);
  assert.deepEqual(picked.suites, ['whimwren-cloud']);
  assert.equal(picked.lines[0], 'ci-suites: no file this check covers changed; suites: none');
  // the schema files add the schema check (package.json is also locked by the reconcile registry)
  assert.deepEqual(selectAffected(selection, ['apps/whimwren-cloud/package.json']).suites, ['pinned-registries', 'mechanical-outputs', 'whimwren-cloud', 'production-schema']);
  // a change to the selection itself selects every suite of every check, files unknown too, with no per-file reasons for the unknown
  assert.equal(selectAffected(selection, ['scripts/ci/ci-required-selection.mjs']).selections[0].suites.length, Object.keys(selection.SUITES['ci-suites']).length);
  const unknown = selectAffected(selection, null);
  assert.equal(unknown.selections[0].reason, 'changed files unknown: every suite runs');
  assert.equal(unknown.suites.length, Object.values(selection.SUITES).flatMap((suites) => Object.keys(suites)).length);
  assert.ok(unknown.lines.every((line) => !line.startsWith('  ')));
});

test('--affected lists at most three files per suite, the first of each top-level directory leading, and counts the rest', () => {
  // a selection that picks the suite s for every file, whatever the real one is
  const selector = { SUITES: { c: {} }, selectSuites: () => ({ suites: ['s'], reason: 'r' }) };
  const lines = (files) => selectAffected(selector, files).lines.slice(1);
  assert.deepEqual(lines(['x/a', 'x/b', 'y/c']), ['  s: x/a, y/c, x/b'], 'three or fewer: no count');
  assert.deepEqual(lines(['x/a', 'x/b', 'x/c', 'x/d']), ['  s: x/a, x/b, x/c, ... (1 more)']);
  assert.deepEqual(lines(['ROOT', 'x/a', 'x/b', 'y/c']), ['  s: ROOT, x/a, y/c, ... (1 more)'],
    'a file in the root is its own group; a second file of a directory comes after the others');
});

test('--affected asks the selection it is given and holds no list of its own', () => {
  const asked = [];
  const selector = { SUITES: { 'ci-suites': {}, 'whimwren-cloud-tests': {}, 'migration-verify': {}, 'later-check': {} }, selectSuites: (check, files) => {
    asked.push([check, files]);
    return { suites: check === 'ci-suites' && files?.[0] === 'a' ? ['x'] : [], reason: 'because' };
  } };
  const picked = selectAffected(selector, ['a', 'b']);
  assert.deepEqual(picked.suites, ['x']);
  assert.deepEqual(picked.lines, ['ci-suites: because; suites: x', '  x: a', 'whimwren-cloud-tests: because; suites: none', 'migration-verify: because; suites: none', 'later-check: because; suites: none']);
  assert.deepEqual(asked[0], ['ci-suites', ['a', 'b']]);
});

test('--affected: the branch against main, as the pull request lists it, picks the suites that go to both sides', (t) => {
  const { dir, git, commit } = repository(t);
  fs.mkdirSync(path.join(dir, 'apps/whimwren-cloud/src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'work/independent-ci-resident-v1/drill'), { recursive: true });
  commit({ 'README.md': 'x', 'apps/whimwren-cloud/src/moved.ts': 'moved' });
  git('switch', '-q', '-c', 'branch');
  commit({ 'apps/whimwren-cloud/src/a.ts': 'a' });
  const application = git('rev-parse', 'HEAD');
  commit({ 'work/independent-ci-resident-v1/drill/offline-drill.mjs': 'd' });
  const drill = git('rev-parse', 'HEAD');
  git('mv', 'apps/whimwren-cloud/src/moved.ts', 'work/independent-ci-resident-v1/drill/moved.ts');
  git('commit', '-q', '-m', 'move');
  const moved = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  commit({ VERSION: 'main moved' });
  const main = git('rev-parse', 'HEAD');
  const chosen = (head) => chooseSuites(dir, head, main, selection);
  assert.deepEqual(chosen(application).suites, ['whimwren-cloud'], "main's own commits are not the branch's");
  assert.deepEqual(chosen(application).files, ['apps/whimwren-cloud/src/a.ts']);
  // The fleet delivery migration test also depends on the resident tree.
  assert.deepEqual(chosen(drill).suites, ['resident-node', 'resident-python', 'reinstall-python', 'offline-drill',
    'source-v2-node', 'source-v2-python', 'fleet-contract', 'fleet-publish-chain', 'admission-self-tests', 'whimwren-cloud', 'production-schema']);
  // a rename counts under both names, as the pull request lists it
  assert.deepEqual(chosen(moved).files.filter((file) => file.endsWith('moved.ts')),
    ['apps/whimwren-cloud/src/moved.ts', 'work/independent-ci-resident-v1/drill/moved.ts']);
  // linuxScript turns each chosen suite into a --suite of the Linux run's command line
  const candidate = 'a'.repeat(40);
  const script = linuxScript({ bundle: null, refs: '/r', tool: '/t', run: 'r', candidate, main, suites: chosen(drill).suites });
  assert.ok(script.endsWith(chosen(drill).suites.map((id) => ` --suite '${id}'`).join('')));
});

// 09841669 PR-A: the npm cache is ci-deps.mjs's (one source: the runner account's ~/.npm or WHIMWREN_CI_NPM_CACHE), not a
// second one of local-verify's own. A fresh worktree of a lockfile the dependency store already holds packages for
// (the fleet-previous replay, whose tree is another commit with the same lockfile) installs offline from it: nothing
// is prepared, i.e. no network and no second cache to fill.
test('the dependency store of ci-deps.mjs serves the install of local-verify: offline from it, never prepared', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'local-verify-deps-library-'));
  t.after(() => removeTestDirectory(base));
  const library = path.join(base, 'library');
  const home = path.join(base, 'home');
  const dir = path.join(base, 'tree');
  const app = path.join(dir, 'apps', 'whimwren-cloud');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'a', dependencies: { b: '1.0.0' } }));
  fs.writeFileSync(path.join(app, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/b': { version: '1.0.0' } } }));
  const calls = [];
  const npm = (args, cwd) => {
    const cache = args[args.indexOf('--cache') + 1];
    calls.push(`${args[0]} ${cache === library ? 'library' : 'other cache'}${args.includes('--offline') ? ' offline' : ' networked'}`);
    // the library holds the lockfile's packages; any other cache holds none
    // (a networked fill into another cache succeeds at once, so the red run ends in a refusal, not in prepare's rounds)
    if (cache !== library) return args.includes('--offline') ? { status: 1, output: 'npm error code ENOTCACHED' } : { status: 0, output: '' };
    fs.mkdirSync(path.join(cwd, 'node_modules', 'b'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'node_modules', 'b', 'package.json'), '{}');
    return { status: 0, output: '' };
  };
  const said = [];
  let failure;
  try {
    ensureAppDependencies(dir, home, { rebuild: false, npm, log: (line) => said.push(line), env: { WHIMWREN_CI_NPM_CACHE: library } });
  } catch (error) { failure = error; }
  assert.deepEqual(calls, ['ci library offline'], `one offline install from the library; said: ${said.join(' | ')}; failed: ${failure?.message}`);
  assert.doesNotMatch(said.join(' | '), /preparing/);
  assert.equal(failure, undefined);
});
