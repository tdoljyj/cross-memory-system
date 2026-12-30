import assert from 'node:assert/strict';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { copyFileSync, cpSync, existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, utimesSync, watch, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CLOCK_SCAN_COMMAND, FILE_LIMIT, GH_PLACEHOLDER, REPORTER_PATH, SELECT_ALL, SELECTOR_IMPORTS, SUITES, SUITE_COMMANDS, changedFiles, expandArgv, globToRegExp, knownFailureVerdict, knownEntriesFromReport, listPullRequestFiles, outputLines, readReport, resolveCommand, executeSuite, selectSuites, PLATFORMS, SUITE_PLATFORMS, hostPlatform, runSelected, suitePlatforms } from './ci-required-selection.mjs';
import * as selection from './ci-required-selection.mjs';
import { failureFingerprint, normalizeFailure } from './ci-test-failures-reporter.mjs';
import { until } from './test-clock-guard.mjs';
import { REQUIRED_RUNS_ON } from './allocation.mjs';
import { ROOT, TARGET_ACCEPTANCE, TARGET_EXPANSIONS, TARGET_FLEET, TARGET_PUBLISH_FIXTURE, TARGET_RETRIGGER, TARGET_RESIDENT, asQuarantine, candidateSelector, childEnv, copyToolchain, fixtureBase, fixtureGit, fixtureWrite, log, packedCommand, pidAlive, targetShard, waitForSlotFixture, withListedFiles } from './ci-required-selection-fixtures.mjs';
import { setTimeout as realDelay } from 'node:timers/promises';
import { canonicalCloudPath, cloudAppPath, cloudPathIn } from './cloud-app.mjs'; // Whimwren 改名 B5-T1 过渡
import { deleteInTest, removeTestDirectory } from './test-temp-cleanup.mjs';
import { captureOutput } from './test-output-capture.mjs';
// 仓库里的文件按检出实际的应用目录读：apps/clued-cloud/** 与 apps/whimwren-cloud/** 哪个在读哪个（其余路径原样）。
const inRoot = (...parts) => path.join(ROOT, cloudPathIn(ROOT, path.posix.join(...parts.map((part) => String(part).split(path.sep).join('/')))));

// Rework 09841669 point 2 (留债): the real timer and the slot fixture live in this listed test file again, so the clock
// guard sees every wait. delay/slotFixture moved back from ci-required-selection-fixtures.mjs and the slot cases from
// the three split test files; the split files hold no clock of their own.
const delay = (...args) => realDelay(...args);

async function fillSuiteSlots(start) {
  const first = start('first');
  const second = start('second');
  await waitForSlotFixture(first, first.ready);
  await waitForSlotFixture(second, second.ready);
  return [first, second];
}

async function waitForQueuedSuite(run, holders) {
  await waitForSlotFixture(run, () => run.ready() || /queue position 1/.test(run.output()));
  assert.equal(run.ready(), false, 'a third local invocation must wait before starting its suite');
  for (const holder of holders) assert.match(run.output(), new RegExp(`retrigger-counter \\(PID ${holder.child.pid}\\)`));
}

// 661670e1: a host whose headroom never reaches the need (a resident non-CI process) must not keep the entry queued for
// good. In-process with a fake capacity and a mocked identity probe, as targeted-remote.test.mjs does for onBlocked.
function slotWaitFixture(t) {
  const GIB = 1024 ** 3;
  const directory = mkdtempSync(path.join(os.tmpdir(), 'whimwren-slot-wait-'));
  const probe = childProcess.execFileSync;
  t.mock.method(childProcess, 'execFileSync', (file, args, options) => {
    if (file === 'powershell.exe' && args.includes('-Command') && args.at(-1).includes(`foreach ($id in ${process.pid})`)) {
      return `${process.pid} 123456789`;
    }
    return probe(file, args, options);
  });
  syncBuiltinESMExports();
  const errors = [];
  const lines = [];
  t.mock.method(console, 'error', (line) => errors.push(String(line)));
  t.mock.method(console, 'log', (line) => lines.push(String(line)));
  // The resident use keeps the headroom (keepMem already deducted) at 1 GiB, below the 3 GiB need.
  const capacity = { suspend: 0, needsFor: () => ({ physical: 3 * GIB, commit: 3 * GIB, cpu: 1 }),
    usage: async () => new Map(), sample: async () => ({ physical: 1 * GIB, commit: 20 * GIB, cpu: 8 }) };
  const stop = new AbortController();
  let run;
  t.after(async () => {
    stop.abort();
    await run;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await removeTestDirectory(directory);
  });
  const state = { started: false };
  return { errors, lines, state, directory, start: async (options) => {
    const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
    run = withLocalSuiteSlot('fleet-contract', { root: ROOT, env: {}, timeoutExit: 124,
      beforeStart: () => { state.started = true; }, work: { files: null } },
      { capacity, directory, probeMs: 50, signal: stop.signal, ...options });
    return Promise.race([run, delay(15_000).then(() => 'still queued')]);
  } };
}

// Launch the real CLI in separate processes and use a different checkout for
// each suite. Inject the queue location and short timing budgets.
function slotFixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'whimwren-suite-slots-test-'));
  const children = [];
  const changes = new EventEmitter();
  const selector = inRoot('scripts/ci/ci-required-selection.mjs');
  const slotModule = pathToFileURL(inRoot('scripts/ci/local-suite-slots.mjs')).href;
  const plannerModule = pathToFileURL(inRoot('scripts/ci/check-tests-covered.mjs')).href;
  const loader = path.join(dir, 'loader.mjs');
  writeFileSync(loader, `import { registerHooks } from 'node:module';
    import { existsSync } from 'node:fs';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    if (process.env.SLOT_FIXTURE_PROBE_ERROR || process.env.SLOT_FIXTURE_JOB_DENIED) {
      const original = childProcess.execFileSync;
      let calls = 0;
      childProcess.execFileSync = (file, args, options) => {
        if (args.includes('-Probe') && process.env.SLOT_FIXTURE_JOB_DENIED && existsSync(process.env.SLOT_FIXTURE_JOB_DENIED)) {
          return JSON.parse(options.env.WHIMWREN_LOCAL_SUITE_JOB_PROBE).map((name) => name + ' unknown-5').join('\\n');
        }
        if (file === 'powershell.exe' && args.includes('-Command') && ++calls > Number(process.env.SLOT_FIXTURE_PROBE_AFTER)
          && calls <= Number(process.env.SLOT_FIXTURE_PROBE_AFTER) + Number(process.env.SLOT_FIXTURE_PROBE_ERROR)) {
          throw Object.assign(new Error('synthetic identity probe timeout'), { code: 'ETIMEDOUT' });
        }
        return original(file, args, options);
      };
      syncBuiltinESMExports();
    }
    if (process.env.SLOT_FIXTURE_EVENT) {
      globalThis.fetch = async () => ({
        ok: true, json: async () => [{ filename: 'fixture/wrangler.jsonc' }],
      });
    }
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === './check-tests-covered.mjs' && process.env.SLOT_FIXTURE_PLAN_PLATFORM) {
        // The plan is made for this platform whatever the host is: which suites a platform runs locally is the planner's own
        // table, not what these fixtures check (7938efeb PR-2).
        const planner = JSON.stringify(${JSON.stringify(plannerModule)});
        const source = 'export * from ' + planner + '; import { planTargetedFiles as plan } from ' + planner +
          '; export const planTargetedFiles = (root, suite, named, options) => plan(root, suite, named, { ...options, platform: ' + JSON.stringify(process.env.SLOT_FIXTURE_PLAN_PLATFORM) + ' });';
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      }
      if (specifier !== './local-suite-slots.mjs') return next(specifier, context);
      const source = \`import { existsSync, watch } from 'node:fs';
        import { withLocalSuiteSlot as acquire, LOCAL_INTERRUPTED_EXIT as interruptedExit } from \${JSON.stringify(${JSON.stringify(slotModule)})};
        export const LOCAL_INTERRUPTED_EXIT = interruptedExit;
        const shortFile = \${JSON.stringify(process.env.SLOT_FIXTURE_QUEUE + '/memory-short')};
        const stop = new AbortController();
        const watchCancel = watch(process.env.SLOT_FIXTURE_QUEUE, { persistent: false }, () => {
          if (!existsSync(process.env.SLOT_FIXTURE_CANCEL)) return;
          if (process.env.SLOT_FIXTURE_CONSOLE_CANCEL === '1') process.emit('SIGINT');
          else stop.abort();
        });
        export const withLocalSuiteSlot = (id, run) => acquire(id, run, {
          directory: \${JSON.stringify(process.env.SLOT_FIXTURE_QUEUE)}, waitMs: Number(process.env.SLOT_FIXTURE_WAIT),
          holdMs: Number(process.env.SLOT_FIXTURE_HOLD), probeMs: 200, signal: stop.signal,
          capacity: {
            needsFor: () => ({ physical: 1, commit: 1, cpu: 1 }),
            sample: () => existsSync(shortFile) ? { physical: 0, commit: 0, cpu: 10 } : JSON.parse(process.env.SLOT_FIXTURE_ROOM),
          },
        }).finally(() => watchCancel.close());\`;
      return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    }});
  `);
  const queue = path.join(dir, 'shared-queue');
  mkdirSync(queue);
  t.after(async () => {
    rmSync(path.join(queue, 'memory-short'), { force: true });
    for (const child of children) {
      child.release();
      if (!child.closed) child.cancel();
    }
    await Promise.all(children.map(({ done }) => done));
    for (const { descendant } of children) {
      const deadline = performance.now() + 5_000;
      while (pidAlive(descendant()) && performance.now() < deadline) await delay(20);
    }
    await removeTestDirectory(dir);
  });
  function start(name, {
    waitMs = 25_000, holdMs = 35_000, ci, tree = false, probeErrors = 0, probeAfter = 0, suite = 'retrigger-counter', mode = '--run', body = null, named = null, extraFiles = {},
    extraEnv = {}, startupDelayMs = 0, prepare, onlyNamed = false, runtimeReader, room = 2, resources = {}, denyJobProbe = false, consoleCancel = false, fail = false,
  } = {}) {
    const root = path.join(dir, name);
    const scripts = path.join(root, 'scripts', 'ci');
    mkdirSync(scripts, { recursive: true });
    // A checkout with scripts/ci has its selector (requiredCommands); this one adds no command to any suite.
    writeFileSync(path.join(scripts, 'ci-required-selection.mjs'), 'export const SUITE_COMMANDS = {};\n');
    writeFileSync(path.join(root, 'descendant.mjs'), `
      import { existsSync, renameSync, writeFileSync } from 'node:fs';
      writeFileSync('descendant.pid.tmp', String(process.pid));
      renameSync('descendant.pid.tmp', 'descendant.pid');
      const poll = setInterval(() => { if (existsSync('release')) clearInterval(poll); }, 20);
      setTimeout(() => clearInterval(poll), 35_000).unref();
    `);
    const probe = `
      import { spawnSync } from 'node:child_process';
      import { existsSync, writeFileSync } from 'node:fs';
      import { setTimeout as delay } from 'node:timers/promises';
      if (${startupDelayMs}) await delay(${startupDelayMs});
      if (${tree}) {
        const launched = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c',
          'import subprocess, sys; subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)',
          process.execPath, 'descendant.mjs']);
        if (launched.error || launched.status !== 0) throw new Error('cannot launch fixture descendant');
      }
      writeFileSync('ready', '');
      // fail: the released probe ends red, so the exit code shows the test result.
      const poll = setInterval(() => { if (existsSync('release')) { clearInterval(poll); if (${fail}) process.exitCode = 1; } }, 20);
      setTimeout(() => { clearInterval(poll); process.exitCode = 1; }, 35_000).unref();
    `;
    writeFileSync(path.join(scripts, 'retrigger-counter.test.mjs'), body ?? probe);
    // The probe waits for real events on real timers: on the checkout's debt list, which the guard the entry preloads reads
    // (Task 11092b8b).
    mkdirSync(path.join(root, 'config'), { recursive: true });
    writeFileSync(path.join(root, 'config', 'test-clock-debt.txt'), 'scripts/ci/retrigger-counter.test.mjs\n');
    const tool = selector;
    let target = suite;
    writeFileSync(path.join(scripts, 'check-pinned-registries.mjs'), 'process.exitCode = 75;\n');
    const env = { ...process.env, SLOT_FIXTURE_QUEUE: queue, SLOT_FIXTURE_WAIT: String(waitMs),
      SLOT_FIXTURE_HOLD: String(holdMs), SLOT_FIXTURE_ROOM: JSON.stringify({ physical: room, commit: 10, cpu: 10, ...resources }),
      SLOT_FIXTURE_CANCEL: path.join(queue, name + '-cancel'),
      SLOT_FIXTURE_CONSOLE_CANCEL: consoleCancel ? '1' : '',
      SLOT_FIXTURE_PROBE_ERROR: String(probeErrors || ''), SLOT_FIXTURE_PROBE_AFTER: String(probeAfter) };
    if (denyJobProbe) env.SLOT_FIXTURE_JOB_DENIED = path.join(queue, 'job-probe-denied');
    // A CI job always has a base commit (ciBaseRefusal); none of these commands compares with it.
    env.CI_BASE_SHA ||= 'f'.repeat(40);
    delete env.CI;
    delete env.GITHUB_ACTIONS;
    delete env.NODE_TEST_CONTEXT;
    if (ci) env[ci] = 'true';
    Object.assign(env, extraEnv);
    if (mode === '--run-selected') {
      writeFileSync(path.join(scripts, 'check-cron-budget.test.mjs'), probe);
      writeFileSync(path.join(root, 'config', 'test-clock-debt.txt'),
        'scripts/ci/check-cron-budget.test.mjs\nscripts/ci/retrigger-counter.test.mjs\n');
      writeFileSync(path.join(scripts, 'check-cron-budget.mjs'), '');
      target = 'ci-suites';
      const event = path.join(root, 'event.json');
      writeFileSync(event, '{"pull_request":{"number":1}}');
      Object.assign(env, { SLOT_FIXTURE_EVENT: '1', GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: event, GITHUB_REPOSITORY: 'fixture/repo', GITHUB_TOKEN: 'fixture' });
    }
    // Default --run-files needs the other suites' expansion inputs to build its graph.
    const fixtureFiles = mode === '--run-files' && !onlyNamed ? { ...TARGET_EXPANSIONS, ...extraFiles } : extraFiles;
    for (const [file, text] of Object.entries(fixtureFiles)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
    if (prepare) prepare(root);
    else if (mode === '--run-files') fixtureBase(root);
    const files = typeof named === 'function' ? named(root) : named;
    const namedFiles = mode === '--run-files' ? (files ?? ['scripts/ci/retrigger-counter.test.mjs']) : [];
    const notify = () => changes.emit('change');
    const watcher = watch(root, { persistent: false }, notify);
    const child = spawn(process.execPath, ['--import', pathToFileURL(loader).href, tool,
      mode, target, ...namedFiles, '--root', root, ...(onlyNamed ? ['--only-named'] : []),
      ...(runtimeReader ? ['--runtime-reader', path.resolve(root, runtimeReader)] : [])], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const appendOutput = (data) => {
      output += data;
      notify();
    };
    child.stdout.on('data', appendOutput);
    child.stderr.on('data', appendOutput);
    const done = once(child, 'close');
    const run = { child, done, root, changes, closed: false, watchError: null,
      output: () => output, ready: () => existsSync(path.join(root, 'ready')),
      descendant: () => existsSync(path.join(root, 'descendant.pid')) ? Number(readFileSync(path.join(root, 'descendant.pid'))) : 0,
      release: () => writeFileSync(path.join(root, 'release'), ''), cancel: () => writeFileSync(env.SLOT_FIXTURE_CANCEL, '') };
    watcher.on('error', (error) => {
      run.watchError = error;
      notify();
    });
    child.once('close', () => {
      run.closed = true;
      watcher.close();
      notify();
    });
    children.push(run);
    return run;
  }
  // Below the resume line for every suite until switched back.
  start.memoryShort = (short) => {
    const file = path.join(queue, 'memory-short');
    if (short) writeFileSync(file, '');
    else rmSync(file, { force: true });
  };
  start.tickets = () => readdirSync(queue).filter((name) => name.startsWith('whimwren-local-suite-v1-'));
  start.legacyTicket = () => {
    const name = `whimwren-local-suite-v1-${process.pid}-1-00000000-0000-0000-0000-000000000001`;
    const dir = path.join(queue, name);
    mkdirSync(dir);
    for (const marker of ['ticket-1-legacy', 'holding', 'granted']) writeFileSync(path.join(dir, marker), '');
    const deny = path.join(queue, 'job-probe-denied');
    writeFileSync(deny, '');
    return { name, allowProbe: () => rmSync(deny) };
  };
  return start;
}

// Task db810e43: a suite's whole output goes to the log file the entry names ("local suite <id>: full log <path>"); the
// terminal only gets the failing lines. A test that needs the suite's raw output reads the files the entry named.
function suiteOutput(run) {
  return [...run.output().matchAll(/^local suite .*: full log (.+)$/gm)]
    .map((match) => readFileSync(match[1], 'utf8')).join('\n');
}

// The cases below moved back from the split test files (rework 09841669 point 2, 留债): they use slotFixture or the
// wall-clock delay, so the clock guard must see them in this listed file.

const TARGET_CRON = 'scripts/ci/check-cron-budget.test.mjs';

const TARGET_SELECTOR = 'scripts/ci/ci-required-selection.mjs';

test('定向跨套件：两跳、环和多条路径只执行每个入口一次，第二组的失败保留', async (t) => {
  const marksDir = mkdtempSync(path.join(os.tmpdir(), 'whimwren-reverse-deps-cross-'));
  t.after(() => removeTestDirectory(marksDir));
  const marks = path.join(marksDir, 'ran');
  const mark = (label) => "import { appendFileSync } from 'node:fs'; appendFileSync(" + JSON.stringify(marks) + ", '" + label + "\\n');\n";
  const run = slotFixture(t)('two-groups', { mode: '--run-files', suite: 'cron-budget', named: [TARGET_CRON],
    extraFiles: {
      ...TARGET_EXPANSIONS,
      [TARGET_CRON]: "import '../../fixtures/outer.mjs';\n" + mark('cron'),
      [TARGET_RETRIGGER]: "import('../../fixtures/outer.mjs'); import '../../fixtures/second.mjs';\n" + mark('retrigger') + "throw Error('SECOND_SUITE_FAILURE');",
      'fixtures/outer.mjs': "import './inner.mjs';\n",
      'fixtures/inner.mjs': "export * from './root.mjs'; import './outer.mjs';\n",
      'fixtures/second.mjs': "import './root.mjs';\n",
      'fixtures/root.mjs': 'export const before = true;\n',
    },
    prepare(root) {
      fixtureBase(root);
      fixtureWrite(root, 'fixtures/root.mjs', 'export const before = false;\n');
    } });
  assert.deepEqual(await run.done, [1, null], run.output());
  assert.deepEqual(readFileSync(marks, 'utf8').trim().split('\n'), ['cron', 'retrigger']);
  assert.match(run.output(), /cron-budget.*退出 0[\s\S]+retrigger-counter.*退出 1/);
  assert.match(run.output(), /fixtures\/root\.mjs -> fixtures\/second\.mjs -> scripts\/ci\/retrigger-counter\.test\.mjs/);
  assert.match(suiteOutput(run), /SECOND_SUITE_FAILURE/);
});

test('定向缺边：候选独有套件的 npm run 命令实际执行', { skip: process.platform !== 'win32' }, async (t) => {
  const run = slotFixture(t)('candidate-npm', { mode: '--run-files', body: '', extraFiles: {
    ...TARGET_EXPANSIONS,
    [TARGET_SELECTOR]: "export const SUITES = { 'ci-suites': { 'fixture-candidate-npm': ['fixtures/**'] } };\n" +
      "export const SUITE_COMMANDS = { 'fixture-candidate-npm': [{ cwd: '.', argv: ['npm', 'run', 'verify-fixture'] }] };",
    '.npmrc': 'cache=${TEMP}/npm-cache\n',
    'package.json': JSON.stringify({ scripts: { 'verify-fixture': 'node verify-fixture.cjs' } }),
    'verify-fixture.cjs': "if (require('./fixtures/unknown.json').updated) console.log('CANDIDATE_NPM_EXECUTED');\n",
    'fixtures/unknown.json': '{}',
  }, prepare(root) {
    fixtureBase(root);
    fixtureWrite(root, 'fixtures/unknown.json', '{"updated":true}');
  } });
  assert.deepEqual(await run.done, [0, null], run.output());
  assert.match(suiteOutput(run), /^CANDIDATE_NPM_EXECUTED$/m);
});

test('run-files 9: the named test file decides the exit code in a real run', async (t) => {
  const start = slotFixture(t);
  const red = start('red', { mode: '--run-files', body: 'throw new Error("fails before the fix");\n' });
  assert.deepEqual(await red.done, [1, null]);
  assert.match(suiteOutput(red), /scripts\/ci\/retrigger-counter\.test\.mjs/);
  assert.match(red.output(), /不是套件结论/);
  const green = start('green', { mode: '--run-files', body: 'process.exitCode = 0;\n' });
  assert.deepEqual(await green.done, [0, null]);
  assert.match(green.output(), /不是套件结论/);
});

// The base is the commit read when the run starts (CI_BASE_SHA: plan.base). Another worktree's fetch moves the shared
// refs/remotes/origin/main while the tests run; that is not an input of this run and must not turn a result into exit 2.
const fixtureCommitIdentity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];

const advanceOriginMain = (root) => {
  const next = fixtureGit(root, ...fixtureCommitIdentity, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'fetched main');
  fixtureGit(root, 'update-ref', 'refs/remotes/origin/main', next);
};

for (const onlyNamed of [false, true]) {
  test(`run-files 9a${onlyNamed ? ' --only-named' : ''}: origin/main fetched forward during the run keeps the test result`,
    { skip: onlyNamed && process.platform !== 'win32' }, async (t) => {
      const start = slotFixture(t);
      for (const [name, fail, code] of [['main-moved-green', false, 0], ['main-moved-red', true, 1]]) {
        const run = start(name + (onlyNamed ? '-only' : ''), { mode: '--run-files', onlyNamed, fail });
        await waitForSlotFixture(run, run.ready);
        advanceOriginMain(run.root);
        run.release();
        assert.deepEqual(await run.done, [code, null], run.output());
        assert.doesNotMatch(run.output(), /输入已变/);
      }
    });
}

test('run-files 9b: HEAD moved, named bytes changed or a file added during the run still exits 2', async (t) => {
  const start = slotFixture(t);
  const changes = {
    'head-moved': (root) => fixtureGit(root, ...fixtureCommitIdentity, 'commit', '--quiet', '--no-gpg-sign', '--allow-empty', '-m', 'moved'),
    'bytes-changed': (root) => fixtureWrite(root, 'scripts/ci/retrigger-counter.test.mjs', '// changed\n'),
    'file-added': (root) => fixtureWrite(root, 'scripts/ci/added-during-run.txt', 'new\n'),
  };
  for (const [name, change] of Object.entries(changes)) {
    const run = start(name, { mode: '--run-files' });
    await waitForSlotFixture(run, run.ready);
    change(run.root);
    run.release();
    assert.deepEqual(await run.done, [2, null], name + '\n' + run.output());
    assert.match(run.output(), /输入已变，请重算/, name);
  }
});

test('run-files 10: only the named file of a multi-file suite reaches the worker and runs', async (t) => {
  const start = slotFixture(t);
  const marker = (name) => `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(name)}, '');
`;
  const run = start('multi', { mode: '--run-files', suite: 'ci-deps-entry', named: ['scripts/ci/ci-deps.test.mjs'],
    extraFiles: { 'scripts/ci/ci-deps.test.mjs': marker('ran-named'), 'scripts/ci/check-ci-deps-entry.test.mjs': marker('ran-other') } });
  assert.deepEqual(await run.done, [0, null]);
  assert.ok(existsSync(path.join(run.root, 'ran-named')), 'the named file ran');
  assert.ok(!existsSync(path.join(run.root, 'ran-other')), 'the other file of the suite did not run');
});

// R2 review (11-21): a database test named for a local targeted run, in a fresh worktree, failed on its first import
// (ERR_MODULE_NOT_FOUND): nothing gave the checkout the application's dependencies, which CI installs in the job and
// local-verify links from its store. The entry links them from that same store before the run.
test('run-files 11: a local run links the application dependencies a fresh checkout lacks before its database test runs', async (t) => {
  const start = slotFixture(t);
  const home = mkdtempSync(path.join(os.tmpdir(), 'whimwren-run-files-deps-'));
  t.after(() => removeTestDirectory(home));
  const packageJson = JSON.stringify({ name: 'fixture-app', private: true, dependencies: { 'fixture-dep': '1.0.0' } });
  const lock = JSON.stringify({ name: 'fixture-app', lockfileVersion: 3, packages: { '': {}, 'node_modules/fixture-dep': { version: '1.0.0' } } });
  const { dependencyKey } = await import('./local-verify.mjs');
  // A store local-verify installed for this lockfile: complete, nothing to install or rebuild.
  const ready = path.join(home, 'node_modules', dependencyKey({ lock: Buffer.from(lock), packageJson: Buffer.from(packageJson) }));
  const dep = path.join(ready, 'node_modules', 'fixture-dep');
  mkdirSync(dep, { recursive: true });
  writeFileSync(path.join(dep, 'package.json'), JSON.stringify({ name: 'fixture-dep', version: '1.0.0', main: 'index.js' }));
  writeFileSync(path.join(dep, 'index.js'), 'module.exports = 42;\n');
  writeFileSync(path.join(ready, 'package-lock.json'), lock);
  writeFileSync(path.join(ready, 'complete'), '');
  const file = 'apps/whimwren-cloud/tests/ci-scan-start-native-db.test.mjs';
  const run = start('deps', { mode: '--run-files', suite: 'production-schema', named: [file], extraEnv: { WHIMWREN_LOCAL_VERIFY_HOME: home },
    extraFiles: { 'apps/whimwren-cloud/package.json': packageJson, 'apps/whimwren-cloud/package-lock.json': lock,
      [file]: "import assert from 'node:assert/strict';\nimport value from 'fixture-dep';\nassert.equal(value, 42);\n" } });
  assert.deepEqual(await run.done, [0, null], run.output());
  assert.equal(realpathSync(cloudAppPath(run.root, 'node_modules')), realpathSync(path.join(ready, 'node_modules')));
});

test('共享发布夹具改成进程内模式，只点发布分片也必须执行验收子进程测试并返回失败（#1363）',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    const fixture = `
      import { spawnSync } from 'node:child_process';
      export function prepWorld({ spawnGh = true } = {}) {
        return spawnGh ? spawnSync(process.execPath, ['-e', 'process.stdout.write("comparison called")'],
          { encoding: 'utf8' }).stdout : '';
      }
    `;
    const mark = (name) => `appendFileSync(FIXTURE_MARK_PATH, '${name}\\n');`;
    const extraFiles = {
      [TARGET_PUBLISH_FIXTURE]: fixture,
      [`${TARGET_FLEET}/publish.test.mjs`]: `
        import assert from 'node:assert/strict';
        import { appendFileSync } from 'node:fs';
        import { prepWorld } from './publish-fixtures.mjs';
        ${mark('publish')}
        assert.equal(prepWorld({ spawnGh: false }), '');
      `,
      [TARGET_ACCEPTANCE]: `
        import assert from 'node:assert/strict';
        import { appendFileSync } from 'node:fs';
        import { prepWorld } from '../fleet/test/publish-fixtures.mjs';
        ${mark('acceptance')}
        assert.equal(prepWorld(), 'comparison called', 'FLEET_ACCEPTANCE_DEADLINE: fake gh comparison was not called');
      `,
      [`${TARGET_RESIDENT}/test/unrelated.test.mjs`]: `import { appendFileSync } from 'node:fs'; ${mark('unrelated')}`,
      [targetShard(1)]: '// green shard\n',
      [targetShard(2)]: `
        import assert from 'node:assert/strict';
        import { spawnSync } from 'node:child_process';
        import { fileURLToPath } from 'node:url';
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        const child = spawnSync(process.execPath, ['--test',
          fileURLToPath(new URL('../rollout/fleet/test/publish.test.mjs', import.meta.url))], { env, stdio: 'inherit' });
        assert.equal(child.status, 0);
      `,
      [targetShard(3)]: '// green shard\n',
      'scripts/ci/self-hosted/node-governance/fixture.test.mjs': '',
      'work/actions-hosted-migration/independent-ci-v1/test/fixture.test.mjs': '',
      'apps/whimwren-connect/tests/fixture.test.mjs': '',
      'apps/whimwren-cloud/tests/fixture.test.mjs': '',
      'apps/whimwren-cloud/scripts/select-tests.mjs': 'console.log("tests/fixture.test.mjs");\n',
    };
    const markers = mkdtempSync(path.join(os.tmpdir(), 'whimwren-reverse-deps-marks-'));
    t.after(() => removeTestDirectory(markers));
    for (const [name, changed, code] of [
      ['bad-default', fixture.replace('spawnGh = true', 'spawnGh = false'), 1],
      ['fixed-default', `${fixture}// keep a worktree change after fixing the default\n`, 0],
      ['only-named', fixture, 0],
    ]) {
      const marks = path.join(markers, name);
      const files = Object.fromEntries(Object.entries(extraFiles).map(([file, source]) =>
        [file, source.replaceAll('FIXTURE_MARK_PATH', JSON.stringify(marks))]));
      const run = start(name, { mode: '--run-files', suite: 'resident-node', named: [targetShard(2)], extraFiles: files,
        prepare(root) {
          fixtureBase(root);
          fixtureWrite(root, TARGET_PUBLISH_FIXTURE, changed);
        } });
      const [status] = await run.done;
      const executions = existsSync(marks) ? readFileSync(marks, 'utf8').trim().split('\n').sort() : [];
      const expanded = name !== 'only-named';
      assert.deepEqual({ status, executions }, { status: code, executions: expanded ? ['acceptance', 'publish'] : ['publish'] }, run.output());
      assert.equal(run.output().includes(TARGET_PUBLISH_FIXTURE + ' -> ' + TARGET_ACCEPTANCE), expanded, run.output());
      assert.match(code ? suiteOutput(run) : run.output(), code ? /FLEET_ACCEPTANCE_DEADLINE/ : /定向结果/);
      targetTiming(t, '#1363 ' + name, run);
    }
  });

// Whimwren 改名 B4: the slot wait a targeted run hands its worker is read under WHIMWREN_CI_TARGETED_WAIT_MS first; the old
// WHIMWREN_CI_TARGETED_WAIT_MS alone still counts, and a non-empty new name wins.
test('the targeted slot wait is read under the new name first and the old one alone still works', () => {
  const waited = (env) => {
    const lines = [];
    assert.throws(() => selection.executeSuite('no-such-suite', { root: os.tmpdir(), env, log: (line) => lines.push(String(line)) }),
      /unknown suite/);
    return lines.find((line) => line.includes('等槽')) ?? null;
  };
  assert.equal(waited({ WHIMWREN_CI_TARGETED_WAIT_MS: '5' }), 'run-files no-such-suite 等槽 5 ms');
  assert.equal(waited({ WHIMWREN_CI_TARGETED_WAIT_MS: '7' }), 'run-files no-such-suite 等槽 7 ms');
  assert.equal(waited({ WHIMWREN_CI_TARGETED_WAIT_MS: '5', WHIMWREN_CI_TARGETED_WAIT_MS: '7' }), 'run-files no-such-suite 等槽 5 ms');
  assert.equal(waited({}), null);
});

function targetTiming(t, label, run) {
  const timing = run.output().split(/\r?\n/).filter((line) => /^run-files (?:建图|组 )|^run-files \S+ (?:等槽|执行) /.test(line));
  t.diagnostic(label + '\n' + timing.join('\n'));
}

test('third local --run queues and prints the position and holders until normal exit frees a slot', async (t) => {
  const start = slotFixture(t);
  const holders = await fillSuiteSlots(start);
  const waiting = start('waiting');
  await waitForQueuedSuite(waiting, holders);
  holders[0].release();
  assert.deepEqual(await holders[0].done, [0, null]);
  await waitForSlotFixture(waiting, waiting.ready);
  waiting.release();
  assert.deepEqual(await waiting.done, [0, null]);
});

test('Windows suite capacity admits a third live suite when all resources suffice',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    const holders = await fillSuiteSlots(start);
    const third = start('third', { room: 3 });
    await waitForSlotFixture(third, () => third.ready() || /queue position/.test(third.output()));
    assert.ok(third.ready(), third.output());
    assert.ok(holders.every((run) => !run.closed), holders.map((run, index) => `holder ${index} closed=${run.closed} exit=${run.child.exitCode} signal=${run.child.signalCode}\n${run.output()}`).join('\n---\n'));
    third.release();
    assert.deepEqual(await third.done, [0, null]);
  });

test('Windows suite capacity holds beyond the old deadline, including descendants',
  { skip: process.platform !== 'win32' }, async (t) => {
    const run = slotFixture(t)('long-hold', { tree: true, holdMs: 6_000, startupDelayMs: 7_000 });
    await waitForSlotFixture(run, run.descendant);
    assert.ok(pidAlive(run.descendant()));
    run.release();
    assert.deepEqual(await run.done, [0, null]);
  });

test('Windows suite capacity starts once when memory comes back above the resume line within waitMs',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    start.memoryShort(true);
    const run = start('busy');
    await waitForSlotFixture(run, () => run.ready() || /resources: physical memory/.test(run.output()));
    assert.equal(run.ready(), false, 'memory is below the resume line');
    start.memoryShort(false);
    await waitForSlotFixture(run, run.ready);
    run.release();
    assert.deepEqual(await run.done, [0, null]);
    assert.doesNotMatch(run.output(), /LOCAL_SUITE_SLOT_TIMEOUT|LOCAL_SUITE_PREEMPTED/);
  });

test('Windows: a ticket the host never has room for gives up at waitMs with LOCAL_SUITE_SLOT_TIMEOUT',
  { skip: process.platform !== 'win32' }, async (t) => {
    const fixture = slotWaitFixture(t);
    const result = await fixture.start({ waitMs: 1_500 });
    assert.equal(result, 124, fixture.lines.join('\n'));
    assert.equal(fixture.state.started, false);
    assert.match(fixture.errors.join('\n'), /LOCAL_SUITE_SLOT_TIMEOUT: fleet-contract .*resources: physical memory \(need 3\.0 GiB, have 1\.0 GiB\).*suite did not start/);
    assert.deepEqual(readdirSync(fixture.directory).filter((n) => n.startsWith('whimwren-local-suite-v1-')), []);
  });

test('Windows: a blocked ticket repeats its queue line with the shortfall and the time waited',
  { skip: process.platform !== 'win32' }, async (t) => {
    const fixture = slotWaitFixture(t);
    const result = await fixture.start({ waitMs: 1_000, reportMs: 100 });
    assert.equal(result, 124);
    const queued = fixture.lines.filter((line) => /: queue position 1;/.test(line));
    assert.ok(queued.length >= 2, fixture.lines.join('\n'));
    for (const line of queued) {
      assert.match(line, /resources: physical memory \(need 3\.0 GiB, have 1\.0 GiB\)/);
      assert.match(line, /waited \d+(\.\d)? s of 1\.0 s/);
    }
  });

test('Windows suite capacity reserves each resource and cancellation drains the owned Job',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    const holder = start('owner', { tree: true, consoleCancel: true });
    await waitForSlotFixture(holder, holder.descendant);
    const waiter = start('waiter', { resources: { commit: 1, cpu: 1 }, consoleCancel: true });
    // The holder's CPU is already in the idle sample; only memory is reserved for it.
    await waitForSlotFixture(waiter, () => /resources: /.test(waiter.output()));
    assert.match(waiter.output(), /resources: commit headroom\b/);
    assert.ok(!waiter.ready());
    waiter.cancel();
    assert.deepEqual(await waiter.done, [130, null]);
    assert.equal(start.tickets().length, 1, 'cancelled waiting ticket was removed');
    const priority = spawnSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${holder.descendant()}).PriorityClass`],
      { encoding: 'utf8', windowsHide: true });
    assert.equal(priority.stdout.trim(), 'BelowNormal', priority.stderr);
    holder.cancel();
    assert.deepEqual(await holder.done, [130, null]);
    assert.equal(pidAlive(holder.descendant()), false);
    assert.equal(start.tickets().length, 0, 'the held ticket was removed after drain');
  });

test('Windows suite capacity grants the last reservation to only one concurrent contender',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    const contenders = ['one', 'two'].map((name) => start(name, { room: 1 }));
    await waitForSlotFixture(contenders, () => contenders.some((run) => run.ready()) &&
      contenders.some((run) => /resources: physical memory/.test(run.output())));
    const leader = contenders.find((run) => run.ready());
    const follower = contenders.find((run) => run !== leader);
    assert.ok(!follower.ready());
    leader.release();
    assert.deepEqual(await leader.done, [0, null]);
    await waitForSlotFixture(follower, follower.ready);
    follower.release();
    assert.deepEqual(await follower.done, [0, null]);
  });

test('Windows --run-files refuses changed bytes before starting a suite that was waiting',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    start.memoryShort(true);
    const run = start('input-changed', { mode: '--run-files' });
    await waitForSlotFixture(run, () => /resources: physical memory/.test(run.output()));
    fixtureWrite(run.root, 'scripts/ci/retrigger-counter.test.mjs', 'throw new Error("changed file executed");\n');
    start.memoryShort(false);
    assert.deepEqual(await run.done, [2, null]);
    assert.match(run.output(), /输入已变，请重算/);
    assert.doesNotMatch(run.output(), /changed file executed/);
  });

test('Windows suite capacity keeps a legacy reservation for a reused PID until its Job disappearance is proved',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    const legacy = start.legacyTicket();
    const waiting = start('waiting-for-proof', { room: 1, denyJobProbe: true });
    await waitForSlotFixture(waiting, () => /Windows job status unknown \(error 5\)/.test(waiting.output()));
    assert.ok(!waiting.ready());
    assert.ok(start.tickets().includes(legacy.name));
    legacy.allowProbe();
    await waitForSlotFixture(waiting, waiting.ready);
    assert.ok(!start.tickets().includes(legacy.name));
    waiting.release();
    assert.deepEqual(await waiting.done, [0, null]);
  });

for (const mode of ['--run-selected']) {
  test(`M3: local ${mode} queues until a slot is available`, async (t) => {
    const start = slotFixture(t);
    const holders = await fillSuiteSlots(start);
    const waiting = start('waiting', { mode });
    await waitForQueuedSuite(waiting, holders);
    holders[0].release();
    await waitForSlotFixture(waiting, waiting.ready);
    waiting.release();
    assert.deepEqual(await waiting.done, [0, null]);
  });

  test(`M3: GitHub Actions ${mode} bypasses an occupied local queue`, async (t) => {
    const start = slotFixture(t);
    await fillSuiteSlots(start);
    // The fixture is a minimal checkout for the selected suite; other tests exercise full-plan lanes.
    const run = start('actions', { mode, ci: 'GITHUB_ACTIONS', extraEnv: { CI_SELECTED_LANES: '1' } });
    await waitForSlotFixture(run, run.ready);
    run.release();
    assert.deepEqual(await run.done, [0, null]);
    assert.doesNotMatch(run.output(), /queue position/);
  });
}

test('local --run reclaims a slot after the holder is killed', async (t) => {
  const start = slotFixture(t);
  const holders = await fillSuiteSlots(start);
  const waiting = start('waiting');
  await waitForQueuedSuite(waiting, holders);
  assert.equal(holders[0].child.kill('SIGKILL'), true);
  // The synthetic suite child can outlive its CLI, so let it close its own pipes.
  holders[0].release();
  assert.equal((await holders[0].done)[1], 'SIGKILL');
  await waitForSlotFixture(waiting, waiting.ready);
  waiting.release();
  assert.deepEqual(await waiting.done, [0, null]);
});

test('M1: fixture observes a descendant that starts after the old ten-second deadline', async (t) => {
  const run = slotFixture(t)('slow-tree', { tree: true, startupDelayMs: 11_000 });
  await waitForSlotFixture(run, run.descendant);
  assert.ok(pidAlive(run.descendant()));
  run.release();
  assert.deepEqual(await run.done, [0, null]);
});

test('M1: killing only the entry drains its Python-launched descendant before admitting the waiter', async (t) => {
  const start = slotFixture(t);
  const holder = start('tree', { tree: true });
  const other = start('other');
  await waitForSlotFixture(holder, holder.descendant);
  await waitForSlotFixture(other, other.ready);
  const waiting = start('waiting');
  await waitForQueuedSuite(waiting, [holder, other]);
  assert.equal(holder.child.kill('SIGKILL'), true);
  await waitForSlotFixture(waiting, waiting.ready);
  assert.equal(pidAlive(holder.descendant()), false, 'a suite was admitted while the killed holder still had a live descendant');
  waiting.release();
  assert.deepEqual(await waiting.done, [0, null]);
});

test('M2: a Windows identity-probe timeout keeps a waiting suite queued until a slot is free',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    const holders = await fillSuiteSlots(start);
    const waiting = start('waiting', { probeErrors: 2, probeAfter: 1 });
    await waitForSlotFixture(waiting, () => /synthetic identity probe timeout/.test(waiting.output()));
    assert.ok(!waiting.ready(), 'a failed probe cannot grant a slot');
    await waitForQueuedSuite(waiting, holders);
    holders[0].release();
    await waitForSlotFixture(waiting, waiting.ready);
    waiting.release();
    assert.deepEqual(await waiting.done, [0, null]);
  });

test('M2: persistent Windows identity-probe failure gives up at waitMs without starting',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    const waiting = start('waiting', { probeErrors: 1000, waitMs: 1_500 });
    const result = await Promise.race([waiting.done, delay(20_000).then(() => 'still queued')]);
    assert.deepEqual(result, [75, null], waiting.output());
    assert.ok(!waiting.ready());
    assert.match(waiting.output(), /LOCAL_SUITE_SLOT_TIMEOUT: retrigger-counter .*synthetic identity probe timeout/);
    assert.match(waiting.output(), /retrigger-counter.*did not start/);
  });

test('Windows run-files --only-named exits 75 when the host never has room within waitMs',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    start.memoryShort(true);
    const run = start('files', { mode: '--run-files', onlyNamed: true, waitMs: 1_500 });
    const result = await Promise.race([run.done, delay(30_000).then(() => 'still queued')]);
    assert.deepEqual(result, [75, null], run.output());
    assert.ok(!run.ready());
    assert.match(run.output(), /LOCAL_SUITE_SLOT_TIMEOUT: retrigger-counter .*resources: physical memory/);
  });

test('L2: a Unix held slot expires, reports the owner, and drains its descendants before admission',
  { skip: process.platform === 'win32' }, async (t) => {
  const start = slotFixture(t);
  const holder = start('hung', { holdMs: 6_000, tree: true });
  const other = start('other');
  await waitForSlotFixture(holder, holder.descendant);
  await waitForSlotFixture(other, other.ready);
  const waiting = start('waiting');
  await waitForQueuedSuite(waiting, [holder, other]);
  await waitForSlotFixture(waiting, waiting.ready);
  assert.equal(pidAlive(holder.descendant()), false);
  assert.deepEqual(await holder.done, [75, null]);
  assert.match(holder.output(), new RegExp(`LOCAL_SUITE_HOLD_TIMEOUT.*retrigger-counter.*PID ${holder.child.pid}`));
  waiting.release();
  assert.deepEqual(await waiting.done, [0, null]);
});

test('only GitHub Actions --run bypasses an occupied local queue', async (t) => {
  const start = slotFixture(t);
  const holders = await fillSuiteSlots(start);
  await waitForQueuedSuite(start('CI', { ci: 'CI' }), holders);
  const run = start('GITHUB_ACTIONS', { ci: 'GITHUB_ACTIONS' });
  await waitForSlotFixture(run, run.ready);
  run.release();
  assert.deepEqual(await run.done, [0, null]);
  assert.doesNotMatch(run.output(), /queue position/);
});

test('L1: Unix local --run times out without starting its suite and returns a dedicated exit code',
  { skip: process.platform === 'win32' }, async (t) => {
  const start = slotFixture(t);
  await fillSuiteSlots(start);
  const waiting = start('waiting', { waitMs: 5_000 });
  await waitForSlotFixture(waiting, () => waiting.ready() || /LOCAL_SUITE_SLOT_TIMEOUT/.test(waiting.output()));
  assert.equal(waiting.ready(), false, 'a timed-out invocation must never start the suite');
  assert.deepEqual(await waiting.done, [75, null]);
  assert.match(waiting.output(), /LOCAL_SUITE_SLOT_TIMEOUT.*queue position 1/);
});

test('a command that exits 75 is still a suite failure rather than a slot timeout', async (t) => {
  const run = slotFixture(t)('failed-command', { suite: 'pinned-registries' });
  assert.deepEqual(await run.done, [1, null]);
  assert.match(suiteOutput(run), /exited 75/);
});

test('run-files 8: a targeted run takes a slot and queues behind two holders', async (t) => {
  const start = slotFixture(t);
  const holders = await fillSuiteSlots(start);
  const waiting = start('waiting', { mode: '--run-files' });
  await waitForQueuedSuite(waiting, holders);
  holders[0].release();
  await waitForSlotFixture(waiting, waiting.ready);
  waiting.release();
  assert.deepEqual(await waiting.done, [0, null]);
  assert.match(waiting.output(), /run-files retrigger-counter: 1 .*0/);
});

// 11-21 17:03: four suite entries on the machine at once (a whimwren-cloud run, then three resident-node runs within a
// minute) were read as four running suites. Their logs show two holders and two queued. Entries that start together
// hold at most two slots; the others wait and say so, and one starts per freed slot.
test('four local runs started together hold at most two slots; the other two queue', async (t) => {
  const start = slotFixture(t);
  const runs = ['a', 'b', 'c', 'd'].map((name) => start(name));
  const ready = () => runs.filter((run) => run.ready());
  await waitForSlotFixture(runs, () => ready().length >= 2);
  const waiting = runs.filter((run) => !run.ready());
  for (const run of waiting) await waitForSlotFixture(run, () => run.ready() || /queue position [12]/.test(run.output()));
  assert.equal(ready().length, 2, runs.map((run) => run.output()).join('\n'));
  const [first] = ready();
  first.release();
  assert.deepEqual(await first.done, [0, null]);
  await waitForSlotFixture(waiting, () => ready().length >= 3);
  await delay(1_000);
  assert.equal(ready().length, 3, 'one freed slot starts exactly one waiting run');
});

test('列车 v2 的未签名写拒绝和单目标未结批约束由正式数据库套件执行', () => {
  const files = SUITE_COMMANDS['production-schema'].flatMap(({ argv }) => argv).filter(arg => arg.endsWith('.test.mjs'));
  for (const name of ['未签名的 Binding 无法领用或绕过首次入队闸口', '目标分支只有一个未结束批次，按作用域隔离']) {
    assert.ok(files.some(file => readFileSync(cloudAppPath(ROOT, file), 'utf8').includes(name)), name);
  }
});

// 40a31cc0 B：清单的一行只影响它点名的文件，按行定向选测试（planTargetedFiles），不再全选；判清单的时钟扫描在 whimwren-cloud 里，照样选中。
// 许可清单在 scripts/ci/ 下，按各套件自己的路径表另被选中的套件照旧（如 production-schema），只是不再因 SELECT_ALL 全选。
test('U6 真时钟欠账清单和许可清单不全选，选中带时钟扫描的 whimwren-cloud', () => {
  assert.ok(SUITE_COMMANDS['whimwren-cloud'].includes(CLOCK_SCAN_COMMAND));
  for (const file of ['config/test-clock-debt.txt', 'scripts/ci/test-clock-allow.json']) {
    assert.ok(!SELECT_ALL.some((pattern) => globToRegExp(pattern).test(file)), file);
    assert.deepEqual(selectSuites('whimwren-cloud-tests', [file]).suites, ['whimwren-cloud'], file);
    assert.notDeepEqual(selectSuites('ci-suites', [file]).suites, Object.keys(SUITES['ci-suites']), file);
  }
  assert.deepEqual(selectSuites('ci-suites', ['config/test-clock-debt.txt']).suites, []);
  assert.deepEqual(selectSuites('migration-verify', ['config/test-clock-debt.txt']).suites, []);
});

const RUNTIME_READER = 'scripts/ci/runtime/reader.test.mjs';

const RUNTIME_STEM = 'retrigger-counter';

for (const [name, operands] of [
  ['多段拼接', () => ['scripts/' + 'ci/' + 'retrigger-counter' + '.test.mjs']],
  ['path.join 中拼文件名', () => [path.join('scripts/ci', RUNTIME_STEM + '.test.mjs')]],
  ['文件名模板串', () => [`./scripts/ci/${RUNTIME_STEM}.test.mjs`]],
  ['glob 枚举', (root) => globSync('scripts/ci/retrigger*.test.mjs', { cwd: root })],
  ['实际 cwd 里有同名文件', (root) => {
    const cwd = path.join(root, 'scripts/ci');
    const operand = path.join /* 这里的注释故意较长，路径求值与调用的换行和排版无关。 */ (cwd, 'retrigger-counter.test.mjs');
    return [path.relative(root, operand)];
  }],
  ['普通模块间接执行', null],
]) {
  test('运行时缺边：' + name, async (t) => {
    const start = slotFixture(t);
    const options = { mode: '--run-files', onlyNamed: true, runtimeReader: RUNTIME_READER,
      named: operands, body: "console.log('REPLAY_OPERAND_EXECUTED');", extraFiles: {
        [RUNTIME_READER]: '',
        'scripts/ci/runtime/retrigger-counter.test.mjs': '',
      } };
    let run;
    if (operands) run = start('runtime-edge', options);
    else {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'runtime-helper-'));
      t.after(() => removeTestDirectory(dir));
      fixtureWrite(dir, 'helper.mjs', `export function launch(run, options) {
        return run('runtime-edge', { ...options, named: ['scripts/ci/retrigger-counter.test.mjs'] });
      }`);
      const { launch } = await import(pathToFileURL(path.join(dir, 'helper.mjs')).href);
      run = launch(start, options);
    }
    assert.deepEqual(await run.done, [2, null], run.output());
    assert.ok(run.output().includes('RUNTIME_READERS 缺边：' + TARGET_RETRIGGER + ' -> ' + RUNTIME_READER), run.output());
    assert.doesNotMatch(run.output(), /REPLAY_OPERAND_EXECUTED/);
  });
}

for (const file of ['apps/whimwren-cloud/tests/fixtures/ci-connection-self-v1.json',
  'apps/whimwren-cloud/supabase/migrations/20261118100000_ci_connection_self_v1.sql',
  'apps/whimwren-cloud/tests/ci-connection-self-db.test.mjs']) {
  test('单改连接自查合同仍选中 Windows 节点断言 '+file, () => {
    assert.ok(selectSuites('ci-suites',[file],'win32').suites.includes('source-v2-node'));
  });
}

// 丁′ (PLAN-cicd-endstate-v3-20261130 2.2): the G3 lost-run dispatch and the admission gate are gone with the PR run; the
// required jobs run only on main and S pushes, where place routes them (allocation.test.mjs ②).
test('丁′ required-tests has no lost-run dispatch, no PR trigger and no gate; its heavy jobs follow place', () => {
  const text = readFileSync(inRoot('.github/workflows/whimwren-required-tests.yml'), 'utf8');
  assert.match(text, /\non:\n  push:\n    branches: \[main, clued-train\/staging, clued-train\/staging-hosted, whimwren-train\/staging, whimwren-train\/staging-hosted\]\n\n/);
  assert.doesNotMatch(text, /\n  (?:workflow_dispatch|pull_request|pull_request_target):|\n  admission-gate:\n/);
  for (const name of ['whimwren-cloud-tests', 'ci-suites', 'migration-verify']) {
    const job = text.slice(text.indexOf(`\n  ${name}:\n`) + 1).split(/\n  [a-z][a-z-]+:\n/)[0];
    assert.match(job, /\n    needs: place\n    if: needs\.place\.outputs\.run == 'true'\n    runs-on: \$\{\{ fromJSON\(needs\.place\.outputs\.linux\) \}\}\n/);
  }
});

const requiredWorkflowJobs = (ids = ['whimwren-cloud-tests', 'ci-suites', 'migration-verify', 'ci-suites-windows']) =>
  ['whimwren-required-tests.yml', 'whimwren-required-tests-windows.yml']
  .flatMap((file) => [...readFileSync(inRoot('.github/workflows', file), 'utf8')
    .replaceAll('\r\n', '\n').matchAll(/^  ([a-z][a-z-]+):\n((?:.*\n)*?)(?=^  [a-z][a-z-]+:\n|(?![\s\S]))/gm)]
    .filter(([, id]) => ids.includes(id)));

// 戊′: gitleaks, trivy and contract-placement moved to whimwren-boarding.yml (hosted, on the PR head), leaving four.
test('all four trusted exports use the same three directories and cover their runtime files', () => {
  const jobs = requiredWorkflowJobs(['whimwren-cloud-tests', 'ci-suites', 'migration-verify', 'ci-suites-windows']);
  assert.equal(jobs.length, 4);
  for (const [, id, job] of jobs) {
    const trusted = /\n      - name: Export the trusted base[^\n]*\n([\s\S]*?)(?=\n      - )/.exec(job);
    assert.ok(trusted, `${id}: trusted export step`);
    assert.doesNotMatch(trusted[1], /uses:|\bgit\s+(?:fetch|clone)\b/);
    assert.match(trusted[1], /GIT_NO_LAZY_FETCH: "1"\n +GIT_NO_REPLACE_OBJECTS: "1"/);
    const archive = /git -C candidate archive "\$base" -- (.+) \| tar -xf - -C trusted$/m.exec(trusted[1]);
    assert.equal(archive?.[1], 'scripts/ci config .github', `${id}: archive directory list`);
    const directories = archive[1].split(' ');
    const action = /uses: \.\/trusted\/([^\s]+)/.exec(job);
    assert.ok(action, `${id}: temporary storage action must come from the trusted tree`);
    const actionFile = `${action[1]}/action.yml`;
    const actionSource = readFileSync(inRoot(actionFile), 'utf8');
    const actionScripts = [...actionSource.matchAll(/\$(?:env:)?GITHUB_ACTION_PATH\/([\w./-]+)/g)]
      .map(([, file]) => `${action[1]}/${file}`);
    const files = [
      ...closure([inRoot('scripts/ci/ci-required-selection.mjs'), REPORTER_PATH]),
      'config/whimwren-mechanical-files.json', actionFile, ...actionScripts,
    ];
    for (const file of files) {
      assert.ok(existsSync(inRoot(file)), `${id}: runtime file ${file} exists`);
      assert.ok(directories.some((directory) => file.startsWith(`${directory}/`)), `${id}: archive includes ${file}`);
    }
  }
});

test('Linux required jobs fail before invoking the selector when the trusted copy is missing', () => {
  for (const [, id, job] of requiredWorkflowJobs().filter(([, id]) => id !== 'ci-suites-windows')) {
    assert.doesNotMatch(job, /candidate\/scripts\/ci\/ci-required-selection\.mjs/, id);
    assert.match(job, /selector=trusted\/scripts\/ci\/ci-required-selection\.mjs\n +if \[ ! -f "\$selector" \]; then\n(?: +[^\n]+\n)*? +exit 1\n +fi\n/, id);
  }
});

// train-base reads origin/main on every event (scripts/ci/ci-base.mjs is loaded from main), so no candidate checkout of a
// job with train-base may be shallow (task 6cd46765).
test('the migration candidate checkout fetches full history', () => {
  const migration = requiredWorkflowJobs().find(([, id]) => id === 'migration-verify');
  assert.ok(migration);
  assert.match(migration[2], /\n      - name: Check out the candidate\n(?:(?!      - )[^\n]*\n)*? {10}fetch-depth: 0\n/);
});

// A lost-run dispatch (git merge-base origin/main <head>) and a staging push (the chain root T) both walk main's history in
// train-base, so the candidate checkout must hold it; a depth-2 clone has no origin/main and the step fails. Only the
// other events may stay shallow. The expression is evaluated, not matched, so any job that adds train-base is covered.
test('every Linux required job with train-base checks the candidate out with full history for a dispatch and a staging push', () => {
  const text = readFileSync(inRoot('.github/workflows/whimwren-required-tests.yml'), 'utf8').replaceAll('\r\n', '\n');
  const jobs = [...text.matchAll(/^  ([a-z][a-z-]+):\n((?:.*\n)*?)(?=^  [a-z][a-z-]+:\n|(?![\s\S]))/gm)]
    .filter(([, , job]) => job.includes('        id: train-base\n'));
  assert.deepEqual(jobs.map(([, id]) => id), ['whimwren-cloud-tests', 'ci-suites', 'migration-verify']);
  const depthFor = (value, eventName, ref) => {
    const expression = /^\$\{\{ (.+) \}\}$/.exec(value);
    if (!expression) return value;
    const js = expression[1].replaceAll('github.event_name', JSON.stringify(eventName)).replaceAll('github.ref', JSON.stringify(ref));
    assert.match(js, /^[\s"'a-z0-9_/.=&|()-]+$/i, value);
    return String(Function(`return (${js});`)());
  };
  for (const [, id, job] of jobs) {
    const checkout = /\n      - name: Check out the candidate\n((?:(?!      - )[^\n]*\n)*)/.exec(job);
    assert.ok(checkout, `${id}: candidate checkout step`);
    const depth = /^ {10}fetch-depth: (.+)$/m.exec(checkout[1]);
    assert.ok(depth, `${id}: candidate checkout declares fetch-depth`);
    assert.equal(depthFor(depth[1], 'workflow_dispatch', 'refs/heads/claude/some-branch'), '0', `${id}: lost-run dispatch`);
    assert.equal(depthFor(depth[1], 'push', 'refs/heads/clued-train/staging'), '0', `${id}: staging push`);
    assert.equal(depthFor(depth[1], 'pull_request', 'refs/pull/9/merge'), '0', `${id}: pull request (ci-base.mjs is read from origin/main)`);
    assert.equal(depthFor(depth[1], 'push', 'refs/heads/main'), '0', `${id}: main push`);
  }
});

// Task b2ef1d21: npm ci does not retry a download reset mid-transfer (ECONNRESET), so the two jobs that installed with a bare
// npm ci failed on a network blip. Both install through the one entry, scripts/ci/ci-deps.mjs, as ci-suites does.
test('whimwren-cloud-tests and migration-verify install from the lockfile through ci-deps.mjs, not a bare npm ci', () => {
  const text = readFileSync(inRoot('.github/workflows/whimwren-required-tests.yml'), 'utf8').replaceAll('\r\n', '\n');
  for (const id of ['whimwren-cloud-tests', 'migration-verify']) {
    const start = text.indexOf('\n  ' + id + ':\n');
    assert.ok(start >= 0, id + ': job found');
    const rest = text.slice(start + 1);
    const job = rest.slice(0, rest.search(/\n  [a-z][a-z-]+:\n/));
    const step = /\n      - name: Install from lockfile\n((?:(?!      - )[^\n]*\n)*)/.exec(job);
    assert.ok(step, id + ': Install from lockfile step');
    assert.match(step[1], /scripts\/ci\/ci-deps\.mjs install/, id + ': installs through ci-deps.mjs');
    assert.doesNotMatch(step[1], /npm ci/, id + ': no bare npm ci');
  }
});

test('glob patterns match across and within segments', () => {
  assert.ok(globToRegExp('work/independent-ci-resident-v1/**').test('work/independent-ci-resident-v1/src/executor.mjs'));
  assert.ok(globToRegExp('apps/whimwren-cloud/scripts/production-schema-*.mjs').test('apps/whimwren-cloud/scripts/production-schema-drift.mjs'));
  assert.ok(!globToRegExp('apps/whimwren-cloud/scripts/production-schema-*.mjs').test('apps/whimwren-cloud/scripts/x/production-schema-drift.mjs'));
  assert.ok(!globToRegExp('scripts/hooks/**').test('scripts/hooksx/a.py'));
  assert.ok(!globToRegExp('VERSION').test('VERSION.md'));
  assert.ok(globToRegExp('**').test('docs/README.md'));
});

test('every selectable suite has commands, every command directory and named test file exists', () => {
  const ids = Object.values(SUITES).flatMap((suites) => Object.keys(suites));
  assert.deepEqual([...ids].sort(), Object.keys(SUITE_COMMANDS).sort());
  for (const [id, commands] of Object.entries(SUITE_COMMANDS)) {
    for (const command of commands) {
      const cwd = inRoot(command.cwd);
      assert.ok(existsSync(cwd), `${id}: ${command.cwd}`);
      const argv = expandArgv(command.argv, { cwd, root: ROOT, base: 'abc', report: '/tmp/r.json', listUnit: () => ['tests/a.test.mjs'] });
      for (const arg of argv.filter((value) => /\.(?:mjs|py)$/.test(value) && !value.includes('*') && value !== 'tests/a.test.mjs')) {
        assert.ok(existsSync(path.join(cwd, arg)), `${id}: ${arg}`);
      }
      if (command.known) assert.ok(command.argv.includes('--test'), `${id}: a known-failure command runs node --test`);
    }
  }
});

test('unknown changed files select every suite', () => {
  for (const check of Object.keys(SUITES)) {
    assert.deepEqual(selectSuites(check, null).suites, Object.keys(SUITES[check]));
  }
});

test('a change to the selection or the required-check workflow selects every suite', () => {
  for (const file of ['scripts/ci/ci-required-selection.mjs',
    '.github/workflows/whimwren-required-tests.yml', '.github/actions/ci-temporary-storage/action.yml']) {
    assert.ok(SELECT_ALL.some((pattern) => globToRegExp(pattern).test(file)), file);
    assert.deepEqual(selectSuites('ci-suites', ['README.md', file]).suites, Object.keys(SUITES['ci-suites']), file);
    assert.deepEqual(selectSuites('migration-verify', [file]).suites, ['production-schema'], file);
  }
});

test('resident, Source v2 and CI-script changes run the resident and Source v2 suites', () => {
  const both = ['resident-node', 'resident-python', 'reinstall-python', 'offline-drill', 'source-v2-node', 'source-v2-python'];
  for (const file of ['work/independent-ci-resident-v1/src/executor.mjs', 'work/actions-hosted-migration/independent-ci-v1/src/job-v2.mjs',
    'scripts/ci/whimwren-independent-publication-port.mjs', '.gitleaks.toml']) {
    const { suites } = selectSuites('ci-suites', [file]);
    for (const id of both) assert.ok(suites.includes(id), `${file}: ${id}`);
  }
  assert.ok(selectSuites('ci-suites', ['scripts/ci/whimwren-work-admission.mjs']).suites.includes('admission-self-tests'));
});

test('the reinstall Python tests run for reinstall, resident and Source v2 changes (task e0f07515)', () => {
  for (const file of ['work/independent-ci-resident-v1/reinstall/launcher/template.ps1', 'work/independent-ci-resident-v1/reinstall/launcher/generate.py',
    'work/independent-ci-resident-v1/windows/install-resident.ps1', 'work/independent-ci-resident-v1/linux/uninstall-resident-linux.sh',
    'work/independent-ci-resident-v1/rollout/x.json', 'work/actions-hosted-migration/independent-ci-v1/src/resident-v2/record.mjs']) {
    assert.ok(selectSuites('ci-suites', [file]).suites.includes('reinstall-python'), file);
  }
  assert.ok(!selectSuites('ci-suites', ['README.md']).suites.includes('reinstall-python'));
  assert.deepEqual(SUITE_COMMANDS['reinstall-python'].map((c) => c.cwd), ['work/independent-ci-resident-v1/reinstall']);
  assert.ok(SUITE_COMMANDS['reinstall-python'][0].argv.join(' ').endsWith('-m unittest discover -s test -p test_*.py'));
});

// Review M3 (rounds 1 and 2): a Node suite must run when any file its code
// reaches through relative imports changes, transitively, from every file the
// suite runs.
function relativeImports(file) {
  const out = [];
  for (const match of readFileSync(file, 'utf8').matchAll(/(?:from\s*|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const target = path.resolve(path.dirname(file), match[1]);
    if (existsSync(target) && /\.(?:mjs|js|cjs)$/.test(target)) out.push(target);
  }
  return out;
}

function closure(entries) {
  const seen = new Set();
  const stack = [...entries];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    stack.push(...relativeImports(file));
  }
  return [...seen].map((file) => path.relative(ROOT, file).split(path.sep).join('/'))
    .filter((file) => !file.startsWith('..') && !file.includes('node_modules/'));
}

const filesUnder = (dir) => {
  const out = [];
  const walk = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(file); } else if (/\.(?:mjs|js|cjs)$/.test(entry.name)) out.push(file);
    }
  };
  walk(inRoot(dir));
  return out;
};

test('every Node suite runs when any file its tests reach through imports changes, transitively', () => {
  const entries = {
    'resident-node': filesUnder('work/independent-ci-resident-v1'),
    'offline-drill': filesUnder('work/independent-ci-resident-v1'),
    'source-v2-node': filesUnder('work/actions-hosted-migration/independent-ci-v1'),
    'admission-self-tests': SUITE_COMMANDS['admission-self-tests'][0].argv.filter((arg) => arg.endsWith('.mjs'))
      .map((file) => inRoot(file)),
  };
  const missing = [];
  for (const [id, files] of Object.entries(entries)) {
    const reached = closure(files);
    assert.ok(reached.length > files.length, id);
    for (const file of reached) {
      if (!selectSuites('ci-suites', [file]).suites.includes(id)) missing.push(`${id} reaches ${file}, which does not select it`);
    }
  }
  assert.deepEqual(missing, []);
  // The examples the round-2 review found.
  assert.ok(selectSuites('ci-suites', ['scripts/runner/whimwren-runner-job-started.mjs']).suites.includes('resident-node'));
  assert.ok(selectSuites('ci-suites', ['work/actions-hosted-migration/independent-ci-v1/src/proof.mjs']).suites.includes('admission-self-tests'));
});

test('any workflow change runs the runner budget policy, the admission self-tests, the pinned-registry and the dependency-entry checks', () => {
  assert.deepEqual(selectSuites('ci-suites', ['.github/workflows/trivy.yml']).suites, ['fleet-publish-chain', 'runner-budget-policy', 'admission-self-tests', 'pinned-registries', 'mechanical-outputs', 'ci-deps-entry']);
});

test('a generator, the generated-file list or any file it names runs the mechanical-outputs audit', () => {
  const policy = JSON.parse(readFileSync(new URL('../../config/whimwren-mechanical-files.json', import.meta.url), 'utf8'));
  for (const file of ['config/whimwren-mechanical-files.json', 'scripts/ci/whimwren-merge-reconcile-source-build.mjs',
    'apps/whimwren-cloud/scripts/generate-agent-contract.mjs', ...policy.marker_paths, ...policy.mechanical_paths.map(p => p.replace(/\*\*$/, 'x.ts'))]) {
    assert.ok(selectSuites('ci-suites', [file]).suites.includes('mechanical-outputs'), file);
  }
  assert.equal(selectSuites('ci-suites', ['docs/README.md']).suites.includes('mechanical-outputs'), false);
  assert.deepEqual(SUITE_COMMANDS['mechanical-outputs'].at(-1).argv.slice(1), ['scripts/ci/component-version-integration.py', '--audit', '--base', '{base}']);
  assert.ok(SUITE_COMMANDS['mechanical-outputs'].every(c => !c.argv.includes('npm')), 'never installs into the checkout (its node_modules may be a shared store)');
});

test('a change to a file a pinned registry holds runs the pinned-registry check', () => {
  for (const file of ['config/merge-admission-policy.json', 'scripts/ci/merge-admission-source-producer.mjs', 'scripts/runner/whimwren-runner-job-started.mjs',
    '.github/workflows/whimwren-merge-executor.yml', '.github/actions/ci-temporary-storage/setup.mjs', 'apps/whimwren-cloud/package-lock.json',
    'apps/whimwren-cloud/app/supabase-public-config.ts', 'config/whimwren-components.json', 'scripts/whimwren_components.py',
    'protocol/agent/agent-contract.md', 'apps/whimwren-cloud/worker/generated/pdf-cmaps.ts', 'apps/whimwren-cloud/scripts/generate-pdf-cmaps.mjs',
    'apps/whimwren-cloud/app/imprints/imprint-suggestions.ts', 'apps/whimwren-cloud/supabase/migrations/20261016124233_imprint_auto_domains_v1.sql',
    'scripts/build_claude_code_plugin.py', 'skills/whimwren/SKILL.md', 'integrations/claude-code/whimwren/skills/whimwren/SKILL.md']) {
    assert.ok(selectSuites('ci-suites', [file]).suites.includes('pinned-registries'), file);
  }
  assert.equal(selectSuites('ci-suites', ['docs/README.md']).suites.includes('pinned-registries'), false);
  assert.deepEqual(SUITE_COMMANDS['pinned-registries'][0].argv, ['node', 'scripts/ci/check-pinned-registries.mjs', '--base', '{base}']);
});

// B6 PR-5: the install-side packages moved to whimwren directories; the component and test selection follows the new paths.
test('the Whimwren plugin bundle and the Codex package validator select the component suite under their new paths', () => {
  const bundle = selectSuites('ci-suites', ['plugins/whimwren/build_bundle.py']);
  assert.ok(bundle.suites.includes('components'));
  assert.ok(SUITE_COMMANDS.components.some(c => c.argv.includes('plugins/whimwren/test_build_bundle.py')));
  assert.ok(SUITE_COMMANDS.components.every(c => !c.argv.some(a => a.includes('plugins/whimwren'))));
  assert.ok(selectSuites('ci-suites', ['integrations/codex/whimwren/validate-package.mjs']).suites.includes('components'));
  assert.equal(selectSuites('ci-suites', ['plugins/whimwren/build_bundle.py']).suites.includes('components'), false);
});

// Task 700f2b68 (PLAN-main-red-real-repo-20261124 §4.3, PR-A): a check that compares with the base gets it from the command
// table's --base {base}. The coverage check runs as a command of its own in whimwren-cloud (the suite every change runs), the
// schema drift check takes the base the same way; each runs once, also when a plan is split into shards.
const COVERAGE_CHECK = ['node', 'scripts/ci/check-tests-covered.mjs', '--base', '{base}'];

// Task 11092b8b (PLAN-main-red-ci-base-sha-20261124 §4): the real-clock debt list only shrinks against the same base, checked
// by a command of its own after the coverage check, last in whimwren-cloud.
const CLOCK_CHECK = ['node', 'scripts/ci/test-clock-scan.mjs', '--check', '--base', '{base}'];

const takesBase = (id) => SUITE_COMMANDS[id].filter((command) => command.argv.includes('{base}'));

test('the coverage, real-clock debt and schema drift checks take the base from the command table, once each, also under --shard', () => {
  assert.deepEqual(takesBase('whimwren-cloud').map(({ cwd, argv }) => ({ cwd, argv })), [{ cwd: '.', argv: COVERAGE_CHECK }, { cwd: '.', argv: CLOCK_CHECK }]);
  assert.deepEqual(SUITE_COMMANDS['whimwren-cloud'].slice(-2).map(({ argv }) => argv), [COVERAGE_CHECK, CLOCK_CHECK], 'last, after the coverage check');
  const drift = takesBase('production-schema');
  assert.equal(drift.length, 1, 'one schema drift command takes the base');
  assert.deepEqual(drift[0].argv.slice(0, 5), ['node', 'scripts/production-schema-drift.mjs', 'check', '--base', '{base}']);
  const base = 'b'.repeat(40);
  for (const command of [...takesBase('whimwren-cloud'), ...drift]) {
    const options = { cwd: inRoot(command.cwd), root: ROOT, report: 'r.json' };
    const argv = expandArgv(command.argv, { ...options, base });
    assert.equal(argv[argv.indexOf('--base') + 1], base, argv.join(' '));
    assert.throws(() => expandArgv(command.argv, options), /CI_BASE_SHA is required/, 'no base: the suite fails, it never guesses');
    for (const total of [1, 2, 3, 4]) {
      const step = packedCommand(command, argv, total);
      const parts = Array.from({ length: total }, (_, at) => selection.shardPart(step, at + 1));
      assert.equal(parts.filter(({ argv }) => argv).length, 1, `${argv.join(' ')}: one of ${total}`);
    }
  }
});

test('the suite run hands the job base to the checks: whimwren-cloud and production-schema start them with --base CI_BASE_SHA', () => {
  const base = 'c'.repeat(40);
  const summary = JSON.stringify({ type: 'summary', counts: {}, success: true });
  for (const [id, script] of [['whimwren-cloud', 'scripts/ci/check-tests-covered.mjs'], ['whimwren-cloud', 'scripts/ci/test-clock-scan.mjs'],
    ['production-schema', 'scripts/production-schema-drift.mjs']]) {
    const calls = [];
    const spawn = (command, args) => { calls.push(args); return { status: 0 }; };
    assert.equal(executeSuite(id, { root: ROOT, env: { CI_BASE_SHA: base, RUNNER_TEMP: os.tmpdir() }, spawn, log, platform: 'linux',
      known: { 'whimwren-cloud': [] }, readReportFile: () => summary }), 0, id);
    const checks = calls.filter((args) => args.includes(script));
    assert.equal(checks.length, 1, `${id} runs ${script} once`);
    assert.equal(checks[0][checks[0].indexOf('--base') + 1], base, `${id}: ${checks[0].join(' ')}`);
  }
});

// Task 700f2b68 (PLAN-main-red-ci-base-sha-20261124 §3.1): a suite whose trusted commands take {base} and has no base
// stops before its first command, and says how to set one locally. Before, it ran every command up to the one that took
// the base (whimwren-cloud: lint, typecheck, build and every unit test) and only then threw.
test('a suite whose trusted commands take {base} starts no command without a base and names the local setting', () => {
  const suites = Object.keys(SUITE_COMMANDS).filter((id) => SUITE_COMMANDS[id].some((command) => command.argv.includes('{base}')));
  assert.ok(['whimwren-cloud', 'production-schema', 'components', 'pinned-registries'].every((id) => suites.includes(id)), suites.join(', '));
  for (const id of suites) {
    for (const env of [{}, { CI_BASE_SHA: '' }, { CI_BASE_SHA: '0'.repeat(40) }]) {
      const calls = [];
      const lines = [];
      const spawn = (command, args) => { calls.push(args); return { status: 0 }; };
      let status;
      try {
        status = executeSuite(id, { root: ROOT, env: { ...env, RUNNER_TEMP: os.tmpdir() }, spawn, platform: 'linux',
          log: (line) => lines.push(String(line)) });
      } catch (error) {
        status = `threw ${error.message}`;
      }
      const what = `${id} ${JSON.stringify(env)}`;
      assert.equal(calls.length, 0, `${what}: started ${calls.map((args) => args.join(' ')).join('; ')}`);
      assert.equal(status, 2, what);
      assert.match(lines.join('\n'), /CI_BASE_SHA is required for this suite/, what);
      assert.match(lines.join('\n'), /CI_BASE_SHA=\$\(git merge-base HEAD origin\/main\)/, what);
    }
  }
});

test('compute panel changes select the panel tests; the retired cache maintenance suite is gone', () => {
  for (const file of ['scripts/ci/self-hosted/compute_panel.py', 'tests/test_compute_panel.py', '.github/workflows/whimwren-compute-panel.yml']) {
    assert.ok(selectSuites('ci-suites', [file]).suites.includes('compute-panel'), file);
  }
  assert.ok(SUITE_COMMANDS['compute-panel'].some(c => c.argv.includes('tests/test_compute_panel.py')));
  assert.equal('resource-maintenance' in SUITE_COMMANDS, false);
  assert.equal(Object.values(SUITES).some(suites => 'resource-maintenance' in suites), false);
});

test('node governance changes select its suite; the standard also selects the resident suites that hold its archive numbers', () => {
  for (const file of ['scripts/ci/self-hosted/node-governance/render.ps1', 'scripts/ci/self-hosted/node-governance/linux-sweep.sh', 'scripts/ci/self-hosted/node-profiles.json',
    'config/node-governance-standard.json']) {
    assert.ok(selectSuites('ci-suites', [file]).suites.includes('node-governance'), file);
  }
  for (const suite of ['resident-node', 'resident-python']) assert.ok(selectSuites('ci-suites', ['config/node-governance-standard.json']).suites.includes(suite), suite);
  assert.ok(SUITE_COMMANDS['node-governance'].some(c => c.argv.includes('{tests:scripts/ci/self-hosted/node-governance}')));
});

// Task 2300bcd8 (PLAN B7-4b 3.4 item 3): the bootstrap scripts take their runner labels from node-profiles.json and the
// validator holds that, so a bootstrap change must run the validator's suite.
test('a bootstrap runner script change selects node-governance', () => {
  for (const file of ['scripts/ci/self-hosted/bootstrap-linux-runner.sh', 'scripts/ci/self-hosted/bootstrap-windows-runner.ps1']) {
    assert.ok(selectSuites('ci-suites', [file]).suites.includes('node-governance'), file);
  }
});

// Task b886f783 (PR-0): the node-version naming test reads files outside the resident's tree. A change to any of them must run
// the resident's Node suite, and that suite must list the test (it lists every *.test.mjs of the resident's test directory).
test('a change to a file the node-version naming test scans selects the resident Node suite on both platforms', () => {
  const resident = 'work/independent-ci-resident-v1';
  const scanned = ['scripts/ci/whimwren-fleet-accept.mjs', '.github/workflows/whimwren-cloud-production-release.yml',
    '.github/actions/ci-temporary-storage/coverage.json', 'apps/whimwren-cloud/app/merge-queue/page.tsx',
    'apps/whimwren-cloud/app/merge-queue/train-view.ts', 'apps/whimwren-cloud/tests/fleet-node-contract-db.test.mjs',
    'apps/whimwren-cloud/tests/fleet-sub/helper.mjs', 'apps/whimwren-cloud/supabase/migrations/20261213000000_fleet_version_v2.sql',
    'apps/whimwren-cloud/supabase/migrations/20261213000100_merge_train_view_v9.sql', `${resident}/config/naming-vocabulary.json`,
    `${resident}/DESIGN.md`];
  for (const file of scanned) {
    for (const platform of PLATFORMS) {
      assert.ok(selectSuites('ci-suites', [file], platform).suites.includes('resident-node'), `${file} on ${platform}`);
    }
  }
  const listed = SUITE_COMMANDS['resident-node'].flatMap(({ cwd, argv }) => (cwd === resident ? expandArgv(argv, { cwd: inRoot(cwd) }) : []));
  assert.ok(listed.includes('test/node-version-vocabulary.test.mjs'));
});

// IntegrationRuntime v0.1.8 §13.2 P2 (c): 250,000 fixed-seed random facts in CI. The file's default count is the CI
// obligation; whimwren-connection-authorization.yml ran it until it was disabled (2026-10-17) and then nothing did.
test('the Integration Runtime 250,000-sample property test runs in a required check, selected by its own paths', () => {
  const file = 'apps/whimwren-cloud/tests/integration-runtime-derivation-db.test.mjs';
  const runs = Object.entries(SUITE_COMMANDS).filter(([, commands]) => commands.some(({ cwd, argv }) =>
    argv.some((arg) => path.posix.join(cwd, arg) === file)));
  assert.deepEqual(runs.map(([id]) => id), ['production-schema']);
  assert.deepEqual(suitePlatforms('production-schema'), ['linux']);
  for (const changed of [file, 'apps/whimwren-cloud/tests/fixtures/integration-runtime/golden-vectors.v1.json',
    'apps/whimwren-cloud/tests/cluster-cleanup.mjs', 'apps/whimwren-cloud/supabase/migrations/20260926000000_integration_runtime_registry_derivation.sql']) {
    assert.deepEqual(selectSuites('migration-verify', [changed], 'linux').suites, ['production-schema'], changed);
  }
  for (const unrelated of ['apps/whimwren-cloud/tests/integration-runtime-worker.test.mjs', 'apps/whimwren-cloud/app/main.tsx',
    'development/contracts/integration-runtime/IntegrationRuntime.v0.1.8.md', 'docs/README.md']) {
    assert.deepEqual(selectSuites('migration-verify', [unrelated], 'linux').suites, [], unrelated);
  }
});

// The database tests whimwren-connection-authorization.yml ran, which nothing ran after it was disabled (2026-10-17).
const productionSchemaFiles = () => SUITE_COMMANDS['production-schema'].flatMap(({ cwd, argv }) =>
  argv.filter((arg) => arg.endsWith('.test.mjs')).map((arg) => path.posix.join(cwd, arg)));

test('the database tests of the retired connection-authorization workflow run in production-schema, selected by what they read', () => {
  const moved = ['authorization-end-to-end', 'connection-authorization-db', 'context-v2-terminal-restore-db', 'projection-refresh-pipeline-db',
    'work-claims-acceptance-db', 'work-claims-continuation-db', 'db-security-hygiene-db', 'information-flow-candidate-store-db',
    'information-flow-context-db', 'record-update-field-merge-db', 'mtpe-universal-intake-db', 'project-invitations-db',
    'authorization-migration-chain', 'model-domain-bootstrap-db', 'resource-center-authority-db', 'dataset-split-native-grant-correction-db']
    .map((name) => `apps/whimwren-cloud/tests/${name}.test.mjs`);
  const files = productionSchemaFiles();
  for (const file of moved) {
    assert.ok(files.includes(file), `${file} runs in production-schema`);
    assert.ok(existsSync(inRoot(file)), `${file} exists`);
    assert.deepEqual(selectSuites('migration-verify', [file], 'linux').suites, ['production-schema'], file);
  }
  for (const input of ['apps/whimwren-cloud/worker/continuity.ts', 'apps/whimwren-cloud/tests/resource-center-oauth-db.fixture.mjs',
    'kernel/host/resource-center-online-tool-host.mjs',
    // B8-A1 已归档：minimum-context-compiler/** 只在 archive/ 位置，照样选中 production-schema。
    'archive/scripts/phase2-qualification/minimum-context-compiler/compiler.mjs',
    'development/contracts/information-flow/vendored/m0a/x.json']) {
    assert.deepEqual(selectSuites('migration-verify', [input], 'linux').suites, ['production-schema'], input);
  }
  for (const unrelated of ['apps/whimwren-cloud/app/main.tsx', 'apps/whimwren-cloud/tests/home-project-create.test.mjs', 'kernel/domain/attempt-fsm.mjs']) {
    assert.deepEqual(selectSuites('migration-verify', [unrelated], 'linux').suites, [], unrelated);
  }
});

// A database test is selected by the files it imports: every repository file a moved database test reaches through a
// relative import (helpers, bundled worker code, kernel modules) must select production-schema.
test('every file a moved database test imports selects production-schema', () => {
  const specifiers = (source) => [...source.matchAll(/\b(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(?\s*['"]([^'"]+)['"]/g)]
    .map((match) => match[1] ?? match[2]).filter((spec) => spec.startsWith('.'));
  const seen = new Set();
  const roots = [...SUITE_COMMANDS['production-schema'].find(({ argv }) => argv.includes('--test-force-exit')).argv.filter((arg) => arg.endsWith('.test.mjs')).map((arg) => `apps/whimwren-cloud/${arg}`),
    'apps/whimwren-cloud/tests/integration-runtime-derivation-db.test.mjs', 'apps/whimwren-cloud/tests/db-security-hygiene-db.test.mjs'];
  const pending = roots.map((file) => inRoot(file));
  while (pending.length > 0) {
    const file = pending.pop();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const relative = path.relative(ROOT, file).split(path.sep).join('/');
    assert.deepEqual(selectSuites('migration-verify', [relative], 'linux').suites, ['production-schema'], relative);
    if (/\.(?:m?js|ts)$/.test(file)) pending.push(...specifiers(readFileSync(file, 'utf8')).map((spec) => path.resolve(path.dirname(file), spec)));
  }
  assert.ok(roots.length > 60 && seen.size > roots.length);
});

// PLAN-g4-red-merged-20261125 §2.2 (Task 4432ee9b): the checks only whimwren-g4-database.yml ran (plpgsql_check lint, pgTAP,
// PostgreSQL 17 backup coverage) run in production-schema, the suite of the required migration-verify, as one command on a
// real Supabase database, last; first with --observe. The files it runs and starts from select it.
const REAL_DATABASE = { cwd: 'apps/whimwren-cloud',
  argv: ['node', '../../scripts/ci/whimwren-real-database.mjs', '--observe', 'tests/production-backup-scope-db.test.mjs'] };

test('production-schema runs the real database checks last, selected by the files they run and start from', () => {
  assert.deepEqual(SUITE_COMMANDS['production-schema'].at(-1), REAL_DATABASE);
  for (const file of ['apps/whimwren-cloud/scripts/verify-production-backup-scope.mjs', 'apps/whimwren-cloud/tests/production-backup-scope-db.test.mjs',
    'scripts/ci/whimwren-real-database.mjs', 'scripts/ci/whimwren-real-database.test.mjs', 'scripts/ci/whimwren-g4-fresh-start.mjs',
    'scripts/ci/whimwren-local-migrate.mjs', 'apps/whimwren-cloud/supabase/tests/m1_runtime_contracts.test.sql']) {
    assert.ok(existsSync(inRoot(file)), `${file} exists`);
    assert.deepEqual(selectSuites('migration-verify', [file], 'linux').suites, ['production-schema'], file);
  }
});

// A script command's test file operands are files the command runs: coverage (check-tests-covered.mjs) counts them as run
// and --run-files runs the whole command for one. Any other second operand still leaves the command unplannable.
test('a node script command takes its script and its test file operands, nothing else', () => {
  const named = new Set(['apps/whimwren-cloud/tests/production-backup-scope-db.test.mjs', 'scripts/ci/whimwren-real-database.mjs']);
  const result = selection.filterCommand(REAL_DATABASE, REAL_DATABASE.argv, named);
  assert.deepEqual(result.accepts, ['scripts/ci/whimwren-real-database.mjs', 'apps/whimwren-cloud/tests/production-backup-scope-db.test.mjs']);
  assert.deepEqual(result.runs, [REAL_DATABASE.argv]);
  assert.deepEqual(result.matched, ['scripts/ci/whimwren-real-database.mjs', 'apps/whimwren-cloud/tests/production-backup-scope-db.test.mjs']);
  const drift = { cwd: 'apps/whimwren-cloud', argv: ['node', 'scripts/production-schema-drift.mjs', 'check', '--report', 'r.json'] };
  assert.deepEqual(selection.filterCommand(drift, drift.argv, new Set(['apps/whimwren-cloud/scripts/production-schema-drift.mjs'])),
    { runs: [], matched: [], accepts: [] });
  const one = { cwd: '.', argv: ['node', 'scripts/ci/check-cron-budget.mjs'] };
  assert.deepEqual(selection.filterCommand(one, one.argv, new Set(['scripts/ci/check-cron-budget.mjs'])),
    { runs: [one.argv], matched: ['scripts/ci/check-cron-budget.mjs'], accepts: ['scripts/ci/check-cron-budget.mjs'] });
});

// f7d96f7b：这两个数据库套件曾不在任何必需套件里，--run-files 抛 suite does not run；现在由 production-schema 执行。
test('交接与自动批准两个数据库套件由 production-schema 执行', () => {
  for (const file of ['apps/whimwren-cloud/tests/ci-admission-handover-db.test.mjs', 'apps/whimwren-cloud/tests/owner-auto-approve-db.test.mjs']) {
    assert.deepEqual(selectSuites('migration-verify', [file], 'linux').suites, ['production-schema'], file);
  }
});

// Every database test, like every other test file, runs in a required suite or is listed in ci-uncovered-tests.json with its
// kind, reason and Task: check-tests-covered.mjs (its test runs in whimwren-cloud) checks it; the database exemptions moved there.

test('单独改发布、构建、节点入口或迁移文件都执行真实舰队交付检查', () => {
  const file = 'apps/whimwren-cloud/tests/fleet-delivery-release-db.test.mjs';
  assert.ok(productionSchemaFiles().includes(file), file);
  const fleet = 'work/independent-ci-resident-v1/rollout/fleet';
  for (const input of [file, 'scripts/ci/whimwren-fleet-accept.mjs', `${fleet}/publish.mjs`,
    `${fleet}/delivery-preflight.mjs`, `${fleet}/universal.mjs`, `${fleet}/install.mjs`, `${fleet}/bootstrap.ps1`,
    'work/independent-ci-resident-v1/src/fleet-self-pull.mjs',
    'apps/whimwren-cloud/supabase/migrations/20261127120000_fleet_delivery_seal_v1.sql']) {
    assert.deepEqual(selectSuites('migration-verify', [input], 'linux').suites, ['production-schema'], input);
  }
});

// 2f404059：交付主文件只在 Linux 的 production-schema 跑，文件里按 win32 注册的安装器用例在 CI 上从没执行过。拆出的 Windows
// 文件由 fleet-contract（win32）执行；主文件留给上一代回放，不再按平台注册；每个文件只在一个平台、一个套件执行一次。
test('Windows 安装器用例拆到 fleet-contract 执行，交付主文件留在 production-schema 且不按平台注册（2f404059）', () => {
  const delivery = cloudPathIn(ROOT, 'apps/whimwren-cloud/tests/fleet-delivery-release-db.test.mjs');
  const windows = cloudPathIn(ROOT, 'apps/whimwren-cloud/tests/fleet-installer-windows-db.test.mjs');
  const shared = cloudPathIn(ROOT, 'apps/whimwren-cloud/tests/fleet-delivery-db-fixture.mjs');
  assert.deepEqual([...selection.planFiles('fleet-contract', { root: ROOT, files: [windows] }).named], [windows]);
  assert.deepEqual([...selection.planFiles('production-schema', { root: ROOT, files: [delivery] }).named], [delivery]);
  for (const input of ['work/independent-ci-resident-v1/rollout/fleet/package-lifecycle.ps1', windows, shared]) {
    assert.ok(selectSuites('ci-suites', [input], 'win32').suites.includes('fleet-contract'), input);
  }
  assert.deepEqual(selectSuites('migration-verify', [shared], 'linux').suites, ['production-schema']);
  assert.doesNotMatch(readFileSync(inRoot(delivery), 'utf8'), /process\.platform/);
  const runners = (file) => Object.entries(SUITE_COMMANDS).filter(([, commands]) => commands.some(({ cwd, argv }) =>
    argv.some((arg) => cloudPathIn(ROOT, path.posix.join(cwd, arg)) === file))).map(([id]) => id);
  assert.deepEqual(runners(windows), ['fleet-contract']);
  assert.deepEqual(runners(delivery), ['production-schema']);
  assert.deepEqual(suitePlatforms('fleet-contract'), ['win32']);
  assert.deepEqual(suitePlatforms('production-schema'), ['linux']);
});

test('单独改 bootstrap 或安装入口会执行 Windows 舰队安装前置检查', () => {
  const resident = 'work/independent-ci-resident-v1';
  const testFile = 'rollout/test/fleet-delivery-windows.test.mjs';
  for (const input of ['rollout/fleet/bootstrap.ps1', 'rollout/fleet/install.mjs', 'windows/install-resident.ps1',
    'reinstall/launcher/generate.py', testFile]) {
    const { suites } = selectSuites('ci-suites', [`${resident}/${input}`], 'win32');
    assert.ok(suites.includes('resident-node'), input);
  }
  assert.ok(SUITE_COMMANDS['resident-node'].some(({ cwd, argv }) =>
    cwd === resident && expandArgv(argv, { cwd: inRoot(cwd) }).includes(testFile)), testFile);
});

test('a migration selects the production-schema check; ordinary documentation selects only the application check', (t) => {
  assert.deepEqual(selectSuites('migration-verify', ['apps/whimwren-cloud/supabase/migrations/20261101000000_x.sql']).suites,
    ['production-schema']);
  assert.deepEqual(selectSuites('migration-verify', ['apps/whimwren-cloud/supabase/ledger/production-history.json']).suites,
    ['production-schema']);
  // Invariant DB tests on the migrated database: run with every migration change and with their own tests.
  assert.deepEqual(selectSuites('migration-verify', ['apps/whimwren-cloud/tests/ci-scan-start-native-db.test.mjs']).suites,
    ['production-schema']);
  assert.deepEqual(selectSuites('migration-verify', ['apps/whimwren-cloud/tests/storage-runtime-authority-db.test.mjs']).suites,
    ['production-schema']);
  assert.deepEqual(selectSuites('migration-verify', ['apps/whimwren-cloud/tests/work-claims-pr-end-release-db.test.mjs']).suites,
    ['production-schema']);
  for (const file of ['ci-connection-self-db.test.mjs', 'fixtures/ci-connection-self-v1.json',
    'merge-train-rollout-db.test.mjs', 'merge-train-handover-db.test.mjs', 'merge-train-landing-db.test.mjs',
    'train-executor-db.test.mjs', 'ci-flaky-quarantine-db.test.mjs', 'train-parallel-bisect-db.test.mjs',
    'hosted-identity-db.test.mjs']) {
    assert.deepEqual(selectSuites('migration-verify', ['apps/whimwren-cloud/tests/' + file]).suites, ['production-schema']);
  }
  const scanStart = SUITE_COMMANDS['production-schema'].find(({ argv }) => argv[1] === '--test' && argv.includes('{db-concurrency}'));
  assert.equal(scanStart.cwd, 'apps/whimwren-cloud');
  t.mock.method(os, 'availableParallelism', () => 16);
  assert.deepEqual(expandArgv(scanStart.argv, { cwd: scanStart.cwd }), ['node', '--test', '--test-concurrency=4',
    'tests/ci-scan-start-native-db.test.mjs', 'tests/ci-scan-start-batch-key-db.test.mjs', 'tests/fleet-delivery-release-db.test.mjs',
    'tests/fleet-delivery-release-db-2.test.mjs', 'tests/ci-node-binding-rebind-db.test.mjs',
    'tests/ci-connection-self-db.test.mjs', 'tests/binding-role-single-reader-db.test.mjs',
    'tests/integration-runtime-derivation-db.test.mjs', 'tests/db-security-hygiene-db.test.mjs',
    'tests/storage-runtime-authority-db.test.mjs', 'tests/work-claims-pr-end-release-db.test.mjs',
    'tests/work-claims-handover-activation-db.test.mjs', 'tests/work-claims-handover-execution-db.test.mjs',
    'tests/merge-train-rollout-db.test.mjs', 'tests/merge-train-handover-db.test.mjs', 'tests/merge-train-landing-db.test.mjs',
    'tests/train-executor-db.test.mjs', 'tests/train-executor-db-2.test.mjs', 'tests/train-executor-db-3.test.mjs',
    'tests/train-executor-db-4.test.mjs', 'tests/ci-flaky-quarantine-db.test.mjs', 'tests/train-parallel-bisect-db.test.mjs',
    'tests/merge-train-view-db.test.mjs', 'tests/hosted-identity-db.test.mjs',
    'tests/fleet-version-order-db.test.mjs',
    'tests/fleet-version-gates-db.test.mjs', 'tests/fleet-evidence-window-db.test.mjs',
    'tests/credential-prefix-db.test.mjs']);
  const docs = selectSuites('migration-verify', ['docs/README.md']);
  assert.deepEqual(docs.suites, []);
  assert.match(docs.reason, /no file this check covers changed/);
  // 068fad9e: a Worker file now selects fleet-contract (the splice test bundles the Worker's closure, registered
  // under apps/whimwren-cloud/worker/**); a documentation change alone still selects no ci-suites suite.
  assert.deepEqual(selectSuites('ci-suites', ['docs/README.md']).suites, []);
  assert.deepEqual(selectSuites('ci-suites', ['docs/README.md', 'apps/whimwren-cloud/worker/index.ts']).suites, ['fleet-contract']);
  assert.deepEqual(selectSuites('whimwren-cloud-tests', ['docs/README.md']).suites, ['whimwren-cloud']);
  assert.deepEqual(selectSuites('whimwren-cloud-tests', []).suites, []);
});

for (const [cpus, concurrency] of [[16, 4], [4, 2], [64, 4], [15, 3]]) {
  test(`production-schema runs both database test commands at concurrency ${concurrency} with ${cpus} CPUs`, (t) => {
    t.mock.method(os, 'availableParallelism', () => cpus);
    const calls = [];
    const spawn = (command, args) => {
      calls.push([command, ...args]);
      return { status: 0 };
    };
    assert.equal(executeSuite('production-schema', { root: ROOT, env: { CI_BASE_SHA: 'b' }, spawn, log }), 0);
    assert.deepEqual(calls.filter((argv) => argv.includes('{db-concurrency}') || argv.some((arg) => arg.startsWith('--test-concurrency')))
      .map((argv) => argv.filter((arg) => arg.startsWith('--test-concurrency'))),
      [[`--test-concurrency=${concurrency}`], [`--test-concurrency=${concurrency}`]]);
  });
}

// FABLE-ci-10min-20261119 7.3: the unit tests run at the database tests' concurrency in a hosted job (GITHUB_ACTIONS) and at
// run-tests.mjs's default 2 elsewhere, as the local limits assume.
for (const [actions, cpus, concurrency] of [[true, 16, 4], [false, 16, 2], [true, 4, 2]]) {
  test(`whimwren-cloud runs its unit tests at concurrency ${concurrency} with ${cpus} CPUs ${actions ? 'in a hosted job' : 'outside Actions'}`, (t) => {
    t.mock.method(os, 'availableParallelism', () => cpus);
    const unit = SUITE_COMMANDS['whimwren-cloud'].find((command) => command.known === 'whimwren-cloud');
    assert.deepEqual(unit.argv.slice(0, 3), ['node', 'scripts/run-tests.mjs', '--test']);
    const argv = selection.commandArgv(unit, { cwd: inRoot(unit.cwd), root: ROOT, hosted: actions,
      listUnit: () => ['tests/u.test.mjs'] });
    assert.deepEqual(argv.filter((arg) => arg.startsWith('--test-concurrency')), [`--test-concurrency=${concurrency}`]);
    assert.equal(selection.testConcurrency(cpus), Math.max(2, Math.min(4, Math.floor(cpus / 4))));
  });
}

test('the candidate expands {unit-concurrency} as the trusted side does in a hosted job: the command adds nothing', (t) => {
  // The candidate's child has no GITHUB_ACTIONS (test-env.mjs): the trusted side passes the job's kind and core count.
  t.mock.method(os, 'availableParallelism', () => 16);
  const { root, dir, change } = candidateSelector(t);
  writeFileSync(path.join(dir, 'retrigger-counter.test.mjs'), '');
  const command = { cwd: '.', argv: ['node', '--test', '{unit-concurrency}', 'scripts/ci/retrigger-counter.test.mjs'] };
  change('retrigger-counter', [command]);
  assert.deepEqual([...selection.requiredCommands('retrigger-counter', root, { baseline: [command], env: { GITHUB_ACTIONS: 'true' } })], [command]);
  assert.deepEqual(expandArgv(command.argv, { cwd: root, hosted: true }).slice(2, 3), ['--test-concurrency=4']);
});

test('outputs name every suite of the check', () => {
  const lines = outputLines('ci-suites', { suites: ['offline-drill'] });
  assert.equal(lines[0], 'suites=["offline-drill"]');
  assert.equal(lines[1], 'app_deps=[]');
  assert.ok(lines.includes('run_offline_drill=true'));
  assert.ok(lines.includes('run_resident_node=false'));
  assert.equal(lines.length, 2 + Object.keys(SUITES['ci-suites']).length);
  assert.ok(outputLines('ci-suites', { suites: ['offline-drill', 'pinned-registries'] }).includes('app_deps=["apps/whimwren-cloud"]'));
});

// Whimwren Task 10399304: a suite the selection says needs an application's dependencies (SUITE_APP_DEPENDENCIES) is run only
// by a job that installs them first and tells the suite so (APP_DEPS_MARKER). Every workflow GitHub runs is read, so a new
// suite with such a need, or a suite moved to another job or workflow, cannot run where nothing installs what it needs.
// The step runs in every run (no if:): a required primary's registered steps must all succeed in the execution proof
// (whimwren-gated-proof.mjs), so a step that is skipped when no selected suite needs dependencies would make every such run
// unqualified. It decides from the selection's app_deps itself, with exactly the reviewed script below.
const APP_DEPS_STEP = 'Install the application dependencies the selected suites need';

const appDepsEnv = (id) => 'APP_DEPS: ${{ steps.' + id + '.outputs.app_deps }}';

const APP_DEPS_RUN = [
  `apps=$(node -e 'for (const a of JSON.parse(process.env.APP_DEPS || "[]")) console.log(a)')`,
  'if [ -z "$apps" ]; then',
  '  echo "No selected suite needs application dependencies; nothing installed."',
  '  exit 0',
  'fi',
  'for app in $apps; do',
  '  node trusted/scripts/ci/ci-deps.mjs install "candidate/$app"',
  'done',
  `echo "${selection.APP_DEPS_MARKER}=1" >> "$GITHUB_ENV"`,
  // Whimwren 改名 B4: the old marker too, while a trusted entry that predates the rename reads only it.
  `echo "${selection.LEGACY_APP_DEPS_MARKER}=1" >> "$GITHUB_ENV"`,
].join('\n');

function workflowJobs(text) {
  const body = text.slice(text.indexOf('\njobs:\n') + 1);
  const parts = body.split(/\n {2}([a-z][a-z0-9_-]*):\n/);
  const jobs = [];
  for (let i = 1; i < parts.length; i += 2) {
    const job = parts[i + 1];
    // runs-on is a self-hosted label list ([self-hosted, Windows, ...]) or one GitHub-hosted image label (windows-2025,
    // ubuntu-24.04): a hosted Windows image is a Windows job too, so it is held to the Windows suites only.
    const runsOn = /\n {4}runs-on: (.+)/.exec(`\n${job}`)?.[1].trim() ?? '';
    // 丁′: a route from place is one group of the placement table; its node labels say the platform.
    const placed = /^\$\{\{ fromJSON\(needs\.place\.outputs\.([a-z_]+)\) \}\}$/.exec(runsOn)?.[1];
    const labels = (placed ? [...REQUIRED_RUNS_ON[placed].node] : (/^\[([^\]]+)\]/.exec(runsOn)?.[1] ?? runsOn).split(','))
      .map((label) => label.trim())
      .map((label) => (/^windows-/i.test(label) ? 'Windows' : label));
    // A step may be a YAML alias of an anchored step (&prepare-linux-git, task 5f2ab233): it is read as that step.
    const steps = job.split(/\n {6}- /).slice(1).map((raw) => {
      const alias = /^\*([A-Za-z0-9_-]+)\s*(?:\n|$)/.exec(raw)?.[1];
      const at = alias ? text.indexOf(`\n      - &${alias}\n`) : -1;
      assert.ok(!alias || at >= 0, `alias *${alias} has no anchor`);
      const step = (alias ? text.slice(at + '\n      - '.length).split(/\n {6}- /)[0] : raw).replace(/^&[A-Za-z0-9_-]+\n {8}/, '');
      const run = /(?:^|\n) {8}run: \|\n((?: {10}.*\n?| *\n)+)/.exec(step)?.[1].replace(/^ {10}/gm, '').trimEnd()
        ?? /(?:^|\n) {8}run: (.+)/.exec(step)?.[1];
      return { text: step, name: /^name: (.+)/.exec(step)?.[1] ?? null, id: /(?:^|\n) {8}id: (\S+)/.exec(step)?.[1] ?? null,
        condition: /(?:^|\n) {8}if: (.+)/.exec(step)?.[1] ?? null, run };
    });
    jobs.push({ name: parts[i], platform: labels.includes('Windows') ? 'win32' : (!placed && runsOn.includes('${{') ? 'both' : 'linux'), text: job, steps });
  }
  return jobs;
}

// Whimwren Task 15a422bb, 242c07a6: a job whose run step takes the suite from a variable (whimwren-boarding.yml's affected parts:
// --run "$suite", --run-files $suite, from the PLAN they read; whimwren-targeted-tests.yml's hosted job: --run-files $env:SUITE,
// from the dispatch; or an expression in the command, ${{ matrix.suite }}) can run any suite of its platform, so it is held to
// the step too, whatever the variable is called. Its checkout is the candidate's alone (no trusted copy), so its step is the
// boarding form below; the step that selects reads what the run reads. Missing on affected-part-windows, fleet-contract failed
// to import embedded-postgres (run 47414219037, job 145325871604); the same on the targeted hosted job (run 47420834398).
// This is the one place the rule is decided; no other test file holds a copy of it.
const PLAN_DRIVEN_RUN = / --run(?:-files)?(?:\s+|=)["'(@]*\$/;

const planDriven = (step) => PLAN_DRIVEN_RUN.test(step.run ?? '');

const PLAN_APP_DEPS_STEP = 'Install the application dependencies the affected suites need';

const PLAN_APP_DEPS_RUN = [
  'set -euo pipefail',
  `apps=$(node -e 'for (const a of JSON.parse(process.env.APP_DEPS || "[]")) console.log(a)')`,
  'if [ -z "$apps" ]; then',
  '  echo "No selected suite needs application dependencies; nothing installed."',
  '  exit 0',
  'fi',
  'for app in $apps; do',
  '  node scripts/ci/ci-deps.mjs install "$app"',
  'done',
  `echo "${selection.APP_DEPS_MARKER}=1" >> "$GITHUB_ENV"`,
  // Whimwren 改名 B4: the old marker too, while a trusted entry that predates the rename reads only it.
  `echo "${selection.LEGACY_APP_DEPS_MARKER}=1" >> "$GITHUB_ENV"`,
].join('\n');

const stepEnv = (step, name) => new RegExp(`\\n {10}${name}: (.+)`).exec(`\n${step.text}`)?.[1] ?? null;

const stepEnvEntries = (step) => {
  const body = `\n${step.text}`.split('\n        env:\n')[1];
  if (body === undefined) return [];
  const entries = [];
  for (const line of body.split('\n')) {
    if (!/^ {10}/.test(line)) break;
    const entry = /^ {10}([A-Za-z_][A-Za-z0-9_]*): (.+)$/.exec(line);
    if (entry) entries.push([entry[1], entry[2].trim()]);
  }
  return entries;
};

const stepFlag = (step) => /(?:^|\n) {8}continue-on-error: (.+)/.exec(step.text)?.[1] ?? null;

function planAppDependencyFindings(where, job, apps, needing) {
  const findings = [];
  const install = job.steps.findIndex((step) => step.name === PLAN_APP_DEPS_STEP);
  const run = job.steps.findIndex(planDriven);
  if (install < 0) return [`${where}: can run ${needing}, which need ${apps.join(', ')}, and has no step "${PLAN_APP_DEPS_STEP}"`];
  const step = job.steps[install];
  if (step.condition !== null) findings.push(`${where}: "${PLAN_APP_DEPS_STEP}" has a condition (${step.condition}); it must run every time`);
  if (stepFlag(step) !== null) findings.push(`${where}: "${PLAN_APP_DEPS_STEP}" has continue-on-error (${stepFlag(step)}); a failed install must fail the job`);
  if (step.run !== PLAN_APP_DEPS_RUN) findings.push(`${where}: "${PLAN_APP_DEPS_STEP}" is not the reviewed script`);
  const select = job.steps.findIndex((s) => s.id && /\bappDependencies\(/.test(s.run ?? ''));
  if (select < 0) return [...findings, `${where}: has no step with an id that selects the plan's application dependencies (appDependencies)`];
  const selectId = job.steps[select].id;
  if (stepEnv(step, 'APP_DEPS') !== `\${{ steps.${selectId}.outputs.app_deps }}`) findings.push(`${where}: "${PLAN_APP_DEPS_STEP}" does not read the selection's app_deps`);
  const selecting = job.steps[select];
  if (selecting.condition !== null) findings.push(`${where}: the step that selects (${selectId}) has a condition (${selecting.condition}); it must run every time`);
  if (stepFlag(selecting) !== null) findings.push(`${where}: the step that selects (${selectId}) has continue-on-error (${stepFlag(selecting)}); a failed selection must fail the job`);
  const reads = stepEnvEntries(selecting).filter(([, value]) => value.includes('${{'));
  const running = new Map(stepEnvEntries(job.steps[run]));
  if (reads.length === 0) findings.push(`${where}: the step that selects (${selectId}) reads no plan or suite the run reads`);
  for (const [key, value] of reads) {
    if (running.get(key) !== value) findings.push(`${where}: the step that selects (${selectId}) reads ${key}=${value}, the step that runs does not read it`);
  }
  if (install < select) findings.push(`${where}: "${PLAN_APP_DEPS_STEP}" does not come after the step that selects the suites (${selectId})`);
  if (install > run) findings.push(`${where}: "${PLAN_APP_DEPS_STEP}" does not come before the step that runs the suites`);
  return findings;
}

// A runs-on that is an expression other than a placed route (${{ matrix.os }}) can land on either platform: both are held.
const runsOnPlatform = (id, job) => (job.platform === 'both' ? suitePlatforms(id).length > 0 : suitePlatforms(id).includes(job.platform));

function appDependencyFindings(file, text) {
  const findings = [];
  for (const job of workflowJobs(text)) {
    const suites = new Set();
    for (const [, check] of job.text.matchAll(/ --(?:check|run-selected) ([a-z][a-z-]*)\b/g)) {
      for (const id of Object.keys(SUITES[check] ?? {})) if (runsOnPlatform(id, job)) suites.add(id);
    }
    for (const [, id] of job.text.matchAll(/ --run ([a-z][a-z-]*)\b/g)) if (SUITE_COMMANDS[id]) suites.add(id);
    const planned = job.steps.some(planDriven);
    if (planned) for (const id of Object.keys(SUITE_COMMANDS)) if (runsOnPlatform(id, job)) suites.add(id);
    const apps = selection.appDependencies([...suites]);
    if (apps.length === 0) continue;
    const where = `${file} ${job.name}`;
    if (planned) {
      findings.push(...planAppDependencyFindings(where, job, apps, [...suites].filter((id) => selection.SUITE_APP_DEPENDENCIES[id]).join(', ')));
      continue;
    }
    const install = job.steps.findIndex((step) => step.name === APP_DEPS_STEP);
    const run = job.steps.findIndex((step) => / --run(-selected)? /.test(step.run ?? ''));
    // The step that writes app_deps: the selection's --check, with an id its output is read by.
    const select = job.steps.findIndex((step) => / --check [a-z][a-z-]*\b/.test(step.run ?? '') && step.id);
    const needing = [...suites].filter((id) => selection.SUITE_APP_DEPENDENCIES[id]).join(', ');
    if (install < 0) {
      findings.push(`${where}: can run ${needing}, which need ${apps.join(', ')}, and has no step "${APP_DEPS_STEP}"`);
      continue;
    }
    const step = job.steps[install];
    if (step.condition !== null) findings.push(`${where}: "${APP_DEPS_STEP}" has a condition (${step.condition}); it must run every time`);
    if (select < 0) {
      findings.push(`${where}: has no step with an id that selects the suites with --check, so nothing writes app_deps`);
      continue;
    }
    const selectId = job.steps[select].id;
    if (!step.text.includes(`\n        env:\n          ${appDepsEnv(selectId)}\n`)) findings.push(`${where}: "${APP_DEPS_STEP}" does not read the selection's app_deps`);
    if (step.run !== APP_DEPS_RUN) findings.push(`${where}: "${APP_DEPS_STEP}" is not the reviewed script`);
    if (install < select) findings.push(`${where}: "${APP_DEPS_STEP}" does not come after the step that selects the suites (${selectId})`);
    if (run < 0 || install > run) findings.push(`${where}: "${APP_DEPS_STEP}" does not come before the step that runs the suites`);
  }
  return findings;
}

const workflowFiles = () => readdirSync(inRoot('.github', 'workflows')).filter((name) => /\.ya?ml$/.test(name)).sort()
  .map((name) => `.github/workflows/${name}`);

test('every job of any workflow that can run a suite needing application dependencies installs them first, every time, and sets the marker', () => {
  const findings = workflowFiles().flatMap((file) => appDependencyFindings(file, readFileSync(inRoot(file), 'utf8')));
  assert.deepEqual(findings, []);
  // The guard sees the jobs, and each way to break the step is a finding.
  const file = '.github/workflows/whimwren-required-tests.yml';
  const text = readFileSync(inRoot(file), 'utf8');
  const step = `      - name: ${APP_DEPS_STEP}\n`;
  assert.ok(text.includes(step));
  const broken = (edit) => appDependencyFindings('w', edit(text)).map((finding) => finding.split(': ').slice(1).join(': '));
  assert.deepEqual(broken((t) => t.replace(APP_DEPS_STEP, 'Install something')), [`can run pinned-registries, which need apps/whimwren-cloud, and has no step "${APP_DEPS_STEP}"`]);
  assert.deepEqual(broken((t) => t.replace(step, `${step}        if: steps.select.outputs.app_deps == '[]'\n`)),
    [`"${APP_DEPS_STEP}" has a condition (steps.select.outputs.app_deps == '[]'); it must run every time`]);
  assert.deepEqual(broken((t) => t.replace(`${selection.APP_DEPS_MARKER}=1`, 'X=1')), [`"${APP_DEPS_STEP}" is not the reviewed script`]);
  assert.deepEqual(broken((t) => t.replace(appDepsEnv('select'), 'APP_DEPS: "[]"')), [`"${APP_DEPS_STEP}" does not read the selection's app_deps`]);
  assert.deepEqual(broken((t) => t.replace('APP_DEPS: ${{ steps.select.outputs.app_deps }}', 'APP_DEPS: ${{ steps.other.outputs.app_deps }}')),
    [`"${APP_DEPS_STEP}" does not read the selection's app_deps`]);
  // Moved before the step that selects (its app_deps output does not exist yet there), it never installs (Codex re-review).
  const start = text.indexOf(step), end = text.indexOf('\n      - ', start + step.length) + 1;
  const selectAt = text.indexOf('      - name: Select suites\n', text.indexOf('\n  ci-suites:\n'));
  assert.ok(start > selectAt && selectAt > 0);
  const moved = text.slice(0, selectAt) + text.slice(start, end) + text.slice(selectAt, start) + text.slice(end);
  assert.deepEqual(appDependencyFindings('w', moved).map((finding) => finding.split(': ').slice(1).join(': ')),
    [`"${APP_DEPS_STEP}" does not come after the step that selects the suites (select)`]);
  // A third workflow that runs such a suite is read too.
  const third = 'name: third\non:\n  pull_request:\njobs:\n  other:\n    runs-on: [self-hosted, Linux]\n    steps:\n'
    + '      - name: Run\n        run: node trusted/scripts/ci/ci-required-selection.mjs --run pinned-registries --root candidate\n';
  assert.deepEqual(appDependencyFindings('third.yml', third), [`third.yml other: can run pinned-registries, which need apps/whimwren-cloud, and has no step "${APP_DEPS_STEP}"`]);
  // A job on a GitHub-hosted image label is classified by that label: windows-2025 runs only the Windows suites (of them
  // only fleet-contract and fleet-publish-chain need the application dependencies, task 976a131c), ubuntu-24.04 runs the Linux ones; each is held
  // to the step for what it can run (Task 04f9b91b).
  const hosted = (label) => 'name: hosted\non:\n  pull_request:\njobs:\n  suites:\n    runs-on: ' + label + '\n    steps:\n'
    + '      - name: Run\n        run: node trusted/scripts/ci/ci-required-selection.mjs --run-selected ci-suites --root candidate\n';
  const windowsFinding = [`hosted.yml suites: can run fleet-contract, fleet-publish-chain, which need apps/whimwren-cloud, and has no step "${APP_DEPS_STEP}"`];
  assert.deepEqual(appDependencyFindings('hosted.yml', hosted('windows-2025')), windowsFinding);
  assert.deepEqual(appDependencyFindings('hosted.yml', hosted('[self-hosted, Windows, X64]')), windowsFinding);
  assert.deepEqual(appDependencyFindings('hosted.yml', hosted('ubuntu-24.04')), [`hosted.yml suites: can run pinned-registries, which need apps/whimwren-cloud, and has no step "${APP_DEPS_STEP}"`]);
  // The marker reaches the suites' processes through the environment the selection gives them.
  assert.equal(selection.testEnv({ [selection.APP_DEPS_MARKER]: '1' })[selection.APP_DEPS_MARKER], '1');
  assert.equal(selection.testEnv({ [selection.LEGACY_APP_DEPS_MARKER]: '1' })[selection.LEGACY_APP_DEPS_MARKER], '1', 'the old marker too');
  // Task 15a422bb: a job that runs a plan's suites (--run "$suite", --run-files $suite) can run every suite of its platform.
  const planned = (label, run) => 'name: planned\non:\n  pull_request:\njobs:\n  part:\n    runs-on: ' + label + '\n    steps:\n'
    + '      - name: Run\n        env:\n          PLAN: ${{ needs.affected-plan.outputs.windows_plan }}\n'
    + '        run: node scripts/ci/ci-required-selection.mjs ' + run + '\n';
  const plannedStep = `and has no step "${PLAN_APP_DEPS_STEP}"`;
  assert.deepEqual(appDependencyFindings('p.yml', planned('windows-2025', '--run $suite --root .')),
    [`p.yml part: can run fleet-contract, fleet-publish-chain, which need apps/whimwren-cloud, ${plannedStep}`]);
  assert.deepEqual(appDependencyFindings('p.yml', planned('windows-2025', '--run-files $suite @files --only-named')),
    [`p.yml part: can run fleet-contract, fleet-publish-chain, which need apps/whimwren-cloud, ${plannedStep}`]);
  assert.deepEqual(appDependencyFindings('p.yml', planned('ubuntu-24.04', '--run "$suite" --root .')),
    [`p.yml part: can run pinned-registries, which need apps/whimwren-cloud, ${plannedStep}`]);
  // Each way to break the boarding form is a finding, on both affected parts.
  const boarding = readFileSync(inRoot('.github/workflows/whimwren-boarding.yml'), 'utf8');
  const parts = (t) => appDependencyFindings('b', t).map((finding) => finding.split(': ').slice(1).join(': '));
  const planStep = `      - name: ${PLAN_APP_DEPS_STEP}\n`;
  assert.equal(boarding.split(planStep).length - 1, 2, 'both affected parts install');
  assert.deepEqual(parts(boarding.replaceAll(planStep, '      - name: Install something\n')),
    [`can run pinned-registries, which need apps/whimwren-cloud, ${plannedStep}`, `can run fleet-contract, fleet-publish-chain, which need apps/whimwren-cloud, ${plannedStep}`]);
  assert.deepEqual(parts(boarding.replaceAll(planStep, `${planStep}        if: steps.select.outputs.app_deps != '[]'\n`)),
    [`"${PLAN_APP_DEPS_STEP}" has a condition (steps.select.outputs.app_deps != '[]'); it must run every time`,
      `"${PLAN_APP_DEPS_STEP}" has a condition (steps.select.outputs.app_deps != '[]'); it must run every time`]);
  assert.deepEqual(parts(boarding.replaceAll(`echo "${selection.APP_DEPS_MARKER}=1"`, 'echo "X=1"')),
    [`"${PLAN_APP_DEPS_STEP}" is not the reviewed script`, `"${PLAN_APP_DEPS_STEP}" is not the reviewed script`]);
  // The Windows part selecting from the Linux plan would install nothing for fleet-contract.
  const windowsAt = boarding.indexOf('\n  affected-part-windows:\n');
  const crossed = boarding.slice(0, windowsAt) + boarding.slice(windowsAt)
    .replace('PLAN: ${{ needs.affected-plan.outputs.windows_plan }}', 'PLAN: ${{ needs.affected-plan.outputs.linux_plan }}');
  assert.deepEqual(parts(crossed), ['the step that selects (select) reads PLAN=${{ needs.affected-plan.outputs.linux_plan }}, the step that runs does not read it']);
});

// Whimwren Task 242c07a6: a job that takes its suite from a variable (--run "$suite", --run-files $env:SUITE, --run "${{ matrix.suite }}")
// is held to the one rule above whatever the variable is called or where it comes from; the rule also fails a step that can
// fail silently (continue-on-error) or be skipped (a condition on the step that selects), and reads the suite the run reads.
test('a job that takes its suite from a variable is held to the same application dependency rule as one that names it', () => {
  const targeted = readFileSync(inRoot('.github/workflows/whimwren-targeted-tests.yml'), 'utf8');
  const msgs = (t) => appDependencyFindings('t.yml', t).map((finding) => finding.split(': ').slice(1).join(': '));
  assert.deepEqual(msgs(targeted), []);
  const planStep = `      - name: ${PLAN_APP_DEPS_STEP}\n`;
  const selectStep = '      - name: Select the application dependencies the affected suites need\n        id: select\n';
  assert.ok(targeted.includes(planStep) && targeted.includes(selectStep));
  const needing = 'can run fleet-contract, fleet-publish-chain, which need apps/whimwren-cloud';
  // The suite from the environment ($env:SUITE, no plan): no install step.
  const start = targeted.indexOf(planStep), end = targeted.indexOf('\n      - ', start + planStep.length) + 1;
  assert.deepEqual(msgs(targeted.slice(0, start) + targeted.slice(end)), [`${needing}, and has no step "${PLAN_APP_DEPS_STEP}"`]);
  // The suite as an expression in the command (matrix, inputs) is no less a variable.
  const inline = (suite) => 'name: inline\non:\n  pull_request:\njobs:\n  part:\n    runs-on: windows-2025\n    steps:\n'
    + '      - name: Run\n        run: node scripts/ci/ci-required-selection.mjs --run ' + suite + ' --root .\n';
  assert.deepEqual(msgs(inline('${{ matrix.suite }}')), [`${needing}, and has no step "${PLAN_APP_DEPS_STEP}"`]);
  assert.deepEqual(msgs(inline('"${{ inputs.suite }}"')), [`${needing}, and has no step "${PLAN_APP_DEPS_STEP}"`]);
  // A failed install that does not fail the job runs the suite without what it needs.
  assert.deepEqual(msgs(targeted.replace(planStep, `${planStep}        continue-on-error: true\n`)),
    [`"${PLAN_APP_DEPS_STEP}" has continue-on-error (true); a failed install must fail the job`]);
  // A selection that is skipped or may fail writes no app_deps, so nothing is installed.
  assert.deepEqual(msgs(targeted.replace(selectStep, `${selectStep}        if: inputs.suite != ''\n`)),
    ["the step that selects (select) has a condition (inputs.suite != ''); it must run every time"]);
  assert.deepEqual(msgs(targeted.replace(selectStep, `${selectStep}        continue-on-error: true\n`)),
    ['the step that selects (select) has continue-on-error (true); a failed selection must fail the job']);
  // The selection must read the suite the run reads.
  const reads = '        env:\n          SUITE: ${{ inputs.suite }}\n        run: |\n          set -euo pipefail\n          node --input-type=module';
  assert.ok(targeted.includes(reads));
  assert.deepEqual(msgs(targeted.replace(reads, reads.replace('inputs.suite', 'inputs.base'))),
    ['the step that selects (select) reads SUITE=${{ inputs.base }}, the step that runs does not read it']);
});

// Review of 242c07a6: a runs-on that is an expression other than a placed route lands on either platform, and the value of
// --run/--run-files is a variable however it is written.
const exprJob = (runsOn, run) => ['name: expr', 'on:', '  pull_request:', 'jobs:', '  part:', '    runs-on: ' + runsOn, '    steps:',
  '      - name: Run', '        run: ' + run, ''].join('\n');

const exprMsgs = (runsOn, run) => appDependencyFindings('t.yml', exprJob(runsOn, run)).map((finding) => finding.split(': ').slice(1).join(': '));

const noStep = (suites) => [`can run ${suites}, which need apps/whimwren-cloud, and has no step "${PLAN_APP_DEPS_STEP}"`];

test('runs-on an expression that is not a placed route is held to the suites of both platforms', () => {
  assert.deepEqual(exprMsgs('${{ matrix.os }}', 'node scripts/ci/ci-required-selection.mjs --run "$suite" --root .'), noStep('pinned-registries, fleet-contract, fleet-publish-chain'));
});

test('a PowerShell sub-expression suite name is a variable', () => {
  assert.deepEqual(exprMsgs('windows-2025', '& node scripts/ci/ci-required-selection.mjs --run "$($row.suite)" --root .'), noStep('fleet-contract, fleet-publish-chain'));
});

test('--run=$s and two spaces before the suite are variables', () => {
  assert.deepEqual(exprMsgs('windows-2025', 'node scripts/ci/ci-required-selection.mjs --run=$s --root .'), noStep('fleet-contract, fleet-publish-chain'));
  assert.deepEqual(exprMsgs('windows-2025', 'node scripts/ci/ci-required-selection.mjs --run  $s --root .'), noStep('fleet-contract, fleet-publish-chain'));
});

// The execution proof requires every registered step of a required primary to succeed (whimwren-gated-proof.mjs); only
// migration-verify's steps have an independent applicability branch there. A conditional step anywhere else must have a
// condition that holds in every run, or a run that legitimately skips it is never qualified (Codex review of 10399304, high 2).
test('the required primaries have no conditional step that a run can skip, except where the execution proof expects it', () => {
  const file = '.github/workflows/whimwren-required-tests.yml';
  const jobs = workflowJobs(readFileSync(inRoot(file), 'utf8'));
  // whimwren-cloud-tests selects whimwren-cloud for every change, so its run_whimwren_cloud condition always holds.
  // These two jobs name their one suite in the workflow (its dependencies, timeout and the execution proof's conditional
  // steps) and run no other: a new suite goes to ci-suites (FABLE-new-suite-run-points-20261121 §2).
  assert.deepEqual(SUITES['whimwren-cloud-tests'], { 'whimwren-cloud': ['**'] },
    'the whimwren-cloud-tests job names its suite in the workflow and runs no other: add a new suite to ci-suites');
  assert.deepEqual(Object.keys(SUITES['migration-verify']), ['production-schema'],
    'the migration-verify job names its suite in the workflow and runs no other: add a new suite to ci-suites');
  const verdict = 'Confirm merge train test failure';
  // Task 5f2ab233: the declared Git is prepared on a hosted machine only (a node runner has it; the selection's entry
  // checks it on both). Since 丁′ the execution proof registers neither required-test workflow (task b89cb5ae).
  const git = { 'Prepare declared Git': "runner.environment == 'github-hosted'" };
  const expected = {
    'whimwren-cloud-tests': { ...git, 'Install from lockfile': "steps.select.outputs.run_whimwren_cloud == 'true'",
      'Lint, ledger, typecheck, build and unit tests': "steps.select.outputs.run_whimwren_cloud == 'true'", [verdict]: '>-' },
    'ci-suites': { ...git, [verdict]: '>-' },
    'migration-verify': { ...git, 'Install from lockfile': "steps.select.outputs.run_production_schema == 'true'",
      'Verify migrations on the production schema': "steps.select.outputs.run_production_schema == 'true'",
      'Not affected': "steps.select.outputs.run_production_schema != 'true'", [verdict]: '>-' },
  };
  const actual = Object.fromEntries(Object.keys(expected).map((name) => [name, Object.fromEntries(jobs.find((job) => job.name === name)
    .steps.filter((step) => step.run !== undefined && step.condition !== null).map((step) => [step.name, step.condition]))]));
  assert.deepEqual(actual, expected);
  const workflow = readFileSync(inRoot(file), 'utf8');
  const confirmation = /- name: Confirm merge train test failure\n *if: >-\n *\$\{\{ failure\(\) && steps\.test_verdict\.outputs\.terminal == 'true' &&\n *github\.event_name == 'push' && \(github\.ref == 'refs\/heads\/clued-train\/staging' \|\| github\.ref == 'refs\/heads\/clued-train\/staging-hosted' \|\| github\.ref == 'refs\/heads\/whimwren-train\/staging' \|\| github\.ref == 'refs\/heads\/whimwren-train\/staging-hosted'\) \}\}/g;
  assert.equal([...workflow.matchAll(confirmation)].length, 3);
});

// 庚′ 尾段 H (PLAN-s6v3-geng-tail-20261201 §3): each job that runs the selection keeps the job's flaky record (FLAKY_RECORD_DIR)
// as its last step, for the train tick to record (scripts/ci/whimwren-train-flaky.mjs): kept after a red run, never failing the job,
// nothing uploaded when nothing was written, named per job and attempt, 7 days.
test('H every job that runs the selection keeps its flaky record as its last step', () => {
  const step = [
    '      - name: Keep the flaky record',
    '        if: ${{ !cancelled() }}',
    '        continue-on-error: true',
    '        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2',
    '        with:',
    '          name: whimwren-flaky-record-${{ github.job }}-${{ matrix.shard }}-${{ github.run_attempt }}',
    `          path: \${{ runner.temp }}/${selection.FLAKY_RECORD_DIR}`,
    '          if-no-files-found: ignore',
    '          retention-days: 7',
  ].join('\n');
  const expected = { 'whimwren-required-tests.yml': ['whimwren-cloud-tests', 'ci-suites', 'migration-verify'],
    'whimwren-required-tests-windows.yml': ['ci-suites-windows'] };
  for (const [file, names] of Object.entries(expected)) {
    const text = readFileSync(inRoot('.github', 'workflows', file), 'utf8');
    for (const name of names) {
      const start = text.indexOf(`\n  ${name}:\n`);
      assert.ok(start >= 0, `${file} ${name}`);
      const rest = text.slice(start + 1);
      const next = rest.slice(1).search(/\n(?:  [a-z][a-z0-9-]*:\n|  #)/);
      const job = (next < 0 ? rest : rest.slice(0, next + 1)).replace(/\s+$/, '');
      assert.ok(job.endsWith(`\n${step}`), `${file} ${name}: the last step keeps the flaky record`);
    }
    assert.equal(text.split('- name: Keep the flaky record\n').length - 1, names.length, `${file}: only these jobs`);
  }
});

test('a missing application dependency fails when the job provided them and is skipped, saying why, when it did not', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'app-deps-'));
  try {
    const needs = ['apps/clued-cloud/node_modules/typescript/package.json'];
    const { APP_DEPS_MARKER: marker, appDependencyGap } = selection;
    const missing = appDependencyGap(root, needs, {});
    assert.equal(missing.fail, false);
    assert.equal(missing.reason, `${needs[0]} is missing: this run did not provide the application dependencies (${marker} is not set)`);
    assert.equal(appDependencyGap(root, needs, { [marker]: '1' }).fail, true);
    // Whimwren 改名 B4: the old marker alone still counts, and the reason names the one that was read.
    const legacy = appDependencyGap(root, needs, { [selection.LEGACY_APP_DEPS_MARKER]: '1' });
    assert.equal(legacy.fail, true);
    assert.match(legacy.reason, /\(WHIMWREN_CI_APP_DEPS=1\)$/);
    assert.match(appDependencyGap(root, needs, { [marker]: '1', [selection.LEGACY_APP_DEPS_MARKER]: '1' }).reason, /\(WHIMWREN_CI_APP_DEPS=1\)$/);
    mkdirSync(path.join(root, 'apps/clued-cloud/node_modules/typescript'), { recursive: true });
    writeFileSync(path.join(root, needs[0]), '{}');
    assert.equal(appDependencyGap(root, needs, { [marker]: '1' }), null);
    assert.equal(appDependencyGap(root, needs, {}), null);
  } finally {
    await removeTestDirectory(root);
  }
});

const page = (names, extra = {}) => ({ ok: true, json: async () => names.map((filename) => ({ filename, ...extra })) });

test('the file listing pages, keeps renamed files under both names and fails closed', async () => {
  const pages = [Array.from({ length: 100 }, (_, i) => `a/${i}`), ['b/x']];
  const calls = [];
  const files = await listPullRequestFiles({ repository: 'o/r', number: 7, token: 't', fetchImpl: async (url) => {
    calls.push(url);
    return pages.length > 1 ? page(pages.shift()) : page(pages.shift(), { previous_filename: 'b/old' });
  } });
  assert.equal(files.length, 102);
  assert.ok(files.includes('b/old'));
  assert.match(calls[0], /pulls\/7\/files\?per_page=100&page=1$/);
  assert.equal(await listPullRequestFiles({ repository: 'o/r', number: 7, token: 't', fetchImpl: async () => ({ ok: false }) }), null);
  assert.equal(await listPullRequestFiles({ repository: 'o/r', number: 7, token: 't',
    fetchImpl: async () => ({ ok: true, json: async () => [{ filename: 3 }] }) }), null);
  const full = await listPullRequestFiles({ repository: 'o/r', number: 7, token: 't',
    fetchImpl: async () => page(Array.from({ length: 100 }, (_, i) => `c/${i}`)) });
  assert.equal(full, null, `a listing at the ${FILE_LIMIT}-file limit may be incomplete`);
});

test('changed files are unknown without a pull request, a token or a readable listing', async () => {
  const env = { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' };
  assert.equal(await changedFiles({ event: {}, env }), null);
  assert.equal(await changedFiles({ event: { pull_request: { number: 1 } }, env: {} }), null);
  assert.equal(await changedFiles({ event: { pull_request: { number: 1 } }, env, fetchImpl: async () => { throw new Error('offline'); } }), null);
  assert.deepEqual(await changedFiles({ event: { pull_request: { number: 1 } }, env, fetchImpl: async () => page(['x']) }), ['x']);
});

test('expansions refuse empty test lists and a missing or all-zero base commit', () => {
  const argv = expandArgv(['node', '--test', '{tests:test}'], { cwd: inRoot('work/independent-ci-resident-v1') });
  assert.ok(argv.length > 10);
  assert.ok(argv.slice(2).every((arg) => /^test\/[^/]+\.test\.mjs$/.test(arg)));
  assert.deepEqual(argv.slice(2), [...argv.slice(2)].sort());
  assert.throws(() => expandArgv(['{unit-tests}'], { cwd: ROOT, listUnit: () => [] }), /no unit test files/);
  assert.throws(() => expandArgv(['{tests:docs}'], { cwd: ROOT }), /no test files/);
  assert.throws(() => expandArgv(['{base}'], { cwd: ROOT }), /CI_BASE_SHA is required/);
  assert.throws(() => expandArgv(['{base}'], { cwd: ROOT, base: '0'.repeat(40) }), /CI_BASE_SHA is required/);
  assert.deepEqual(expandArgv(['{base}', '{report}'], { cwd: ROOT, base: 'b', report: 'r' }), ['b', 'r']);
  // defect 15894c2a review M1: the upgrade precheck and rollout tools' tests run in the resident suites
  const resident = expandArgv(SUITE_COMMANDS['resident-node'][0].argv, { cwd: inRoot('work/independent-ci-resident-v1') });
  assert.ok(resident.includes('rollout/test/precheck.test.mjs') && resident.includes('rollout/test/rollout.test.mjs'));
  assert.ok(SUITE_COMMANDS['resident-python'].some((c) => c.argv.join(' ').includes('-s rollout/test -p test_*.py')));
  const unit = expandArgv(['{unit-tests}'], { cwd: cloudAppPath(ROOT) });
  assert.ok(unit.includes('tests/production-schema-drift.test.mjs'));
  // 489152fa B6 PR-4: the connect directory moved to apps/whimwren-connect.
  const connectCommand = SUITE_COMMANDS['whimwren-cloud'].find((command) => command.argv.some((arg) => arg.startsWith('{tests:../')));
  assert.deepEqual(connectCommand.argv, ['node', '--test', '{tests:../whimwren-connect/tests}']);
  assert.deepEqual(expandArgv(connectCommand.argv, { cwd: cloudAppPath(ROOT) }).slice(2),
    ['../whimwren-connect/tests/connect-migration.test.mjs', '../whimwren-connect/tests/release.test.mjs',
      '../whimwren-connect/tests/worker-tool-names.test.mjs']);
  assert.equal(connectCommand.argv.join(' ').includes(['whimwren', 'connect'].join('-')), false, 'the suite no longer names the old connect directory');
});

test('a suite stops at its first failing command and reports a command that did not start', () => {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push([command, options.cwd]);
    return { status: calls.length === 1 ? 0 : 3 };
  };
  assert.equal(executeSuite('components', { root: ROOT, env: { CI_BASE_SHA: 'b' }, spawn, log }), 3);
  assert.equal(calls.length, 2);
  assert.equal(executeSuite('selection', { root: ROOT, env: {}, spawn: () => ({ error: new Error('ENOENT') }), log }), 1);
  assert.equal(executeSuite('production-schema', { root: ROOT, env: { CI_BASE_SHA: 'b' }, spawn: () => ({ status: 0 }), log }), 0);
  assert.throws(() => executeSuite('nope', { root: ROOT, spawn, log }), /unknown suite/);
});

// Whimwren Task fe8a2cbf (ruling 11-19, layer B): every suite command runs with WHIMWREN_UNDER_TEST=1 (and, while installed
// tools predate the rename, the old WHIMWREN_UNDER_TEST=1), Python and PowerShell suites too, so the installed request tools can
// tell a test from the operator; the caller's env object is not changed.
test('every suite command runs with the test marker WHIMWREN_UNDER_TEST=1 and the old WHIMWREN_UNDER_TEST=1', () => {
  const seen = [];
  const spawn = (command, args, options) => {
    seen.push(`${options.env.WHIMWREN_UNDER_TEST}/${options.env.WHIMWREN_UNDER_TEST}`);
    return { status: 0 };
  };
  const env = { CI_BASE_SHA: 'b', KEEP: 'x' };
  assert.equal(executeSuite('components', { root: ROOT, env, spawn, log }), 0);
  assert.equal(executeSuite('resident-python', { root: ROOT, env: { WHIMWREN_UNDER_TEST: '', WHIMWREN_UNDER_TEST: '' }, spawn, log }), 0);
  assert.ok(seen.length >= 3);
  assert.deepEqual([...new Set(seen)], ['1/1']);
  assert.deepEqual(env, { CI_BASE_SHA: 'b', KEEP: 'x' });
});

// Codex review 5: the marker is in the environment before ANY child starts, the unit-test listing included.
test('the marker is set before any child process: the run flags mark the environment, and the unit-test listing carries it', () => {
  for (const flag of ['--run', '--run-selected']) {
    const env = {};
    selection.markTestRun(['x', flag, 'suite'], env);
    assert.equal(env.WHIMWREN_UNDER_TEST, '1', flag);
    assert.equal(env.WHIMWREN_UNDER_TEST, '1', flag);
  }
  const plain = {};
  selection.markTestRun(['--check', 'ci-suites'], plain);
  assert.deepEqual(plain, {}, '--check runs no suite and is left as it is');
  let seen;
  const files = selection.unitTestFiles(ROOT, (command, args, options) => { seen = options.env?.WHIMWREN_UNDER_TEST; return { status: 0, stdout: 'tests/a.test.mjs\n' }; });
  assert.deepEqual(files, ['tests/a.test.mjs']);
  assert.equal(seen, '1');
});

// Whimwren Task 2ee162c2 (ruling 11-20 §2): a suite child runs under a fake identity, whatever the caller's is. The probe is a
// real child process given the env the selector builds; it reads the GitHub token variables, lists gh's configuration
// directory and asks the real git which global and system settings it sees.
const IDENTITY_PROBE = `
const { readdirSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const git = spawnSync('git', ['config', '--list', '--show-scope'], { encoding: 'utf8', cwd: require('node:os').tmpdir() });
const scoped = git.stdout.split('\\n').filter(Boolean).map((line) => line.split('\\t'));
console.log(JSON.stringify({
  tokens: ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'].map((name) => process.env[name]),
  gh: readdirSync(process.env.GH_CONFIG_DIR).filter((name) => name !== ${JSON.stringify(GH_PLACEHOLDER)}), git: git.status, prompt: process.env.GIT_TERMINAL_PROMPT,
  global: scoped.filter(([scope]) => scope === 'global').map(([, entry]) => entry),
  system: scoped.filter(([scope]) => scope === 'system').map(([, entry]) => entry),
  command: scoped.filter(([scope]) => scope === 'command').map(([, entry]) => entry),
  leaked: ['GITHUB_PAT_TOKEN', 'ANTHROPIC_API_KEY', 'WHIMWREN_HOME', 'GIT_CONFIG_COUNT'].filter((name) => name in process.env),
  kept: ['CI_BASE_SHA', 'PYTHONDONTWRITEBYTECODE', 'WHIMWREN_CI_APP_DEPS'].map((name) => process.env[name]),
  clock: ['NODE_OPTIONS', 'WHIMWREN_CLOCK_ROOT'].map((name) => process.env[name]), record: Boolean(process.env.WHIMWREN_CLOCK_RECORD),
}));`;

test('suite children get only the listed variables and a fake identity: fake GitHub tokens, an empty gh configuration, a git global configuration with only the test identity, no system configuration', (t) => {
  // The caller's identity, as a run on the Owner's own account inherits it.
  const owner = mkdtempSync(path.join(os.tmpdir(), 'owner-identity-'));
  t.after(() => removeTestDirectory(owner));
  mkdirSync(path.join(owner, 'gh'));
  writeFileSync(path.join(owner, 'gh', 'hosts.yml'), 'github.com:\n    user: owner\n');
  writeFileSync(path.join(owner, 'gitconfig'), '[user]\n\tname = Owner\n\temail = owner@example.com\n[credential]\n\thelper = owner-helper\n');
  const env = { ...process.env, GH_TOKEN: 'owner-token', GITHUB_TOKEN: 'owner-token', GH_ENTERPRISE_TOKEN: 'owner-token',
    GITHUB_ENTERPRISE_TOKEN: 'owner-token', GH_CONFIG_DIR: path.join(owner, 'gh'), GIT_CONFIG_GLOBAL: path.join(owner, 'gitconfig'), CI_BASE_SHA: 'b',
    // Not listed, so not passed (ruling 11-20 "补：测试身份根修" §3): another token, an assistant's key, a Whimwren setting, git's
    // command-line configuration (a credential helper here), a Node option.
    GITHUB_PAT_TOKEN: 'owner-pat', ANTHROPIC_API_KEY: 'owner-key', WHIMWREN_HOME: owner, GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: 'owner-helper', NODE_OPTIONS: '--no-warnings', PYTHONDONTWRITEBYTECODE: '1',
    // The job's marker that it installed the application dependencies (#1197): a test reads it to fail rather than skip.
    WHIMWREN_CI_APP_DEPS: '1' };
  delete env.GIT_CONFIG_NOSYSTEM;
  delete env.GIT_TERMINAL_PROMPT;
  const before = { ...env };
  const seen = [];
  const spawn = (command, args, options) => {
    const probe = spawnSync(process.execPath, ['-e', IDENTITY_PROBE], { cwd: options.cwd, env: options.env, encoding: 'utf8' });
    assert.equal(probe.status, 0, probe.stderr);
    seen.push(JSON.parse(probe.stdout));
    return { status: 0 };
  };
  assert.equal(executeSuite('node-governance', { root: ROOT, env, spawn, log }), 0);
  assert.equal(executeSuite('resident-python', { root: ROOT, env, spawn, log }), 0);
  assert.ok(seen.length >= 4);
  const fake = selection.FAKE_GITHUB_TOKEN;
  for (const child of seen) {
    assert.deepEqual(child.leaked, [], 'only the listed variables are passed');
    assert.deepEqual(child.tokens.filter((token) => token === 'owner-token'), [], "the caller's GitHub tokens are not passed");
    assert.match(String(fake), /fake/, 'the fake token says what it is');
    assert.deepEqual(child.tokens, [fake, fake, fake, fake]);
    assert.deepEqual(child.gh, [], 'gh finds no stored login');
    assert.equal(child.git, 0);
    assert.deepEqual(child.global, [`user.name=${selection.TEST_GIT_IDENTITY?.name}`, `user.email=${selection.TEST_GIT_IDENTITY?.email}`]);
    assert.deepEqual(child.system, [], 'no system configuration (its credential helper) is read');
    assert.deepEqual(child.command, [], "no configuration from the caller's environment");
    assert.deepEqual(child.kept, ['b', '1', '1'], 'the listed ones are');
    assert.equal(child.prompt, '0');
    // Task 11092b8b (FABLE-no-real-clock-20261122 §2.1, §7.8): the caller's NODE_OPTIONS is not passed; the one a child
    // gets preloads the real-clock guard of this checkout, with the checkout and a record of its own.
    assert.deepEqual(child.clock, [`--import=${pathToFileURL(inRoot('scripts/ci/test-clock-guard.mjs')).href}`, path.resolve(ROOT)]);
    assert.equal(child.record, true);
  }
  assert.deepEqual(env, before, "the caller's env is not changed");
});

// Codex review of 2ee162c2, high 2 and medium 3: in Actions the selector starts suites itself. The job's token the workflow
// gives the step stays with the selector (it lists the PR's files) and never reaches a suite child; the runner's
// RUNNER_TRACKING_ID does, so the runner still finds and ends what a suite leaves running when the job ends.
test("under Actions a suite child gets the fake token, not the job's, and keeps the runner's orphan-process marker", () => {
  const seen = [];
  const spawn = (command, args, options) => { seen.push(options.env); return { status: 0 }; };
  const env = { GITHUB_ACTIONS: 'true', GITHUB_TOKEN: 'job-token', RUNNER_TRACKING_ID: 'github_1234', CI_BASE_SHA: 'b', PATH: '/bin' };
  assert.equal(executeSuite('retrigger-counter', { root: ROOT, env, spawn, log }), 0);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].GITHUB_TOKEN, selection.FAKE_GITHUB_TOKEN);
  assert.equal(seen[0].RUNNER_TRACKING_ID, 'github_1234');
  assert.equal(seen[0].GITHUB_ACTIONS, undefined, 'a test runs the same in Actions and locally');
});

// Task 4432ee9b (ruling 11-25 B1): the real database command of production-schema reads the runner's kind to skip its
// cleanup on a GitHub-hosted runner; a suite child gets RUNNER_ENVIRONMENT as the runner gives it.
test("a suite child keeps the runner's kind, RUNNER_ENVIRONMENT", () => {
  const seen = [];
  const spawn = (command, args, options) => { seen.push(options.env); return { status: 0 }; };
  const env = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', CI_BASE_SHA: 'b', PATH: '/bin' };
  assert.equal(executeSuite('retrigger-counter', { root: ROOT, env, spawn, log }), 0);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].RUNNER_ENVIRONMENT, 'github-hosted');
});

// Task 3435f8bf: the hosted windows image points PSModuleAnalysisCachePath at a warmed Windows PowerShell module analysis
// cache; a suite child without it rebuilds the cache, about 20 s more for every powershell.exe. It is passed as given, in any
// case of its name.
test('a suite child keeps the PowerShell module analysis cache path, in any case of its name', () => {
  const cache = 'C:\PSModuleAnalysisCachePath\ModuleAnalysisCache';
  for (const name of ['PSModuleAnalysisCachePath', 'psmoduleanalysiscachepath', 'PSMODULEANALYSISCACHEPATH']) {
    const seen = [];
    const spawn = (command, args, options) => { seen.push(options.env); return { status: 0 }; };
    assert.equal(executeSuite('retrigger-counter', { root: ROOT, env: { [name]: cache, CI_BASE_SHA: 'b', PATH: '/bin' }, spawn, log }), 0);
    assert.equal(seen.length, 1);
    assert.equal(seen[0][name], cache, `${name} reaches the suite child unchanged`);
  }
});

// Codex review of 2ee162c2, medium 5: a proxy URL may carry a user name and password; such a variable is not passed.
test('a proxy variable whose URL carries a user name or password is not passed; one without is', () => {
  const kept = selection.keptVariables({ HTTPS_PROXY: 'http://user:secret@proxy:8080', http_proxy: 'http://proxy:3128',
    ALL_PROXY: 'socks5://user@proxy:1080', https_proxy: 'user:pw@proxy:8080', all_proxy: 'http://%zz@proxy', NO_PROXY: 'localhost',
    HTTP_PROXY: 'proxy.local:8080' });
  assert.deepEqual(kept, { http_proxy: 'http://proxy:3128', NO_PROXY: 'localhost', HTTP_PROXY: 'proxy.local:8080' });
});

// Fable ruling 11-20 "补：止血 PR 第四轮": one identity directory per run, randomly named under the run's temporary
// directory, its place handed to the children in the environment, removed when the run ends, and no ownership check.
const IDENTITY_SELECTOR = JSON.stringify(pathToFileURL(inRoot('scripts/ci/ci-required-selection.mjs')).href);

const runIdentity = (temp, { fail = false } = {}) => {
  const nested = `import(${IDENTITY_SELECTOR}).then(({ testEnv }) => console.log(testEnv(process.env).GH_CONFIG_DIR));`;
  const script = `import(${IDENTITY_SELECTOR}).then(({ markTestRun, testEnv }) => {
    const env = { ...process.env, RUNNER_TEMP: process.argv[1] };
    markTestRun(['--run', 'selection'], env);
    const child = testEnv(env);
    const inner = require('node:child_process').spawnSync(process.execPath, ['-e', ${JSON.stringify(nested)}], { env: child, encoding: 'utf8' });
    console.log(JSON.stringify({ made: env.WHIMWREN_TEST_IDENTITY_DIR, old: env.WHIMWREN_TEST_IDENTITY_DIR, gh: child.GH_CONFIG_DIR,
      git: child.GIT_CONFIG_GLOBAL, nested: inner.stdout.trim(), there: require('node:fs').existsSync(env.WHIMWREN_TEST_IDENTITY_DIR) }));
    if (${fail}) process.exitCode = 1;
  });`;
  const fresh = { ...process.env };
  delete fresh.WHIMWREN_TEST_IDENTITY_DIR;
  delete fresh.WHIMWREN_TEST_IDENTITY_DIR;
  const run = spawnSync(process.execPath, ['-e', script, temp], { env: fresh, encoding: 'utf8' });
  assert.equal(run.status, fail ? 1 : 0, run.stderr);
  return JSON.parse(run.stdout);
};

test('each run makes its own identity directory under the run temporary directory, hands it to its children, and removes it when it ends', (t) => {
  const temp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'identity-run-')));
  t.after(() => removeTestDirectory(temp));
  const first = runIdentity(temp);
  assert.equal(path.dirname(first.made), temp);
  assert.ok(path.basename(first.made).startsWith('whimwren-test-identity-'));
  assert.equal(first.old, first.made, 'Whimwren 改名 B4: marked under both names');
  assert.ok(first.there);
  assert.deepEqual([path.dirname(first.gh), path.dirname(first.git), path.dirname(first.nested)], [first.made, first.made, first.made],
    'the children get the run\'s directory through the environment');
  const failed = runIdentity(temp, { fail: true });
  assert.notEqual(failed.made, first.made, 'every run has a directory of its own');
  assert.deepEqual(readdirSync(temp), [], 'removed when the run ends, failed or not');
});

// Whimwren 改名 B4: a child's identity directory comes from WHIMWREN_TEST_IDENTITY_DIR first; the old WHIMWREN_TEST_IDENTITY_DIR
// alone (a parent that predates the rename) still counts, and the child gets both names.
test('the identity directory is read under the new name first and the old one alone still works', () => {
  const [fresh, legacy] = [path.resolve('/identity/new'), path.resolve('/identity/old')];
  const both = selection.testEnv({ WHIMWREN_TEST_IDENTITY_DIR: fresh, WHIMWREN_TEST_IDENTITY_DIR: legacy });
  assert.equal(both.GH_CONFIG_DIR, path.join(fresh, 'gh'), 'a non-empty new name wins');
  assert.deepEqual([both.WHIMWREN_TEST_IDENTITY_DIR, both.WHIMWREN_TEST_IDENTITY_DIR], [fresh, fresh]);
  const old = selection.testEnv({ WHIMWREN_TEST_IDENTITY_DIR: legacy });
  assert.equal(old.GH_CONFIG_DIR, path.join(legacy, 'gh'), 'the old name alone');
  assert.deepEqual([old.WHIMWREN_TEST_IDENTITY_DIR, old.WHIMWREN_TEST_IDENTITY_DIR], [legacy, legacy]);
});

test('a run removes identity directories older than two days and keeps newer ones and other names', (t) => {
  const temp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'identity-old-')));
  t.after(() => removeTestDirectory(temp));
  const day = 24 * 60 * 60 * 1000;
  const at = { 'whimwren-test-identity-old': 3, 'whimwren-test-identity-recent': 1, 'other-old': 3 };
  for (const [name, days] of Object.entries(at)) {
    mkdirSync(path.join(temp, name));
    const when = new Date(Date.now() - days * day);
    utimesSync(path.join(temp, name), when, when);
  }
  runIdentity(temp);
  assert.deepEqual(readdirSync(temp).sort(), ['whimwren-test-identity-recent', 'other-old']);
});

test('a run whose identity directory cannot be made does not start', (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'identity-fail-'));
  t.after(() => removeTestDirectory(temp));
  const notADirectory = path.join(temp, 'file');
  writeFileSync(notADirectory, '');
  const fresh = { ...process.env, RUNNER_TEMP: notADirectory };
  delete fresh.WHIMWREN_TEST_IDENTITY_DIR;
  delete fresh.WHIMWREN_TEST_IDENTITY_DIR;
  const run = spawnSync(process.execPath, [inRoot('scripts/ci/ci-required-selection.mjs'), '--run', 'retrigger-counter', '--root', ROOT],
    { env: fresh, encoding: 'utf8' });
  assert.equal(run.status, selection.TEST_IDENTITY_EXIT, run.stderr);
  assert.match(run.stderr, /test identity/);
  assert.doesNotMatch(run.stdout, /::group::/, 'no suite command started');
});

// d44964d4 criterion 2: an external temp cleaner (Windows Storage Sense removes empty directories under
// %TEMP%) must not delete the run's gh/ between creation and the identity probe. The identity dir keeps a
// placeholder inside gh/, so gh is never empty and survives; the probe filters the placeholder so "no stored
// login" still reads empty. Pre-fix gh/ was empty, the cleaner removed it, and the probe threw ENOENT.
test('d44964d4 the identity gh/ directory survives an external empty-directory cleaner because it holds a placeholder', async (t) => {
  const temp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'identity-clean-')));
  const script = `import(${IDENTITY_SELECTOR}).then(({ markTestRun, testEnv }) => {
    const env = { ...process.env, RUNNER_TEMP: process.argv[1] };
    markTestRun(['--run', 'selection'], env);
    const child = testEnv(env);
    console.log(JSON.stringify({ made: env.WHIMWREN_TEST_IDENTITY_DIR, gh: child.GH_CONFIG_DIR }));
    process.stdin.resume();
  });`;
  const fresh = { ...process.env };
  delete fresh.CLUED_TEST_IDENTITY_DIR;
  delete fresh.WHIMWREN_TEST_IDENTITY_DIR;
  const child = spawn(process.execPath, ['-e', script, temp], { env: fresh, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(async () => { child.kill(); await removeTestDirectory(temp, { children: [child] }); });
  const [chunk] = await once(child.stdout, 'data');
  const info = JSON.parse(chunk.toString().trim());
  assert.ok(readdirSync(info.gh).includes(GH_PLACEHOLDER), 'gh holds the placeholder, so it is not empty');
  const cleanEmptyDirs = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) if (entry.isDirectory()) cleanEmptyDirs(path.join(dir, entry.name));
    // rmdirSync deletes a directory only when it is empty and throws ENOTEMPTY otherwise, exactly matching
    // Storage Sense's empty-directory sweep; the throw is swallowed like the old force-delete path.
    try { rmdirSync(dir); } catch { /* non-empty or already gone */ }
  };
  cleanEmptyDirs(temp);
  assert.ok(existsSync(info.gh), 'gh survived the cleaner (it was not empty)');
  assert.deepEqual(readdirSync(info.gh), [GH_PLACEHOLDER], 'gh still holds exactly the placeholder');
  assert.ok(existsSync(info.made), 'the identity directory itself survived');
  const probe = spawnSync(process.execPath, ['-e', IDENTITY_PROBE], { env: { ...fresh, GH_CONFIG_DIR: info.gh }, encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout).gh, [], 'the probe still reads gh as having no stored login');
});

// Codex review 4: the required checks start the TRUSTED BASE's selector, which may predate the marker: every workflow step that
// runs suites through it sets the marker itself: WHIMWREN_UNDER_TEST, and the old WHIMWREN_UNDER_TEST for a base that predates it.
test('every workflow step that runs suites through the selector sets WHIMWREN_UNDER_TEST and WHIMWREN_UNDER_TEST', () => {
  let steps = 0;
  for (const name of readdirSync(inRoot('.github', 'workflows')).filter((f) => /\.ya?ml$/.test(f))) {
    const text = readFileSync(inRoot('.github', 'workflows', name), 'utf8');
    for (const step of text.split(/\n(?=\s*- (?:name|uses|id):)/)) {
      if (!/ci-required-selection\.mjs --run|"\$SELECTOR" --run/.test(step)) continue;
      steps += 1;
      assert.match(step, /\n\s+WHIMWREN_UNDER_TEST: "1"\n/, `${name}: ${step.trim().split('\n')[0]}`);
      assert.match(step, /\n\s+WHIMWREN_UNDER_TEST: "1"\n/, `${name}: ${step.trim().split('\n')[0]}`);
    }
  }
  assert.ok(steps >= 4, `found ${steps} steps`);
});

// Gap A (FABLE r8 B2): a command a pull request adds to a suite runs in that pull request's required check.
test('the trusted CLI runs a command added by this PR and its failure fails the suite', (t) => {
  const { root, dir, change } = candidateSelector(t);
  const trusted = inRoot('scripts/ci/ci-required-selection.mjs');
  // As in the required check: the trusted base's selector on the candidate checkout, in Actions (no local slot).
  const run = () => spawnSync(process.execPath, [trusted, '--run', 'retrigger-counter', '--root', root],
    { env: { ...childEnv(), GITHUB_ACTIONS: 'true', CI_BASE_SHA: 'f'.repeat(40) }, encoding: 'utf8' });
  writeFileSync(path.join(dir, 'retrigger-counter.test.mjs'), "console.log('baseline executed');\n");
  const unchanged = run();
  assert.equal(unchanged.status, 0, unchanged.stdout + unchanged.stderr);
  assert.match(unchanged.stdout, /baseline executed/);

  const failing = { cwd: 'scripts/ci', argv: ['node', '-e', "console.log('addition executed'); process.exit(23)"] };
  // The new command comes first in the candidate. The baseline still runs first, and once.
  change('retrigger-counter', [failing, ...SUITE_COMMANDS['retrigger-counter']]);
  const added = run();
  assert.equal(added.status, 23, added.stdout + added.stderr);
  assert.match(added.stdout, /baseline executed[\s\S]*\naddition executed\r?\n/);
  assert.equal(added.stdout.split('baseline executed').length - 1, 1);

  // A replacement cannot drop the original command either.
  change('retrigger-counter', [failing]);
  const replaced = run();
  assert.equal(replaced.status, 23, replaced.stdout + replaced.stderr);
  assert.match(replaced.stdout, /baseline executed[\s\S]*\naddition executed\r?\n/);
  change('retrigger-counter', []);
  const removed = run();
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  const groups = (out) => out.split(/\r?\n/).filter((line) => line.startsWith('::group::'));
  assert.deepEqual(groups(removed.stdout), groups(unchanged.stdout));
  assert.match(removed.stdout, /baseline executed/);

  writeFileSync(path.join(dir, 'ci-required-selection.mjs'), 'throw new Error("invalid selector");');
  const invalid = run();
  assert.equal(invalid.status, 1);
  assert.match(invalid.stdout, /baseline executed/);
  assert.match(invalid.stderr, /invalid selector/);
});

test('candidate commands: no known-failure allowance, nothing outside the checkout, the targeted entry takes them', async (t) => {
  const { root, dir, change } = candidateSelector(t);
  const baseline = SUITE_COMMANDS['retrigger-counter'];
  withListedFiles(root, baseline);
  const extra = { cwd: '.', argv: ['node', '--test', 'scripts/ci/retrigger-counter-extra.test.mjs'], known: 'retrigger-counter' };
  change('retrigger-counter', [...baseline, extra]);
  assert.deepEqual([...selection.requiredCommands('retrigger-counter', root)], [...baseline, { cwd: extra.cwd, argv: extra.argv, expanded: true }]);
  // --run-files plans a test file only the candidate's added command runs, with the command CI runs for it.
  writeFileSync(path.join(dir, 'retrigger-counter.test.mjs'), '');
  writeFileSync(path.join(dir, 'retrigger-counter-extra.test.mjs'), '');
  const { steps } = selection.planFiles('retrigger-counter', { root, files: ['scripts/ci/retrigger-counter-extra.test.mjs'], env: {} });
  assert.deepEqual(steps.map((step) => step.argv), [extra.argv]);
  assert.equal(steps[0].command.known, undefined);
  change('retrigger-counter', [{ cwd: '..', argv: ['node', '-e', ''] }]);
  assert.throws(() => [...selection.requiredCommands('retrigger-counter', root)], /outside the checkout/);
  change('retrigger-counter', [{ cwd: '.', argv: [] }]);
  assert.throws(() => [...selection.requiredCommands('retrigger-counter', root)], /invalid candidate command/);
  // A checkout without scripts/ci adds nothing; it lists what this file lists, so a listed file it lacks fails (f44b11aa).
  await deleteInTest(dir);
  assert.throws(() => [...selection.requiredCommands('retrigger-counter', root)], selection.ListedFilesMissing);
  const kept = [{ cwd: '.', argv: ['node', '--test', 'tests/kept.test.mjs'] }];
  withListedFiles(root, kept);
  assert.deepEqual([...selection.requiredCommands('retrigger-counter', root, { baseline: kept })], kept);
});

// As the required check runs: the trusted selector (given) on the candidate checkout, in Actions (no local slot).
const runCandidate = (root, id = 'retrigger-counter', trusted = inRoot('scripts/ci/ci-required-selection.mjs')) =>
  spawnSync(process.execPath, [trusted, '--run', id, '--root', root], { env: { ...childEnv(), GITHUB_ACTIONS: 'true', CI_BASE_SHA: 'f'.repeat(40) }, encoding: 'utf8' });

const groupLines = (out) => out.split(/\r?\n/).filter((line) => line.startsWith('::group::'));

// Gap A review finding 1: the selector's bytes say nothing about the modules it imports, so a candidate selector at another
// path is read even when it is byte for byte the trusted one.
test('a command added by a module the candidate selector imports runs although the selector itself is unchanged', (t) => {
  const checkout = (added) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'ci-pr-import-'));
    t.after(() => removeTestDirectory(root));
    const dir = path.join(root, 'scripts/ci');
    mkdirSync(dir, { recursive: true });
    copyToolchain(root);
    for (const name of SELECTOR_IMPORTS) copyFileSync(inRoot('scripts/ci', name), path.join(dir, name));
    writeFileSync(path.join(dir, 'ci-required-selection.mjs'), `${readFileSync(inRoot('scripts/ci/ci-required-selection.mjs'), 'utf8')}
import { ADDED } from './suite-additions.mjs';
SUITE_COMMANDS['retrigger-counter'].push(...ADDED);
`);
    writeFileSync(path.join(dir, 'suite-additions.mjs'), `export const ADDED = ${JSON.stringify(added)};\n`);
    writeFileSync(path.join(dir, 'retrigger-counter.test.mjs'), "console.log('baseline executed');\n");
    return root;
  };
  const trusted = checkout([]);
  const candidate = checkout([{ cwd: 'scripts/ci', argv: ['node', '-e', "console.log('import addition executed')"] }]);
  assert.equal(readFileSync(path.join(trusted, 'scripts/ci/ci-required-selection.mjs'), 'utf8'),
    readFileSync(path.join(candidate, 'scripts/ci/ci-required-selection.mjs'), 'utf8'));
  const run = runCandidate(candidate, 'retrigger-counter', path.join(trusted, 'scripts/ci/ci-required-selection.mjs'));
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /baseline executed[\s\S]*\nimport addition executed\r?\n/);
});

// Gap A review finding 2: a checkout with scripts/ci but no selector moved or deleted it; what the change adds to the suite
// cannot be read, so the suite fails (after the trusted commands ran).
test('a candidate with scripts/ci but no selector fails the suite after its trusted commands ran', (t) => {
  const { root, dir } = candidateSelector(t);
  rmSync(path.join(dir, 'ci-required-selection.mjs'));
  assert.throws(() => [...selection.requiredCommands('retrigger-counter', root)], /no ci-required-selection\.mjs/);
  writeFileSync(path.join(dir, 'retrigger-counter.test.mjs'), "console.log('baseline executed');\n");
  const run = runCandidate(root);
  assert.notEqual(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /baseline executed/);
  assert.match(run.stdout + run.stderr, /no ci-required-selection\.mjs/);
});

// Gap A review finding 4: a test file added to a trusted command's explicit list runs alone, planned as --run-files plans it,
// after the trusted command ran as it is. The candidate entry then runs its own whole command.
test('a test file added to a trusted command list runs alone after the trusted command', (t) => {
  const { root, dir, change } = candidateSelector(t);
  writeFileSync(path.join(dir, 'retrigger-counter.test.mjs'), "console.log('baseline executed');\n");
  writeFileSync(path.join(dir, 'retrigger-counter-new.test.mjs'), "console.log('new file executed');\n");
  const [trusted] = SUITE_COMMANDS['retrigger-counter'];
  change('retrigger-counter', [{ ...trusted, argv: ['node', '--test', 'scripts/ci/retrigger-counter-new.test.mjs', ...trusted.argv.slice(2)] }]);
  const run = runCandidate(root);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(groupLines(run.stdout), ['::group::retrigger-counter: (.) node --test scripts/ci/retrigger-counter.test.mjs',
    '::group::retrigger-counter: (.) node --test scripts/ci/retrigger-counter-new.test.mjs',
    '::group::retrigger-counter: (.) node --test scripts/ci/retrigger-counter-new.test.mjs scripts/ci/retrigger-counter.test.mjs']);
  const [firstPass, secondPass] = run.stdout.split('可信入口已通过，开始用候选入口再跑一遍');
  for (const output of [firstPass, secondPass]) {
    assert.equal(output.split('baseline executed').length - 1, 1);
    assert.equal(output.split('new file executed').length - 1, 1);
  }
});

test('an added test file runs without the trusted allowance, which still covers the old files; an added switch runs the whole command', (t) => {
  const { root, change } = candidateSelector(t);
  const [trusted] = SUITE_COMMANDS['admission-self-tests'];
  withListedFiles(root, [trusted]);
  const added = 'scripts/ci/added.test.mjs';
  const old = trusted.argv[2];
  const middle = [...trusted.argv.slice(0, 4), added, ...trusted.argv.slice(4)];
  change('admission-self-tests', [{ ...trusted, argv: middle }]);
  const known = { 'admission-self-tests': [{ file: old, path: ['old'], fingerprint: 'a'.repeat(16), reason: 'r' }] };
  const report = [{ type: 'fail', file: path.join(root, old), path: ['old'], fingerprint: 'a'.repeat(16) },
    { type: 'summary', counts: {}, success: false }].map((event) => JSON.stringify(event)).join('\n');
  // The trusted command fails on its known failure only; the added file fails or passes.
  const suite = (addedStatus) => {
    const calls = [];
    const spawn = (command, args) => { calls.push([command, ...args]); return { status: args.includes(added) ? addedStatus : 1 }; };
    const status = executeSuite('admission-self-tests', { root, env: { RUNNER_TEMP: os.tmpdir() }, spawn, quarantine: asQuarantine(known), log: () => {}, readReportFile: () => report });
    return { status, calls };
  };
  const failing = suite(1);
  assert.equal(failing.status, 1, 'the added file has no allowance');
  assert.equal(failing.calls.length, 2);
  assert.deepEqual(failing.calls[0].filter((arg) => !arg.startsWith('--test-reporter')), trusted.argv, 'the trusted command as it is');
  assert.deepEqual(failing.calls[1], ['node', '--test', added], 'then only the added file, without the reporter of the allowance');
  const passing = suite(0);
  assert.equal(passing.status, 0, 'the old known failure stays allowed');
  assert.deepEqual(passing.calls[1], ['node', '--test', added]);
  // --run-files plans the added file with the command CI runs for it.
  writeFileSync(path.join(root, added), '');
  assert.deepEqual(selection.planFiles('admission-self-tests', { root, files: [added], env: {} }).steps.map((step) => step.argv), [['node', '--test', added]]);
  // Guard: a switch added as well cannot be planned as files only, so the whole command is added, as before.
  const switched = [...middle.slice(0, 2), '--test-only', ...middle.slice(2)];
  change('admission-self-tests', [{ ...trusted, argv: switched }]);
  assert.deepEqual([...selection.requiredCommands('admission-self-tests', root)], [trusted, { cwd: trusted.cwd, argv: switched, expanded: true }]);
  assert.deepEqual(suite(0).calls[1], switched);
});

// Gap A L1 (FABLE-ci-gap-a-L1 §3): after the anchor (--test, -m unittest) a switch without = may take the next element as
// its value. Dropping the other file operands would drop that value too, so such a command cannot be planned: a test file
// added to it runs with the whole command, and --run-files refuses it. Only switches known to take no value plan files.
const L1_SHAPES = [
  ['node', '--test', '--test-name-pattern', 'foo', 'scripts/ci/a.test.mjs', 'scripts/ci/b.test.mjs'],
  ['node', '--test', '--import', './setup.mjs', 'scripts/ci/a.test.mjs', 'scripts/ci/b.test.mjs'],
  ['python', '-m', 'unittest', '-k', 'foo', 'scripts/ci/test_a.py', 'scripts/ci/test_b.py'],
];

test('L1: a test file added to a command whose switch takes a separate value runs with the whole command, and fails', (t) => {
  const trustedCommand = { cwd: '.', argv: ['node', '--test', '--test-name-pattern', 'foo', 'scripts/ci/a.test.mjs'] };
  const candidateCommand = { cwd: '.', argv: [...trustedCommand.argv, 'scripts/ci/b.test.mjs'] };
  // The trusted selector runs as the CLI, before a line appended to it would: its list is edited in place.
  const trusted = candidateSelector(t);
  const entry = "'retrigger-counter': [{ cwd: '.', argv: ['node', '--test', 'scripts/ci/retrigger-counter.test.mjs'] }],";
  const source = readFileSync(inRoot('scripts/ci/ci-required-selection.mjs'), 'utf8');
  assert.ok(source.includes(entry));
  writeFileSync(path.join(trusted.dir, 'ci-required-selection.mjs'),
    source.replace(entry, `'retrigger-counter': [${JSON.stringify(trustedCommand)}],`));
  const candidate = candidateSelector(t);
  candidate.change('retrigger-counter', [candidateCommand]);
  writeFileSync(path.join(candidate.dir, 'a.test.mjs'), "import test from 'node:test';\ntest('foo passes', () => {});\n");
  writeFileSync(path.join(candidate.dir, 'b.test.mjs'),
    "import test from 'node:test';\ntest('foo fails', () => { throw new Error('b foo executed'); });\n");
  const run = runCandidate(candidate.root, 'retrigger-counter', path.join(trusted.dir, 'ci-required-selection.mjs'));
  assert.notEqual(run.status, 0, `the failing added test must fail the suite
${run.stdout}${run.stderr}`);
  assert.deepEqual(groupLines(run.stdout), [`::group::retrigger-counter: (.) ${trustedCommand.argv.join(' ')}`,
    `::group::retrigger-counter: (.) ${candidateCommand.argv.join(' ')}`]);
  assert.match(run.stdout, /b foo executed/);
  assert.deepEqual([...selection.requiredCommands('retrigger-counter', candidate.root, { baseline: [trustedCommand] })],
    [trustedCommand, { ...candidateCommand, expanded: true }], 'the added command carries no files: it runs whole');
});

test('L1: filterCommand plans nothing for a switch that takes a separate value, and --run-files refuses the file', (t) => {
  const { root, dir, change } = candidateSelector(t);
  for (const name of ['retrigger-counter.test.mjs', 'a.test.mjs', 'b.test.mjs', 'test_a.py', 'test_b.py']) writeFileSync(path.join(dir, name), '');
  for (const argv of L1_SHAPES) {
    const named = new Set([argv.at(-1)]);
    assert.deepEqual(selection.filterCommand({ cwd: '.' }, argv, named), { runs: [], matched: [], accepts: [] }, argv.join(' '));
    change('retrigger-counter', [...SUITE_COMMANDS['retrigger-counter'], { cwd: '.', argv }]);
    assert.throws(() => selection.planFiles('retrigger-counter', { root, files: [argv.at(-1)], env: {} }),
      (error) => error instanceof selection.RunFilesError && /does not run/.test(error.message), argv.join(' '));
  }
});

test('L1 guard: the --test-force-exit command of production-schema and a --switch=value still plan the named file only', (t) => {
  const command = SUITE_COMMANDS['production-schema'].find(({ argv }) => argv.includes('--test-force-exit'));
  const [first, second] = command.argv.slice(command.argv.indexOf('--test-force-exit') + 1);
  const expanded = command.argv.map((arg) => (arg === '{db-concurrency}' ? '--test-concurrency=4' : arg));
  const forceExit = selection.filterCommand(command, expanded, new Set([path.posix.join(command.cwd, second)]));
  assert.deepEqual(forceExit.runs, [['node', 'scripts/run-tests.mjs', '--test', '--test-concurrency=4', '--test-force-exit', second]]);
  assert.ok(forceExit.accepts.includes(path.posix.join(command.cwd, first)));
  const equals = ['node', '--test', '--test-name-pattern=foo', 'scripts/ci/a.test.mjs', 'scripts/ci/b.test.mjs'];
  assert.deepEqual(selection.filterCommand({ cwd: '.' }, equals, new Set(['scripts/ci/b.test.mjs'])).runs,
    [['node', '--test', '--test-name-pattern=foo', 'scripts/ci/b.test.mjs']]);
  // A file added to that command still runs alone (each side expands its own {db-concurrency}, as the run sees it).
  const { root, change } = candidateSelector(t);
  withListedFiles(root, [command]);
  const added = 'tests/added-authorization-db.test.mjs';
  const argv = [...command.argv, added];
  change('production-schema', [{ ...command, argv }]);
  const ran = expandArgv(argv, { cwd: path.join(root, command.cwd) });
  assert.deepEqual([...selection.requiredCommands('production-schema', root, { baseline: [command] })],
    [command, { cwd: command.cwd, argv: ran, expanded: true, files: [path.posix.join(command.cwd, added)] }]);
  assert.deepEqual(selection.commandArgv({ cwd: command.cwd, argv: ran, expanded: true, files: [path.posix.join(command.cwd, added)] }, {}),
    ran.filter((arg) => !command.argv.slice(command.argv.indexOf('--test-force-exit') + 1).includes(arg)));
});

function runFixture(t, files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ci-reporter-'));
  t.after(() => removeTestDirectory(dir));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  const out = path.join(dir, 'failures.jsonl');
  const result = spawnSync(process.execPath, ['--test', `--test-reporter=${pathToFileURL(REPORTER_PATH).href}`,
    `--test-reporter-destination=${out}`, ...Object.keys(files)], { cwd: dir, encoding: 'utf8', env: childEnv() });
  const report = readReport(existsSync(out) ? readFileSync(out, 'utf8') : '', dir);
  return { status: result.status, report };
}

const FIXTURE = {
  'a.test.mjs': `import test, { describe, it, after } from 'node:test';
test('known one', () => { throw new Error('old reason 12 at /tmp/x/y.mjs'); });
test('parent', async (t) => { await t.test('child ok', () => {}); throw new Error('parent after subtests'); });
describe('suite', () => { after(() => { throw new Error('hook'); }); it('inner ok', () => {}); });
test('only child fails', async (t) => { await t.test('child', () => { throw new Error('child'); }); });
test('late rejection', () => { setTimeout(() => Promise.reject(new Error('late boom')), 1); });
test('todo fails', { todo: true }, () => { throw new Error('todo'); });
`,
  'b.test.mjs': `import test from 'node:test';
test('known one', () => { throw new Error('old reason 12 at /tmp/x/y.mjs'); });
`,
};

test('the reporter records every failure with its file, nesting path and fingerprint, and the run summary', (t) => {
  const { status, report } = runFixture(t, FIXTURE);
  assert.equal(status, 1);
  assert.ok(report.summary, 'the run summary is recorded');
  const fails = report.events.filter((event) => event.type === 'fail').map((event) => `${event.file} :: ${event.path.join(' > ')}`).sort();
  assert.deepEqual(fails, ['a.test.mjs :: <async activity after the test ended> > late rejection', 'a.test.mjs :: known one',
    'a.test.mjs :: only child fails > child', 'a.test.mjs :: parent', 'a.test.mjs :: suite', 'b.test.mjs :: known one'],
    'a parent throwing after its subtests, a failing hook and an error after a test ended are failures; a parent failing only through a subtest and a todo test are not');
  const hook = report.events.find((event) => event.type === 'fail' && event.path[0] === 'suite');
  assert.equal(hook.failure_type, 'hookFailed');
  const [a, b] = report.events.filter((event) => event.type === 'fail' && event.path[0] === 'known one');
  assert.equal(a.fingerprint, b.fingerprint, 'paths and numbers do not change a fingerprint');
  assert.ok(report.events.some((event) => event.type === 'pass' && event.path.join(' > ') === 'suite > inner ok'));
});

test('known failures match on file, path and fingerprint: new reasons, new tests, same names elsewhere and masked shapes fail', (t) => {
  const { status, report } = runFixture(t, FIXTURE);
  const known = report.events.filter((event) => event.type === 'fail').map((event) => ({ ...event, reason: 'fixture' }));
  assert.equal(knownFailureVerdict({ status, report, known }).ok, true, 'every failure listed');
  const withoutHook = known.filter((entry) => entry.path[0] !== 'suite');
  const hook = knownFailureVerdict({ status, report, known: withoutHook });
  assert.equal(hook.ok, false, 'an unlisted hook failure is new even while other known failures exist');
  assert.deepEqual(hook.unexpected.map((entry) => entry.path.join(' > ')), ['suite']);
  const otherFile = knownFailureVerdict({ status, report, known: known.filter((entry) => entry.file !== 'b.test.mjs') });
  assert.deepEqual(otherFile.unexpected.map((entry) => entry.file), ['b.test.mjs'], 'the same name in another file is a new failure');
  const newReason = known.map((entry) => (entry.path[0] === 'parent' ? { ...entry, fingerprint: '0'.repeat(16) } : entry));
  assert.deepEqual(knownFailureVerdict({ status, report, known: newReason }).unexpected.map((entry) => entry.path[0]), ['parent'],
    'a known test failing for another reason is a new failure');
});

test('a run is not trusted without its summary, after a signal, or with an exit no failure explains', () => {
  const known = [{ file: 'x.test.mjs', path: ['old'], fingerprint: '1'.repeat(16), reason: 'r' }];
  const fail = { type: 'fail', file: 'x.test.mjs', path: ['old'], fingerprint: '1'.repeat(16) };
  const summary = { type: 'summary', counts: {}, success: false };
  const verdict = (status, events) => knownFailureVerdict({ status, report: { events, summary: events.find((e) => e.type === 'summary') ?? null }, known });
  assert.equal(verdict(1, [fail, summary]).ok, true);
  assert.equal(verdict(1, [fail]).ok, false, 'no summary: the run did not finish');
  assert.equal(verdict(129, [fail, summary]).ok, false, 'a signal or timeout');
  assert.equal(verdict(1, [summary]).ok, false, 'a nonzero exit with no failure');
  assert.equal(verdict(0, [fail, summary]).ok, false, 'failures with a zero exit');
  const passed = verdict(0, [{ type: 'pass', file: 'x.test.mjs', path: ['old'] }, summary]);
  assert.equal(passed.ok, true);
  assert.deepEqual(passed.fixed.map((entry) => entry.path[0]), ['old']);
  assert.deepEqual(verdict(0, [summary]).missing.map((entry) => entry.path[0]), ['old']);
  assert.equal(readReport('{"type":"summary"}\nnot json\n', '').corrupt, true);
});

test('a known-failure command adds the trusted reporter, warns on known failures and fails on a new one', (t) => {
  const entry = { file: 'scripts/ci/x.test.mjs', path: ['old a'], fingerprint: 'a'.repeat(16), reason: 'reason' };
  const known = { 'admission-self-tests': [entry] };
  const lines = [];
  let seen;
  const spawn = (command, args) => { seen = args; return { status: 1 }; };
  const report = (events) => () => events.map((event) => JSON.stringify(event)).join('\n');
  const abs = (file) => inRoot(file);
  const summary = { type: 'summary', counts: {}, success: false };
  // Its own runner temporary directory: in CI os.tmpdir() is the job's RUNNER_TEMP, whose flaky record is the job's (f44b11aa).
  const env = { RUNNER_TEMP: mkdtempSync(path.join(os.tmpdir(), 'known-reporter-')) };
  t.after(() => removeTestDirectory(env.RUNNER_TEMP));
  assert.equal(executeSuite('admission-self-tests', { root: ROOT, env, spawn, quarantine: asQuarantine(known), log: (line) => lines.push(line),
    readReportFile: report([{ type: 'fail', file: abs(entry.file), path: entry.path, fingerprint: entry.fingerprint }, summary]) }), 0);
  assert.ok(seen.includes(`--test-reporter=${pathToFileURL(REPORTER_PATH).href}`));
  assert.ok(seen.some((arg) => arg.startsWith('--test-reporter-destination=') && arg.endsWith('failures.jsonl')));
  assert.ok(lines.some((line) => line.startsWith('::warning title=admission-self-tests known failure::scripts/ci/x.test.mjs :: old a')));
  assert.equal(executeSuite('admission-self-tests', { root: ROOT, env, spawn, quarantine: asQuarantine(known), log,
    readReportFile: report([{ type: 'fail', file: abs(entry.file), path: entry.path, fingerprint: entry.fingerprint },
      { type: 'fail', file: abs('scripts/ci/x.test.mjs'), path: ['b'], fingerprint: 'b'.repeat(16) }, summary]) }), 1);
  assert.equal(executeSuite('admission-self-tests', { root: ROOT, env, spawn, quarantine: asQuarantine(known), log, readReportFile: () => '' }), 1, 'no report fails');
  assert.equal(executeSuite('admission-self-tests', { root: ROOT, env, spawn: () => ({ status: null, signal: 'SIGKILL' }), quarantine: asQuarantine(known), log,
    readReportFile: report([summary]) }), 128, 'a killed run fails');
});

test('the application suite gates lint, ledger, typecheck and build before the unit tests', () => {
  const calls = [];
  const spawn = (command, args) => { calls.push(args.join(' ')); return { status: args.includes('typecheck') ? 2 : 0 }; };
  assert.equal(executeSuite('whimwren-cloud', { root: ROOT, env: { CI_BASE_SHA: 'b' }, spawn, log, platform: 'linux' }), 2);
  assert.deepEqual(calls, ['run lint', 'run ledger:verify', 'run typecheck']);
});

test('same-node rebind database regression runs only in the migration check', () => {
  const file = 'tests/ci-node-binding-rebind-db.test.mjs';
  assert.ok(!SUITE_COMMANDS['whimwren-cloud'].some(c => c.argv.includes(file)));
  assert.ok(SUITE_COMMANDS['production-schema'].some(c => c.argv.includes(file)));
});

test('on Windows the entry starts npm and npx through node, not the .cmd shim; elsewhere the command is unchanged', () => {
  const node = 'C:\\nodejs\\node.exe';
  const entry = (name) => `C:\\nodejs\\node_modules\\npm\\bin\\${name}`;
  const win = { platform: 'win32', nodePath: node, exists: () => true };
  assert.deepEqual(resolveCommand(['npm', 'run', 'lint'], win), [node, entry('npm-cli.js'), 'run', 'lint']);
  assert.equal(resolveCommand(['npx', 'x'], win)[1], entry('npx-cli.js'));
  assert.deepEqual(resolveCommand(['node', '--test'], win), ['node', '--test']);
  assert.deepEqual(resolveCommand(['npm', 'run', 'lint'], { ...win, exists: () => false }), ['npm', 'run', 'lint']);
  assert.deepEqual(resolveCommand(['npm', 'run', 'lint'], { ...win, platform: 'linux' }), ['npm', 'run', 'lint']);
  const calls = [];
  executeSuite('whimwren-cloud', { root: ROOT, env: { CI_BASE_SHA: 'b' }, platform: 'win32', log, spawn: (command, args) => { calls.push([command, ...args]); return { status: 1 }; } });
  assert.equal(calls.length, 1);
  if (process.platform === 'win32') {
    assert.equal(calls[0][0], process.execPath, 'the first step starts npm via node');
    const probe = spawnSync(calls[0][0], [calls[0][1], '--version'], { encoding: 'utf8' });
    assert.equal(probe.status, 0, probe.stderr);
  }
});

test('the reporter normalizes paths, digests, positions, durations and long numbers, and keeps small numbers', () => {
  assert.equal(normalizeFailure('expected 3 got 4 in C:\\Users\\x\\Temp\\run-1\\a.mjs and /tmp/whimwren-test-run-AB12/b.mjs sha 0123abcd4567'),
    'expected 3 got 4 in <path> and <path> sha <hex>');
  assert.equal(normalizeFailure('at a.test.mjs:3:17 took 12.5ms at 2026-11-01T01:02:03.456Z port 54321'),
    'at a.test.mjs:<line> took <ms> at <time> port <n>');
  assert.notEqual(normalizeFailure('23 !== 22'), normalizeFailure('24 !== 22'), 'a different small value is a different failure');
  const a = failureFingerprint({ failureType: 'testCodeFailure', cause: new Error('x at /tmp/1/a') });
  assert.equal(a, failureFingerprint({ failureType: 'testCodeFailure', cause: new Error('x at /home/runner/9/b') }));
  assert.notEqual(a, failureFingerprint({ failureType: 'hookFailed', cause: new Error('x at /tmp/1/a') }));
  assert.notEqual(a, failureFingerprint({ failureType: 'testCodeFailure', cause: new Error('y at /tmp/1/a') }));
});

test('the same failure in another run directory has the same fingerprint (escaped paths, mkdtemp suffixes)', () => {
  // local-verify 2026-11-12: tar printed the run's temporary path escaped; the random parts differed per run (the paths
  // below are that message's, with the cache's names of today: the normalized message does not depend on them).
  const a = String.raw`tar: D\:\\whimwren-dev\\cache\\whimwren-local-verify\t(936-5fddb5\\whimwren-test-run-Igplk1\\pinned-registries-XnxP57: Cannot open: No such file or directory`;
  const b = String.raw`tar: D\:\\whimwren-dev\\cache\\whimwren-local-verify\t(328-91a698\\whimwren-test-run-Qw3rty\\pinned-registries-ab12CD: Cannot open: No such file or directory`;
  assert.equal(normalizeFailure(a), normalizeFailure(b));
  assert.equal(normalizeFailure('mkdtemp gave whimwren-m5b-argv-a1B2c3 then failed'), normalizeFailure('mkdtemp gave whimwren-m5b-argv-Zz9yX8 then failed'));
  assert.notEqual(normalizeFailure('admission-status is wrong'), normalizeFailure('admission-states is wrong'), 'an ordinary word stays');
});

test('an error after a test ended is a new failure even when its file has a known failure (round 3)', (t) => {
  const { status, report } = runFixture(t, { 'a.test.mjs': `import test from 'node:test';
test('known', () => { throw new Error('old'); });
test('late', () => { setTimeout(() => { throw new Error('late throw'); }, 1); });
` });
  const known = report.events.filter((event) => event.type === 'fail' && event.path[0] === 'known').map((event) => ({ ...event, reason: 'r' }));
  assert.equal(known.length, 1);
  const verdict = knownFailureVerdict({ status, report, known });
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.unexpected.map((entry) => entry.path.join(' > ')), ['<async activity after the test ended> > late']);
});

test('report files are matched by real path when the checkout sits behind a link', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ci-real-'));
  t.after(() => removeTestDirectory(dir));
  const target = path.join(dir, 'real');
  const link = path.join(dir, 'link');
  mkdirSync(path.join(target, 'tests'), { recursive: true });
  symlinkSync(target, link, 'junction');
  const line = JSON.stringify({ type: 'fail', file: path.join(target, 'tests', 'a.test.mjs'), path: ['t'], fingerprint: 'f'.repeat(16) });
  writeFileSync(path.join(target, 'tests', 'a.test.mjs'), '');
  assert.equal(readReport(line, link).events[0].file, 'tests/a.test.mjs');
});

test('regenerated entries keep the reason of the same failure only; --keep keeps listed entries too', () => {
  const report = readReport([
    { type: 'fail', file: 'x.test.mjs', path: ['old'], fingerprint: '2'.repeat(16) },
    { type: 'fail', file: 'x.test.mjs', path: ['new'], fingerprint: '3'.repeat(16) },
    { type: 'summary', counts: {}, success: false },
  ].map((event) => JSON.stringify(event)).join('\n'), '');
  const entries = knownEntriesFromReport(report, [{ file: 'x.test.mjs', path: ['old'], fingerprint: '1'.repeat(16), reason: 'kept' }]);
  assert.deepEqual(entries.map((entry) => [entry.path[0], entry.fingerprint[0], entry.reason]), [['new', '3', ''], ['old', '2', '']],
    'a changed fingerprint drops the old reason');
  const same = knownEntriesFromReport(report, [{ file: 'x.test.mjs', path: ['old'], fingerprint: '2'.repeat(16), reason: 'kept' }]);
  assert.equal(same.find((entry) => entry.path[0] === 'old').reason, 'kept');
  const kept = knownEntriesFromReport(report, [{ file: 'x.test.mjs', path: ['future'], fingerprint: '4'.repeat(16), reason: 'coming change' }], { keep: true });
  assert.deepEqual(kept.map((entry) => entry.path[0]), ['future', 'new', 'old']);
});

test('a PowerShell script anywhere selects the bare-pipeline .Count scan, and other files do not', () => {
  for (const file of ['a.ps1', 'work/x/windows/new-script.ps1', 'scripts/ci/check-powershell-count.mjs']) {
    assert.ok(selectSuites('ci-suites', [file]).suites.includes('powershell-count'), file);
  }
  assert.equal(selectSuites('ci-suites', ['docs/README.md']).suites.includes('powershell-count'), false);
});

// Both platforms (resident ADR 0032): the same selection runs once on Linux and once on Windows.
test('the platform table names real suites with a reason, every suite runs somewhere, and an unnamed suite runs on both', () => {
  const ids = Object.values(SUITES).flatMap((suites) => Object.keys(suites));
  for (const [id, entry] of Object.entries(SUITE_PLATFORMS)) {
    assert.ok(ids.includes(id), `${id} is a suite`);
    assert.ok(entry.platforms.length > 0 && entry.platforms.length < PLATFORMS.length && entry.platforms.every((p) => PLATFORMS.includes(p)),
      `${id}: an entry narrows a suite to some platform (a suite on both has no entry)`);
    assert.ok(typeof entry.reason === 'string' && entry.reason.trim().length > 10, `${id}: says why`);
  }
  for (const id of ids) assert.ok(suitePlatforms(id).length > 0, id);
  assert.deepEqual(suitePlatforms('resident-node'), PLATFORMS);
  assert.equal(hostPlatform('win32'), 'win32');
  assert.equal(hostPlatform('linux'), 'linux');
  assert.equal(hostPlatform('darwin'), 'linux', 'a developer machine that is not Windows selects as the Linux pool does');
});

test('each platform is selected only the suites declared for it, by changed paths, when all are selected and when the files are unknown', () => {
  const windowsCode = ['resident-node', 'resident-python', 'offline-drill', 'source-v2-node', 'source-v2-python'];
  for (const files of [['work/independent-ci-resident-v1/src/executor.mjs'], ['scripts/ci/ci-required-selection.mjs'], null]) {
    const all = selectSuites('ci-suites', files).suites;
    const linux = selectSuites('ci-suites', files, 'linux').suites;
    const windows = selectSuites('ci-suites', files, 'win32').suites;
    assert.deepEqual(linux, all.filter((id) => suitePlatforms(id).includes('linux')));
    assert.deepEqual(windows, all.filter((id) => suitePlatforms(id).includes('win32')));
    assert.deepEqual([...new Set([...linux, ...windows])].sort(), [...all].sort(), 'no selected suite is dropped by both');
    // The code that runs on Windows in production is tested on Windows and on Linux.
    for (const id of windowsCode) assert.ok(windows.includes(id) && linux.includes(id), `${id} on both`);
  }
  // A suite of one platform only: the other side selects nothing and runs nothing.
  assert.deepEqual(selectSuites('whimwren-cloud-tests', ['docs/README.md'], 'linux').suites, ['whimwren-cloud']);
  assert.deepEqual(selectSuites('whimwren-cloud-tests', ['docs/README.md'], 'win32').suites, []);
  assert.deepEqual(selectSuites('migration-verify', null, 'win32').suites, []);
  assert.match(selectSuites('whimwren-cloud-tests', ['docs/README.md'], 'win32').reason, /no file this check covers changed/);
  assert.throws(() => selectSuites('ci-suites', null, 'darwin'), /unknown platform/);
});

test('a platform step runs every selected suite, names each result, fails when any suite fails and passes when nothing is selected', async () => {
  const ran = [];
  const lines = [];
  const run = (id) => { ran.push(id); return id === 'offline-drill' ? 3 : 0; };
  assert.equal(await runSelected(['resident-node', 'offline-drill', 'selection'], { root: ROOT, env: {}, run, log, summary: (text) => lines.push(text) }), 1);
  assert.deepEqual(ran, ['resident-node', 'offline-drill', 'selection'], 'a failure does not hide the suites after it');
  assert.deepEqual(lines, ['- `resident-node`: passed\n', '- `offline-drill`: **failed**\n', '- `selection`: passed\n']);
  const afterError = [];
  assert.equal(await runSelected(['a', 'b'], { root: ROOT, env: {}, run: async (id) => {
    afterError.push(id);
    if (id === 'a') throw new Error('invalid candidate selector');
    return 0;
  }, log }), 1);
  assert.deepEqual(afterError, ['a', 'b'], 'a suite that throws fails and does not hide the suites after it');
  assert.equal(await runSelected(['resident-node'], { root: ROOT, env: {}, run, log }), 0);
  assert.equal(await runSelected([], { root: ROOT, env: {}, run: () => assert.fail('nothing to run'), log }), 0);
});

// End to end (defect board row 14; #1092 was the mirror case, green on Windows and broken on Linux): a change that
// is wrong on Windows only. The checkout below is the candidate; the selection and the commands are this (trusted)
// file's, as in the job. The tool splits its own path on "/" to find its name, which a Windows path never contains.
// The job is read from the workflow GitHub runs (.github/workflows): before step 2 of ADR 0032 there was no such
// workflow, so nothing published ci-suites-windows and this test could not find the job.
const WINDOWS_WORKFLOW = inRoot('.github', 'workflows', 'whimwren-required-tests-windows.yml');

function windowsJob() {
  const text = readFileSync(WINDOWS_WORKFLOW, 'utf8');
  const job = text.slice(text.indexOf('\n  ci-suites-windows:\n') + 1);
  const published = /&& '([a-z-]+)' \|\| '[a-z-]+-skipped' \}\}\n/.exec(job)[1];
  assert.match(job, /\n {4}runs-on: \$\{\{ fromJSON\(needs\.place\.outputs\.windows\) \}\}\n/);
  const labels = [...REQUIRED_RUNS_ON.windows.node];
  const [, check, root] = /\n {10}& node trusted\/scripts\/ci\/ci-required-selection\.mjs --run-selected (\S+) --root (\S+)(?: \$\{\{ [^\n]* \}\})?\n {10}\$status = \$LASTEXITCODE\n/.exec(job);
  return { published, platform: labels.includes('Windows') ? 'win32' : 'linux', check, root };
}

test('a change that breaks only on Windows fails ci-suites-windows and passes the Linux side, through the same selection and commands', async (t) => {
  const job = windowsJob();
  assert.deepEqual(job, { published: 'ci-suites-windows', platform: 'win32', check: 'ci-suites', root: 'candidate' });
  const candidate = mkdtempSync(path.join(os.tmpdir(), 'ci-both-platforms-'));
  t.after(() => removeTestDirectory(candidate));
  mkdirSync(path.join(candidate, 'scripts', 'ci'), { recursive: true });
  mkdirSync(path.join(candidate, 'tools'));
  // A checkout with scripts/ci carries its selector (requiredCommands reads it once the trusted commands pass); this
  // change leaves the suite's commands as they are.
  writeFileSync(path.join(candidate, 'scripts', 'ci', 'ci-required-selection.mjs'),
    `export const SUITE_COMMANDS = ${JSON.stringify({ 'powershell-count': SUITE_COMMANDS['powershell-count'] })};\n`);
  writeFileSync(path.join(candidate, 'tools', 'setup.ps1'), 'Write-Output "changed"\n');
  writeFileSync(path.join(candidate, 'scripts', 'ci', 'check-powershell-count.mjs'),
    "const name = process.argv[1].split('/').pop();\nif (name === 'check-powershell-count.mjs') console.log('scanned');\n");
  writeFileSync(path.join(candidate, 'scripts', 'ci', 'check-powershell-count.test.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { spawnSync } from 'node:child_process';",
    "import path from 'node:path';",
    "import test from 'node:test';",
    "import { fileURLToPath } from 'node:url';",
    "test('the scan runs and says so', () => {",
    "  const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-powershell-count.mjs');",
    "  const result = spawnSync(process.execPath, [tool], { encoding: 'utf8' });",
    '  assert.equal(result.status, 0);',
    "  assert.equal(result.stdout.trim(), 'scanned', 'the tool did nothing and exited 0');",
    '});',
    ''].join('\n'));
  // What the pull request changes selects the same suite on both platforms.
  const files = ['tools/setup.ps1'];
  for (const platform of PLATFORMS) assert.deepEqual(selectSuites('ci-suites', files, platform).suites, ['powershell-count'], platform);
  // The workflow's job runs this check for its runner's platform; the failing suite is in what it selects.
  assert.deepEqual(selectSuites(job.check, files, job.platform).suites, ['powershell-count']);
  // The step of the job on this host: the real commands, in the candidate checkout.
  const quiet = (command, args, options) => spawnSync(command, args, { ...options, stdio: 'pipe' });
  const lines = [];
  const logged = [];
  const status = await runSelected(selectSuites(job.check, files, hostPlatform()).suites, { root: candidate, env: childEnv(),
    log: (text) => logged.push(String(text)),
    run: (id, options) => executeSuite(id, { ...options, spawn: quiet }), summary: (text) => lines.push(text) });
  // The suite's own commands decide, never an error before they run (e.g. a candidate selector that cannot be read).
  assert.ok(!logged.some((line) => line.startsWith('::error title=powershell-count::')), logged.join('\n'));
  if (process.platform === 'win32') {
    assert.equal(hostPlatform(), job.platform, 'this host is the platform of the ci-suites-windows job');
    assert.equal(status, 1, 'ci-suites-windows fails: this is the failure a Linux-only CI never saw');
    assert.ok(logged.some((line) => /^powershell-count: node --test .*check-powershell-count\.test\.mjs exited 1$/.test(line)),
      `the change's own test is what fails:\n${logged.join('\n')}`);
    assert.deepEqual(lines, ['- `powershell-count`: **failed**\n']);
  } else {
    assert.equal(status, 0, `the same change is green on Linux:\n${logged.join('\n')}`);
    assert.deepEqual(lines, ['- `powershell-count`: passed\n']);
  }
  // Fixed for both platforms, the same change is green on this host too: every trusted command passes, so the
  // candidate's own command list is read as well (this is the path the Linux side takes above).
  writeFileSync(path.join(candidate, 'scripts', 'ci', 'check-powershell-count.mjs'),
    "import path from 'node:path';\nconst name = path.basename(process.argv[1]);\nif (name === 'check-powershell-count.mjs') console.log('scanned');\n");
  const fixedLines = [];
  const fixedLog = [];
  const fixed = await runSelected(selectSuites(job.check, files, hostPlatform()).suites, { root: candidate, env: childEnv(),
    log: (text) => fixedLog.push(String(text)),
    run: (id, options) => executeSuite(id, { ...options, spawn: quiet }), summary: (text) => fixedLines.push(text) });
  assert.equal(fixed, 0, `the fixed change is green on ${process.platform}:\n${fixedLog.join('\n')}`);
  assert.deepEqual(fixedLines, ['- `powershell-count`: passed\n']);
});

// The Windows job is the selection's own entry point and nothing else, behind the same place job as
// whimwren-required-tests.yml (丁′), and its name is the check's name only when it runs. On a node runner nothing is
// downloaded; on a hosted machine (place chose it) Node 24 and Python 3.12 are set up first, and only there.
test('the Windows job of the workflow selects and runs with the trusted selection where place routes it', () => {
  const live = readFileSync(inRoot('.github', 'workflows', 'whimwren-required-tests.yml'), 'utf8');
  assert.ok(!existsSync(inRoot('work', 'ci-required-tests-v1', 'whimwren-required-tests-windows.candidate.yml')), 'one copy: the workflow');
  const text = readFileSync(WINDOWS_WORKFLOW, 'utf8');
  const between = (source, from, to) => source.slice(source.indexOf(from), source.indexOf(to));
  assert.equal(between(text, '  place:\n', '\n\n  # One step selects'), between(live, '  place:\n', '\n\n  whimwren-cloud-tests:\n'),
    'the place job is that of whimwren-required-tests.yml, byte for byte');
  const job = text.slice(text.indexOf('  ci-suites-windows:\n'), text.indexOf('\n  # The required check ci-suites-windows'));
  assert.match(job, /\n {4}name: \$\{\{ format\('ci-suites-windows-shard-\{0\}', matrix\.shard\) \}\}\n {4}needs: place\n/);
  const labels = [...REQUIRED_RUNS_ON.windows.node];
  for (const label of ['self-hosted', 'Windows', 'trust-internal', 'cap-node24', 'cap-python312']) assert.ok(labels.includes(label), label);
  assert.ok(!labels.includes('Linux'), 'no Linux route');
  assert.equal(REQUIRED_RUNS_ON.windows.hosted, 'windows-2025');
  assert.match(job, /\n {10}& node trusted\/scripts\/ci\/ci-required-selection\.mjs --run-selected ci-suites --root candidate \$\{\{ strategy\.job-total > 1 && format\('--shard \{0\}\/\{1\}', matrix\.shard, strategy\.job-total\) \|\| '' \}\}\n {10}\$status = \$LASTEXITCODE\n[\s\S]*? {10}exit \$status\n/);
  assert.match(job, /"terminal_\$\{\{ matrix\.shard \}\}=\$\(\$status -eq 86\)"/);
  // Resolve the base, export its trusted files locally, on a hosted machine prepare the declared Git and warm the
  // analysis cache (task 5f2ab233, hosted-runner-steps.test.mjs), install what the selected suites need, and run the
  // selection's own entry point.
  assert.deepEqual([...job.matchAll(/\n {6}- name: (.+)\n(?:(?! {6}- ).*\n)*? {8}run: /g)].map((m) => m[1]),
    ['Resolve push baseline before loading trusted commands', 'Export the trusted base (selection and commands)',
      'Prepare declared Git', 'Warm the default PowerShell module analysis cache',
      // Task 976a131c: the application dependencies a selected Windows suite needs (fleet-contract), as whimwren-required-tests.yml.
      'Select suites', APP_DEPS_STEP,
      'Select and run the suites declared for Windows', 'Confirm merge train test failure'], 'only the trusted selection flow runs');
  assert.match(job, /failure\(\) && steps\.test_verdict\.outputs\.terminal == 'true' &&\n\s+github\.event_name == 'push' && \(github\.ref == 'refs\/heads\/clued-train\/staging' \|\| github\.ref == 'refs\/heads\/clued-train\/staging-hosted' \|\| github\.ref == 'refs\/heads\/whimwren-train\/staging' \|\| github\.ref == 'refs\/heads\/whimwren-train\/staging-hosted'\) \}\}/);
  // Only the auxiliary steps may fail without failing the job: the cache warm-up and keeping the flaky record (庚′ 尾段).
  assert.deepEqual([...job.matchAll(/\n {6}- name: (.+)\n(?:(?! {6}- ).*\n)*? {8}continue-on-error: true\n/g)].map((m) => m[1]),
    ['Warm the default PowerShell module analysis cache', 'Keep the flaky record']);
  assert.equal(job.split('continue-on-error').length, 3, 'continue-on-error only on those two steps');
  assert.doesNotMatch(job, /npm /);
  const setups = [...job.matchAll(/\n {6}- name: (Set up [^\n]+)\n {8}if: ([^\n]+)\n {8}uses: (actions\/setup-(?:node|python)@)/g)];
  assert.deepEqual(setups.map((m) => [m[2], m[3]]), [["runner.environment == 'github-hosted'", 'actions/setup-node@'],
    ["runner.environment == 'github-hosted'", 'actions/setup-python@']], 'set up only on a hosted machine');
  assert.equal([...job.matchAll(/actions\/setup-/g)].length, 2);
});

// D6 N1: ci-suites-windows is a required check on main, and the train lands only when every required check
// succeeded on S. The Windows workflow therefore runs on the train App's push to clued-train/staging under its
// own name, exactly as whimwren-required-tests.yml does (ADR 0018 §8; ADR 0032 "counted the same way").
test('bors staging, Windows side: the train App push to clued-train/staging publishes ci-suites-windows', async () => {
  const text = readFileSync(WINDOWS_WORKFLOW, 'utf8');
  assert.match(text, /\non:\n {2}push:\n {4}branches: \[main, clued-train\/staging, clued-train\/staging-hosted, whimwren-train\/staging, whimwren-train\/staging-hosted\]\n\n/);
  assert.match(text, /group:.*startsWith\(github\.ref, 'refs\/heads\/clued-train\/'\) \|\| github\.ref == 'refs\/heads\/whimwren-train\/staging' \|\| github\.ref == 'refs\/heads\/whimwren-train\/staging-hosted'\) && github\.sha/);
  assert.match(text, /\n  cancel-in-progress: false\n/);
  const job = text.slice(text.indexOf('\n  ci-suites-windows-verdict:\n') + 1);
  const field = (name) => job.match(new RegExp(`^    ${name}: (.*)$`, 'm'))[1].replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  const evaluate = (name, run) => Function('needs', 'always', `return (${field(name)});`)({ place: { outputs: { run } } }, () => true);
  for (const run of ['true', 'false']) {
    assert.equal(Boolean(evaluate('if', run)), run === 'true');
    assert.equal(evaluate('name', run), run === 'true' ? 'ci-suites-windows' : 'ci-suites-windows-skipped');
  }
  // place decides run: main pushes, and S pushed by a train login (TRAIN_LOGINS); nothing else.
  const { eligible } = await import('./whimwren-place.mjs');
  for (const [change, allowed] of [[{}, true], [{ actor: 'whimwren-admission[bot]' }, true], [{ actor: 'owner' }, false],
    [{ ref: 'refs/heads/clued-train/staging.tmp' }, false], [{ event: 'schedule' }, false],
    [{ ref: 'refs/heads/clued-train/staging-hosted' }, true], [{ ref: 'refs/heads/clued-train/staging-hosted', actor: 'owner' }, false],
    [{ ref: 'refs/heads/main' }, true], [{ ref: 'refs/heads/main', actor: 'o' }, true]]) {
    assert.equal(eligible({ event: 'push', ref: 'refs/heads/clued-train/staging', actor: 'clued-ci-checks-turing-20261018[bot]', ...change }),
      allowed, JSON.stringify(change));
  }
});

test('bors staging, Windows side: T is resolved on main before the trusted selection loads, and is the base', () => {
  const text = readFileSync(WINDOWS_WORKFLOW, 'utf8');
  assert.doesNotMatch(text, /github\.event\.before/);
  const job = text.slice(text.indexOf('\n  ci-suites-windows:\n') + 1);
  const candidate = job.indexOf('path: candidate');
  const resolver = job.indexOf('id: train-base');
  const trusted = job.indexOf('name: Export the trusted base');
  assert.ok(candidate > 0 && candidate < resolver && resolver < trusted, 'candidate, then the baseline, then trusted');
  assert.match(job.slice(0, resolver), /fetch-depth: 0/);
  const verification = job.slice(resolver, trusted);
  assert.match(verification, /\n {8}shell: powershell\n/);
  // The one rule, scripts/ci/ci-base.mjs, read from main (behaviour: the tests below and ci-base.test.mjs); the step exits
  // with its status.
  assert.match(verification, /git\('show', 'origin\/main:scripts\/ci\/ci-base\.mjs'\)/);
  assert.match(verification, /process\.exitCode = await writeCiBase\(\);"\n {10}exit \$LASTEXITCODE\n/);
  assert.match(job.slice(trusted), /TRUSTED_REF: \$\{\{ steps\.train-base\.outputs\.sha \|\| github\.event\.pull_request\.base\.sha \|\| github\.sha \}\}/);
  // CI_BASE_SHA comes from the GITHUB_ENV train-base writes; a step env would override it.
  assert.doesNotMatch(job, /^ +CI_BASE_SHA:/m);
});

// A batch of N members is S = merge(...merge(T, H1)..., HN) (ADR 0019 §3): S^1 is an intermediate train merge, not on
// main, and only T, the root of the member chain, is a trusted base. Each required job's push-baseline step runs here as
// it does on the runner: its own script, its own shell, a real Git checkout whose origin/main is T and holds this
// change's scripts/ci/ci-base.mjs and runner hook (the step loads both from main).
const LINUX_WORKFLOW = inRoot('.github', 'workflows', 'whimwren-required-tests.yml');

// 戊′: gitleaks and contract-placement are whimwren-boarding.yml's (on the PR head); its trivy resolves no base.
const BOARDING_WORKFLOW = inRoot('.github', 'workflows', 'whimwren-boarding.yml');

const BASELINE_JOBS = [[LINUX_WORKFLOW, 'whimwren-cloud-tests'], [LINUX_WORKFLOW, 'ci-suites'], [LINUX_WORKFLOW, 'migration-verify'],
  [BOARDING_WORKFLOW, 'gitleaks'], [BOARDING_WORKFLOW, 'contract-placement'],
  [WINDOWS_WORKFLOW, 'ci-suites-windows']];

function baselineStep(file, id) {
  const text = readFileSync(file, 'utf8');
  const start = text.indexOf(`\n  ${id}:\n`);
  assert.ok(start > 0, `${path.basename(file)} has job ${id}`);
  const rest = text.slice(start + 1);
  const end = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  const job = end < 0 ? rest : rest.slice(0, end + 1);
  const step = job.slice(job.indexOf('        id: train-base\n'));
  const shell = /\n {8}shell: (bash|powershell)\n/.exec(step)[1];
  const lines = step.slice(step.indexOf('        run: |\n') + '        run: |\n'.length).split('\n');
  const body = [];
  for (const line of lines) { if (line.trim() && !line.startsWith(' '.repeat(10))) break; body.push(line.slice(10)); }
  return { shell, script: body.join('\n').trimEnd() + '\n' };
}

// Never the bash on PATH under Windows (it may be WSL's): Git for Windows' own bash, or none.
function shellCommand(shell) {
  if (shell === 'powershell') return process.platform === 'win32' ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']] : null;
  if (process.platform !== 'win32') return ['bash', []];
  const exec = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout?.trim();
  const bash = exec && path.resolve(exec, '..', '..', '..', 'bin', 'bash.exe');
  return bash && existsSync(bash) ? [bash, []] : null;
}

function trainCheckout(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'whimwren-train-base-'));
  t.after(() => removeTestDirectory(dir));
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@invalid', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=', ...args],
      { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q', '-b', 'work');
  mkdirSync(path.join(dir, 'scripts', 'runner'), { recursive: true });
  copyFileSync(inRoot('scripts', 'runner', 'whimwren-runner-job-started.mjs'), path.join(dir, 'scripts', 'runner', 'whimwren-runner-job-started.mjs'));
  mkdirSync(path.join(dir, 'scripts', 'ci'), { recursive: true });
  copyFileSync(inRoot('scripts', 'ci', 'ci-base.mjs'), path.join(dir, 'scripts', 'ci', 'ci-base.mjs'));
  git('add', '-A');
  git('commit', '-q', '-m', 'T');
  const T = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}');
  // Each commit its own object: same tree, parents and second would otherwise give the same SHA (H1 = H2).
  let made = 0;
  const commit = (...parents) => git('commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', `c${++made}`);
  const [H1, H2, H3, X] = [commit(T), commit(T), commit(T), commit()];
  git('update-ref', 'refs/remotes/origin/main', T);
  const one = commit(T, H1), two = commit(one, H2), three = commit(two, H3);
  return { dir, T, H1, H2, one, two, three, commit, git, offMain: commit(commit(X, H1), H2), single: commit(commit(T), H2) };
}

// The step reads GitHub's own variables: EVENT_NAME, PUSH_REF and STAGING_SHA here are github.event_name, github.ref and
// github.sha; event is the payload at GITHUB_EVENT_PATH. Returns its outputs and what it wrote to GITHUB_ENV.
function runBaseline(t, { shell, script }, repo, { EVENT_NAME, PUSH_REF, STAGING_SHA, event = {} }) {
  const command = shellCommand(shell);
  const tag = Math.random().toString(16).slice(2);
  const output = path.join(repo, `output-${tag}`), envFile = path.join(repo, `env-${tag}`), eventFile = path.join(repo, `event-${tag}.json`);
  const file = path.join(repo, `step-${tag}.${shell === 'bash' ? 'sh' : 'ps1'}`);
  writeFileSync(output, '');
  writeFileSync(envFile, '');
  writeFileSync(eventFile, JSON.stringify(event));
  writeFileSync(file, script);
  const r = spawnSync(command[0], [...command[1], file], { cwd: repo, encoding: 'utf8',
    env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`, GITHUB_OUTPUT: output, GITHUB_ENV: envFile,
      GITHUB_EVENT_PATH: eventFile, GITHUB_EVENT_NAME: EVENT_NAME, GITHUB_REF: PUSH_REF, GITHUB_SHA: STAGING_SHA, CI_BASE_SHA: '' } });
  const kv = (f) => Object.fromEntries(readFileSync(f, 'utf8').split('\n').filter(Boolean).map((line) => line.split('=')));
  return { status: r.status, outputs: kv(output), env: kv(envFile), log: r.stdout + r.stderr };
}

const STAGING = { EVENT_NAME: 'push', PUSH_REF: 'refs/heads/clued-train/staging' };

// The suites each Linux required job runs that take {base}: ci-suites the selected ones, whimwren-cloud-tests and
// migration-verify their one suite (the coverage check and the schema drift check, task 700f2b68).
const BASE_SUITES_OF_JOB = { 'ci-suites': ['components', 'pinned-registries', 'mechanical-outputs', 'ci-deps-entry'],
  'whimwren-cloud-tests': ['whimwren-cloud'], 'migration-verify': ['production-schema'] };

for (const [file, id] of BASELINE_JOBS) {
  const label = `${path.basename(file)} ${id}`;
  const step = baselineStep(file, id);
  const skip = shellCommand(step.shell) ? false : `no ${step.shell} for this platform`;
  test(`bors staging, ${label}: the trusted base of a multi-member S is the chain root T, never S^1`, { skip }, (t) => {
    const repo = trainCheckout(t);
    for (const s of [repo.two, repo.three]) {
      const r = runBaseline(t, step, repo.dir, { ...STAGING, STAGING_SHA: s });
      assert.equal(r.status, 0, r.log);
      assert.deepEqual(r.outputs, { sha: repo.T, ci_base: repo.T }, r.log);
    }
  });
  test(`bors staging, ${label}: a one-member S keeps T = S^1; a main push measures from before, a pull request from its merge's first parent`, { skip }, (t) => {
    const repo = trainCheckout(t);
    const one = runBaseline(t, step, repo.dir, { ...STAGING, STAGING_SHA: repo.one });
    assert.equal(one.status, 0, one.log);
    assert.deepEqual(one.outputs, { sha: repo.T, ci_base: repo.T }, one.log);
    assert.deepEqual(one.env, { CI_BASE_SHA: repo.T }, one.log);
    const main = runBaseline(t, step, repo.dir, { EVENT_NAME: 'push', PUSH_REF: 'refs/heads/main', STAGING_SHA: repo.one, event: { before: repo.T } });
    assert.equal(main.status, 0, main.log);
    assert.deepEqual(main.outputs, { ci_base: repo.T }, main.log);
    assert.deepEqual(main.env, { CI_BASE_SHA: repo.T }, main.log);
    const pr = runBaseline(t, step, repo.dir, { EVENT_NAME: 'pull_request', PUSH_REF: 'refs/pull/9/merge', STAGING_SHA: repo.one,
      event: { pull_request: { base: { sha: repo.T }, head: { sha: repo.H1 } } } });
    assert.equal(pr.status, 0, pr.log);
    assert.deepEqual(pr.outputs, { ci_base: repo.T }, pr.log);
    assert.deepEqual(pr.env, { CI_BASE_SHA: repo.T }, pr.log);
  });
  test(`bors staging, ${label}: a chain that does not reach main through train merges gives no trusted base`, { skip }, (t) => {
    const repo = trainCheckout(t);
    // Rooted off main; a non-merge step; a non-merge S on main (git drops the repeated parent: the old S^1 check let it
    // through); a member head already on main; S itself on main.
    for (const s of [repo.offMain, repo.single, repo.commit(repo.T, repo.T), repo.commit(repo.one, repo.T), repo.T]) {
      const r = runBaseline(t, step, repo.dir, { ...STAGING, STAGING_SHA: s });
      assert.notEqual(r.status, 0, `${s}: ${r.log}`);
      assert.equal(r.outputs.sha, undefined, r.log);
    }
  });
  // Task 6cd46765 (FABLE-dispatch-base-20261122 §2.2, §4): a lost-run dispatch tests the PR branch head itself, not a
  // merge with main, so its CI_BASE_SHA is the main commit the head is based on, git merge-base origin/main <head>: always
  // an ancestor of the head, unlike main's newest commit once main has moved on. The trusted checkout keeps main (sha=
  // stays unset). The Windows job gets the same branch with its own dispatch trigger (PR-2).
  if (file !== LINUX_WORKFLOW) continue;
  const DISPATCH = { EVENT_NAME: 'workflow_dispatch', PUSH_REF: 'refs/heads/claude/some-branch' };
  // origin/main moves T -> M2; the branch H1 forked at T; the train App's merge of main into it gives caughtUp.
  const dispatchCheckout = (t) => {
    const repo = trainCheckout(t);
    const M2 = repo.commit(repo.T);
    repo.git('update-ref', 'refs/remotes/origin/main', M2);
    return { ...repo, M2, caughtUp: repo.commit(repo.H1, M2), behind: repo.commit(repo.H1) };
  };
  const isAncestor = (repo, a, b) => spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: repo.dir }).status === 0;
  test(`lost-run dispatch, ${label}: a head that just merged main is measured against that main commit, origin/main`, { skip }, (t) => {
    const repo = dispatchCheckout(t);
    const r = runBaseline(t, step, repo.dir, { ...DISPATCH, STAGING_SHA: repo.caughtUp });
    assert.equal(r.status, 0, r.log);
    assert.deepEqual(r.outputs, { ci_base: repo.M2 }, r.log);
  });
  test(`lost-run dispatch, ${label}: a head behind main is measured against its fork point, never main's newest commit`, { skip }, (t) => {
    const repo = dispatchCheckout(t);
    for (const head of [repo.H1, repo.behind]) {
      const r = runBaseline(t, step, repo.dir, { ...DISPATCH, STAGING_SHA: head });
      assert.equal(r.status, 0, r.log);
      assert.deepEqual(r.outputs, { ci_base: repo.T }, r.log);
      assert.ok(isAncestor(repo, r.outputs.ci_base, head), 'the base is an ancestor of the tested head');
      assert.ok(!isAncestor(repo, repo.M2, head), 'main has moved past the head: main\'s newest commit would not be');
    }
  });
  test(`lost-run dispatch, ${label}: a head with no history in common with main, or an event without a base, fails the step`, { skip }, (t) => {
    const repo = dispatchCheckout(t);
    const unrelated = runBaseline(t, step, repo.dir, { ...DISPATCH, STAGING_SHA: repo.commit(repo.commit()) });
    assert.notEqual(unrelated.status, 0, unrelated.log);
    assert.deepEqual(unrelated.outputs, {}, unrelated.log);
    // A later trigger that nobody gave a base must fail here, not hand the suites an empty CI_BASE_SHA.
    for (const EVENT_NAME of ['schedule', 'merge_group', 'repository_dispatch', '']) {
      const r = runBaseline(t, step, repo.dir, { EVENT_NAME, PUSH_REF: 'refs/heads/main', STAGING_SHA: repo.caughtUp });
      assert.notEqual(r.status, 0, `${EVENT_NAME}: ${r.log}`);
      assert.deepEqual(r.outputs, {}, `${EVENT_NAME}: ${r.log}`);
    }
    // GitHub's merge of the head H1 into main M2: the base is M2, the merge's first parent, whatever base.sha says.
    const pr = runBaseline(t, step, repo.dir, { EVENT_NAME: 'pull_request', PUSH_REF: 'refs/pull/9/merge', STAGING_SHA: repo.commit(repo.M2, repo.H1),
      event: { pull_request: { base: { sha: repo.T }, head: { sha: repo.H1 } } } });
    assert.equal(pr.status, 0, pr.log);
    assert.deepEqual(pr.outputs, { ci_base: repo.M2 }, pr.log);
  });
  const baseSuites = BASE_SUITES_OF_JOB[id];
  if (!baseSuites) continue;
  // The consumer, end to end: what the step wrote to GITHUB_ENV (that no step sets CI_BASE_SHA itself is checked once, in
  // ci-base.test.mjs), then the selector expanding every command of the job's suites that take {base}. Before the
  // dispatch fix this threw 'CI_BASE_SHA is required for this suite', as in the run's log.
  test(`lost-run dispatch, ${label}: the suites that compare with a base get the merge-base commit`, { skip }, (t) => {
    const repo = dispatchCheckout(t);
    for (const [head, expected] of [[repo.caughtUp, repo.M2], [repo.behind, repo.T]]) {
      const r = runBaseline(t, step, repo.dir, { ...DISPATCH, STAGING_SHA: head });
      assert.equal(r.status, 0, r.log);
      const base = r.env.CI_BASE_SHA ?? '';
      for (const suite of baseSuites) {
        let compared = 0;
        for (const command of SUITE_COMMANDS[suite]) {
          const argv = expandArgv(command.argv, { cwd: inRoot(command.cwd), root: ROOT, base, report: path.join(repo.dir, 'r.json') });
          const at = argv.indexOf('--base');
          if (at < 0) continue;
          assert.equal(argv[at + 1], expected, `${suite}: ${argv.join(' ')}`);
          compared++;
        }
        // whimwren-cloud: the coverage check and the real-clock debt check (Task 11092b8b); the others: one command each.
        const expectedCount = suite === 'whimwren-cloud' ? 2 : 1;
        assert.equal(compared, expectedCount, `${suite} compares with the base ${expectedCount} time(s)`);
      }
      assert.equal(base, expected, r.log);
      assert.ok(isAncestor(repo, base, head), 'the suites compare the head with one of its own ancestors');
    }
  });
}

// T2 (Task 11092b8b, PLAN-mainpush-flaky-rerun-20261124 §3): in a CI job (GITHUB_ACTIONS=true) a step that runs suites without a base commit is wired wrong: the
// selector starts nothing and fails, naming CI_BASE_SHA, so the change that drops the line fails in its own pull request.
// The selector here is this one with a ci-suites table of one suite whose command only leaves a file behind.
test('in a CI job, --run and --run-selected without a base commit start no command and name CI_BASE_SHA', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ci-no-base-'));
  t.after(() => removeTestDirectory(dir));
  const tools = path.join(dir, 'scripts/ci');
  mkdirSync(tools, { recursive: true });
  copyToolchain(dir);
  for (const name of SELECTOR_IMPORTS) copyFileSync(inRoot('scripts/ci', name), path.join(tools, name));
  const tail = `for (const key of Object.keys(SUITES['ci-suites'])) delete SUITES['ci-suites'][key];
SUITES['ci-suites']['retrigger-counter'] = ['**'];
delete SUITE_PLATFORMS['retrigger-counter'];
SUITE_COMMANDS['retrigger-counter'] = [{ cwd: '.', argv: ['node', '-e', "require('node:fs').writeFileSync('started', '')"] }];`;
  const selector = path.join(tools, 'ci-required-selection.mjs');
  writeFileSync(selector, `${readFileSync(inRoot('scripts/ci/ci-required-selection.mjs'), 'utf8')}\n${tail}\n`);
  const root = path.join(dir, 'checkout');
  mkdirSync(root);
  const started = path.join(root, 'started');
  const run = (args, base) => {
    const env = { ...process.env, GITHUB_ACTIONS: 'true' };
    for (const name of ['NODE_TEST_CONTEXT', 'CI_BASE_SHA', 'GITHUB_EVENT_NAME', 'GITHUB_EVENT_PATH', 'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY',
      'WHIMWREN_CI_HOST_LACKS', 'WHIMWREN_CI_HOST_LACKS']) delete env[name];
    if (base !== undefined) env.CI_BASE_SHA = base;
    return spawnSync(process.execPath, [selector, ...args, '--root', root], { env, encoding: 'utf8' });
  };
  for (const args of [['--run', 'retrigger-counter'], ['--run-selected', 'ci-suites']]) {
    // The fixture sees a command start: with a base the command runs.
    const wired = run(args, 'a'.repeat(40));
    assert.equal(wired.status, 0, `${args.join(' ')}: ${wired.stdout}${wired.stderr}`);
    assert.ok(existsSync(started), `${args.join(' ')} with a base runs the command`);
    rmSync(started);
    for (const base of [undefined, '', '0'.repeat(40), 'unset']) {
      const r = run(args, base);
      const where = `${args.join(' ')}, CI_BASE_SHA=${JSON.stringify(base)}: ${r.stdout}${r.stderr}`;
      assert.notEqual(r.status, 0, where);
      assert.equal(existsSync(started), false, `no command starts\n${where}`);
      assert.match(r.stdout + r.stderr, /CI_BASE_SHA/, where);
    }
  }
});

// T3 (same plan as T2): outside a CI job nothing changes: a local --run without a base runs its suite (and a failed command is then
// not run again: ci-required-selection-flaky.test.mjs G).
test('a local --run without a base commit runs its suite', async (t) => {
  const start = slotFixture(t);
  const run = start('local-no-base', { body: "console.log('ran without a base');\n", extraEnv: { CI_BASE_SHA: undefined } });
  assert.deepEqual(await run.done, [0, null], run.output());
  assert.match(suiteOutput(run), /ran without a base/);
});

// The release door flow test runs the release workflow's steps and the grant script against a database, so a change to
// either runs it (FABLE-release-identity-autonomous-20261119 §3.1 tests 8 to 12).
test('the release workflow and its grant script select the release door flow database test', () => {
  for (const file of ['.github/workflows/whimwren-cloud-production-release.yml', 'scripts/ci/whimwren-release-door.mjs',
    'apps/whimwren-cloud/tests/production-release-door-flow-db.test.mjs', 'apps/whimwren-cloud/tests/release-door-psql-fixture.mjs']) {
    assert.deepEqual(selectSuites('migration-verify', [file], 'linux').suites, ['production-schema'], file);
  }
  assert.ok(SUITE_COMMANDS['production-schema'].find(({ argv }) => argv.includes('--test-force-exit')).argv.includes('tests/production-release-door-flow-db.test.mjs'));
});

// 11-22, 11-24 (task 0d2fb345): the entry, named a file whimwren-cloud refuses, printed nothing and exited 13 ("unsettled
// top-level await"). The refusal loads check-tests-covered.mjs, which imports this module, while the entry awaited main at
// top level: each waited for the other. run-files 12 calls runSuite in this process and never saw it; here the entry runs
// as a process. The refused file a running test imports (main-entry-realpath.test.mjs, imported by local-dev-tools.test.mjs,
// which whimwren-cloud runs) was also said to run in no suite.
test('run-files 13: the entry refuses with its reason and exit 2 a file no suite runs and one only a running test imports', () => {
  const quote = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const { tests } = JSON.parse(readFileSync(inRoot('scripts/ci/ci-uncovered-tests.json'), 'utf8'));
  const uncovered = cloudPathIn(ROOT, tests.find((entry) => !entry.path.includes('*') && entry.path.endsWith('.test.mjs') && existsSync(inRoot(entry.path))).path);
  const imported = 'scripts/ci/main-entry-realpath.test.mjs';
  const importer = cloudPathIn(ROOT, 'apps/whimwren-cloud/tests/local-dev-tools.test.mjs');
  assert.match(readFileSync(inRoot(importer), 'utf8'), /import '\.\.\/\.\.\/\.\.\/scripts\/ci\/main-entry-realpath\.test\.mjs';/);
  const run = spawnSync(process.execPath, ['scripts/ci/ci-required-selection.mjs', '--run-files', 'whimwren-cloud', uncovered, imported],
    { cwd: ROOT, encoding: 'utf8', input: '', timeout: 120_000, env: { ...process.env, GITHUB_ACTIONS: '' } });
  const output = run.stdout + run.stderr;
  assert.equal(run.status, 2, output);
  assert.doesNotMatch(output, /unsettled top-level await/);
  assert.match(output, new RegExp(`^run-files whimwren-cloud: suite whimwren-cloud does not run: ${quote(uncovered)}, ${quote(imported)}$`, 'm'));
  assert.match(output, new RegExp(`^${quote(uncovered)}: no required suite runs it \\(scripts/ci/ci-uncovered-tests\\.json: `, 'm'));
  assert.match(output, new RegExp(`^${quote(imported)} runs in whimwren-cloud imported by ${quote(importer)}: --run-files whimwren-cloud ${quote(importer)}$`, 'm'));
});

// What the entry awaits may never settle (a module cycle, a promise nothing resolves): Node then ends the process with the
// event loop empty. The entry says so and exits 1, not 13 or 0 with nothing said; a result or an error still decides the exit.
test('the entry reports an exit before its run settled, and exits with the run\'s result or error otherwise', () => {
  const entry = pathToFileURL(inRoot('scripts/ci/ci-required-selection.mjs')).href;
  const run = (body) => spawnSync(process.execPath, ['--input-type=module', '-e', `import { runEntry } from ${JSON.stringify(entry)};\n${body}`],
    { encoding: 'utf8', input: '', timeout: 60_000, env: { ...process.env, GITHUB_ACTIONS: '' } });
  const hung = run('runEntry(() => new Promise(() => {}));');
  assert.equal(hung.status, 1, hung.stdout + hung.stderr);
  assert.match(hung.stderr, /^ci-required-selection: ended before the run finished: a step it awaited never settled/m);
  const refused = run('runEntry(async () => 2);');
  assert.deepEqual([refused.status, refused.stderr], [2, '']);
  const failed = run("runEntry(async () => { throw new Error('no such checkout'); });");
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /^ci-required-selection: no such checkout$/m);
});

// e6d3a6e6: the splice test (SUITES['ci-suites']['fleet-contract']) loads more at run time than it imports — the renewal
// contract, the loader that bundles the Worker and the Worker's own database gateway. A pattern-only reading missed them, so a change to
// those four alone selected no suite. The references are read out of the test files themselves, so a new one fails here.
const SPLICE_TEST_FILES = ['apps/whimwren-cloud/tests/ci-connection-renew-splice.test.mjs', 'apps/whimwren-cloud/tests/worker-continuity-loader.mjs'];

const SPLICE_RUNTIME_INPUTS = ['apps/whimwren-cloud/worker/ci-connection-renew.contract.json', 'apps/whimwren-cloud/tests/worker-continuity-loader.mjs',
  'apps/whimwren-cloud/worker/continuity.ts', 'apps/whimwren-cloud/worker/database-gateway.ts'];

// The repository files one of these test files names: a path.join(repo, '<relative path>') literal, a relative import and
// a new URL('<relative path>', import.meta.url), each resolved from the file's own directory.
function spliceRuntimeReferences(file) {
  const directory = path.posix.dirname(file);
  const text = readFileSync(inRoot(file), 'utf8');
  const found = new Set();
  for (const match of text.matchAll(/path\.join\(\s*repo\s*,\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (/^(?:apps|work)\//.test(match[1])) found.add(path.posix.normalize(match[1]));
  }
  for (const match of text.matchAll(/\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]/g)) found.add(path.posix.normalize(path.posix.join(directory, match[1])));
  for (const match of text.matchAll(/new URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g)) {
    found.add(path.posix.normalize(path.posix.join(directory, match[1])));
  }
  return found;
}

// 068fad9e: the loader bundles the entry with esbuild bundle:true and no externals, so every file the entry
// imports, transitively, is a run-time input of the splice test — not just the files it names. Follow every
// relative specifier (import ... from, export ... from, and a side-effect import) from the entry, resolving
// like a bundler does (extensionless, then .ts/.mjs/.js/.json, then index.*); declaration files are types
// only and a bundle never emits them, so they are skipped.
const BUNDLE_ENTRY = 'apps/whimwren-cloud/worker/continuity.ts';
function bundleClosure(entry) {
  const seen = new Set();
  const pending = [entry];
  while (pending.length > 0) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.endsWith('.json')) continue; // a bundle emits the JSON, it has no imports of its own
    const directory = path.posix.dirname(file);
    const text = readFileSync(inRoot(file), 'utf8');
    for (const match of [...text.matchAll(/\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]/g), ...text.matchAll(/\bimport\s*['"](\.{1,2}\/[^'"]+)['"]/g)]) {
      const base = path.posix.normalize(path.posix.join(directory, match[1]));
      if (base.includes('/node_modules/')) continue;
      const candidates = [base, ...['.ts', '.mjs', '.js', '.json'].map((ext) => base + ext),
        ...['/index.ts', '/index.mjs', '/index.js'].map((ext) => base + ext)];
      const resolved = candidates.find((candidate) => !candidate.endsWith('.d.ts') && !candidate.endsWith('.d.mts')
        && existsSync(inRoot(candidate)) && statSync(inRoot(candidate)).isFile());
      if (resolved) pending.push(resolved);
    }
  }
  return seen;
}

test('e6d3a6e6: every repository file the splice test loads at run time is registered under fleet-contract', () => {
  const references = new Set(SPLICE_TEST_FILES.flatMap((file) => [...spliceRuntimeReferences(file)]));
  assert.ok(references.size > 0, 'no reference was read out of the test files: the patterns no longer match');
  // 068fad9e: database-gateway.ts needs no exception — the closure walk reaches it through continuity.ts,
  // and with it the whole Worker closure the loader bundles (esbuild entryPoints above).
  const closure = bundleClosure(BUNDLE_ENTRY);
  assert.ok(closure.size > 2, `the bundle closure walk found too little to be real: ${[...closure].join(', ')}`);
  assert.ok(closure.has('apps/whimwren-cloud/worker/database-gateway.ts'),
    'the bundle closure no longer reaches database-gateway.ts: the walk no longer matches the entry imports');
  for (const file of SPLICE_RUNTIME_INPUTS) {
    assert.ok(references.has(file) || closure.has(file),
      `${file} is read by the splice test but neither the reference patterns nor the bundle closure found it`);
  }
  const patterns = SUITES['ci-suites']['fleet-contract'];
  const uncovered = [...new Set([...closure, ...references])].sort()
    .filter((file) => !patterns.some((pattern) => globToRegExp(pattern).test(file)));
  assert.deepEqual(uncovered, [],
    `files in the splice test's run-time closure have no fleet-contract pattern: ${uncovered.join(', ')}`);
});

// Task 04f9b91b (FABLE-hosted-windows-suites §2.3): a host says what it lacks (WHIMWREN_CI_HOST_LACKS, set by the hosted
// workflow only), a test says what it needs in its own name ([needs:<capability>]); the entry adds Node's skip pattern for
// those names to every node --test command, so neither side lists the other. A run of the real Node test runner on a
// fixture pins the behaviour: a marked test and every subtest under it, and a marked subtest of an unmarked parent, do not
// run; everything else does. Without the variable the commands are unchanged; an unknown capability runs nothing.
const HOST_LACKS_FIXTURE = `import test from 'node:test';
import { appendFileSync } from 'node:fs';
const ran = (name) => appendFileSync(process.env.HOST_LACKS_RAN, name + '\\n');
test('marked parent [needs:non-elevated]', async (t) => { ran('marked parent'); await t.test('child of the marked parent', () => ran('child of the marked parent')); });
test('unmarked parent', async (t) => {
  ran('unmarked parent');
  await t.test('marked child [needs:non-elevated]', () => ran('marked child'));
  await t.test('unmarked child', () => ran('unmarked child'));
});
test('needs non-elevated in words only, no marker', () => ran('words only'));
`;

function hostLacksArgv(env, id = 'retrigger-counter') {
  const calls = [];
  const lines = [];
  const status = executeSuite(id, { root: ROOT, env: { CI_BASE_SHA: 'b', ...env }, log: (line) => lines.push(String(line)),
    // The trusted reporter the entry adds for the run again in full (its directory differs each run) is not what these compare.
    spawn: (command, args) => { calls.push([command, ...args].filter((arg) => !arg.startsWith('--test-reporter'))); return { status: 0 }; } });
  return { status, calls, lines };
}

function testsThatRan(t, switches) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'whimwren-host-lacks-'));
  t.after(() => removeTestDirectory(dir));
  const file = path.join(dir, 'host-lacks-fixture.test.mjs');
  const ranFile = path.join(dir, 'ran.txt');
  writeFileSync(file, HOST_LACKS_FIXTURE);
  writeFileSync(ranFile, '');
  const env = { ...process.env, HOST_LACKS_RAN: ranFile };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--test', ...switches, file], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  return readFileSync(ranFile, 'utf8').split('\n').filter(Boolean).sort();
}

test('WHIMWREN_CI_HOST_LACKS=non-elevated: the [needs:non-elevated] tests and their subtests do not run; the others do', (t) => {
  const plain = hostLacksArgv({});
  assert.equal(plain.status, 0);
  const lacking = hostLacksArgv({ WHIMWREN_CI_HOST_LACKS: 'non-elevated' });
  assert.equal(lacking.status, 0, lacking.lines.join('\n'));
  assert.equal(lacking.calls.length, plain.calls.length);
  const [argv] = lacking.calls;
  const testAt = argv.indexOf('--test');
  assert.ok(testAt > 0, argv.join(' '));
  const switches = argv.filter((arg) => arg.startsWith('--test-skip-pattern'));
  assert.equal(switches.length, 1, `one skip pattern after --test: ${argv.join(' ')}`);
  assert.equal(argv[testAt + 1], switches[0], 'the skip pattern follows --test (before any test file)');
  assert.deepEqual(argv.filter((arg) => !switches.includes(arg)), plain.calls[0], 'nothing else changes');
  assert.ok(lacking.lines.some((line) => line.includes('non-elevated') && line.includes('[needs:non-elevated]')),
    `the log says what does not run here:\n${lacking.lines.join('\n')}`);
  // The real Node test runner, with the switch the entry gave: a marked test is not run, nor anything under it.
  assert.deepEqual(testsThatRan(t, switches), ['unmarked child', 'unmarked parent', 'words only']);
  // The same fixture without it runs everything: the marker alone skips nothing.
  assert.deepEqual(testsThatRan(t, []), ['child of the marked parent', 'marked child', 'marked parent', 'unmarked child', 'unmarked parent', 'words only']);
});

test('WHIMWREN_CI_HOST_LACKS reaches every node --test command of a suite, the resident one included; unset or empty changes none', () => {
  const plain = hostLacksArgv({}, 'resident-node');
  const empty = hostLacksArgv({ WHIMWREN_CI_HOST_LACKS: '' }, 'resident-node');
  assert.deepEqual(empty.calls, plain.calls, 'an empty value is no capability missing');
  assert.ok(plain.calls.length > 0 && plain.calls.every((argv) => !argv.some((arg) => arg.startsWith('--test-skip-pattern'))));
  const lacking = hostLacksArgv({ WHIMWREN_CI_HOST_LACKS: 'non-elevated' }, 'resident-node');
  assert.equal(lacking.calls.length, plain.calls.length);
  for (const argv of lacking.calls) assert.equal(argv.filter((arg) => arg.startsWith('--test-skip-pattern')).length, 1, argv.slice(0, 4).join(' '));
  // Whimwren 改名 B4：旧名 WHIMWREN_CI_HOST_LACKS 兜底，新名为空时也用旧名。
  for (const env of [{ WHIMWREN_CI_HOST_LACKS: 'non-elevated' }, { WHIMWREN_CI_HOST_LACKS: '', WHIMWREN_CI_HOST_LACKS: 'non-elevated' }]) {
    assert.deepEqual(hostLacksArgv(env, 'resident-node').calls, lacking.calls, JSON.stringify(env));
  }
});

test('a WHIMWREN_CI_HOST_LACKS value the entry does not know runs nothing (exit 2) and names the known ones', async () => {
  for (const value of ['tpm', 'non-elevated,tpm', 'Non-Elevated']) {
    const { status, calls, lines } = hostLacksArgv({ WHIMWREN_CI_HOST_LACKS: value });
    assert.equal(status, 2, `${value}: ${lines.join('\n')}`);
    assert.deepEqual(calls, [], `${value}: no command starts`);
    assert.ok(lines.some((line) => line.includes('WHIMWREN_CI_HOST_LACKS') && line.includes('non-elevated')), lines.join('\n'));
  }
  // The refusal names the variable it read: an old-name value is named by its old name.
  const legacy = hostLacksArgv({ WHIMWREN_CI_HOST_LACKS: 'tpm' });
  assert.equal(legacy.status, 2);
  assert.ok(legacy.lines.some((line) => line.includes('WHIMWREN_CI_HOST_LACKS=tpm')), legacy.lines.join('\n'));
  // The job step (--run-selected) refuses before any suite, and says so in the step summary.
  const ran = [];
  const summary = [];
  const status = await runSelected(['retrigger-counter'], { root: ROOT, env: { WHIMWREN_CI_HOST_LACKS: 'tpm' }, log,
    run: async (id) => { ran.push(id); return 0; }, summary: (text) => summary.push(text) });
  assert.equal(status, 2);
  assert.deepEqual(ran, []);
  assert.match(summary.join(''), /WHIMWREN_CI_HOST_LACKS/);
  // A known value: the summary says what does not run on this host, and the suites run.
  const okSummary = [];
  assert.equal(await runSelected(['retrigger-counter'], { root: ROOT, env: { WHIMWREN_CI_HOST_LACKS: 'non-elevated' }, log,
    run: async () => 0, summary: (text) => okSummary.push(text) }), 0);
  assert.match(okSummary.join(''), /\[needs:non-elevated\]/);
});

// Task f44b11aa (PLAN-train-missing-file-undetermined-20261203 §2 缺陷 1, 块 A): a file of the trusted list that the candidate's
// checkout lacks is decided once, where the commands come from, before any command starts: in every shard and serially alike.
// Removed from the candidate's own list too, it is left out with a notice; still listed there, the suite fails and starts nothing.
// Real node runs the fixture's test files; the trusted list is this file's, with one fixture suite added for the test.
const UNDET_ID = 'undet-a-fixture';

const UNDET_FILES = ['scripts/ci/undet-a.test.mjs', 'scripts/ci/undet-b.test.mjs', 'scripts/ci/undet-c.test.mjs'];

const UNDET_MISSING = UNDET_FILES[2];

const UNDET_SHA = 'c'.repeat(40);

// Whimwren 改名 B4: a job variable is read under its new name when that is non-empty, else under the old one.
test('renamedSetting reads WHIMWREN_<name> when it is non-empty, otherwise the old WHIMWREN_<name>', () => {
  for (const [env, value, name] of [[{ WHIMWREN_TRAIN_TERMINAL_EXIT: '1', WHIMWREN_TRAIN_TERMINAL_EXIT: '0' }, '1', 'WHIMWREN_TRAIN_TERMINAL_EXIT'],
    [{ WHIMWREN_TRAIN_TERMINAL_EXIT: '', WHIMWREN_TRAIN_TERMINAL_EXIT: '1' }, '1', 'WHIMWREN_TRAIN_TERMINAL_EXIT'],
    [{ WHIMWREN_TRAIN_TERMINAL_EXIT: '1' }, '1', 'WHIMWREN_TRAIN_TERMINAL_EXIT'], [{}, undefined, 'WHIMWREN_TRAIN_TERMINAL_EXIT']]) {
    assert.equal(selection.renamedSetting(env, 'TRAIN_TERMINAL_EXIT'), value, JSON.stringify(env));
    assert.equal(selection.settingName(env, 'TRAIN_TERMINAL_EXIT'), name, JSON.stringify(env));
  }
});

const UNDET_STAGING = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/clued-train/staging', GITHUB_SHA: UNDET_SHA,
  WHIMWREN_TRAIN_TERMINAL_EXIT: '1' };

function undetFixture(t, { trusted = [{ cwd: '.', argv: ['node', '--test', ...UNDET_FILES] }], candidate, present }) {
  const { root, change } = candidateSelector(t);
  assert.equal(Object.hasOwn(SUITE_COMMANDS, UNDET_ID), false);
  SUITE_COMMANDS[UNDET_ID] = trusted;
  t.after(() => { delete SUITE_COMMANDS[UNDET_ID]; });
  change(UNDET_ID, candidate);
  for (const file of present) writeFileSync(path.join(root, file), "import test from 'node:test';\ntest('passes', () => {});\n");
  const temp = mkdtempSync(path.join(os.tmpdir(), 'undet-a-run-'));
  t.after(() => removeTestDirectory(temp));
  // The missing file alone outweighs the others: by these seconds it is a shard of its own whenever there are two or more.
  const shardSecondsFile = path.join(temp, 'ci-shard-seconds.json');
  writeFileSync(shardSecondsFile, JSON.stringify({ [UNDET_FILES[0]]: 1, [UNDET_FILES[1]]: 1, [UNDET_MISSING]: 100 }));
  const own = Object.fromEntries(Object.entries(childEnv()).filter(([name]) =>
    !/^(GITHUB_|CI_|WHIMWREN_CI_|WHIMWREN_TRAIN_|WHIMWREN_SHARD_)/.test(name) && name !== 'RUNNER_TEMP'));
  const recorder = () => {
    const lines = [];
    const started = [];
    const spawn = (command, args, options) => {
      started.push(args.filter((arg) => !arg.startsWith('--test-reporter')));
      return spawnSync(command, args, { ...options, stdio: options.stdio === 'inherit' ? 'pipe' : options.stdio });
    };
    return { lines, started, spawn, log: (line) => lines.push(String(line)) };
  };
  const result = ({ lines, started }, status) => ({ status, started, out: lines.join('\n') });
  // Serially, or one shard planned by executeSuite itself (the candidate entry's --run --shard).
  const run = (shard = null, extra = {}) => {
    const r = recorder();
    const env = { ...own, CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp, ...extra };
    return result(r, executeSuite(UNDET_ID, { root, env, log: r.log, spawn: r.spawn, platform: process.platform, known: {}, shardSecondsFile,
      ...(shard ? { shard } : {}) }));
  };
  // One shard of a CI job: runSelected plans every suite's shards, then runs this one's part.
  const runShard = async (shard, extra = {}) => {
    const r = recorder();
    const env = { ...own, CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp, ...extra };
    const status = await runSelected([UNDET_ID], { root, env, log: r.log, summary: () => {}, shard, shardSecondsFile, platform: hostPlatform(),
      run: (id, options) => executeSuite(id, { ...options, spawn: r.spawn, platform: process.platform, known: {} }) });
    return result(r, status);
  };
  return { root, run, runShard };
}

// Task 489152fa: a trusted command's {tests:<dir>} whose directory the candidate renamed or removed. Like undetFixture,
// the trusted list is this file's with one fixture suite added; present holds the checkout's passing fixture test files.
function testsDirFixture(t, { trusted, candidate, present }) {
  const { root, change } = candidateSelector(t);
  SUITE_COMMANDS[UNDET_ID] = trusted;
  t.after(() => { if (SUITE_COMMANDS[UNDET_ID] === trusted) delete SUITE_COMMANDS[UNDET_ID]; });
  change(UNDET_ID, candidate);
  for (const file of present) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "import test from 'node:test';\ntest('passes', () => {});\n");
  }
  const temp = mkdtempSync(path.join(os.tmpdir(), 'tests-dir-a-run-'));
  t.after(() => removeTestDirectory(temp));
  const shardSecondsFile = path.join(temp, 'ci-shard-seconds.json');
  writeFileSync(shardSecondsFile, JSON.stringify({}));
  const own = Object.fromEntries(Object.entries(childEnv()).filter(([name]) =>
    !/^(GITHUB_|CI_|WHIMWREN_CI_|WHIMWREN_TRAIN_|WHIMWREN_SHARD_)/.test(name) && name !== 'RUNNER_TEMP'));
  const recorder = () => {
    const lines = [];
    const started = [];
    const spawn = (command, args, options) => {
      started.push(args.filter((arg) => !arg.startsWith('--test-reporter')));
      return spawnSync(command, args, { ...options, stdio: options.stdio === 'inherit' ? 'pipe' : options.stdio });
    };
    return { lines, started, spawn, log: (line) => lines.push(String(line)) };
  };
  const result = ({ lines, started }, status) => ({ status, started, out: lines.join('\n') });
  const run = (shard = null, extra = {}) => {
    const r = recorder();
    const env = { ...own, CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp, ...extra };
    return result(r, executeSuite(UNDET_ID, { root, env, log: r.log, spawn: r.spawn, platform: process.platform, known: {}, shardSecondsFile,
      ...(shard ? { shard } : {}) }));
  };
  const runShard = async (shard, extra = {}) => {
    const r = recorder();
    const env = { ...own, CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp, ...extra };
    const status = await runSelected([UNDET_ID], { root, env, log: r.log, summary: () => {}, shard, shardSecondsFile, platform: hostPlatform(),
      run: (id, options) => executeSuite(id, { ...options, spawn: r.spawn, platform: process.platform, known: {} }) });
    return result(r, status);
  };
  return { root, run, runShard };
}

const ranFile = (started, file) => started.some((argv) => argv.includes(file));

const SHARD_TOTALS = [1, 4, 7];

test('f44b11aa 1: a test file the candidate removed from its checkout and its list does not run, in any shard; a notice names it', async (t) => {
  const fixture = undetFixture(t, { candidate: [{ cwd: '.', argv: ['node', '--test', UNDET_FILES[0], UNDET_FILES[1]] }],
    present: UNDET_FILES.slice(0, 2) });
  const notice = new RegExp(`::notice title=${UNDET_ID}::${UNDET_MISSING.replaceAll('.', '\\.')}`);
  const serial = fixture.run();
  assert.equal(serial.status, 0, serial.out);
  assert.equal(ranFile(serial.started, UNDET_MISSING), false, serial.out);
  assert.ok(ranFile(serial.started, UNDET_FILES[0]) && ranFile(serial.started, UNDET_FILES[1]), serial.out);
  assert.match(serial.out, notice);
  for (const total of SHARD_TOTALS) {
    const ran = [];
    for (let index = 1; index <= total; index += 1) {
      const self = fixture.run({ index, total });
      for (const one of [self, await fixture.runShard({ index, total })]) {
        const where = `shard ${index}/${total}\n${one.out}`;
        assert.equal(one.status, 0, where);
        assert.equal(ranFile(one.started, UNDET_MISSING), false, where);
        assert.match(one.out, notice, where);
      }
      ran.push(...self.started);
    }
    // Every file still listed runs once across the shards.
    assert.deepEqual(UNDET_FILES.slice(0, 2).map((file) => ran.filter((argv) => argv.includes(file)).length), [1, 1], `${total} shards`);
  }
});

test('f44b11aa 2: a test file the candidate\'s list still names but its checkout lacks fails every shard and the serial run, starting nothing', async (t) => {
  const fixture = undetFixture(t, { candidate: [{ cwd: '.', argv: ['node', '--test', ...UNDET_FILES] }], present: UNDET_FILES.slice(0, 2) });
  const refused = (one, where) => {
    assert.notEqual(one.status, 0, where);
    assert.deepEqual(one.started, [], `no command starts: ${where}`);
    assert.match(one.out, new RegExp(`::error title=${UNDET_ID}::.*${UNDET_MISSING.replaceAll('.', '\\.')}`), where);
  };
  const serial = fixture.run();
  refused(serial, `serial\n${serial.out}`);
  for (const total of SHARD_TOTALS) {
    for (let index = 1; index <= total; index += 1) {
      for (const one of [fixture.run({ index, total }), await fixture.runShard({ index, total })]) refused(one, `shard ${index}/${total}\n${one.out}`);
    }
  }
  // Every missing file is named at once.
  rmSync(path.join(fixture.root, UNDET_FILES[1]));
  const both = fixture.run();
  refused(both, both.out);
  assert.match(both.out, new RegExp(`${UNDET_FILES[1].replaceAll('.', '\\.')}.*${UNDET_MISSING.replaceAll('.', '\\.')}`), both.out);
});

test('f44b11aa 3: on the train\'s staging branch that missing file is a terminal test failure (86) with the train failure line', async (t) => {
  const fixture = undetFixture(t, { candidate: [{ cwd: '.', argv: ['node', '--test', ...UNDET_FILES] }], present: UNDET_FILES.slice(0, 2) });
  const line = `::error title=Merge train test failure::${UNDET_ID} ${UNDET_SHA}`;
  const runs = [['serial', fixture.run(null, UNDET_STAGING)]];
  for (const total of SHARD_TOTALS) {
    for (let index = 1; index <= total; index += 1) {
      runs.push([`shard ${index}/${total}`, fixture.run({ index, total }, UNDET_STAGING)],
        [`job shard ${index}/${total}`, await fixture.runShard({ index, total }, UNDET_STAGING)]);
    }
  }
  for (const [where, one] of runs) {
    assert.equal(one.status, 86, `${where}\n${one.out}`);
    assert.deepEqual(one.started, [], where);
    assert.ok(one.out.split('\n').includes(line), `${where}\n${one.out}`);
  }
});

// Hosted fallback (PLAN-train-hosted-fallback-20261205 2.3): a private repository with no qualified node runner has its S pushed to
// clued-train/staging-hosted; a terminal failure there is the same train failure as on clued-train/staging.
test('hosted fallback 5: on clued-train/staging-hosted the same terminal test failure exits 86 with the train failure line', async (t) => {
  const fixture = undetFixture(t, { candidate: [{ cwd: '.', argv: ['node', '--test', ...UNDET_FILES] }], present: UNDET_FILES.slice(0, 2) });
  const line = `::error title=Merge train test failure::${UNDET_ID} ${UNDET_SHA}`;
  const hosted = { ...UNDET_STAGING, GITHUB_REF: 'refs/heads/clued-train/staging-hosted' };
  const runs = [['serial', fixture.run(null, hosted)], ['shard 1/2', fixture.run({ index: 1, total: 2 }, hosted)],
    ['job shard 1/2', await fixture.runShard({ index: 1, total: 2 }, hosted)]];
  for (const [where, one] of runs) {
    assert.equal(one.status, 86, `${where}\n${one.out}`);
    assert.deepEqual(one.started, [], where);
    assert.ok(one.out.split('\n').includes(line), `${where}\n${one.out}`);
  }
  const other = fixture.run(null, { ...UNDET_STAGING, GITHUB_REF: 'refs/heads/whimwren-train/other' });
  assert.notEqual(other.status, 86, other.out);
  assert.ok(!other.out.split('\n').includes(line), other.out);
});

// Whimwren rename B7-1c-c: the train's staging branch is renamed to whimwren-train/staging (and its hosted
// fallback to whimwren-train/staging-hosted). Both exact refs are the train's staging branch, nothing wider.
test('B7-1c-c: the renamed whimwren-train/staging and whimwren-train/staging-hosted refs are the train staging branch', async (t) => {
  const fixture = undetFixture(t, { candidate: [{ cwd: '.', argv: ['node', '--test', ...UNDET_FILES] }], present: UNDET_FILES.slice(0, 2) });
  const line = `::error title=Merge train test failure::${UNDET_ID} ${UNDET_SHA}`;
  for (const ref of ['refs/heads/whimwren-train/staging', 'refs/heads/whimwren-train/staging-hosted']) {
    const renamed = { ...UNDET_STAGING, GITHUB_REF: ref };
    const one = fixture.run(null, renamed);
    assert.equal(one.status, 86, `${ref}\n${one.out}`);
    assert.deepEqual(one.started, [], ref);
    assert.ok(one.out.split('\n').includes(line), `${ref}\n${one.out}`);
  }
  for (const ref of ['refs/heads/whimwren-train/staging.tmp', 'refs/heads/whimwren-train/other']) {
    const other = fixture.run(null, { ...UNDET_STAGING, GITHUB_REF: ref });
    assert.notEqual(other.status, 86, `${ref}\n${other.out}`);
    assert.ok(!other.out.split('\n').includes(line), `${ref}\n${other.out}`);
  }
});

test('f44b11aa 4: a command whose files the candidate all removed, with the command, does not start; the suite\'s other commands run', (t) => {
  const fixture = undetFixture(t, {
    trusted: [{ cwd: '.', argv: ['node', '--test', UNDET_FILES[0], UNDET_FILES[1]] }, { cwd: '.', argv: ['node', '--test', UNDET_MISSING] }],
    candidate: [{ cwd: '.', argv: ['node', '--test', UNDET_FILES[0], UNDET_FILES[1]] }], present: UNDET_FILES.slice(0, 2) });
  const serial = fixture.run();
  assert.equal(serial.status, 0, serial.out);
  assert.deepEqual(serial.started.map((argv) => argv.slice(-2)), [UNDET_FILES.slice(0, 2)], serial.out);
  assert.match(serial.out, new RegExp(`::notice title=${UNDET_ID}::.*${UNDET_MISSING.replaceAll('.', '\\.')}`));
});

// The flaky record is the run's: without GITHUB_RUN_ID the reader (whimwren-train-flaky.mjs) drops every line, so none is written.
test('f44b11aa 5: a failed test is recorded only with GITHUB_RUN_ID', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'undet-a-flaky-'));
  t.after(() => removeTestDirectory(root));
  const file = 'tests/undet-fails.test.mjs';
  mkdirSync(path.join(root, 'tests'));
  writeFileSync(path.join(root, file), "import test from 'node:test';\ntest('fails', () => { throw new Error('red'); });\n");
  assert.equal(Object.hasOwn(SUITE_COMMANDS, UNDET_ID), false);
  SUITE_COMMANDS[UNDET_ID] = [{ cwd: '.', argv: ['node', '--test', file] }];
  t.after(() => { delete SUITE_COMMANDS[UNDET_ID]; });
  const own = Object.fromEntries(Object.entries(childEnv()).filter(([name]) =>
    !/^(GITHUB_|CI_|WHIMWREN_CI_|WHIMWREN_TRAIN_|WHIMWREN_SHARD_)/.test(name) && name !== 'RUNNER_TEMP'));
  const quiet = (command, args, options) => spawnSync(command, args, { ...options, stdio: 'pipe' });
  for (const runId of [undefined, '123']) {
    const temp = mkdtempSync(path.join(root, 'runner-temp-'));
    const env = { ...own, CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp, ...(runId ? { GITHUB_RUN_ID: runId } : {}) };
    const lines = [];
    assert.equal(executeSuite(UNDET_ID, { root, env, log: (line) => lines.push(String(line)), spawn: quiet, platform: process.platform, known: {} }), 1,
      lines.join('\n'));
    const dir = path.join(temp, selection.FLAKY_RECORD_DIR);
    if (!runId) {
      assert.equal(existsSync(dir), false, lines.join('\n'));
      continue;
    }
    const records = readdirSync(dir).flatMap((name) => readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text)));
    assert.ok(records.length > 0 && records.every((record) => record.kind === 'failed' && record.run_id === runId), JSON.stringify(records));
  }
});

// Task 489152fa (PLAN-489152fa-B6PRE-20261219): a {tests:<dir>} of the trusted list whose directory the candidate checkout
// lacks, decided in trustedCommands before any command starts, serial and sharded alike. Renamed together with its
// placeholder in the candidate's own list: dropped with a notice (an emptied command does not run); still listed there:
// ListedFilesMissing naming the directory.
const DIRS_NOTICE = /去掉这些文件后无可运行的部分，整条不跑/;
const dirNotice = (dir) => new RegExp(`::notice title=${UNDET_ID}::.*\\{tests:${dir.replaceAll('/', '\\/')}\\}`);

test('489152fa A: a trusted {tests:<dir>} renamed in the candidate list and checkout is dropped with a notice, serially and in every shard', async (t) => {
  const fixture = testsDirFixture(t, {
    trusted: [{ cwd: '.', argv: ['node', '--test', '{tests:old/tests}'] }],
    candidate: [{ cwd: '.', argv: ['node', '--test', '{tests:new/tests}'] }],
    present: ['new/tests/a.test.mjs', 'new/tests/b.test.mjs'],
  });
  const notice = dirNotice('old/tests');
  const check = (one, where) => {
    assert.equal(one.status, 0, `${where}\n${one.out}`);
    assert.match(one.out, notice, `${where}\n${one.out}`);
    assert.match(one.out, DIRS_NOTICE, `${where}\n${one.out}`);
    assert.ok(one.started.every((argv) => !argv.some((arg) => arg.includes('old/tests'))), `${where}\n${one.out}`);
    assert.ok(one.started.every((argv) => argv.some((arg) => arg.endsWith('.test.mjs'))), `${where}\n${one.out}`);
  };
  const serial = fixture.run();
  check(serial, 'serial');
  assert.ok(ranFile(serial.started, 'new/tests/a.test.mjs') && ranFile(serial.started, 'new/tests/b.test.mjs'), serial.out);
  for (const total of SHARD_TOTALS) {
    const ran = [];
    for (let index = 1; index <= total; index += 1) {
      const self = fixture.run({ index, total });
      check(self, `shard ${index}/${total}`);
      check(await fixture.runShard({ index, total }), `job shard ${index}/${total}`);
      ran.push(...self.started);
    }
    assert.deepEqual(['new/tests/a.test.mjs', 'new/tests/b.test.mjs'].map((file) => ran.filter((argv) => argv.includes(file)).length), [1, 1], `${total} shards`);
  }
});

test('489152fa B: a {tests:<dir>} the candidate\'s list still names but its checkout lacks fails every shard and the serial run, starting nothing', async (t) => {
  const fixture = testsDirFixture(t, {
    trusted: [{ cwd: '.', argv: ['node', '--test', '{tests:old/tests}'] }],
    candidate: [{ cwd: '.', argv: ['node', '--test', '{tests:old/tests}'] }],
    present: [],
  });
  const refused = (one, where) => {
    assert.notEqual(one.status, 0, where);
    assert.deepEqual(one.started, [], `no command starts: ${where}`);
    assert.match(one.out, new RegExp(`::error title=${UNDET_ID}::.*old/tests`), where);
  };
  const serial = fixture.run();
  refused(serial, `serial\n${serial.out}`);
  for (const total of SHARD_TOTALS) {
    for (let index = 1; index <= total; index += 1) {
      refused(fixture.run({ index, total }), `shard ${index}/${total}`);
      refused(await fixture.runShard({ index, total }), `job shard ${index}/${total}`);
    }
  }
});

test('489152fa C: one renamed {tests:<dir>} is dropped while another still runs; a command left with only node --test does not run', async (t) => {
  const notice = dirNotice('old/tests');
  const both = testsDirFixture(t, {
    trusted: [{ cwd: '.', argv: ['node', '--test', '{tests:old/tests}', '{tests:keep/tests}'] }],
    candidate: [{ cwd: '.', argv: ['node', '--test', '{tests:new/tests}', '{tests:keep/tests}'] }],
    present: ['new/tests/n.test.mjs', 'keep/tests/k.test.mjs'],
  });
  const keptRuns = (one, where) => {
    assert.equal(one.status, 0, `${where}\n${one.out}`);
    assert.match(one.out, notice, `${where}\n${one.out}`);
    assert.ok(!DIRS_NOTICE.test(one.out), `${where}\n${one.out}`);
    assert.ok(one.started.every((argv) => !argv.some((arg) => arg.includes('old/tests'))), `${where}\n${one.out}`);
    assert.ok(one.started.every((argv) => argv.some((arg) => arg.endsWith('.test.mjs'))), `${where}\n${one.out}`);
  };
  const serial = both.run();
  keptRuns(serial, 'serial');
  assert.ok(ranFile(serial.started, 'keep/tests/k.test.mjs'), serial.out);
  for (const total of SHARD_TOTALS) {
    const ran = [];
    for (let index = 1; index <= total; index += 1) {
      const self = both.run({ index, total });
      keptRuns(self, `shard ${index}/${total}`);
      keptRuns(await both.runShard({ index, total }), `job shard ${index}/${total}`);
      ran.push(...self.started);
    }
    assert.deepEqual(['keep/tests/k.test.mjs', 'new/tests/n.test.mjs'].map((file) => ran.filter((argv) => argv.includes(file)).length), [1, 1], `${total} shards`);
  }
  // Only one placeholder, renamed away: the command has nothing left to run and never becomes `node --test`.
  const sole = testsDirFixture(t, {
    trusted: [{ cwd: '.', argv: ['node', '--test', '{tests:old/tests}'] }],
    candidate: [{ cwd: '.', argv: ['node', '--test', '{tests:new/tests}'] }],
    present: ['new/tests/n.test.mjs'],
  });
  const emptied = (one, where) => {
    assert.equal(one.status, 0, `${where}\n${one.out}`);
    assert.match(one.out, notice, `${where}\n${one.out}`);
    assert.match(one.out, DIRS_NOTICE, `${where}\n${one.out}`);
    assert.ok(one.started.every((argv) => argv.some((arg) => arg.endsWith('.test.mjs'))), `${where}\n${one.out}`);
    assert.ok(one.started.every((argv) => !argv.some((arg) => arg.includes('old/tests'))), `${where}\n${one.out}`);
  };
  const one = sole.run();
  emptied(one, 'serial');
  assert.ok(ranFile(one.started, 'new/tests/n.test.mjs'), one.out);
  for (const total of SHARD_TOTALS) {
    for (let index = 1; index <= total; index += 1) {
      emptied(sole.run({ index, total }), `shard ${index}/${total}`);
      emptied(await sole.runShard({ index, total }), `job shard ${index}/${total}`);
    }
  }
});

// --run-prepush (task 3435f8bf, FABLE-ci-one-round-20261124 §3.7 ruling 1): the push entry runs these few static checks on
// the tree the push would merge into main. One list, the runner budget suite's commands by reference, never a copy.
test('PREPUSH_COMMANDS: every file a command names exists, and its runner budget part is the suite\'s own command objects', () => {
  const { PREPUSH_COMMANDS } = selection;
  assert.ok(Array.isArray(PREPUSH_COMMANDS) && PREPUSH_COMMANDS.length > 0, 'PREPUSH_COMMANDS is exported');
  for (const command of PREPUSH_COMMANDS) {
    for (const arg of command.argv.filter((item) => /\.(?:mjs|py)$/.test(item))) {
      assert.ok(existsSync(inRoot(command.cwd, arg)), `${arg} (cwd ${command.cwd}) exists`);
    }
  }
  assert.deepEqual(PREPUSH_COMMANDS[0], { cwd: '.', argv: ['node', '--test', 'scripts/ci/main-entry-realpath.test.mjs'] });
  const budget = SUITE_COMMANDS['runner-budget-policy'];
  // Task 6bb87e5c: check-cron-budget.mjs went red across a whole CI round; prepush reads the cron-budget suite's
  // own command objects, never a copy.
  const cronBudget = SUITE_COMMANDS['cron-budget'];
  // Task c1076656 (#1796): ci-deps-entry runs on pure Node in seconds and its command objects are prepush's own.
  const ciDeps = SUITE_COMMANDS['ci-deps-entry'];
  assert.equal(PREPUSH_COMMANDS.length, 4 + selection.REPO_GUARD_TESTS.length + budget.length + cronBudget.length + ciDeps.length);
  budget.forEach((command, index) => assert.equal(PREPUSH_COMMANDS[selection.REPO_GUARD_TESTS.length + index], command, 'the same object, not a copy'));
  cronBudget.forEach((command, index) => assert.equal(PREPUSH_COMMANDS[selection.REPO_GUARD_TESTS.length + budget.length + index], command, 'the same object, not a copy'));
  ciDeps.forEach((command, index) => assert.equal(PREPUSH_COMMANDS[selection.REPO_GUARD_TESTS.length + budget.length + cronBudget.length + index], command, 'the same object, not a copy'));
  // Task 77e88395: the real-clock scan, last; the whimwren-cloud suite's own object, written in one place.
  const scan = selection.CLOCK_SCAN_COMMAND;
  assert.deepEqual(scan, { cwd: '.', argv: ['node', 'scripts/ci/test-clock-scan.mjs', '--check', '--base', '{base}'] });
  assert.equal(PREPUSH_COMMANDS.at(-1), scan, 'the same object, not a copy');
  const inSuite = SUITE_COMMANDS['whimwren-cloud'].filter((command) => command.argv.includes('scripts/ci/test-clock-scan.mjs'));
  assert.equal(inSuite.length, 1);
  assert.equal(inSuite[0], scan, 'the suite holds the same object');
  // Task 137c2c7d: the coverage check, before the scan as in the suite; the whimwren-cloud suite's own object.
  const coverage = selection.COVERAGE_COMMAND;
  assert.deepEqual(coverage, { cwd: '.', argv: ['node', 'scripts/ci/check-tests-covered.mjs', '--base', '{base}'] });
  assert.equal(PREPUSH_COMMANDS.at(-3), coverage, 'the same object, not a copy');
  // Task 62b35764: the node version vocabulary test, after the coverage check and before the scan.
  const vocabulary = selection.VOCABULARY_COMMAND;
  assert.deepEqual(vocabulary, { cwd: 'work/independent-ci-resident-v1', needsBase: true, argv: ['node', '--test', 'test/node-version-vocabulary.test.mjs'] });
  assert.equal(PREPUSH_COMMANDS.at(-2), vocabulary, 'the same object, not a copy');
  const covered = SUITE_COMMANDS['whimwren-cloud'].filter((command) => command.argv.includes('scripts/ci/check-tests-covered.mjs'));
  assert.equal(covered.length, 1);
  assert.equal(covered[0], coverage, 'the suite holds the same object');
});

// Task bdf94f6c: the migration ledger check was red a whole CI round (#1742, no final newline). It is the whimwren-cloud suite's
// own object, read by its argv, never a copy. production-schema-drift.test.mjs stays out: one of its tests imports
// async-exit-hook, an npm dependency, and --run-prepush links none (the push tree has no node_modules).
test('PREPUSH_COMMANDS: the migration ledger check is the whimwren-cloud suite\'s own object; the drift test is not in it', () => {
  const { PREPUSH_COMMANDS } = selection;
  const inSuite = SUITE_COMMANDS['whimwren-cloud'].filter((command) => command.argv.join(' ') === 'npm run ledger:verify');
  assert.equal(inSuite.length, 1);
  assert.equal(inSuite[0].cwd, 'apps/whimwren-cloud');
  assert.equal(PREPUSH_COMMANDS.filter((command) => command === inSuite[0]).length, 1, 'the same object, not a copy');
  assert.equal(PREPUSH_COMMANDS.filter((command) => command.argv.join(' ') === 'npm run ledger:verify').length, 1);
  assert.ok(!PREPUSH_COMMANDS.some((command) => command.argv.some((arg) => arg.includes('production-schema-drift'))));
});

test('runPrepush: the ledger check is red (1) naming no_final_newline for a new migration without a final newline', (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'whimwren-prepush-ledger-'));
  t.after(() => removeTestDirectory(temp));
  const app = path.join(temp, 'apps/whimwren-cloud');
  mkdirSync(path.join(app, 'scripts'), { recursive: true });
  for (const file of ['package.json', 'scripts/migration-ledger.mjs', 'scripts/production-release-baseline.json']) {
    copyFileSync(cloudAppPath(ROOT, file), path.join(app, file));
  }
  for (const directory of ['supabase/migrations', 'supabase/ledger']) {
    cpSync(cloudAppPath(ROOT, directory), path.join(app, directory), { recursive: true });
  }
  spawnSync('git', ['init', '-q', temp]);
  const ledger = SUITE_COMMANDS['whimwren-cloud'].find((command) => command.argv.join(' ') === 'npm run ledger:verify');
  assert.ok(ledger, 'the whimwren-cloud suite has the ledger command');
  assert.ok(selection.PREPUSH_COMMANDS.includes(ledger));
  const run = () => {
    const lines = [];
    const spawn = (command, args, options) => {
      const result = spawnSync(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
      lines.push(`${result.stdout ?? ''}${result.stderr ?? ''}`);
      return result;
    };
    const status = selection.runPrepush(temp, { env: { ...process.env, WHIMWREN_TEST_IDENTITY_DIR: temp }, spawn, log: (line) => lines.push(String(line)), commands: [ledger] });
    return { status, text: lines.join('\n') };
  };
  const green = run();
  assert.equal(green.status, 0, green.text);
  writeFileSync(path.join(app, 'supabase/migrations/29991231235959_prepush_fixture_v1.sql'), 'select 1;');
  const red = run();
  assert.equal(red.status, 1, red.text);
  assert.match(red.text, /no_final_newline/);
});

test('runPrepush: 0 when all pass; 1 naming the failed tests of a red command; 3 for a timeout; no slot, no dependencies', (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'whimwren-prepush-'));
  t.after(() => removeTestDirectory(temp));
  const commands = [{ cwd: '.', argv: ['node', '--test', 'a.test.mjs'] }, { cwd: '.', argv: ['python', 'b.py'], quiet: true }];
  const run = (outcome) => {
    const calls = [];
    const lines = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      const destination = args.find((arg) => arg.startsWith('--test-reporter-destination=') && !arg.endsWith('=stdout'));
      const result = outcome(args, destination?.slice('--test-reporter-destination='.length));
      return { status: 0, signal: null, stdout: Buffer.from(''), ...result };
    };
    const status = selection.runPrepush(temp, { env: { WHIMWREN_TEST_IDENTITY_DIR: temp }, spawn, log: (line) => lines.push(String(line)), commands });
    return { status, calls, text: lines.join('\n') };
  };
  const green = run(() => ({}));
  assert.equal(green.status, 0, green.text);
  assert.equal(green.calls.length, 2);
  for (const call of green.calls) assert.equal(call.options.timeout, selection.PREPUSH_TIMEOUT_MS);
  assert.equal(selection.PREPUSH_TIMEOUT_MS, 120_000);

  const red = run((args, report) => {
    if (!report) return { status: 1 };
    writeFileSync(report, `${JSON.stringify({ type: 'fail', file: path.join(temp, 'a.test.mjs'), path: ['entry guard', 'listed file'], fingerprint: '0123456789abcdef' })}\n`);
    return { status: 1 };
  });
  assert.equal(red.status, 1, red.text);
  assert.match(red.text, /a\.test\.mjs :: entry guard > listed file/);
  assert.match(red.text, /python b\.py/, 'the second red command is named too');
  assert.match(red.text, /--run-prepush --root/, 'the command that reproduces it');

  const hung = run((args) => (args.includes('b.py') ? { status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync python ETIMEDOUT'), { code: 'ETIMEDOUT' }) } : {}));
  assert.equal(hung.status, selection.PREPUSH_ERROR_EXIT, hung.text);
  assert.equal(selection.PREPUSH_ERROR_EXIT, 3);
});

test('--run-prepush marks its environment as a test run, and needs --root', () => {
  const env = {};
  selection.markTestRun(['--run-prepush', '--root', '.'], env);
  assert.equal(env.WHIMWREN_UNDER_TEST, '1');
  assert.equal(env.WHIMWREN_UNDER_TEST, '1');
  const missing = spawnSync(process.execPath, [inRoot('scripts/ci/ci-required-selection.mjs'), '--run-prepush'], { encoding: 'utf8' });
  assert.equal(missing.status, 2, `${missing.stdout}${missing.stderr}`);
  assert.match(missing.stderr, /--run-prepush --root <tree>/);
});

// Review of 3435f8bf: a red command is a clear red even when a later one times out, does not start, cannot be expanded
// or throws; and an exception inside the run is "did not run" (3), never the red exit 1 the push entry refuses on.
test('runPrepush: an earlier red stays 1 when a later command times out, does not start, cannot be expanded or throws; a throw alone is 3', (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'whimwren-prepush-'));
  t.after(() => removeTestDirectory(temp));
  const run = (commands, outcome) => {
    const lines = [];
    const spawn = (command, args) => ({ status: 0, signal: null, stdout: Buffer.from(''), ...outcome(args) });
    let status;
    try {
      status = selection.runPrepush(temp, { env: { WHIMWREN_TEST_IDENTITY_DIR: temp }, spawn, log: (line) => lines.push(String(line)), commands });
    } catch (error) {
      status = `threw: ${error.message}`;
    }
    return { status, text: lines.join('\n') };
  };
  const first = { cwd: '.', argv: ['python', 'a.py'] };
  const second = { cwd: '.', argv: ['python', 'b.py'] };
  const timedOut = { status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync python ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
  const noStart = { status: null, signal: null, error: Object.assign(new Error('spawnSync python ENOENT'), { code: 'ENOENT' }) };
  for (const [name, later] of [['timed out', timedOut], ['did not start', noStart]]) {
    const result = run([first, second], (args) => (args.includes('a.py') ? { status: 1 } : later));
    assert.equal(result.status, 1, `${name}: ${result.text}`);
    assert.match(result.text, /prepush 红：\(\.\) python a\.py 退出 1/, name);
    assert.match(result.text, /b\.py/, `${name}: the command that did not run is named too`);
  }
  const unexpanded = run([first, { cwd: '.', argv: ['node', 'x.mjs', '{base}'] }], (args) => (args.includes('a.py') ? { status: 1 } : {}));
  assert.equal(unexpanded.status, 1, unexpanded.text);
  const thrower = (args) => { if (args.includes('b.py')) throw new Error('EBUSY: resource busy or locked'); return args.includes('a.py') ? { status: 1 } : {}; };
  const redThenThrow = run([first, second], thrower);
  assert.equal(redThenThrow.status, 1, redThenThrow.text);
  const throwOnly = run([second], thrower);
  assert.equal(throwOnly.status, selection.PREPUSH_ERROR_EXIT, throwOnly.text);
  assert.doesNotMatch(throwOnly.text, /prepush 红：/);
});

// #2151 review: an inline test batch marked redOnTimeout is red when it times out or is killed (exit 1), never "did not
// run" (exit 3, which lets the push entry through); a command that did not start and any unmarked command keep exit 3.
test('runPrepush: redOnTimeout 命令超时/被杀按红（1），未标记命令和不启动仍是未跑（3）', (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'whimwren-prepush-'));
  t.after(() => removeTestDirectory(temp));
  const run = (commands, outcome) => {
    const lines = [];
    const calls = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0, signal: null, stdout: Buffer.from(''), ...outcome(args) };
    };
    const status = selection.runPrepush(temp, { env: { WHIMWREN_TEST_IDENTITY_DIR: temp }, spawn, log: (line) => lines.push(String(line)), commands });
    return { status, text: lines.join('\n'), calls };
  };
  const timedOut = { status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
  const killed = { status: null, signal: 'SIGKILL', error: undefined };
  const noStart = { status: null, signal: null, error: Object.assign(new Error('spawnSync node ENOENT'), { code: 'ENOENT' }) };
  const inline = { cwd: '.', argv: ['node', '--test', '--test-force-exit', '--test-timeout=20000', 'a.test.mjs'], timeoutMs: 50_000, redOnTimeout: true };
  const plain = { cwd: '.', argv: ['python', 'b.py'] };
  for (const [name, outcome] of [['timed out', timedOut], ['killed', killed]]) {
    const result = run([inline], () => outcome);
    assert.equal(result.status, 1, `${name}: ${result.text}`);
    assert.match(result.text, /prepush 红：\(\.\) node --test --test-force-exit --test-timeout=20000 a\.test\.mjs 退出 \d+/, name);
    assert.match(result.text, /redOnTimeout，按红处理/, name);
    assert.equal(result.calls[0].options.timeout, 50_000, `${name}: the command's own timeoutMs is used`);
    assert.doesNotMatch(result.text, /按未跑处理/, name);
  }
  const notStarted = run([inline], () => noStart);
  assert.equal(notStarted.status, selection.PREPUSH_ERROR_EXIT, `did not start is still not-run: ${notStarted.text}`);
  assert.match(notStarted.text, /did not start/, 'did not start');
  const plainTimedOut = run([plain], () => timedOut);
  assert.equal(plainTimedOut.status, selection.PREPUSH_ERROR_EXIT, `unmarked timeout is still not-run: ${plainTimedOut.text}`);
  assert.doesNotMatch(plainTimedOut.text, /prepush 红：/);
});

// Task 77e88395 (PLAN-targeted-balanced-allocation-20261130 §15): the real-clock scan ran only as the whimwren-cloud suite's last
// command. --run-files keeps only the commands that take a named file and --run-prepush did not list it, so a change that
// grew a listed file's real-clock uses passed every local run and went red only once pushed (twice on 11-30). One command
// object: --run-prepush runs it against --base, --run-files runs it after the named tests against the run's pinned base.
const CLOCK_FILES = Object.fromEntries(['test-clock-scan.mjs', 'test-clock-imports.mjs']
  .map((file) => [`scripts/ci/${file}`, readFileSync(inRoot('scripts/ci', file), 'utf8')]));

// One real-clock use in a test file's text, spelled so that this file's own count does not move.
const clockUse = (name) => `const ${name} = set${'Interval'}(() => {}, 1000); clear${'Interval'}(${name});\n`;

const CLOCK_GREW = /prepush 红：\(\.\) node scripts\/ci\/test-clock-scan\.mjs --check --base [0-9a-f]{40} 退出 1/;

function clockTree(t, { grow }) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'whimwren-clock-scan-'));
  t.after(() => removeTestDirectory(root));
  for (const [file, text] of Object.entries(CLOCK_FILES)) fixtureWrite(root, file, text);
  fixtureWrite(root, 'config/test-clock-debt.txt', 'scripts/ci/clocky.test.mjs\n');
  fixtureWrite(root, 'scripts/ci/clocky.test.mjs', clockUse('first'));
  fixtureGit(root, 'init', '--quiet');
  fixtureGit(root, 'add', '--all');
  fixtureGit(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '--no-gpg-sign', '-m', 'baseline');
  const base = fixtureGit(root, 'rev-parse', 'HEAD');
  if (grow) fixtureWrite(root, 'scripts/ci/clocky.test.mjs', clockUse('first') + clockUse('second'));
  return { root, base };
}

// The real command line. Its other commands need the whole repository: the loader answers them as passed without running
// them, so the exit code is the scan's (and, on a selector without the scan, what an old tree's selector gives). pass names
// the commands answered so; the one a case judges stays out of it (the ledger check needs apps/whimwren-cloud, which these trees lack).
function prepushCli(t, root, extra, { pass = /main-entry-realpath|test-output-capture|whimwren-release-door|whimwren-rename-coverage|runner_budget_policy|check-cron-budget|check-tests-covered|ledger:verify|node-version-vocabulary|ci-deps/ } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'whimwren-prepush-cli-'));
  t.after(() => removeTestDirectory(dir));
  const loader = path.join(dir, 'loader.mjs');
  writeFileSync(loader, `import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const original = childProcess.spawnSync;
    const pass = new RegExp(${JSON.stringify(pass.source)});
    childProcess.spawnSync = (file, args = [], options) => args.some((arg) => pass.test(String(arg)))
      ? { status: 0, signal: null, pid: 0, output: [], stdout: Buffer.from(''), stderr: Buffer.from('') } : original(file, args, options);
    syncBuiltinESMExports();
  `);
  const env = { ...process.env, WHIMWREN_TEST_IDENTITY_DIR: dir };
  delete env.GITHUB_ACTIONS;
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(loader).href, inRoot('scripts/ci/ci-required-selection.mjs'),
    '--run-prepush', '--root', root, ...extra], { encoding: 'utf8', env });
  return { status: result.status, text: `${result.stdout}${result.stderr}` };
}

test('77e88395 prepush: a listed file whose real-clock uses grew against --base is a red 1; no --base leaves the scan not run, never 1', (t) => {
  const grown = clockTree(t, { grow: true });
  const red = prepushCli(t, grown.root, ['--base', grown.base]);
  assert.equal(red.status, 1, red.text);
  assert.match(red.text, CLOCK_GREW);
  assert.ok(red.text.includes(`test-clock-scan.mjs --check --base ${grown.base} 退出 1`), red.text);
  assert.match(red.text, /scripts\/ci\/clocky\.test\.mjs: real-clock uses grew from 1 to 2/);
  assert.ok(red.text.includes(`--run-prepush --root ${grown.root} --base ${grown.base}`), `the command that reproduces it: ${red.text}`);

  const noBase = prepushCli(t, grown.root, []);
  assert.equal(noBase.status, selection.PREPUSH_ERROR_EXIT, noBase.text);
  assert.match(noBase.text, /test-clock-scan\.mjs[^\n]*did not run/);
  assert.doesNotMatch(noBase.text, /prepush 红：/);

  const clean = clockTree(t, { grow: false });
  const green = prepushCli(t, clean.root, ['--base', clean.base]);
  assert.equal(green.status, 0, green.text);

  const bare = prepushCli(t, clean.root, ['--base']);
  assert.equal(bare.status, 2, bare.text);
  assert.match(bare.text, /--base <commit>/);
});

test('77e88395 withClockScan: the base is pinned before the run; a red scan makes a green run 1, a red run keeps its code (and skips the scan)', async () => {
  const base = 'b'.repeat(40);
  const once = async (ran, scanned, { pin = async () => base } = {}) => {
    const events = [];
    const status = await selection.withClockScan('TREE', async () => { events.push('run'); return ran; }, {
      log: (line) => events.push(`log ${line}`),
      pinBase: async (root) => { events.push(`pin ${root}`); return pin(root); },
      scan: (root, at) => { events.push(`scan ${root} ${at}`); return scanned; },
    });
    return { status, events, text: events.join('\n') };
  };
  for (const [ran, scanned, expected] of [[0, 0, 0], [0, 1, 1], [1, 0, 1], [1, 1, 1], [2, 1, 2], [selection.LOCAL_TIMEOUT_EXIT, 1, selection.LOCAL_TIMEOUT_EXIT]]) {
    const result = await once(ran, scanned);
    assert.equal(result.status, expected, `${ran}/${scanned}: ${result.text}`);
    assert.deepEqual(result.events.slice(0, 2), ['pin TREE', 'run'], 'the base is read before the tests start');
    assert.equal(result.events.includes(`scan TREE ${base}`), ran === 0, `only a green run scans (7938efeb PR-2): ${result.text}`);
  }
  for (const notRun of [selection.PREPUSH_ERROR_EXIT, null]) {
    const result = await once(0, notRun);
    assert.equal(result.status, 0, result.text);
    assert.match(result.text, /时钟扫描[^\n]*没跑成/);
  }
  const interrupted = await once(130, 1);
  assert.equal(interrupted.status, 130);
  assert.ok(!interrupted.events.some((event) => event.startsWith('scan')), interrupted.text);
  const noBase = await once(0, 1, { pin: async () => { throw new Error('HEAD 和 origin/main 没有唯一共同祖先'); } });
  assert.equal(noBase.status, 0, noBase.text);
  assert.ok(!noBase.events.some((event) => event.startsWith('scan')), noBase.text);
  assert.match(noBase.text, /时钟扫描未跑[^\n]*没有唯一共同祖先/);
});

test('7938efeb PR-2 withClockScan: a red run (not interrupted) skips the scan, says so and keeps its code; a green run with a red scan is still 1', async () => {
  const base = 'b'.repeat(40);
  const once = async (ran) => {
    const events = [];
    const status = await selection.withClockScan('TREE', async () => ran, {
      log: (line) => events.push(`log ${line}`),
      pinBase: async () => base,
      scan: (root, at) => { events.push(`scan ${root} ${at}`); return 1; },
    });
    return { status, events, text: events.join('\n') };
  };
  for (const ran of [1, 2,selection.LOCAL_TIMEOUT_EXIT]) {
    const red = await once(ran);
    assert.equal(red.status, ran, red.text);
    assert.ok(!red.events.some((event) => event.startsWith('scan')), `a red run does not scan: ${red.text}`);
    assert.match(red.text, /测试已红，跳过时钟扫描/);
  }
  const green = await once(0);
  assert.equal(green.status, 1, green.text);
  assert.ok(green.events.includes(`scan TREE ${base}`), green.text);
  assert.doesNotMatch(green.text, /跳过时钟扫描/);
  const interrupted = await once(130);
  assert.equal(interrupted.status, 130);
  assert.doesNotMatch(interrupted.text, /跳过时钟扫描/);
});

// Task 137c2c7d (PLAN-137c2c7d-prepush-tests-covered-20261211 §4): the coverage check ran only in the whimwren-cloud suite, so
// a fixture that imports a test runner under a non-test name (#1664) passed every local run and went red a whole CI round.
// A git tree in which every suite command expands, with the coverage check's own import closure; its first commit is the base.
const COVERAGE_FILES = ['check-tests-covered.mjs', 'ci-required-selection.mjs', 'test-env.mjs', 'test-clock-scan.mjs',
  'test-clock-imports.mjs', 'ci-test-failures-reporter.mjs', 'cloud-app.mjs'].map((file) => `scripts/ci/${file}`);

const COVERAGE_RED = /prepush 红：\(\.\) node scripts\/ci\/check-tests-covered\.mjs --base [0-9a-f]{40} 退出 1/;

function coverageTree(t, { orphan }) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'whimwren-prepush-coverage-'));
  t.after(() => removeTestDirectory(root));
  for (const commands of Object.values(SUITE_COMMANDS)) {
    for (const command of commands) {
      for (const arg of command.argv) {
        const dir = /^\{tests:(.+)\}$/.exec(arg)?.[1];
        if (dir) fixtureWrite(root, path.posix.join(command.cwd, dir, 'a.test.mjs'), '');
        if (arg === '{unit-tests}') {
          for (const script of ['select-tests.mjs', 'run-tests.mjs']) {
            fixtureWrite(root, path.posix.join(command.cwd, 'scripts', script), readFileSync(cloudAppPath(ROOT, 'scripts', script), 'utf8'));
          }
          fixtureWrite(root, path.posix.join(command.cwd, 'tests/u.test.mjs'), '');
        }
      }
    }
  }
  for (const file of COVERAGE_FILES) fixtureWrite(root, file, readFileSync(inRoot(file), 'utf8'));
  // A test that imports the selector reaches the runner imports of the copied files: helpers, not misnamed tests.
  fixtureWrite(root, 'scripts/ci/s.test.mjs', "import './ci-required-selection.mjs';\n");
  fixtureGit(root, 'init', '--quiet');
  fixtureGit(root, 'add', '--all');
  fixtureGit(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '--no-gpg-sign', '-m', 'baseline');
  const base = fixtureGit(root, 'rev-parse', 'HEAD');
  if (orphan) {
    fixtureWrite(root, 'u/orphan.mjs', `import test from '${'node:' + 'test'}';\n`);
    fixtureGit(root, 'add', '--all');
    fixtureGit(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '--no-gpg-sign', '-m', 'orphan');
  }
  return { root, base };
}

test('137c2c7d prepush: a runner file under a non-test name is a red 1 from the coverage check; the same tree without it passes', (t) => {
  const pass = /main-entry-realpath|test-output-capture|whimwren-release-door|whimwren-rename-coverage|runner_budget_policy|check-cron-budget|test-clock-scan|ledger:verify|node-version-vocabulary|ci-deps/;
  // Green first: the fixture alone passes, so the red below is the orphan's, not an incomplete tree's.
  const clean = coverageTree(t, { orphan: false });
  const green = prepushCli(t, clean.root, ['--base', clean.base], { pass });
  assert.equal(green.status, 0, green.text);
  assert.doesNotMatch(green.text, /prepush 红：/);

  const orphaned = coverageTree(t, { orphan: true });
  const red = prepushCli(t, orphaned.root, ['--base', orphaned.base], { pass });
  assert.equal(red.status, 1, red.text);
  assert.match(red.text, COVERAGE_RED);
  assert.ok(red.text.includes(`check-tests-covered.mjs --base ${orphaned.base} 退出 1`), red.text);
  assert.ok(red.text.includes('u/orphan.mjs: imports a test runner but is not named as a test file'), red.text);
});

// Task 62b35764 (PLAN-62b35764-1214): the node version vocabulary test was in no pre-push check, so a forbidden word in a
// scanned file went red a whole CI round (#1757, #1760). It is one command of PREPUSH_COMMANDS: --run-prepush judges it by its
// exit code, and names it in the "prepush 红：" line, with no parsing of the runner's summary.
test('62b35764 PREPUSH_COMMANDS: the vocabulary test is in the list and in a directory the resident-node suite runs', () => {
  const command = selection.PREPUSH_COMMANDS.find((item) => item.argv.some((arg) => arg.endsWith('node-version-vocabulary.test.mjs')));
  assert.ok(command, 'the vocabulary test is in PREPUSH_COMMANDS');
  assert.equal(command.cwd, 'work/independent-ci-resident-v1');
  const file = command.argv.at(-1);
  assert.ok(existsSync(inRoot(command.cwd, file)), `${file} exists`);
  const dirs = SUITE_COMMANDS['resident-node'].flatMap((item) => item.argv.map((arg) => /^\{tests:(.+)\}$/.exec(arg)?.[1]).filter(Boolean));
  assert.ok(dirs.some((dir) => file.startsWith(`${dir}/`)), `${file} is under one of ${dirs.join(', ')}`);
});

function vocabularyTree(t, { forbidden }) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'whimwren-prepush-vocabulary-'));
  t.after(() => removeTestDirectory(root));
  const resident = 'work/independent-ci-resident-v1';
  const word = `${'gener'}ation`;
  fixtureWrite(root, `${resident}/test/node-version-vocabulary.test.mjs`, readFileSync(inRoot(resident, 'test/node-version-vocabulary.test.mjs'), 'utf8'));
  fixtureWrite(root, `${resident}/config/naming-vocabulary.json`, JSON.stringify({ contract: 'whimwren.independent-ci.naming-vocabulary/1', scan: { migrationsFrom: '20261213120001' },
    forbidden: [{ id: 'word', pattern: word, flags: 'i', meaning: 'fixture' }], unrelated: [], legacy: [], pending: {} }));
  fixtureWrite(root, `${resident}/src/a.mjs`, 'export const a = 1;\n');
  for (const file of ['scripts/ci/whimwren-fleet-accept.mjs', '.github/workflows/whimwren-cloud-production-release.yml', '.github/actions/ci-temporary-storage/coverage.json',
    'apps/whimwren-cloud/app/merge-queue/a.mjs', 'apps/whimwren-cloud/supabase/migrations/README.md']) fixtureWrite(root, file, 'ok\n');
  fixtureWrite(root, 'apps/whimwren-cloud/tests/fleet-x.test.mjs', forbidden ? `const x = '${word}';\n` : 'const x = 1;\n');
  fixtureGit(root, 'init', '--quiet');
  fixtureGit(root, 'add', '--all');
  fixtureGit(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '--no-gpg-sign', '-m', 'baseline');
  return { root, base: fixtureGit(root, 'rev-parse', 'HEAD') };
}

test('62b35764 prepush: a forbidden word in a scanned file is a red 1 naming the vocabulary test; the same tree without it passes; no --base is not a red', (t) => {
  const pass = /main-entry-realpath|test-output-capture|whimwren-release-door|whimwren-rename-coverage|runner_budget_policy|check-cron-budget|check-tests-covered|test-clock-scan|ledger:verify|ci-deps/;
  const clean = vocabularyTree(t, { forbidden: false });
  const green = prepushCli(t, clean.root, ['--base', clean.base], { pass });
  assert.equal(green.status, 0, green.text);
  assert.doesNotMatch(green.text, /prepush 红：/);

  const dirty = vocabularyTree(t, { forbidden: true });
  const red = prepushCli(t, dirty.root, ['--base', dirty.base], { pass });
  assert.equal(red.status, 1, red.text);
  assert.match(red.text, /prepush 红：\(work\/independent-ci-resident-v1\) node --test test\/node-version-vocabulary\.test\.mjs 退出 1/);

  // The pending check compares with --base; without it the test cannot judge, which is "did not run", never a red.
  const bare = prepushCli(t, clean.root, [], { pass: new RegExp(`${pass.source}|check-tests-covered|test-clock-scan`) });
  assert.doesNotMatch(bare.text, /prepush 红：/, bare.text);
});

test('d44964d4 withRepoGuards: a red run closes with a summary naming its exit code and the guards state', async () => {
  const lines = [];
  const status = await selection.withRepoGuards('.', async () => 1, { log: (line) => lines.push(line), guards: () => 0 });
  assert.equal(status, 1);
  assert.match(lines.at(-1), /run-files 汇总：定向测试退出 1（红），全仓守卫通过，最终退出 1，推送拒绝/);
});
test('d44964d4 withRepoGuards: guards that did not run (null) over a red run say so in the summary', async () => {
  const lines = [];
  const status = await selection.withRepoGuards('.', async () => 1, { log: (line) => lines.push(line), guards: () => null });
  assert.equal(status, 1);
  assert.ok(lines.includes('run-files 全仓守卫没跑成，退出码只看测试'), lines.join('\n'));
  assert.match(lines.at(-1), /run-files 汇总：定向测试退出 1（红），全仓守卫没跑成，最终退出 1，推送拒绝/);
});
test('d44964d4 withRepoGuards: guards red over a green run keeps the old 守卫红 line and adds no summary', async () => {
  const lines = [];
  const status = await selection.withRepoGuards('.', async () => 0, { log: (line) => lines.push(line), guards: () => 1 });
  assert.equal(status, 1);
  assert.equal(lines.at(-1), 'run-files 全仓守卫红，见上方点名的守卫');
  assert.ok(!lines.some((line) => line.includes('run-files 汇总')), lines.join('\n'));
});
test('d44964d4 withRepoGuards: an interrupted run passes through with no guards call and no lines', async () => {
  // 130 is LOCAL_INTERRUPTED_EXIT; ci-required-selection.mjs does not export it, so the value is hardcoded here.
  const lines = [];
  let guardsCalls = 0;
  const status = await selection.withRepoGuards('.', async () => 130, { log: (line) => lines.push(line), guards: () => { guardsCalls += 1; return 0; } });
  assert.equal(status, 130);
  assert.equal(guardsCalls, 0);
  assert.deepEqual(lines, []);
});

test('77e88395 run-files: the named tests pass but a listed file gained a real-clock use → exit 1 with the scan line', async (t) => {
  const start = slotFixture(t);
  const grown = (root) => {
    fixtureBase(root);
    fixtureWrite(root, TARGET_RETRIGGER, clockUse('first') + clockUse('second'));
  };
  // Planned as win32 on every host: the changed test file also reaches the whimwren-cloud suite, a Linux-local group that this
  // fixture tree cannot run (no apps/whimwren-cloud/scripts/run-tests.mjs), and a group that is red skips the scan (7938efeb PR-2).
  // The named tests are then the only group that runs, on Linux and on Windows alike.
  for (const onlyNamed of [false, true]) {
    const run = start(`clock-grew-${onlyNamed}`, { mode: '--run-files', body: clockUse('first'), extraFiles: CLOCK_FILES, prepare: grown, onlyNamed, extraEnv: { SLOT_FIXTURE_PLAN_PLATFORM: 'win32' } });
    assert.deepEqual(await run.done, [1, null], run.output());
    assert.match(run.output(), CLOCK_GREW);
    assert.match(run.output(), /retrigger-counter\.test\.mjs: real-clock uses grew from 1 to 2/);
  }
});

test('77e88395 run-files: a clean scan leaves the tests\' exit code; a red test skips the scan (7938efeb PR-2)', async (t) => {
  const start = slotFixture(t);
  const clean = start('clock-clean', { mode: '--run-files', body: clockUse('first'), extraFiles: CLOCK_FILES });
  assert.deepEqual(await clean.done, [0, null], clean.output());
  assert.match(clean.output(), /prepush: 全部通过（1 条）/);
  const both = start('clock-both', { mode: '--run-files', body: clockUse('first'), extraFiles: CLOCK_FILES, prepare: (root) => {
    fixtureBase(root);
    fixtureWrite(root, TARGET_RETRIGGER, `${clockUse('first')}${clockUse('second')}throw new Error('the named test fails');\n`);
  } });
  assert.deepEqual(await both.done, [1, null], both.output());
  assert.match(suiteOutput(both), /the named test fails/);
  assert.match(both.output(), /测试已红，跳过时钟扫描/);
  assert.doesNotMatch(both.output(), CLOCK_GREW, 'a red run is not scanned: the push check and the whimwren-cloud suite scan it');
});

test('9ec3af0c migration-verify: every file the shard plan packs has a key in ci-shard-seconds.json (a split product is never weighed 1 second)', () => {
  // packShards weighs a file with no key at 1 second and untimed: the files a split leaves (train-executor-db-3/-4 after
  // train-executor-db was cut in four) looked free to the plan while the real run took minutes.
  const table = new Map(Object.entries(JSON.parse(readFileSync(inRoot('scripts', 'ci', 'ci-shard-seconds.json'), 'utf8'))));
  const plan = selection.planShards('migration-verify', { root: ROOT, env: { CI_BASE_SHA: '1'.repeat(40) }, platform: 'linux', total: 3, seconds: table, log: () => {} });
  const untimed = [...plan.values()].flat().filter((step) => step.accepts?.length > 0).flatMap((step) => step.units).filter((unit) => !unit.timed).map((unit) => unit.key);
  assert.ok([...plan.values()].flat().some((step) => step.accepts?.some((file) => file.endsWith('train-executor-db-4.test.mjs'))), 'the plan lists the split files');
  assert.deepEqual(untimed, [], 'files the plan packs without a key in ci-shard-seconds.json');
});

// 0c6f1017: --run-files names a file only a running test starts as a child process (publish.test.mjs, run by the fleet-node-children
// wrappers of resident-node): the entry runs its executors, as CI's affected job does, instead of refusing it.
const FLEET_PUBLISH = 'work/independent-ci-resident-v1/rollout/fleet/test/publish.test.mjs';
const FLEET_WRAPPER_FILES = [1, 2, 3].map((part) => `work/independent-ci-resident-v1/test/fleet-node-children-${part}.test.mjs`);

test('0c6f1017 run-files: a child test of a wrapper is replaced by the wrappers that run it, with one line saying so', async () => {
  const result = await selection.resolveRunFiles('resident-node', { root: ROOT, files: [FLEET_PUBLISH], env: process.env });
  assert.deepEqual([...result.named].sort(), FLEET_WRAPPER_FILES);
  assert.deepEqual(result.notes, [`${FLEET_PUBLISH} 由 resident-node 的 ${FLEET_WRAPPER_FILES.join(', ')} 子进程执行，改跑：--run-files resident-node ${FLEET_WRAPPER_FILES.join(' ')}（与 CI affected 同）`]);
  // a wrapper named beside it is not run twice
  const both = await selection.resolveRunFiles('resident-node', { root: ROOT, files: [FLEET_PUBLISH, FLEET_WRAPPER_FILES[1]], env: process.env });
  assert.deepEqual([...both.named].sort(), FLEET_WRAPPER_FILES);
});

test('0c6f1017 run-files: a suite that does not run the executor still refuses, and names every executor', async () => {
  await assert.rejects(selection.resolveRunFiles('whimwren-cloud', { root: ROOT, files: [FLEET_PUBLISH], env: process.env }), (error) => {
    assert.ok(error instanceof selection.RunFilesError);
    assert.deepEqual(error.unmatched, [FLEET_PUBLISH]);
    assert.ok(error.hints.includes(`${FLEET_PUBLISH} runs in resident-node imported by ${FLEET_WRAPPER_FILES.join(', ')}: --run-files resident-node ${FLEET_WRAPPER_FILES.join(' ')}`), error.hints.join('\n'));
    return true;
  });
  // a file no suite runs at all is never replaced, even beside one that is
  await assert.rejects(selection.resolveRunFiles('resident-node', { root: ROOT, files: [FLEET_PUBLISH, 'scripts/ci/ci-required-selection.test.mjs'], env: process.env }),
    (error) => error instanceof selection.RunFilesError && error.unmatched.includes('scripts/ci/ci-required-selection.test.mjs') && error.hints.some((line) => line.startsWith(FLEET_PUBLISH + ' runs in resident-node')));
});

// e4117208 (PR-2): the publish chain rehearsal runs on the paths the chain is made of, and the chain is defined in one place, fleet-plan.mjs:
// every file of the package tree (universal.mjs selectTree, the one rule of what a package holds) and every TOOLS entry selects it, so a file
// added to the chain later cannot reach main without the rehearsal.
test('e4117208: fleet-publish-chain is selected by every TOOLS entry and every file selectTree takes, and runs its two solo files', async () => {
  const fleet = inRoot('work', 'independent-ci-resident-v1', 'rollout', 'fleet');
  const { TOOLS, gitTree } = await import(pathToFileURL(path.join(fleet, 'fleet-plan.mjs')).href);
  const { selectTree } = await import(pathToFileURL(path.join(fleet, 'universal.mjs')).href);
  const { listing, read } = await gitTree({ root: ROOT, commit: 'HEAD' });
  const files = [...TOOLS, ...await selectTree(listing, read)];
  assert.ok(TOOLS.length === 3 && files.length > TOOLS.length);
  const missed = files.filter((file) => !selectSuites('ci-suites', [file]).suites.includes('fleet-publish-chain'));
  assert.deepEqual(missed, [], 'files of the package no pattern of fleet-publish-chain selects');
  for (const input of ['apps/whimwren-cloud/supabase/migrations/20261002220000_owner_grants_v1.sql', '.github/workflows/whimwren-fleet-publish.yml']) {
    assert.ok(selectSuites('ci-suites', [input]).suites.includes('fleet-publish-chain'), input);
  }
  // Task 00d4a449: the rehearsal and the prereq-cache world are two files, each alone in a shard (soloShard, perFile).
  for (const test of ['work/independent-ci-resident-v1/rollout/test/fleet-publish-chain.e2e.test.mjs',
    'work/independent-ci-resident-v1/rollout/test/fleet-publish-prereq-cache.e2e.test.mjs']) {
    assert.ok(SUITE_COMMANDS['fleet-publish-chain'].some((command) => command.soloShard && command.perFile && command.argv.some((arg) => path.posix.join(command.cwd, arg) === test)), `the suite runs ${test} as a solo shard`);
  }
  // resident-node's {tests:rollout/test} must not take either of them (the split added the second file).
  const resident = inRoot('work', 'independent-ci-resident-v1');
  const expanded = selection.expandArgv(['node', '--test', '{tests:rollout/test}'], { cwd: resident, root: ROOT, base: 'f'.repeat(40), hosted: false });
  // positive control: the directory is expanded to its other test files
  assert.ok(expanded.some((arg) => arg.endsWith('fleet-upgrade.test.mjs')), 'rollout/test expansion includes fleet-upgrade.test.mjs');
  // exclusion: both split files are excluded
  for (const name of ['fleet-publish-chain.e2e.test.mjs', 'fleet-publish-prereq-cache.e2e.test.mjs']) {
    assert.ok(!expanded.some((arg) => arg.endsWith(name)), `resident-node's rollout/test list leaves out ${name}`);
  }
  assert.deepEqual(selection.suitePlatforms('fleet-publish-chain'), ['win32']);
  assert.equal(selection.SUITE_APP_DEPENDENCIES['fleet-publish-chain'], 'apps/whimwren-cloud');
});

// ---- prepushDynamic: 推送前依赖图反查 + 迁移/审计/lint 守卫（任务 d8695114） ----

const PREPUSH_ID = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
const slashRel = (file) => String(file).split(path.sep).join('/');
const relImport = (fromFile, toFile) => {
  const relative = path.posix.relative(path.posix.dirname(fromFile), toFile);
  return relative.startsWith('.') ? relative : `./${relative}`;
};
// Assembled at runtime so the repository's own old-name static guards never flag this test file's literals.
const oldName = (suffix) => `clued_${suffix}`;

function prepushFixture(t) {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'whimwren-prepush-dyn-')));
  t.after(() => removeTestDirectory(root));
  fixtureWrite(root, 'README.md', '# prepush dynamic fixture\n');
  fixtureBase(root);
  return root;
}

// Minimal candidate-selector stub plus the canonical expansion markers let check-tests-covered's real dependency
// graph (dependencySyntax, old base blobs, OPAQUE_SCOPES) run on a tiny throwaway git checkout.
function prepushGraphFixture(t, files = {}) {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'whimwren-prepush-graph-')));
  t.after(() => removeTestDirectory(root));
  for (const [file, source] of Object.entries({
    ...TARGET_EXPANSIONS,
    'scripts/ci/ci-required-selection.mjs': 'export const SUITE_COMMANDS = {};\nexport const SUITES = {};\n',
    'scripts/ci/zz-graph-anchor.test.mjs': "import test from 'node:test'; test('graph anchor', () => {});\n",
    ...files,
  })) fixtureWrite(root, file, source);
  fixtureBase(root);
  return root;
}

function prepushCommit(root, message) {
  fixtureGit(root, 'add', '--all');
  fixtureGit(root, ...PREPUSH_ID, 'commit', '--quiet', '--no-gpg-sign', '--allow-empty', '-m', message);
}

function prepushHead(root) {
  return fixtureGit(root, 'rev-parse', 'HEAD');
}

async function quietDynamic(root, options) {
  const originalLog = console.log;
  console.log = () => {};
  try {
    const { result } = await captureOutput(() => selection.prepushDynamic(root, options));
    return result;
  } finally {
    console.log = originalLog;
  }
}

// Repo-relative test files a `node --test ...` command actually passes as file operands (resolved from command.cwd).
function commandTestFiles(command) {
  if (command.argv[0] !== 'node' || !command.argv.includes('--test')) return [];
  return command.argv.slice(command.argv.indexOf('--test') + 1)
    .filter((arg) => /\.test\.(?:mjs|cjs|js)$/.test(arg))
    .map((arg) => path.posix.normalize(path.posix.join(command.cwd, slashRel(arg))));
}
const runsTestFile = (command, repoRel) => commandTestFiles(command).includes(repoRel);

test('analyzeJsImports: 只认语法上的 import/require/createRequire，忽略注释、字符串、模板里的伪 import', () => {
  const source = [
    '// import bad from "fake-comment.mjs";',
    'const sample = "import bad2 from \'fake-string\';";',
    'const tpl = `const x = require("fake-tpl")`;',
    "import fs from 'node:fs';",
    "import side from './side.mjs';",
    "export { thing } from '../pkg/thing.mjs';",
    "const pg = require('pg');",
    "const req = createRequire(import.meta.url)('yaml');",
    'await import(dynamicName);',
  ].join('\n');
  const analyzed = selection.analyzeJsImports(source);
  for (const good of ['node:fs', './side.mjs', '../pkg/thing.mjs', 'pg', 'yaml']) assert.ok(analyzed.specifiers.includes(good), good);
  for (const bad of ['fake-comment.mjs', 'fake-string', 'fake-tpl']) assert.ok(!analyzed.specifiers.includes(bad), bad);
  assert.equal(analyzed.dynamic, true, 'non-literal dynamic import marks the closure as not statically provable');
  assert.equal(selection.analyzeJsImports("const x = await import('./pure.mjs'); require('./local.cjs');").dynamic, false);
});

test('prepushDynamic 主单: 依赖图反查引用测试按归属套件 cwd 内联点名，同名 basename/慢测试/DB/无归属测试各归其位', async (t) => {
  const modA = 'lib/dir-a/twin.mjs';
  const modB = 'lib/dir-b/twin.mjs';
  const refTest = 'work/actions-hosted-migration/independent-ci-v1/test/zz-dyn-twin-ref.test.mjs';
  const ciRefTest = 'scripts/ci/zz-dyn-ci-ref.test.mjs';
  const connectTest = 'apps/whimwren-connect/tests/zz-dyn-connect-ref.test.mjs';
  const otherTwinTest = 'scripts/ci/zz-other-twin.test.mjs';
  const unownedTest = 'work/prepush-unowned-zone/zz-unowned.test.mjs';
  const slowTest = 'scripts/ci/ci-required-selection-timeout.test.mjs';
  const dbTest = 'apps/whimwren-cloud/tests/fleet-node-contract-db.test.mjs';
  const retentionTest = 'apps/whimwren-cloud/tests/retention-classes-db.test.mjs';
  const selfChanged = 'work/actions-hosted-migration/independent-ci-v1/test/zz-self-changed.test.mjs';
  const unit = (file, spec, body) => `import { valueA } from '${relImport(file, modA)}'; import test from 'node:test'; import assert from 'node:assert/strict';\ntest('${file}', () => { assert.equal(valueA, 2); ${body ?? ''} });\n`;
  const root = prepushGraphFixture(t, {
    [modA]: 'export const valueA = 1;\n',
    [modB]: 'export const twinValue = 1;\n',
    [refTest]: unit(refTest),
    [ciRefTest]: unit(ciRefTest, null, 'void valueA;'),
    [connectTest]: unit(connectTest, null, 'void valueA;'),
    [otherTwinTest]: `import { twinValue } from '${relImport(otherTwinTest, modB)}'; import test from 'node:test'; test('b', () => { void twinValue; });\n`,
    [unownedTest]: `import { valueA } from '${relImport(unownedTest, modA)}';\n`,
    [slowTest]: unit(slowTest, null, 'void valueA;'),
    [dbTest]: unit(dbTest, null, 'void valueA;'),
    [retentionTest]: `import { valueA } from '${relImport(retentionTest, modA)}';\n`,
    [selfChanged]: unit(selfChanged, null, 'void valueA;'),
    'scripts/ci/ci-shard-seconds.json': `${JSON.stringify({ [slowTest]: 73 })}\n`,
  });
  prepushCommit(root, 'base graph fixture');
  const base = prepushHead(root);

  fixtureWrite(root, modA, 'export const valueA = 2;\n');
  fixtureWrite(root, selfChanged, unit(selfChanged, null, 'void valueA; // also touched\n'));
  prepushCommit(root, 'touch module and self test');

  const result = await quietDynamic(root, { base, platform: 'linux' });
  assert.deepEqual(result.reds, [], `no reds for plain module edits: ${result.reds.join('; ')}`);
  const allRun = result.commands.flatMap(commandTestFiles);
  for (const expected of [refTest, ciRefTest, connectTest]) {
    assert.ok(allRun.includes(expected), `${expected} is named inline via its owning suite cwd: ${JSON.stringify(result.commands)}`);
  }
  // Every inline test operand resolves to the real file under command.cwd (sub-directory paths never truncated to basename).
  for (const command of result.commands.filter((c) => c.argv[0] === 'node' && c.argv.includes('--test'))) {
    for (const arg of command.argv.filter((a) => a.endsWith('.test.mjs'))) {
      const resolved = path.resolve(root, command.cwd, arg);
      assert.ok(existsSync(resolved), `${command.cwd} + ${arg} resolves to ${resolved}`);
    }
  }
  assert.ok(!allRun.includes(otherTwinTest) && !result.notices.some((n) => n.includes(otherTwinTest)), 'same-basename unrelated module test not named');
  assert.ok(!allRun.includes(selfChanged), 'a test already changed by the push is not named again');
  // Unowned tests (no SUITE_COMMANDS command runs them) are not in dependencyGraph's reader roots by design; the static
  // COVERAGE_COMMAND (check-tests-covered.mjs --base) in PREPUSH_COMMANDS is what reports them against the base.
  assert.ok(selection.COVERAGE_COMMAND && selection.PREPUSH_COMMANDS.includes(selection.COVERAGE_COMMAND), 'COVERAGE_COMMAND runs in prepush to report tests outside suites');
  assert.ok(!allRun.includes(slowTest) && result.notices.some((n) => n.includes(slowTest) && n.includes('超过 prepush 内联') && n.includes('--run-files')), 'slow test named in suite notice, never bare inline');
  assert.ok(!allRun.includes(dbTest) && result.notices.some((n) => n.includes(dbTest) && n.includes('fleet-contract') && n.includes('--run-files fleet-contract')), 'DB test gets fleet-contract notice');

  // Inline commands actually pass on this fixture (valueA === 2), run from each owning suite cwd.
  const inlineOnly = result.commands.filter((c) => c.argv[0] === 'node' && c.argv.includes('--test'));
  assert.ok(inlineOnly.length > 0);
  assert.equal(selection.runPrepush(root, { base, commands: inlineOnly, log: () => {} }), 0);
});

test('prepushDynamic 主单修前红/修后绿: 被引用模块改动弄坏引用方纯测试时 runPrepush 返回 1 并输出 prepush 红', async (t) => {
  const mod = 'lib/breakable.mjs';
  const testFile = 'work/actions-hosted-migration/independent-ci-v1/test/zz-breakable-pin.test.mjs';
  const spec = relImport(testFile, mod);
  const root = prepushGraphFixture(t, {
    [mod]: 'export const pinned = 1;\n',
    [testFile]: `import { pinned } from '${spec}'; import test from 'node:test'; import assert from 'node:assert/strict';\ntest('pin holds', () => assert.equal(pinned, 1));\n`,
  });
  prepushCommit(root, 'base with green pin');
  const base = prepushHead(root);
  fixtureWrite(root, mod, 'export const pinned = 2;\n');
  prepushCommit(root, 'break pin');

  const result = await quietDynamic(root, { base });
  const inline = result.commands.filter((command) => runsTestFile(command, testFile));
  assert.ok(inline.length > 0, 'dependent pure test is selected inline');
  const lines = [];
  const status = selection.runPrepush(root, { base, commands: inline, log: (line) => lines.push(String(line)) });
  assert.equal(status, 1, lines.join('\n'));
  assert.ok(lines.some((line) => line.includes('prepush 红：')), 'red command reported with prepush 红 prefix');
});

// #2151 review: inline test batches size their spawn timeout to the batch (each test capped at PREPUSH_AUTO_TEST_MAX_SECONDS
// by --test-timeout, plus headroom) and are marked redOnTimeout so a timeout is a red.
test('prepushDynamic: 内联测试命令带 redOnTimeout，timeoutMs 随批大小增长', async (t) => {
  const mod = 'lib/batchable.mjs';
  const dir = 'work/actions-hosted-migration/independent-ci-v1/test';
  const files = {};
  for (let i = 0; i < 12; i += 1) {
    const file = `${dir}/zz-batch-${String(i).padStart(2, '0')}.test.mjs`;
    files[file] = `import { b } from '${relImport(file, mod)}'; import test from 'node:test'; import assert from 'node:assert/strict';\ntest('batch ${i}', () => assert.equal(b, 2));\n`;
  }
  const single = 'scripts/ci/zz-batch-single.test.mjs';
  files[single] = `import { b } from '${relImport(single, mod)}'; import test from 'node:test'; import assert from 'node:assert/strict';\ntest('single', () => assert.equal(b, 2));\n`;
  files[mod] = 'export const b = 1;\n';
  const root = prepushGraphFixture(t, files);
  prepushCommit(root, 'base with batchable module');
  const base = prepushHead(root);
  fixtureWrite(root, mod, 'export const b = 2;\n');
  prepushCommit(root, 'touch batchable module');

  const result = await quietDynamic(root, { base, platform: 'linux' });
  const perTestMs = selection.PREPUSH_AUTO_TEST_MAX_SECONDS * 1000;
  const inline = result.commands.filter((command) => command.argv.includes(`--test-timeout=${perTestMs}`));
  const batchSize = (command) => commandTestFiles(command).filter((file) => file.startsWith(`${dir}/`)).length;
  assert.ok(inline.length >= 3, `three batches expected: ${JSON.stringify(inline)}`);
  assert.ok(inline.every((command) => command.redOnTimeout === true), JSON.stringify(inline));
  assert.ok(result.commands.filter((command) => !command.argv.includes(`--test-timeout=${perTestMs}`)).every((command) => command.redOnTimeout === undefined), 'only inline test batches are marked redOnTimeout');
  assert.ok(inline.every((command) => command.timeoutMs >= commandTestFiles(command).length * perTestMs), 'timeout covers every test in the batch');
  const big = inline.filter((command) => batchSize(command) === 10);
  const small = inline.filter((command) => batchSize(command) === 2);
  assert.equal(big.length, 1, `12 tests in one cwd split into a 10-test batch and a 2-test batch: ${JSON.stringify(inline)}`);
  assert.equal(small.length, 1, `a 2-test remainder batch: ${JSON.stringify(inline)}`);
  assert.ok(big[0].timeoutMs > small[0].timeoutMs, 'timeoutMs grows with the batch size');
  assert.equal(big[0].timeoutMs - small[0].timeoutMs, 8 * perTestMs, 'each extra test adds its --test-timeout budget');
  const one = inline.filter((command) => commandTestFiles(command).includes(single));
  assert.equal(one.length, 1, 'the single test in scripts/ci is its own batch');
  assert.ok(one[0].timeoutMs < small[0].timeoutMs, 'a 1-test batch gets a smaller timeout');
});

test('prepushDynamic: 改名（R）按旧、新路径反查，删除（D）仍能找出引用旧路径的测试', async (t) => {
  const oldMod = 'lib/old-renamed-widget.mjs';
  const newMod = 'lib/new-renamed-widget.mjs';
  const delMod = 'lib/deleted-widget-mod.mjs';
  const oldRef = 'work/actions-hosted-migration/independent-ci-v1/test/zz-old-path-ref.test.mjs';
  const newRef = 'work/actions-hosted-migration/independent-ci-v1/test/zz-new-path-ref.test.mjs';
  const delRef = 'work/actions-hosted-migration/independent-ci-v1/test/zz-deleted-ref.test.mjs';
  const root = prepushGraphFixture(t, {
    [oldMod]: 'export const r = 1;\n',
    [delMod]: 'export const d = 1;\n',
    [oldRef]: `import { r } from '${relImport(oldRef, oldMod)}';\n`,
    [newRef]: `import { r } from '${relImport(newRef, newMod)}';\n`,
    [delRef]: `import { d } from '${relImport(delRef, delMod)}';\n`,
  });
  prepushCommit(root, 'base before rename and delete');
  const base = prepushHead(root);
  fixtureGit(root, 'mv', oldMod, newMod);
  fixtureGit(root, 'rm', '-q', delMod);
  prepushCommit(root, 'rename and delete modules');

  const result = await quietDynamic(root, { base });
  const runFiles = result.commands.flatMap(commandTestFiles);
  assert.ok(runFiles.includes(oldRef), 'test importing the OLD path found via oldFile seed + base blob graph');
  assert.ok(runFiles.includes(newRef), 'test importing the NEW path found via newFile seed');
  assert.ok(runFiles.includes(delRef), 'deleted module still names surviving test that imported it');
});

test('prepushDynamic: 未跟踪（未 git add）的新改动模块作为 seeds 参与反查，未改测试被点名', async (t) => {
  const newMod = 'lib/untracked-new-mod.mjs';
  const committedTest = 'work/actions-hosted-migration/independent-ci-v1/test/zz-committed-ref.test.mjs';
  const root = prepushGraphFixture(t, {
    [committedTest]: `import { u } from '${relImport(committedTest, newMod)}'; export const seen = u;\n`,
  });
  prepushCommit(root, 'base with test referencing future path');
  const base = prepushHead(root);
  // Never git-added: shows up only in `git ls-files --others`, not in git diff.
  fixtureWrite(root, newMod, 'export const u = 1;\n');
  const result = await quietDynamic(root, { base });
  const named = result.commands.flatMap(commandTestFiles);
  assert.ok(named.includes(committedTest), `committed unchanged test referencing an untracked new module is named: ${JSON.stringify(named)}`);
});

test('309c8316: 从 diff 提取改名标识符，命中仅在字符串里钉旧名的测试', async (t) => {
  const mod = 'lib/rpc-name-source.mjs';
  const pinTest = 'work/actions-hosted-migration/independent-ci-v1/test/zz-rpc-string-pin.test.mjs';
  const root = prepushGraphFixture(t, {
    [mod]: "export const rpc_fn_label = 'whimwren_old_rpc_v1';\n",
    [pinTest]: "import test from 'node:test'; import assert from 'node:assert/strict';\ntest('string pin', () => { const s = 'call whimwren_old_rpc_v1()'; assert.ok(s.includes('whimwren_old_rpc_v1')); });\n",
  });
  prepushCommit(root, 'base with old rpc name');
  const base = prepushHead(root);
  fixtureWrite(root, mod, "export const rpc_fn_label = 'whimwren_new_rpc_v1';\n");
  prepushCommit(root, 'rename rpc identifier without touching pin test');

  const diff = fixtureGit(root, 'diff', '--no-color', '-U0', base, '--');
  const ids = selection.prepushRenamedIdentifiers(diff);
  assert.ok(ids.removed.includes('whimwren_old_rpc_v1'), `removed ids: ${ids.removed.join(',')}`);
  assert.ok(ids.added.includes('whimwren_new_rpc_v1'), `added ids: ${ids.added.join(',')}`);

  const result = await quietDynamic(root, { base });
  const named = result.commands.flatMap(commandTestFiles);
  assert.ok(named.includes(pinTest), `test pinning only the old string literal is named: ${JSON.stringify(named)}`);
});

test('迁移 B8 守卫: 符合 B8 的新迁移不红且 notice 点名全库扫描测试，恢复旧名包装/视图/schema 的迁移红', async (t) => {
  const badSql = [
    `create function public.${oldName('zz_old_wrap_v1')}() returns int language sql as $f$ select 1 $f$;`,
    `create view public.${oldName('zz_old_view')} as select 1;`,
    `create schema ${oldName('private')};`,
  ].join('\n');
  const cleanSql = 'create or replace function public.whimwren_probe_clean_v1() returns int language sql as $f$ select 1 $f$;\n';
  assert.deepEqual(selection.migrationB8OldNameReds('clean.sql', `${cleanSql}\n-- drop function ${oldName('commented_only')}\n`), []);
  assert.deepEqual(selection.migrationB8OldNameReds('door.sql', `create or replace function public.${oldName('owner_grant_door_consume_v1')}(text, jsonb) returns int language sql as $f$ select 1 $f$;`), [], 'Grant door is the single allowed old-name function');
  assert.equal(selection.migrationB8OldNameReds('bad.sql', badSql).length, 3, 'old function + view + schema each red');

  const root = prepushFixture(t);
  const base = prepushHead(root);
  const migDir = 'apps/whimwren-cloud/supabase/migrations';
  fixtureWrite(root, `${migDir}/20261229010001_clean_probe.sql`, cleanSql);
  fixtureWrite(root, `${migDir}/20261229010002_old_wrap.sql`, badSql);
  prepushCommit(root, 'two new migrations');

  const result = await quietDynamic(root, { base });
  assert.equal(result.reds.length, 3, `only the bad migration's 3 B8 violations are red: ${result.reds.join(' | ')}`);
  assert.ok(result.reds.every((red) => red.includes('20261229010002_old_wrap.sql') && !red.includes('20261229010001_clean_probe.sql')));
  const migrationNotice = result.notices.find((n) => n.includes('retention-classes-db'));
  assert.ok(migrationNotice && migrationNotice.includes('production-schema') && migrationNotice.includes('db-security-hygiene-db'), `production-schema DB scan notice: ${migrationNotice}`);
  assert.ok(!result.reds.some((red) => red.includes('缺同名')), 'no obsolete clued_ wrapper requirement');
});

// Copy production-schema-drift.test.mjs and its relative JS import closure + migration catalogue into a fixture.
function fleetDriftFixture(t) {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'whimwren-fleet-drift-')));
  t.after(() => removeTestDirectory(root));
  const appRel = cloudPathIn(ROOT, 'apps/whimwren-cloud');
  const copyJs = (rel) => {
    const dst = path.join(root, rel);
    if (existsSync(dst)) return;
    mkdirSync(path.dirname(dst), { recursive: true });
    const text = readFileSync(path.join(ROOT, rel), 'utf8');
    writeFileSync(dst, text);
    for (const spec of selection.analyzeJsImports(text).specifiers) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      for (const candidate of [base, `${base}.mjs`, `${base}.js`, `${base}.cjs`, `${base}.json`, `${base}/index.mjs`]) {
        const from = path.join(ROOT, candidate);
        if (existsSync(from) && statSync(from).isFile()) { copyJs(candidate); break; }
      }
    }
  };
  copyJs(`${appRel}/tests/production-schema-drift.test.mjs`);
  const srcMig = path.join(ROOT, appRel, 'supabase/migrations');
  let maxVersion = 0n;
  for (const name of readdirSync(srcMig)) {
    if (!name.endsWith('.sql')) continue;
    fixtureWrite(root, `${appRel}/supabase/migrations/${name}`, readFileSync(path.join(srcMig, name), 'utf8'));
    const match = /^(\d{14})_/.exec(name);
    if (match && BigInt(match[1]) > maxVersion) maxVersion = BigInt(match[1]);
  }
  for (const rel of ['work/independent-ci-resident-v1/rollout/fleet/release-migrations.json',
    'work/independent-ci-resident-v1/rollout/fleet/release-migrations-not-required.json']) {
    fixtureWrite(root, rel, readFileSync(path.join(ROOT, rel), 'utf8'));
  }
  fixtureBase(root);
  const base = prepushHead(root);
  const migrationName = `${(maxVersion + 1n).toString().padStart(14, '0')}_zz_middle_ddl_v1.sql`;
  fixtureWrite(root, `${appRel}/supabase/migrations/${migrationName}`, 'alter table whimwren_private.fleet_node_facts_v1 add column probe_ddl_x int;\n');
  prepushCommit(root, 'add unregistered fleet-touching migration');
  return { root, base, appRel, migrationName };
}

test('6d999c92: 新迁移未登记舰队发布清单时 prepush 点名覆盖测试判红，合法豁免后转绿', async (t) => {
  const { root, base, appRel, migrationName } = fleetDriftFixture(t);
  const result = await quietDynamic(root, { base });
  const pattern = '--test-name-pattern=舰队发布清单覆盖';
  const coverageCommands = result.commands.filter((command) => command.argv.includes(pattern));
  assert.equal(coverageCommands.length, 1, `coverage test command named once: ${JSON.stringify(result.commands)}`);
  assert.ok(coverageCommands[0].argv.some((arg) => arg.includes('production-schema-drift.test.mjs')));

  const redLogs = [];
  const redStatus = selection.runPrepush(root, { base, commands: coverageCommands, log: (line) => redLogs.push(String(line)) });
  assert.equal(redStatus, 1, redLogs.join('\n').slice(-1500));
  assert.ok(redLogs.some((line) => line.includes('prepush 红：')), 'unregistered fleet DDL produces prepush 红 line');

  const exemptRel = 'work/independent-ci-resident-v1/rollout/fleet/release-migrations-not-required.json';
  const exempt = JSON.parse(readFileSync(path.join(root, exemptRel), 'utf8'));
  exempt.push({ file: migrationName, reason: '合成豁免：验证 prepush 舰队覆盖测试红转绿' });
  fixtureWrite(root, exemptRel, JSON.stringify(exempt, null, 2) + '\n');

  const greenStatus = selection.runPrepush(root, { base, commands: coverageCommands, log: () => {} });
  assert.equal(greenStatus, 0, 'after declaring not-required with a reason, releaseCoverage passes');
});

test('26861321 精确口径: 撞 mergeBase、撞 base 树、本次互撞各一条，M 修改与 base 既有同号不红', async (t) => {
  const migDir = 'apps/whimwren-cloud/supabase/migrations';
  const root = prepushFixture(t);
  fixtureWrite(root, `${migDir}/20261201000000_base_dup_a.sql`, 'select 1;\n');
  fixtureWrite(root, `${migDir}/20261201000000_base_dup_b.sql`, 'select 1;\n');
  fixtureWrite(root, `${migDir}/20261202000001_mb_c.sql`, 'select 1;\n');
  fixtureWrite(root, `${migDir}/20261203000000_modify_me.sql`, 'select 1;\n');
  fixtureGit(root, 'add', '--all');
  fixtureGit(root, ...PREPUSH_ID, 'commit', '--quiet', '--no-gpg-sign', '-m', 'merge base');
  const mergeBase = prepushHead(root);
  fixtureGit(root, 'update-ref', 'refs/remotes/origin/main', mergeBase);

  fixtureGit(root, 'checkout', '-q', '-b', 'fixture-main-tip');
  fixtureWrite(root, `${migDir}/20261205000000_main_new.sql`, 'select 1;\n');
  fixtureGit(root, 'add', '--all');
  fixtureGit(root, ...PREPUSH_ID, 'commit', '--quiet', '--no-gpg-sign', '-m', 'main tip migration');
  const mainTip = prepushHead(root);

  fixtureGit(root, 'checkout', '-q', '-b', 'fixture-topic', mergeBase);
  fixtureWrite(root, `${migDir}/20261202000001_branch_c.sql`, 'select 1;\n');
  fixtureWrite(root, `${migDir}/20261205000000_branch_main_c.sql`, 'select 1;\n');
  fixtureWrite(root, `${migDir}/20261208000000_twin_a.sql`, 'select 1;\n');
  fixtureWrite(root, `${migDir}/20261208000000_twin_b.sql`, 'select 1;\n');
  fixtureWrite(root, `${migDir}/20261203000000_modify_me.sql`, 'select 2;\n');
  prepushCommit(root, 'topic migrations');

  const result = await quietDynamic(root, { base: mainTip });
  const collisionReds = result.reds.filter((red) => red.includes('撞号'));
  // 1 (撞 mergeBase) + 1 (撞 base/main) + 1 (本次两新文件互撞，一条汇总) = 3
  assert.equal(collisionReds.length, 3, collisionReds.join(' | '));
  assert.ok(collisionReds.some((r) => r.includes('20261202000001_branch_c.sql') && r.includes('20261202000001_mb_c.sql')));
  assert.ok(collisionReds.some((r) => r.includes('20261205000000_branch_main_c.sql')));
  assert.ok(collisionReds.some((r) => r.includes('20261208000000_twin_a.sql') && r.includes('20261208000000_twin_b.sql')));
  assert.ok(!collisionReds.some((r) => r.includes('20261201000000') || r.includes('20261203000000')), 'base 既有同号与 M 修改不红');
});

test('ab2def64: DB 测试新增 import 未登记依赖时闭包守卫判红，真实仓库当前闭包全绿', async (t) => {
  assert.deepEqual(selection.migrationDbSelectionProblems(ROOT), [], 'real checkout MIGRATION_DB_TESTS import closure selects production-schema');
  const helper = 'apps/whimwren-cloud/lib/unregistered-db-dep.mjs';
  const dbRoot = 'apps/whimwren-cloud/tests/ci-scan-start-native-db.test.mjs';
  const root = prepushFixture(t);
  fixtureWrite(root, helper, 'export const h = 1;\n');
  fixtureWrite(root, dbRoot, `import { h } from '${relImport(dbRoot, helper)}';\nexport const v = h;\n`);
  prepushCommit(root, 'db root importing unlisted helper');
  const problems = selection.migrationDbSelectionProblems(root, { roots: [dbRoot] });
  assert.equal(problems.length, 1, problems.join(' | '));
  assert.ok(problems[0].includes(helper) && problems[0].includes('MIGRATION_DB_TEST_INPUTS'));
  const viaDynamic = await quietDynamic(root, {});
  assert.ok(viaDynamic.reds.some((red) => red.includes(helper)), 'prepushDynamic runs the closure guard even without --base');
});

test('c1076656: ci-deps-entry 守卫进 PREPUSH_COMMANDS 后能经 runPrepush 拦下违规 npm ci', (t) => {
  const root = prepushFixture(t);
  fixtureWrite(root, 'scripts/ci/check-ci-deps-entry.mjs', readFileSync(inRoot('scripts/ci/check-ci-deps-entry.mjs'), 'utf8'));
  fixtureWrite(root, 'scripts/ci/ci-deps-legacy.json', '{"reason":"fixture","entries":[]}\n');
  prepushCommit(root, 'base without raw npm ci');
  const base = prepushHead(root);
  fixtureWrite(root, '.github/workflows/zz-raw-npm.yml', 'name: probe\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci\n');
  prepushCommit(root, 'workflow with raw npm ci');

  const ciDepsCmd = SUITE_COMMANDS['ci-deps-entry'].filter((command) => command.argv.includes('scripts/ci/check-ci-deps-entry.mjs'));
  assert.equal(ciDepsCmd.length, 1);
  const logs = [];
  assert.equal(selection.runPrepush(root, { base, commands: ciDepsCmd, log: (line) => logs.push(String(line)) }), 1);
  assert.ok(logs.some((line) => line.includes('prepush 红：')));

  fixtureGit(root, 'rm', '-q', '.github/workflows/zz-raw-npm.yml');
  assert.equal(selection.runPrepush(root, { base: prepushHead(root), commands: ciDepsCmd, log: () => {} }), 0, 'clean workflow passes');
});

test('ce0633ee: 机械审计 --audit-local 只在生成脚本/生成副本/清单改动时触发，普通 scripts/ci 改动不触发', async (t) => {
  const root = prepushFixture(t);
  fixtureWrite(root, 'config/whimwren-mechanical-files.json', JSON.stringify({ mechanical_paths: ['generated/**'], marker_paths: [] }) + '\n');
  fixtureWrite(root, 'scripts/ci/component-version-integration.py', '# audit stub\n');
  fixtureWrite(root, 'scripts/ci/ordinary-helper.mjs', '// v1\n');
  fixtureWrite(root, 'generated/out.mjs', '// gen v1\n');
  fixtureWrite(root, 'scripts/build_claude_code_plugin.py', '# build v1\n');
  prepushCommit(root, 'base mechanical files');
  const base = prepushHead(root);
  const mergeBase = fixtureGit(root, 'merge-base', base, 'HEAD');

  fixtureWrite(root, 'scripts/ci/ordinary-helper.mjs', '// v2 ordinary ci script edit\n');
  prepushCommit(root, 'touch ordinary ci script');
  const ordinary = await quietDynamic(root, { base, platform: 'linux' });
  assert.ok(!ordinary.commands.some((command) => command.argv.some((arg) => arg.includes('component-version-integration.py'))), 'ordinary scripts/ci edit does not run mechanical audit on linux either');
  assert.ok(!ordinary.notices.some((notice) => notice.includes('机械')), 'no mechanical audit notice for ordinary ci script');

  fixtureWrite(root, 'generated/out.mjs', '// gen v2\n');
  prepushCommit(root, 'touch declared generated output');
  const generated = await quietDynamic(root, { base, platform: 'win32' });
  const audit = generated.commands.filter((command) => command.argv.some((arg) => arg.includes('component-version-integration.py')));
  assert.equal(audit.length, 1, `generated copy change triggers audit-local on win32 too: ${JSON.stringify(generated.commands)}`);
  assert.ok(audit[0].argv.includes('--audit-local') && audit[0].argv.includes(mergeBase), `--audit-local gets merge base ${mergeBase}: ${audit[0].argv.join(' ')}`);

  fixtureWrite(root, 'scripts/build_claude_code_plugin.py', '# build v2\n');
  prepushCommit(root, 'touch generator script');
  const generator = await quietDynamic(root, { base });
  assert.ok(generator.commands.some((command) => command.argv.includes('--audit-local')), 'generator script edit triggers audit-local');
});

// A deterministic stand-in for eslint/bin/eslint.js: lints only the files handed to it, reports file:line:col and the
// no-assign-module-variable rule id for `const module =`, and writes its argv to a fixed log path.
function stubEslintDonor(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'whimwren-eslint-donor-'));
  const callLog = path.join(dir, 'calls.jsonl');
  fixtureWrite(dir, 'sentinel.txt', 'shared store must stay intact\n');
  fixtureWrite(dir, 'eslint/package.json', '{"name":"eslint","version":"0.0.0-stub"}\n');
  fixtureWrite(dir, 'eslint/bin/eslint.js', [
    "import fs from 'node:fs';",
    "const files = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));",
    `fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(files) + '\\n');`,
    'let bad = false;',
    'for (const file of files) {',
    '  const lines = fs.readFileSync(file, "utf8").split(/\\r?\\n/);',
    '  lines.forEach((line, i) => {',
    '    const at = line.indexOf("const module");',
    '    if (at >= 0) { bad = true; console.log(`${file}:${i + 1}:${at + 1}  error  Do not assign to the variable module  @next/next/no-assign-module-variable`); }',
    '  });',
    '}',
    'process.exit(bad ? 1 : 0);',
    '',
  ].join('\n'));
  t.after(() => removeTestDirectory(dir));
  return { modulesDir: dir, callLog };
}

test('2e838684: runPrepushLint 只查点名改动文件、临时链接不碰 donor 库、lint 红经 runPrepush 输出 prepush 红', async (t) => {
  const donor = stubEslintDonor(t);
  const root = prepushFixture(t);
  const badFile = 'apps/whimwren-cloud/lib/bad-module-var.ts';
  const goodFile = 'apps/whimwren-cloud/lib/clean-lint-var.ts';
  const unchangedFile = 'apps/whimwren-cloud/lib/unchanged-lint-var.ts';
  fixtureWrite(root, badFile, 'const module = { name: "bad" };\nexport default module;\n');
  fixtureWrite(root, goodFile, 'export const clean = 1;\n');
  fixtureWrite(root, unchangedFile, 'export const other = 1;\n');
  prepushCommit(root, 'base cloud sources');
  const base = prepushHead(root);
  fixtureWrite(root, badFile, 'const module = { name: "bad-2" };\nexport default module;\n');
  fixtureWrite(root, goodFile, 'export const clean = 2;\n');
  prepushCommit(root, 'change two cloud sources');

  const dynamic = await quietDynamic(root, { base, eslintModulesDir: donor.modulesDir });
  const lintCmds = dynamic.commands.filter((command) => command.argv.includes('--prepush-lint'));
  assert.equal(lintCmds.length, 1, 'one lint command for the changed cloud sources');
  assert.ok(lintCmds[0].argv.includes(badFile) && lintCmds[0].argv.includes(goodFile));
  assert.ok(!lintCmds[0].argv.includes(unchangedFile), 'unchanged cloud source not passed to lint');

  const logs = [];
  const status = selection.runPrepush(root, { base, commands: lintCmds, log: (line) => logs.push(String(line)) });
  assert.equal(status, 1, logs.join('\n'));
  assert.ok(logs.some((line) => line.includes('prepush 红：')), 'lint failure surfaces as prepush 红');
  const ownModules = path.join(root, 'apps/whimwren-cloud/node_modules');
  assert.ok(!existsSync(ownModules), 'temporary node_modules junction removed in finally');
  assert.ok(existsSync(path.join(donor.modulesDir, 'eslint/bin/eslint.js')) && readFileSync(path.join(donor.modulesDir, 'sentinel.txt'), 'utf8').includes('intact'), 'donor store untouched');

  const calls = readFileSync(donor.callLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(calls.length >= 1 && calls.every((files) => !files.includes('lib/unchanged-lint-var.ts') && !files.includes(unchangedFile)), `eslint only saw changed files: ${JSON.stringify(calls)}`);

  // Clean subset returns 0 and cleans its link; CLI --prepush-lint parses flags and paths.
  const goodStatus = selection.runPrepushLint(root, [goodFile], { eslintModulesDir: donor.modulesDir, log: () => {} });
  assert.equal(goodStatus, 0);
  assert.ok(!existsSync(ownModules));
  const cli = spawnSync(process.execPath, [inRoot('scripts/ci/ci-required-selection.mjs'), '--prepush-lint', '--root', root, '--lint-modules', donor.modulesDir, badFile], { encoding: 'utf8' });
  assert.equal(cli.status, 1, `${cli.stdout}${cli.stderr}`);
  assert.match(`${cli.stdout}${cli.stderr}`, /bad-module-var\.ts:1:\d+.*no-assign-module-variable/, 'eslint error carries file and line number');
  assert.ok(!existsSync(ownModules), 'CLI path also removed its junction');
});

test('--run-prepush CLI: 动态红不短路静态命令，两者都跑完且整体退出 1 输出 prepush 红', (t) => {
  const root = prepushFixture(t);
  const base = prepushHead(root);
  const mig = 'apps/whimwren-cloud/supabase/migrations/20261229020001_cli_old_wrap.sql';
  fixtureWrite(root, mig, `create function public.${oldName('zz_cli_wrap')}() returns int language sql as $f$ select 1 $f$;\n`);
  prepushCommit(root, 'add B8 violating migration');

  const dir = mkdtempSync(path.join(os.tmpdir(), 'whimwren-prepush-noshort-'));
  t.after(() => removeTestDirectory(dir));
  const record = path.join(dir, 'spawns.jsonl');
  const loader = path.join(dir, 'loader.mjs');
  writeFileSync(loader, `import childProcess from 'node:child_process';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const original = childProcess.spawnSync;
    childProcess.spawnSync = (file, args = [], options) => {
      if (/git(?:\\.exe)?$/i.test(String(file))) return original(file, args, options);
      fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify([String(file), ...args.map(String)]) + '\\n');
      return { status: 0, signal: null, pid: 0, output: [], stdout: Buffer.from(''), stderr: Buffer.from('') };
    };
    syncBuiltinESMExports();
  `);
  const env = { ...process.env, WHIMWREN_TEST_IDENTITY_DIR: dir };
  delete env.GITHUB_ACTIONS;
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(loader).href, inRoot('scripts/ci/ci-required-selection.mjs'),
    '--run-prepush', '--root', root, '--base', base], { encoding: 'utf8', env });
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /prepush 红：.*B8/);
  const spawned = existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean) : [];
  assert.ok(spawned.length >= selection.PREPUSH_COMMANDS.length - 2, `static PREPUSH_COMMANDS still ran (${spawned.length} spawns) despite dynamic reds`);
});

test('MIGRATION_DB_TESTS 闭包守卫: 真实仓库每个闭包文件均被 migration-verify 的 production-schema 选中', () => {
  const resolveImport = (fromRel, spec) => {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
    for (const candidate of [base, `${base}.mjs`, `${base}.js`, `${base}.cjs`, `${base}.ts`, `${base}/index.mjs`, `${base}/index.ts`]) {
      if (existsSync(path.join(ROOT, candidate))) return candidate;
    }
    return null;
  };
  const seen = new Set();
  const pending = selection.MIGRATION_DB_TESTS.map((file) => cloudPathIn(ROOT, file));
  while (pending.length > 0) {
    const file = pending.pop();
    if (seen.has(file) || !existsSync(path.join(ROOT, file))) continue;
    seen.add(file);
    assert.ok(selectSuites('migration-verify', [file], 'linux').suites.includes('production-schema'), `${file} selects production-schema`);
    for (const spec of selection.analyzeJsImports(readFileSync(path.join(ROOT, file), 'utf8')).specifiers) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const target = resolveImport(file, spec);
      if (target && /\.(?:mjs|cjs|js|ts)$/.test(target) && !seen.has(target)) pending.push(target);
    }
  }
  assert.ok(seen.size >= selection.MIGRATION_DB_TESTS.length, `closure walked (${seen.size} files)`);
});
