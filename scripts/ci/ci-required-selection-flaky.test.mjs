// A test that fails once and passes when its command runs again in full is let through in the job (Task 11092b8b;
// FABLE-flaky-fingerprint-20261122 §7.3): executeSuite runs the failed command once more, whole, and passes it only when
// that run passes as the command does and passes every test that failed, with a flaky warning per test; anything else stays
// red. These run the real `node --test` in a throwaway git checkout (a base commit, the suite's test directory); a counter
// file beside each test file says which run it is (the suite environment drops variables, so the count cannot come from one).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as selection from './ci-required-selection.mjs';
import { executeSuite } from './ci-required-selection.mjs';
import { failureFingerprint } from './ci-test-failures-reporter.mjs';

const SUITE = 'source-v2-node';
const DIR = 'work/actions-hosted-migration/independent-ci-v1/test';
const ADMISSION_FILES = ['scripts/ci/clued-work-admission.test.mjs', 'scripts/ci/merge-admission-policy.test.mjs',
  'scripts/ci/merge-admission-policy-file.test.mjs', 'scripts/ci/clued-release-door.test.mjs',
  'scripts/runner/whimwren-runner-job-started.test.mjs', 'scripts/runner/whimwren-runner-hook-loader.test.mjs', 'scripts/runner/install-hook-loader.test.mjs',
  'scripts/ci/clued-merge-slot-ci.test.mjs'];

const git = (root, ...args) => {
  const result = spawnSync('git', ['-c', 'user.name=Clued Test', '-c', 'user.email=clued-test@example.invalid', '-c', 'core.autocrlf=false',
    '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};

// A test file whose tests named in `fails` throw on the runs listed for each (1 is the suite's own run).
const COUNTER = `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const counter = new URL(import.meta.url.replace(/\\.test\\.mjs$/, '.count'));
const run = (existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0) + 1;
writeFileSync(counter, String(run));
`;
function testFile(tests, { header = '' } = {}) {
  return `import test from 'node:test';\n${COUNTER}${header}${Object.entries(tests).map(([name, spec]) => {
    if (typeof spec === 'string') return spec;
    const runs = spec === true ? 'true' : `${JSON.stringify(spec)}.includes(run)`;
    return `test(${JSON.stringify(name)}, () => { if (${runs}) throw new Error(${JSON.stringify(`${name} failed`)}); });\n`;
  }).join('')}`;
}

// A git checkout with the files committed as the base; `changed` is committed on top (HEAD).
function checkout(t, files, { changed = {} } = {}) {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'ci-flaky-')));
  // A test process a killed runner left may hold the directory for a moment.
  // On Windows it can outlive the retries (P kills its runner: EPERM, main c3d1d714e run 46623968630); a temp
  // directory that cannot be removed yet is not the test's result, so it is left to the temp area, not thrown.
  t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 10 }); } catch {} });
  const write = (entries) => {
    for (const [file, text] of Object.entries(entries)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
  };
  git(root, 'init', '-q');
  write(files);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  if (Object.keys(changed).length > 0) {
    write(changed);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'change');
  }
  // The counters are made by the runs, after the commits.
  writeFileSync(path.join(root, '.git', 'info', 'exclude'), '*.count\n');
  return { root, base, runsOf: (file) => {
    const counter = path.join(root, file.replace(/\.test\.mjs$/, '.count'));
    return existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
  } };
}

function run(root, base, { hostEnv = {}, spawn: spawnFixture = spawnSync, ...options } = {}) {
  const lines = [];
  const calls = [];
  // A run's own record: without GITHUB_RUN_ID nothing is written (f44b11aa), so the fixture is a run of its own.
  const env = { ...process.env, GITHUB_RUN_ID: '1', ...hostEnv, RUNNER_TEMP: root, ...(base === undefined ? {} : { CI_BASE_SHA: base }) };
  delete env.NODE_TEST_CONTEXT;
  delete env.GITHUB_STEP_SUMMARY;
  if (base === undefined) delete env.CI_BASE_SHA;
  const spawn = (command, args, opts) => { calls.push(args); return spawnFixture(command, args, opts); };
  const status = executeSuite(options.suite ?? SUITE, { root, env, spawn, log: (line) => lines.push(String(line)), ...options });
  return { status, lines, calls, out: lines.join('\n') };
}

const FLAKY = `${DIR}/flaky.test.mjs`;
const STEADY = `${DIR}/steady.test.mjs`;
const suite = (flaky, steady = { 'steady one': [] }) => ({ [FLAKY]: testFile(flaky), [STEADY]: testFile(steady) });

test('A: a test that fails once and passes when the command runs again in full passes the command, with a flaky warning', (t) => {
  const { root, base, runsOf } = checkout(t, suite({ 'flaky one': [1], 'flaky two': [] }));
  const { status, lines, calls, out } = run(root, base);
  assert.equal(status, 0, out);
  assert.equal(calls.length, 2, 'the suite run and one run of the same command');
  assert.ok(calls[1].some((arg) => arg.endsWith('flaky.test.mjs')) && calls[1].some((arg) => arg.endsWith('steady.test.mjs')), calls[1].join(' '));
  assert.equal(runsOf(FLAKY), 2);
  assert.equal(runsOf(STEADY), 2, 'the other file runs again too');
  const warnings = lines.filter((line) => line.startsWith(`::warning title=${SUITE} flaky::`));
  assert.equal(warnings.length, 1, out);
  assert.match(warnings[0], new RegExp(`::${FLAKY.replaceAll('.', '\\.')} :: flaky one fingerprint=[0-9a-f]{16}$`));
});

test('B: a test that fails every time stays red; the command runs again once', (t) => {
  const { root, base, runsOf } = checkout(t, suite({ 'always': true }));
  const { status, calls, out } = run(root, base);
  assert.equal(status, 1, out);
  assert.equal(calls.length, 2, out);
  assert.equal(runsOf(FLAKY), 2);
  assert.match(out, /整条再跑仍失败/);
  assert.doesNotMatch(out, /flaky::/);
});

test('train v2: final test failure has a verdict, while a recovered test or a timeout has none', (t) => {
  const hostEnv = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/clued-train/staging', GITHUB_SHA: 'a'.repeat(40) };
  const verdict = /::error title=Merge train test failure::source-v2-node/;
  const flaky = checkout(t, suite({ 'flaky on S': [1] }));
  const recovered = run(flaky.root, flaky.base, { hostEnv });
  assert.equal(recovered.status, 0, recovered.out);
  assert.equal(recovered.calls.length, 2, recovered.out);
  assert.doesNotMatch(recovered.out, verdict);

  const stable = checkout(t, suite({ 'stable on S': true }));
  const failed = run(stable.root, stable.base, { hostEnv });
  assert.equal(failed.status, 1, failed.out);
  assert.equal(failed.calls.length, 2, failed.out);
  assert.match(failed.out, verdict);
  const trusted = run(stable.root, stable.base, { hostEnv: { ...hostEnv, WHIMWREN_TRAIN_TERMINAL_EXIT: '1' } });
  assert.equal(trusted.status, 86, trusted.out);
  const childExit = run(stable.root, stable.base, { hostEnv: { ...hostEnv, WHIMWREN_TRAIN_TERMINAL_EXIT: '1' },
    spawn: () => ({ status: 86 }) });
  assert.equal(childExit.status, 1, childExit.out);
  assert.doesNotMatch(childExit.out, verdict);

  const timedOut = run(stable.root, stable.base, { hostEnv, commandTimeoutMs: 1000,
    spawn: () => ({ status: null, signal: 'SIGKILL', error: Object.assign(new Error('子进程超时'), { code: 'ETIMEDOUT' }) }) });
  assert.equal(timedOut.status, 1, timedOut.out);
  assert.equal(timedOut.calls.length, 1, timedOut.out);
  assert.match(timedOut.out, /被终止/);
  assert.doesNotMatch(timedOut.out, verdict);

  const network = checkout(t, suite({ 'network failure':
    "test('network failure', () => { throw Object.assign(new Error('network reset'), { code: 'ECONNRESET' }); });\n" }));
  const interrupted = run(network.root, network.base, { hostEnv });
  assert.equal(interrupted.status, 1, interrupted.out);
  assert.doesNotMatch(interrupted.out, verdict);
});

test('staging candidate stdout and stderr cannot execute an Actions annotation command', t => {
  const sha = 'a'.repeat(40);
  const fake = `::error title=Merge train test failure::source-v2-node ${sha}`;
  const hostEnv = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/clued-train/staging', GITHUB_SHA: sha };
  const candidate = checkout(t, suite({ 'candidate logs': `test('candidate logs', () => {
    console.log(${JSON.stringify(fake)});
    console.error(${JSON.stringify(fake)});
  });` }));
  const observed = [];
  const spawn = (command, args, opts) => {
    observed.push(opts.stdio);
    return spawnSync(command, args, opts);
  };
  const result = run(candidate.root, candidate.base, { hostEnv, spawn });
  assert.equal(result.status, 0, result.out);
  assert.ok(observed.every(stdio => Array.isArray(stdio) && stdio[1] !== 'inherit' && stdio[2] !== 'inherit'),
    JSON.stringify(observed));
  assert.ok(result.lines.every(line => !line.startsWith(fake)), result.out);
});

test('C: a failing test file the change edited is not run again', (t) => {
  const { root, base, runsOf } = checkout(t, suite({ 'flaky one': [] }), { changed: { [FLAKY]: testFile({ 'flaky one': [1], 'new one': [] }) } });
  const { status, calls, out } = run(root, base);
  assert.equal(status, 1, out);
  assert.equal(calls.length, 1, out);
  assert.match(out, /not run again in full: .*flaky\.test\.mjs differs from the base commit/);
  assert.equal(runsOf(FLAKY), 1);
});

test('D: four failing tests are not run again', (t) => {
  const { root, base, runsOf } = checkout(t, suite({ f1: [1], f2: [1], f3: [1], f4: [1] }));
  const { status, calls, out } = run(root, base);
  assert.equal(status, 1, out);
  assert.equal(calls.length, 1, out);
  assert.match(out, /not run again in full: 4 failing tests/);
  assert.equal(runsOf(FLAKY), 1);
});

test('E: when the run again passes the failed test but another test of the same command fails, the command stays red', (t) => {
  const { root, base, runsOf } = checkout(t, suite({ 'flaky one': [1] }, { 'steady one': [2] }));
  const { status, calls, out } = run(root, base);
  assert.equal(status, 1, out);
  assert.equal(calls.length, 2, out);
  assert.equal(runsOf(FLAKY), 2);
  assert.equal(runsOf(STEADY), 2);
  assert.doesNotMatch(out, /flaky::/);
});

test('F: a runner that is killed (no summary in the report) is not run again', (t) => {
  const { root, base, runsOf } = checkout(t, suite({ 'kills the runner':
    "test('kills the runner', () => { if (run === 1) process.kill(process.ppid, 'SIGKILL'); });\n" }));
  const { status, calls, out } = run(root, base);
  assert.notEqual(status, 0, out);
  assert.equal(calls.length, 1, out);
  assert.match(out, /not run again in full: (the test runner exited|the test report has no summary)/);
  assert.equal(runsOf(FLAKY), 1);
});

test('G: without CI_BASE_SHA, or with a base git cannot read, nothing is run again', (t) => {
  for (const base of [undefined, 'f'.repeat(40)]) {
    const { root, runsOf } = checkout(t, suite({ 'flaky one': [1] }));
    const { status, calls, out } = run(root, base);
    assert.equal(status, 1, `${base}: ${out}`);
    assert.equal(calls.length, 1, `${base}: ${out}`);
    assert.match(out, base ? /not run again in full: .* is not in the base commit/ : /not run again in full: CI_BASE_SHA is not a commit/);
    assert.equal(runsOf(FLAKY), 1);
  }
});

test('H: an error while reading the report of the run again leaves the command red and is not thrown', (t) => {
  const { root, base, runsOf } = checkout(t, suite({ 'flaky one': [1] }));
  let reads = 0;
  const readReportFile = (file) => {
    reads += 1;
    if (reads > 1) throw new Error('reading broke');
    return readFileSync(file, 'utf8');
  };
  let result;
  assert.doesNotThrow(() => { result = run(root, base, { readReportFile }); });
  assert.equal(result.status, 1, result.out);
  assert.equal(result.calls.length, 2, result.out);
  assert.match(result.out, /not run again in full: reading broke/);
  assert.doesNotMatch(result.out, /flaky::/);
  assert.equal(runsOf(FLAKY), 2);
});

test('I: a run again in which the failed test is skipped does not count as a pass', (t) => {
  const { root, base } = checkout(t, suite({ 'skipped later':
    "test('skipped later', { skip: run > 1 }, () => { throw new Error('first run fails'); });\ntest('other', () => {});\n" }));
  const { status, calls, out } = run(root, base);
  assert.equal(status, 1, out);
  assert.equal(calls.length, 2, 'it ran again once');
  assert.match(out, /整条再跑仍失败\): .*skipped later did not pass/);
  assert.doesNotMatch(out, /flaky::/);
});

test('J: with a known-failure list, a failure off the list that passes the run again passes; a listed one still only warns', (t) => {
  const [first, ...rest] = ADMISSION_FILES;
  const files = Object.fromEntries(rest.map((file) => [file, "import test from 'node:test';\ntest('fine', () => {});\n"]));
  files[first] = testFile({ 'known broken': true, 'flaky one': [1] });
  // The checkout has scripts/ci: a selector that adds nothing to the suite.
  files['scripts/ci/ci-required-selection.mjs'] = 'export const SUITE_COMMANDS = {};\n';
  const { root, base, runsOf } = checkout(t, files);
  const fingerprint = failureFingerprint({ failureType: 'testCodeFailure', cause: new Error('known broken failed') });
  const quarantine = [{ suite: 'admission-self-tests', file: first, path: ['known broken'], fingerprint, origin: 'manual' }];
  const { status, lines, calls, out } = run(root, base, { suite: 'admission-self-tests', quarantine });
  assert.equal(status, 0, out);
  assert.equal(calls.length, 2, out);
  assert.equal(runsOf(first), 2);
  assert.ok(lines.some((line) => line === `::warning title=admission-self-tests known failure::${first} :: known broken`), out);
  assert.ok(lines.some((line) => line.startsWith(`::warning title=admission-self-tests flaky::${first} :: flaky one fingerprint=`)), out);
});

test('K: under --run-files a failure is returned as it is and nothing is run again', (t) => {
  const { root, base, runsOf } = checkout(t, suite({ 'flaky one': [1] }));
  const { status, calls, out } = run(root, base, { files: [FLAKY] });
  assert.equal(status, 1, out);
  assert.equal(calls.length, 1, out);
  assert.doesNotMatch(out, /run again in full/);
  assert.equal(runsOf(FLAKY), 1);
});

// L (FABLE-flaky-fingerprint-20261122 §7.1): a failure another file of the same run makes every time, which the file alone
// never shows. The first file marks; the second fails when it sees the mark (it waits for it, so the order of the two in the
// run does not matter) and removes it. Alone it waits in vain and passes.
const MARKS = `${DIR}/a-marks.test.mjs`;
const SEES_MARK = `${DIR}/b-sees-mark.test.mjs`;
test('L: a test another file of the same command makes fail every time stays red, though it passes alone', (t) => {
  const { root, base } = checkout(t, {
    [MARKS]: `import test from 'node:test';
import { writeFileSync } from 'node:fs';
writeFileSync(new URL('./l.mark', import.meta.url), 'a');
test('marks', () => {});
`,
    [SEES_MARK]: `import test from 'node:test';
import { existsSync, rmSync } from 'node:fs';
const mark = new URL('./l.mark', import.meta.url);
test('sees no mark', async () => {
  const until = Date.now() + 20_000;
  while (!existsSync(mark) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
  if (existsSync(mark)) {
    rmSync(mark);
    throw new Error('another file of the run marked it');
  }
});
`,
    // It waits for real time: a test on the debt list (Task 11092b8b), which the guard lets through.
    'config/test-clock-debt.txt': `${SEES_MARK}\n`,
  });
  const { status, calls, out } = run(root, base);
  assert.equal(status, 1, out);
  assert.equal(calls.length, 2, out);
  assert.match(out, /整条再跑仍失败/);
  assert.doesNotMatch(out, /flaky::/);
});

test('M: a command whose run took longer than the limit is not run again', (t) => {
  const { root, base, runsOf } = checkout(t, suite({ 'flaky one': [1] }));
  const { status, calls, out } = run(root, base, { rerunMaxElapsedMs: 0 });
  assert.equal(status, 1, out);
  assert.equal(calls.length, 1, out);
  assert.match(out, /not run again in full: the run took \d+ ms \(more than 0 ms\)/);
  assert.equal(runsOf(FLAKY), 1);
});

test('N: what the first run left in its temporary directory does not make the run again pass', (t) => {
  const left = `ci-flaky-n-${randomUUID()}`;
  t.after(() => rmSync(path.join(os.tmpdir(), left), { force: true }));
  const { root, base, runsOf } = checkout(t, suite({ 'needs what the first run left': `import os from 'node:os';
import path from 'node:path';
import { writeFileSync as write } from 'node:fs';
test('needs what the first run left', () => {
  const file = path.join(os.tmpdir(), ${JSON.stringify(left)});
  if (run === 1) {
    write(file, '');
    throw new Error('the first run fails');
  }
  if (!existsSync(file)) throw new Error('nothing left behind');
});
` }));
  const { status, calls, out } = run(root, base);
  assert.equal(status, 1, out);
  assert.equal(calls.length, 2, out);
  assert.equal(runsOf(FLAKY), 2);
  assert.match(out, /整条再跑仍失败/);
  assert.doesNotMatch(out, /flaky::/);
});

test('O: a run again that times out leaves the command red', (t) => {
  // The second run waits until the runner that started it is gone (the timeout ends the runner, not its test processes).
  const { root, base, runsOf } = checkout(t, { ...suite({ 'hangs the second run': `test('hangs the second run', async () => {
  if (run === 1) throw new Error('the first run fails');
  await new Promise(() => setInterval(() => {
    try {
      process.kill(process.ppid, 0);
    } catch {
      process.exit(1);
    }
  }, 100));
});
` }), 'config/test-clock-debt.txt': `${FLAKY}\n` });
  // 给测试子进程留出启动时间，再验证它运行后仍未完成的超时。
  const { status, calls, out } = run(root, base, { rerunMinTimeoutMs: 5_000 });
  assert.equal(status, 1, out);
  assert.equal(calls.length, 2, out);
  assert.equal(runsOf(FLAKY), 2);
  assert.match(out, /整条再跑仍失败\): .*ETIMEDOUT/);
  assert.doesNotMatch(out, /flaky::/);
});

test('P: a run again without a summary in its report leaves the command red', (t) => {
  const { root, base, runsOf } = checkout(t, suite({ 'kills the second runner':
    "test('kills the second runner', () => { if (run === 1) throw new Error('the first run fails'); process.kill(process.ppid, 'SIGKILL'); });\n" }));
  const { status, calls, out } = run(root, base);
  assert.equal(status, 1, out);
  assert.equal(calls.length, 2, out);
  assert.equal(runsOf(FLAKY), 2);
  assert.match(out, /整条再跑仍失败\): .*the test report has no summary of the run/);
  assert.doesNotMatch(out, /flaky::/);
});

// Task 04f9b91b (FABLE-hosted-windows-suites §2.3) with the run again in full: a host that lacks a capability
// (WHIMWREN_CI_HOST_LACKS) runs neither the first run nor the run again of a [needs:<capability>] test. Here the marked test
// fails every time it runs, so a run again without the skip pattern fails on it and keeps the command red.
test('Q: with WHIMWREN_CI_HOST_LACKS, the run again in full carries the same skip pattern as the first run', (t) => {
  const { root, base, runsOf } = checkout(t, suite({ 'flaky one': [1], 'needs what this host lacks [needs:non-elevated]': true }));
  const { status, calls, out } = run(root, base, { hostEnv: { WHIMWREN_CI_HOST_LACKS: 'non-elevated' } });
  assert.equal(calls.length, 2, `the suite run and one run of the same command:\n${out}`);
  const skips = calls.map((args) => args.filter((arg) => arg.startsWith('--test-skip-pattern')));
  assert.equal(skips[0].length, 1, `the first run skips the marked test: ${calls[0].join(' ')}`);
  assert.deepEqual(skips[1], skips[0], `the run again carries the same skip pattern: ${calls[1].join(' ')}`);
  assert.equal(status, 0, out);
  assert.equal(runsOf(FLAKY), 2);
  assert.match(out, /flaky::.*flaky one/);
  assert.match(out, /run again in full \(timeout \d+ s\): .*--test-skip-pattern/, 'the log shows the run again as it runs');
});

// --shard (REVIEW-hosted-speed-b3-20261124 L5): a shard runs again only its own part of the command, and passes it as above.
test('--shard: the run again in full is the shard\'s narrower command', (t) => {
  const { root, base, runsOf } = checkout(t, suite({ 'flaky one': [1] }));
  const runs = [];
  for (let index = 1; index <= 2; index += 1) runs.push(run(root, base, { shard: { index, total: 2 } }));
  const mine = runs.find(({ calls }) => calls.some((args) => args.some((arg) => arg.endsWith('flaky.test.mjs'))));
  const other = runs.find((part) => part !== mine);
  assert.ok(mine && other);
  assert.equal(mine.status, 0, mine.out);
  assert.equal(mine.calls.length, 2, 'the shard\'s run and one run again');
  for (const args of mine.calls) assert.ok(!args.some((arg) => arg.endsWith('steady.test.mjs')), args.join(' '));
  assert.match(mine.out, /flaky::.*flaky one/);
  assert.equal(other.status, 0, other.out);
  assert.equal(other.calls.length, 1);
  assert.equal(runsOf(FLAKY), 2);
  assert.equal(runsOf(STEADY), 1, 'the other shard\'s file runs once');
});

// Task 11092b8b (FABLE-no-real-clock-20261122 §2.1, §2.2, §5 cases 1, 6, 8): the entry preloads the real-clock guard into
// every command and reads its record when the command ends. A test that reads the real clock fails the command, also when
// it swallows the refusal and its runner exits 0, and is not run again (a run again would only hide it); the same test on
// the debt list passes.
const SWALLOWS = "test('reads the clock', () => {\n  try { Date.now(); } catch { /* swallowed */ }\n});\n";
test('clock: a test that reads the real clock fails the command through the record, swallowed or not, and is not run again', (t) => {
  const swallowed = checkout(t, suite({ 'reads the clock': SWALLOWS }));
  const quiet = run(swallowed.root, swallowed.base);
  assert.equal(quiet.status, 1, quiet.out);
  assert.equal(quiet.calls.length, 1, `not run again:\n${quiet.out}`);
  assert.equal(swallowed.runsOf(FLAKY), 1);
  assert.ok(quiet.lines.includes(`${SUITE}: 1 real-clock use in test code`), quiet.out);
  assert.ok(quiet.lines.some((line) => line.startsWith(`  ${FLAKY}:`) && line.endsWith(' Date.now()')), quiet.out);
  const thrown = checkout(t, suite({ 'reads the clock': "test('reads the clock', () => { Date.now(); });\n" }));
  const red = run(thrown.root, thrown.base);
  assert.equal(red.status, 1, red.out);
  assert.equal(red.calls.length, 1, `not run again:\n${red.out}`);
  assert.ok(red.lines.includes(`${SUITE}: 1 real-clock use in test code`), red.out);
  assert.doesNotMatch(`${quiet.out}\n${red.out}`, /flaky::/);
});

test('clock: the same test on the debt list passes', (t) => {
  const { root, base } = checkout(t, { ...suite({ 'reads the clock': SWALLOWS }), 'config/test-clock-debt.txt': `${FLAKY}\n` });
  const { status, calls, out } = run(root, base);
  assert.equal(status, 0, out);
  assert.equal(calls.length, 1, out);
  assert.doesNotMatch(out, /real-clock use/);
});

// Flaky record and quarantine (S6 v3 庚′; PLAN-cicd-endstate-v3-20261130 §2.2, limits §3). The job writes each test that
// failed and then passed when its command ran again (and each quarantined test that failed) to the record directory under
// RUNNER_TEMP, the artifact the train reads; the quarantine list the server keeps (an anonymous read at the job's start) lets
// a listed test fail without failing its command: it still runs and is recorded. A list that cannot be read is an empty list.
const RECORD_DIR = 'clued-flaky-record';
// Whimwren 改名 B4: the list file is named under the new name first, the old one as fallback; the job start sets both.
const LIST_VARIABLE = 'WHIMWREN_CI_QUARANTINE_FILE';
const LEGACY_LIST_VARIABLE = 'CLUED_CI_QUARANTINE_FILE';
const recordLines = (root) => {
  const dir = path.join(root, RECORD_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort()
    .flatMap((name) => readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
};
const fingerprintOf = (name) => failureFingerprint({ failureType: 'testCodeFailure', cause: new Error(`${name} failed`) });
const listed = (name, { file = FLAKY, suite: on = SUITE, fingerprint = fingerprintOf(name) } = {}) =>
  ({ suite: on, file, path: [name], fingerprint, origin: 'auto' });

test('quarantine ①: a test that ran again green writes its fingerprint and warning to the record', (t) => {
  const { root, base } = checkout(t, suite({ 'flaky one': [1] }));
  const { status, lines, out } = run(root, base, { hostEnv: { GITHUB_SHA: 'c'.repeat(40), GITHUB_RUN_ID: '777', GITHUB_RUN_ATTEMPT: '1' } });
  assert.equal(status, 0, out);
  assert.equal(selection.FLAKY_RECORD_DIR, RECORD_DIR);
  const warning = lines.find((line) => line.startsWith(`::warning title=${SUITE} flaky::`));
  assert.ok(warning, out);
  const records = recordLines(root);
  assert.equal(records.length, 1, JSON.stringify(records));
  assert.deepEqual(records[0], { v: 1, kind: 'flaky', suite: SUITE, file: FLAKY, path: ['flaky one'],
    fingerprint: fingerprintOf('flaky one'), sha: 'c'.repeat(40), run_id: '777', run_attempt: '1', warning });
});

test('quarantine ①: a listed test that fails every time passes its command with a warning, is not run again and is recorded', (t) => {
  const { root, base, runsOf } = checkout(t, suite({ 'always': true }));
  const red = run(root, base);
  assert.equal(red.status, 1, `off the list it blocks:\n${red.out}`);
  rmSync(path.join(root, RECORD_DIR), { recursive: true, force: true });
  const { status, lines, calls, out } = run(root, base, { quarantine: [listed('always')] });
  assert.equal(status, 0, out);
  assert.equal(calls.length, 1, `a listed failure alone is not run again:\n${out}`);
  assert.equal(runsOf(FLAKY), 3);
  assert.ok(lines.some((line) => line === `::warning title=${SUITE} quarantined::${FLAKY} :: always fingerprint=${fingerprintOf('always')}`), out);
  assert.doesNotMatch(out, /::error/);
  assert.deepEqual(recordLines(root).map(({ kind, path: names }) => [kind, names]), [['quarantined', ['always']]]);
});

test('quarantine ①: a listed failure beside a flaky one: the command runs again, the listed one may still fail', (t) => {
  const { root, base } = checkout(t, suite({ 'always': true, 'flaky one': [1] }));
  const { status, lines, calls, out } = run(root, base, { quarantine: [listed('always')] });
  assert.equal(status, 0, out);
  assert.equal(calls.length, 2, out);
  assert.ok(lines.some((line) => line.startsWith(`::warning title=${SUITE} flaky::${FLAKY} :: flaky one`)), out);
  assert.deepEqual(recordLines(root).map(({ kind, path: names }) => [kind, names[0]]).sort(),
    [['flaky', 'flaky one'], ['quarantined', 'always']]);
});

test('quarantine ②: an entry for another suite, file or failure fingerprint does not hold the failure', (t) => {
  const { root, base } = checkout(t, suite({ 'always': true }));
  for (const entry of [listed('always', { suite: 'admission-self-tests' }), listed('always', { file: STEADY }),
    listed('always', { fingerprint: '0123456789abcdef' })]) {
    const { status, out } = run(root, base, { quarantine: [entry] });
    assert.equal(status, 1, `${JSON.stringify(entry)}\n${out}`);
    assert.doesNotMatch(out, /quarantined::/);
  }
});

test('quarantine ④: a known-failure command with an empty list passes a failure the quarantine holds (the list file deleted)', (t) => {
  const [first, ...rest] = ADMISSION_FILES;
  const files = Object.fromEntries(rest.map((file) => [file, "import test from 'node:test';\ntest('fine', () => {});\n"]));
  files[first] = testFile({ 'known broken': true });
  files['scripts/ci/ci-required-selection.mjs'] = 'export const SUITE_COMMANDS = {};\n';
  const { root, base } = checkout(t, files);
  const entry = listed('known broken', { file: first, suite: 'admission-self-tests' });
  const without = run(root, base, { suite: 'admission-self-tests', known: {} });
  assert.equal(without.status, 1, without.out);
  const held = run(root, base, { suite: 'admission-self-tests', quarantine: [entry] });
  assert.equal(held.status, 0, held.out);
  assert.equal(held.calls.length, 1, held.out);
  assert.ok(held.lines.some((line) => line.startsWith(`::warning title=admission-self-tests quarantined::${first} :: known broken`)), held.out);
});

test('quarantine ③: the list read: an unreachable or undeployed read is an empty list, never an error', async (t) => {
  const { readQuarantine, readQuarantineFile, withQuarantine } = selection;
  assert.equal(typeof readQuarantine, 'function', 'the job reads the list');
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'ci-quarantine-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'supabase-public-config.ts');
  writeFileSync(configFile, '    return { url: "https://db.example.test", key: "sb_publishable_testkey" };\n');
  const entry = listed('always');
  const seen = [];
  const answer = (status, body) => async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify(body), { status }); };
  const ok = await readQuarantine({ configFile, fetchImpl: answer(200, { entries: [entry, { suite: 'x' }] }), backoffMs: 0 });
  assert.equal(ok.problem, null);
  assert.deepEqual(ok.entries, [entry], 'a malformed entry is left out');
  assert.equal(seen[0].url, 'https://db.example.test/rest/v1/rpc/whimwren_ci_flaky_quarantine_v1');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers.apikey, 'sb_publishable_testkey');
  for (const fetchImpl of [async () => { throw new TypeError('fetch failed'); }, answer(404, { code: 'PGRST202', message: 'not found' }),
    answer(500, {}), answer(200, ['not', 'an', 'object'])]) {
    const empty = await readQuarantine({ configFile, fetchImpl, backoffMs: 0 });
    assert.deepEqual(empty.entries, []);
    assert.match(empty.problem, /\S/);
  }
  const missing = await readQuarantine({ configFile: path.join(dir, 'absent.ts'), fetchImpl: answer(200, { entries: [entry] }) });
  assert.deepEqual(missing.entries, []);

  // At the job's start: the list goes to a file the suites (lanes, the candidate pass) read; unreachable is an empty file.
  const logged = [];
  const env = await withQuarantine({ RUNNER_TEMP: dir }, { log: (line) => logged.push(String(line)),
    read: () => readQuarantine({ configFile, fetchImpl: async () => { throw new TypeError('fetch failed'); } }) });
  assert.deepEqual(JSON.parse(readFileSync(env[LIST_VARIABLE], 'utf8')), []);
  assert.ok(logged.every((line) => !line.startsWith('::error') && !line.startsWith('::warning')), logged.join('\n'));
  const held = await withQuarantine({ RUNNER_TEMP: dir }, { log: () => {}, read: async () => ({ entries: [entry], problem: null }) });
  assert.deepEqual(readQuarantineFile(held), [entry]);
  assert.equal(held[LEGACY_LIST_VARIABLE], held[LIST_VARIABLE], 'both names, the same file');
  assert.deepEqual(readQuarantineFile({ [LEGACY_LIST_VARIABLE]: held[LIST_VARIABLE] }), [entry], 'the old name alone still works');
  assert.deepEqual(readQuarantineFile({ [LIST_VARIABLE]: path.join(dir, 'absent.json'), [LEGACY_LIST_VARIABLE]: held[LIST_VARIABLE] }), [],
    'a non-empty new name wins');
  const dropped = await withQuarantine({ RUNNER_TEMP: path.join(dir, 'absent', 'dir'), [LIST_VARIABLE]: 'x', [LEGACY_LIST_VARIABLE]: 'x' },
    { log: () => {}, read: async () => ({ entries: [], problem: null }) });
  assert.deepEqual([dropped[LIST_VARIABLE], dropped[LEGACY_LIST_VARIABLE]], [undefined, undefined], 'a list that cannot be written: neither name');
  assert.deepEqual(readQuarantineFile({ [LIST_VARIABLE]: path.join(dir, 'absent.json') }), []);
  writeFileSync(path.join(dir, 'garbage.json'), '{');
  assert.deepEqual(readQuarantineFile({ [LIST_VARIABLE]: path.join(dir, 'garbage.json') }), []);
});

test('quarantine ③: with the list unreachable the suite runs as without one; the file the job start wrote is read', (t) => {
  const { root, base } = checkout(t, suite({ 'always': true }));
  const { status, out } = run(root, base, { hostEnv: { [LIST_VARIABLE]: path.join(root, 'no-such-list.json') } });
  assert.equal(status, 1, out);
  assert.doesNotMatch(out, /quarantine/i);
  const file = path.join(root, 'list.json');
  writeFileSync(file, JSON.stringify([listed('always')]));
  const held = run(root, base, { hostEnv: { [LIST_VARIABLE]: file } });
  assert.equal(held.status, 0, held.out);
});

// The two CI entries the workflows call each read the list at the job's start (review R2): --run is what
// clued-required-tests.yml runs on S (clued-cloud, the source suites, production-schema), --run-selected what the hosted and
// Windows workflows run. Each case runs a copy of this entry the way a workflow does (in Actions, the suite's test failing
// every time); only the network is replaced, by a preload that answers the list's RPC at the address the copy's own public
// configuration names.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY_LIST_URL = 'https://quarantine.example.test';
function entryCheckout(t) {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'ci-quarantine-entry-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
  const put = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  mkdirSync(path.join(root, 'scripts/ci'), { recursive: true });
  for (const name of [...selection.SELECTOR_IMPORTS, 'ci-test-failures-reporter.mjs']) {
    copyFileSync(path.join(HERE, name), path.join(root, 'scripts/ci', name));
  }
  // --run names the suite; --run-selected ci-suites selects only it here.
  put('scripts/ci/ci-required-selection.mjs', `${readFileSync(path.join(HERE, 'ci-required-selection.mjs'), 'utf8')}
SUITES['ci-suites'] = { 'retrigger-counter': SUITES['ci-suites']['retrigger-counter'] };\n`);
  put('config/ci-toolchain.json', readFileSync(path.join(HERE, '..', '..', 'config', 'ci-toolchain.json'), 'utf8'));
  put('apps/clued-cloud/app/supabase-public-config.ts', `    return { url: "${ENTRY_LIST_URL}", key: "sb_publishable_fixture" };\n`);
  put('scripts/ci/retrigger-counter.test.mjs', "import test from 'node:test';\ntest('always', () => { throw new Error('always failed'); });\n");
  const temp = path.join(root, '.runner-temp');
  mkdirSync(temp);
  put('.network/answer-list.mjs', `const entries = JSON.parse(process.env.FIXTURE_QUARANTINE_ENTRIES);
globalThis.fetch = async (url) => {
  if (String(url) !== ${JSON.stringify(`${ENTRY_LIST_URL}/rest/v1/rpc/whimwren_ci_flaky_quarantine_v1`)}) throw new TypeError('fetch failed: ' + url);
  return new Response(JSON.stringify({ entries }), { status: 200 });
};\n`);
  const env = { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '1', CI_BASE_SHA: 'f'.repeat(40), RUNNER_TEMP: temp };
  for (const name of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'GITHUB_EVENT_PATH', 'GITHUB_EVENT_NAME', 'GITHUB_REF', 'GITHUB_OUTPUT',
    'GITHUB_STEP_SUMMARY', 'CI_SELECTED_LANES', LIST_VARIABLE, LEGACY_LIST_VARIABLE, 'WHIMWREN_CI_CANDIDATE_PASS', 'CLUED_CI_CANDIDATE_PASS']) delete env[name];
  return (args, entries) => {
    rmSync(path.join(temp, RECORD_DIR), { recursive: true, force: true });
    const ran = spawnSync(process.execPath, ['--import', pathToFileURL(path.join(root, '.network/answer-list.mjs')).href,
      path.join(root, 'scripts/ci/ci-required-selection.mjs'), ...args, '--root', root],
      { cwd: root, env: { ...env, FIXTURE_QUARANTINE_ENTRIES: JSON.stringify(entries) }, encoding: 'utf8' });
    return { status: ran.status, out: `${ran.stdout}${ran.stderr}`, records: recordLines(temp) };
  };
}

for (const args of [['--run', 'retrigger-counter'], ['--run-selected', 'ci-suites']]) {
  test(`quarantine ① through the real entry ${args[0]}: a listed test that fails every time passes the job with a warning and is recorded`, (t) => {
    const entry = entryCheckout(t);
    const file = 'scripts/ci/retrigger-counter.test.mjs';
    const off = entry(args, []);
    assert.equal(off.status, 1, `off the list it blocks:\n${off.out}`);
    const held = entry(args, [listed('always', { file, suite: 'retrigger-counter' })]);
    assert.match(held.out, /^隔离名单 1 条$/m, `the entry reads the list at the job's start:\n${held.out}`);
    assert.equal(held.status, 0, held.out);
    assert.ok(held.out.includes(`::warning title=retrigger-counter quarantined::${file} :: always fingerprint=${fingerprintOf('always')}`), held.out);
    assert.deepEqual(held.records.map(({ kind, suite: id, file: name, path: names }) => [kind, id, name, names]),
      [['quarantined', 'retrigger-counter', file, ['always']]]);
  });
}

test('PR-B ④ recordTests：作业最终失败的测试也写一行 kind=failed（同一工件、同一格式）', (t) => {
  const { root, base } = checkout(t, suite({ 'always': true }));
  const { status, out } = run(root, base);
  assert.equal(status, 1, out);
  const records = recordLines(root);
  assert.equal(records.length, 1, JSON.stringify(records));
  assert.equal(records[0].kind, 'failed');
  assert.deepEqual([records[0].suite, records[0].file, records[0].path], [SUITE, FLAKY, ['always']]);
  assert.equal(records[0].fingerprint, fingerprintOf('always'));
  assert.match(records[0].warning, /failed/);
});

// Task 0cc090b2: the known-failure command's list is the server's quarantine list, the one source; the file
// ci-known-failures.json no longer decides it, and nothing tells anyone to edit that file.
function knownCheckout(t, tests) {
  const [first, ...rest] = ADMISSION_FILES;
  const files = Object.fromEntries(rest.map((file) => [file, "import test from 'node:test';\ntest('fine', () => {});\n"]));
  files[first] = testFile(tests);
  files['scripts/ci/ci-required-selection.mjs'] = 'export const SUITE_COMMANDS = {};\n';
  return { ...checkout(t, files), first };
}

test('quarantine ⑤: a known-failure command reads its list from the quarantine file of the job; the known-failures file takes no part', (t) => {
  const { root, base, first } = knownCheckout(t, { 'known broken': true });
  const entry = listed('known broken', { file: first, suite: 'admission-self-tests' });
  const asFile = [{ ...entry, reason: 'listed' }];
  const fileOnly = run(root, base, { suite: 'admission-self-tests', known: { 'admission-self-tests': asFile } });
  assert.equal(fileOnly.status, 1, `an entry only in the known-failures file is a new failure:\n${fileOnly.out}`);
  assert.match(fileOnly.out, /new failure::.*known broken/);
  const list = path.join(root, 'list.json');
  writeFileSync(list, JSON.stringify([entry]));
  const held = run(root, base, { suite: 'admission-self-tests', known: {}, hostEnv: { [LIST_VARIABLE]: list } });
  assert.equal(held.status, 0, held.out);
  assert.equal(held.calls.length, 1, held.out);
  assert.ok(held.lines.some((line) => line === `::warning title=admission-self-tests known failure::${first} :: known broken`), held.out);
  const other = run(root, base, { suite: 'admission-self-tests', hostEnv: { [LIST_VARIABLE]: list },
    quarantine: [listed('known broken', { file: first, suite: 'clued-cloud' })] });
  assert.equal(other.status, 1, `an entry of another suite does not hold it:\n${other.out}`);
});

test('quarantine ⑤: no message tells anyone to remove an entry from ci-known-failures.json', (t) => {
  const { root, base, first } = knownCheckout(t, { 'now fine': [], 'known broken': true });
  const entries = [listed('now fine', { file: first, suite: 'admission-self-tests' }),
    listed('known broken', { file: first, suite: 'admission-self-tests' }),
    listed('gone', { file: first, suite: 'admission-self-tests' })];
  const { status, out } = run(root, base, { suite: 'admission-self-tests', quarantine: entries,
    known: { 'admission-self-tests': entries.map((entry) => ({ ...entry, reason: 'listed' })) } });
  assert.equal(status, 0, out);
  assert.doesNotMatch(out, /ci-known-failures\.json/);
  assert.doesNotMatch(out, /remove it from/);
});

test('quarantine ③: the read tries three times and then reads an empty list', async () => {
  const configFile = path.join(os.tmpdir(), `ci-quarantine-retry-${randomUUID()}.ts`);
  writeFileSync(configFile, '    return { url: "https://db.example.test", key: "sb_publishable_testkey" };\n');
  try {
    const entry = listed('always');
    let calls = 0;
    const flaky = (failures) => async () => {
      calls += 1;
      if (calls <= failures) throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ entries: [entry] }), { status: 200 });
    };
    const third = await selection.readQuarantine({ configFile, fetchImpl: flaky(2), backoffMs: 0 });
    assert.equal(third.problem, null);
    assert.deepEqual(third.entries, [entry]);
    assert.equal(calls, 3);
    calls = 0;
    const never = await selection.readQuarantine({ configFile, fetchImpl: flaky(99), backoffMs: 0 });
    assert.deepEqual(never.entries, []);
    assert.match(never.problem, /\S/);
    assert.equal(calls, 3, 'three tries, no more');
  } finally {
    rmSync(configFile, { force: true });
  }
});

test('quarantine ③: an answer that is not worth another try (404, 200 that is not JSON) is read once, as an empty list with a problem', async () => {
  const configFile = path.join(os.tmpdir(), `ci-quarantine-once-${randomUUID()}.ts`);
  writeFileSync(configFile, '    return { url: "https://db.example.test", key: "sb_publishable_testkey" };\n');
  try {
    for (const [name, status, body] of [['404', 404, '{"code":"PGRST202"}'], ['200 not JSON', 200, '<html>gateway</html>']]) {
      let calls = 0;
      const fetchImpl = async () => { calls += 1; return new Response(body, { status }); };
      const answer = await selection.readQuarantine({ configFile, fetchImpl, backoffMs: 0 });
      assert.equal(calls, 1, `${name}: one read only`);
      assert.deepEqual(answer.entries, [], name);
      assert.match(answer.problem, /\S/, name);
    }
  } finally {
    rmSync(configFile, { force: true });
  }
});
