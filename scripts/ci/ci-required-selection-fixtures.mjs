// Shared fixtures of ci-required-selection*.test.mjs (task 09841669). Not a test file: no test is registered here.
import assert from 'node:assert/strict';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SELECTOR_IMPORTS, SUITE_COMMANDS } from './ci-required-selection.mjs';
import * as selection from './ci-required-selection.mjs';
import { until } from './test-clock-guard.mjs';
// The timer is read here, outside test code, so the test files that wait keep no timer of their own.
import { setTimeout as realDelay } from 'node:timers/promises';
export const delay = (...args) => realDelay(...args);

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const log = () => {};

export function copyToolchain(root) {
  mkdirSync(path.join(root, 'config'), { recursive: true });
  copyFileSync(path.join(ROOT, 'config/ci-toolchain.json'), path.join(root, 'config/ci-toolchain.json'));
}

// Launch the real CLI in separate processes and use a different checkout for
// each suite. Inject the queue location and short timing budgets.
export function slotFixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clued-suite-slots-test-'));
  const children = [];
  const changes = new EventEmitter();
  const selector = path.join(ROOT, 'scripts/ci/ci-required-selection.mjs');
  const slotModule = pathToFileURL(path.join(ROOT, 'scripts/ci/local-suite-slots.mjs')).href;
  const plannerModule = pathToFileURL(path.join(ROOT, 'scripts/ci/check-tests-covered.mjs')).href;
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
          return JSON.parse(options.env.CLUED_LOCAL_SUITE_JOB_PROBE).map((name) => name + ' unknown-5').join('\\n');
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
      if (specifier === './check-tests-covered.mjs' && process.env.SLOT_FIXTURE_PLAN_LINUX === '1') {
        const planner = JSON.stringify(${JSON.stringify(plannerModule)});
        const source = 'export * from ' + planner + '; import { planTargetedFiles as plan } from ' + planner +
          '; export const planTargetedFiles = (root, suite, named, options) => plan(root, suite, named, { ...options, platform: "linux" });';
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      }
      if (specifier !== './local-suite-slots.mjs') return next(specifier, context);
      const source = \`import { existsSync, watch } from 'node:fs';
        import { withLocalSuiteSlot as acquire } from \${JSON.stringify(${JSON.stringify(slotModule)})};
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
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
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
  start.tickets = () => readdirSync(queue).filter((name) => name.startsWith('clued-local-suite-v1-'));
  start.legacyTicket = () => {
    const name = `clued-local-suite-v1-${process.pid}-1-00000000-0000-0000-0000-000000000001`;
    const dir = path.join(queue, name);
    mkdirSync(dir);
    for (const marker of ['ticket-1-legacy', 'holding', 'granted']) writeFileSync(path.join(dir, marker), '');
    const deny = path.join(queue, 'job-probe-denied');
    writeFileSync(deny, '');
    return { name, allowProbe: () => rmSync(deny) };
  };
  return start;
}

export function fixtureGit(root, ...args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

export function fixtureBase(root) {
  fixtureGit(root, 'init', '--quiet');
  fixtureWrite(root, '.git/info/exclude', 'node_modules\n/ready\n/release\n/descendant.pid\n/ran-named\n/ran-other\n');
  fixtureGit(root, 'add', '--all');
  fixtureGit(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '--no-gpg-sign', '-m', 'baseline');
  fixtureGit(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
}

export function fixtureWrite(root, file, contents) {
  const absolute = path.join(root, file);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents);
}

export const TARGET_RESIDENT = 'work/independent-ci-resident-v1';

export const TARGET_FLEET = `${TARGET_RESIDENT}/rollout/fleet/test`;

export const TARGET_ACCEPTANCE = `${TARGET_RESIDENT}/rollout/test/fleet-accept-seal.test.mjs`;

export const TARGET_PUBLISH_FIXTURE = `${TARGET_FLEET}/publish-fixtures.mjs`;

export const targetShard = (number) => `${TARGET_RESIDENT}/test/fleet-node-children-${number}.test.mjs`;

export const TARGET_EXPANSIONS = {
  'scripts/ci/self-hosted/node-governance/fixture.test.mjs': '',
  'work/actions-hosted-migration/independent-ci-v1/test/fixture.test.mjs': '',
  'apps/kooyumi-connect/tests/fixture.test.mjs': '',
  'apps/clued-cloud/tests/fixture.test.mjs': '',
  'apps/clued-cloud/scripts/select-tests.mjs': 'console.log("tests/fixture.test.mjs");\n',
  [targetShard(1)]: '', [targetShard(2)]: '', [targetShard(3)]: '', [TARGET_ACCEPTANCE]: '',
};

export const TARGET_RETRIGGER = 'scripts/ci/retrigger-counter.test.mjs';

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

export async function waitForSlotFixture(runOrRuns, condition) {
  const runs = Array.isArray(runOrRuns) ? runOrRuns : [runOrRuns];
  while (!condition()) {
    for (const run of runs) {
      if (run.watchError) throw run.watchError;
      assert.ok(!run.closed, `fixture never reached the expected state: ${run.output()}`);
    }
    await once(runs[0].changes, 'change');
  }
}

export const packedCommand = (command, argv, total, seconds) => selection.packShards([{ id: 'fixture', command, argv }], { total, seconds })[0];

// A real run through the reporter: the failure shapes round 2 found masked.
// The fixture is its own test run, not part of this one (as run-tests.mjs does).
export const childEnv = () => { const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; return env; };

// A candidate checkout whose selector is the trusted one, optionally with the suite's command list replaced.
export function candidateSelector(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ci-pr-commands-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'scripts/ci');
  mkdirSync(dir, { recursive: true });
  copyToolchain(root);
  const source = readFileSync(path.join(ROOT, 'scripts/ci/ci-required-selection.mjs'), 'utf8');
  for (const name of SELECTOR_IMPORTS) copyFileSync(path.join(ROOT, 'scripts/ci', name), path.join(dir, name));
  const change = (id, commands) => writeFileSync(path.join(dir, 'ci-required-selection.mjs'),
    commands === undefined ? source : `${source}\nSUITE_COMMANDS[${JSON.stringify(id)}] = ${JSON.stringify(commands)};\n`);
  change();
  return { root, dir, change };
}

// The files a trusted list names, empty, in a fixture checkout: a listed file the checkout lacks fails the suite (f44b11aa).
export function withListedFiles(root, commands) {
  for (const command of commands) {
    for (const file of selection.filterCommand(command, command.argv, new Set()).accepts.filter((name) => !/[*?\[\]{}]/.test(name))) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      if (!existsSync(path.join(root, file))) writeFileSync(path.join(root, file), '');
    }
  }
}

export function asQuarantine(known) { return Object.entries(known).flatMap(([suite, entries]) => entries.map((entry) => ({ suite, ...entry }))); }
